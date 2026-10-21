import asyncio
import logging
import re

from app.config import MAX_CONTEXT_CHARS, MAX_RESUME_CHARS
from app.services import answering, deepgram
from app.sio import sio
from app.state import active_sessions, new_session

logger = logging.getLogger(__name__)

# How long a session survives after its socket drops, so a quick reconnect picks up where it left off
GRACE_SECONDS = 60
MAX_PENDING_CHUNKS = 60  # ~12 s of 200 ms chunks

# Sessions are keyed by a stable client id (not the socket id, which changes on every reconnect).
# Each socket joins a room named after its client id, so `emit(to=client_id)` always reaches the live socket.
sid_to_cid: dict[str, str] = {}


def should_ignore_voice(audio_chunk: bytes) -> bool:
    """
    Placeholder for Voice Neglect Logic: could use a saved voice embedding to
    filter out the candidate's own voice. For now every chunk is processed.
    """
    return False


def _cid(sid: str) -> str:
    return sid_to_cid.get(sid, sid)


async def _init_deepgram(cid: str, role: str):
    """Opens the Deepgram socket in the background so the browser's connect isn't delayed by the handshake."""
    key = deepgram.WS_KEY[role]
    ws = await deepgram.connect(cid, role)
    session = active_sessions.get(cid)
    if not session:  # the session ended while we were connecting
        if ws:
            await deepgram.close(cid, ws)
        return

    session["connecting"].discard(key)
    pending, session["pending"][key] = session["pending"][key], []
    if ws is None:
        logger.error(f"[{cid}] Deepgram ({role}) connection failed — running without that transcription")
        await sio.emit("error", {"message": "Transcription service unavailable. Check API keys."}, to=cid)
        return

    session[key] = ws
    for chunk in pending:  # audio captured while the handshake was in progress
        await ws.send(chunk)
    logger.info(f"[{cid}] Real-time audio processing initialized ({role})")


def _start_deepgram(cid: str, session: dict, role: str):
    key = deepgram.WS_KEY[role]
    if session[key] is None and key not in session["connecting"]:
        session["connecting"].add(key)
        asyncio.create_task(_init_deepgram(cid, role))


async def _end_session(cid: str):
    session = active_sessions.pop(cid, None)
    if not session:
        return
    answering.cancel_auto(session)
    for key in ("ws", "ws_user"):
        if session[key] is not None:
            asyncio.create_task(deepgram.close(cid, session[key]))
    logger.info(f"[{cid}] Session ended")


async def _expire_later(cid: str):
    try:
        await asyncio.sleep(GRACE_SECONDS)
    except asyncio.CancelledError:
        return
    await _end_session(cid)


@sio.on("connect")
async def handle_connect(sid, environ, auth=None):
    raw = auth.get("clientId") if isinstance(auth, dict) else None
    cid = re.sub(r"[^\w-]", "", str(raw or ""))[:64] or sid
    sid_to_cid[sid] = cid
    await sio.enter_room(sid, cid)

    session = active_sessions.get(cid)
    resumed = session is not None
    if resumed:
        task = session.get("cleanup_task")
        if task:
            task.cancel()
            session["cleanup_task"] = None
        logger.info(f"[{cid}] Socket client reconnected — session resumed")
    else:
        logger.info(f"[{cid}] Socket client connected")
        session = new_session()
        active_sessions[cid] = session

    _start_deepgram(cid, session, "interviewer")  # no-op when the Deepgram socket is still alive
    if resumed:
        await sio.emit("session_resumed", {"resume": bool(session["resume"])}, to=sid)


@sio.on("set_options")
async def handle_set_options(sid, data=None):
    """
    {"auto": bool, "candidate": bool, "length": str, "context": str}
    auto      -> answer automatically when the interviewer finishes a question
    candidate -> also transcribe the candidate's mic (context only, never answered)
    """
    cid = _cid(sid)
    session = active_sessions.get(cid)
    if not session or not isinstance(data, dict):
        return

    session["auto"] = bool(data.get("auto", session["auto"]))
    if data.get("length") in ("short", "normal", "detailed"):
        session["length"] = data["length"]
    if "context" in data:
        session["context"] = str(data.get("context") or "")[:MAX_CONTEXT_CHARS].strip()
    if not session["auto"]:
        answering.cancel_auto(session)

    if data.get("candidate"):
        _start_deepgram(cid, session, "candidate")
    logger.info(f"[{cid}] Options: auto={session['auto']} candidate_stream={bool(data.get('candidate'))}")


@sio.on("set_resume")
async def handle_set_resume(sid, data=None):
    """Stores the candidate's resume text for this session so answers can use it."""
    cid = _cid(sid)
    session = active_sessions.get(cid)
    if not session:
        return
    text = data.get("text", "") if isinstance(data, dict) else ""
    session["resume"] = str(text)[:MAX_RESUME_CHARS].strip()
    logger.info(f"[{cid}] Resume {'set' if session['resume'] else 'cleared'} ({len(session['resume'])} chars)")


async def _forward_audio(sid, data, key):
    cid = _cid(sid)
    try:
        session = active_sessions.get(cid)
        if not session:
            logger.warning(f"[{cid}] Received audio but no session active.")
            return

        ws = session[key]
        if ws is None:
            # Still handshaking with Deepgram: keep the audio so the first words aren't lost
            if key in session["connecting"] and isinstance(data, (bytes, bytearray)):
                pending = session["pending"][key]
                if len(pending) < MAX_PENDING_CHUNKS:
                    pending.append(bytes(data))
            return

        if isinstance(data, str) and data == "KeepAlive":
            await deepgram.send_keepalive(ws)
            return

        if not isinstance(data, (bytes, bytearray)) or should_ignore_voice(data):
            return

        await ws.send(data)
    except Exception as e:
        logger.error(f"[{cid}] Exception sending audio to deepgram ({key}): {e}")


@sio.on("audio_data")
async def handle_audio_data(sid, data):
    """Interviewer audio (system audio, or the mic in single-source mode)."""
    await _forward_audio(sid, data, "ws")


@sio.on("mic_audio")
async def handle_mic_audio(sid, data):
    """The candidate's own microphone (only used in 'both' mode)."""
    await _forward_audio(sid, data, "ws_user")


@sio.on("clear_buffer")
async def handle_clear_buffer(sid, data=None):
    cid = _cid(sid)
    session = active_sessions.get(cid)
    if session:
        answering.cancel_auto(session)
        session["buffer"] = ""
        session["history"] = []
        logger.info(f"[{cid}] Buffer and history cleared by user")


@sio.on("get_answer")
async def handle_get_answer(sid, data=None):
    """Manually triggered: answers the pending interviewer text (plus resume and history)."""
    cid = _cid(sid)
    session = active_sessions.get(cid)
    if not session or not session["buffer"]:
        logger.warning(f"[{cid}] get_answer called but buffer is empty.")
        await sio.emit("ai_answer", {"text": "⚠️ No question detected yet. Please wait for the interviewer to speak."}, to=cid)
        return

    answering.cancel_auto(session)
    logger.info(f"[{cid}] Manual get_answer triggered ({len(session['buffer'])} chars)")
    await answering.answer_now(cid)


@sio.on("regenerate")
async def handle_regenerate(sid, data=None):
    """Redo / Shorter / Simpler: re-answers the last question."""
    mode = data.get("mode", "again") if isinstance(data, dict) else "again"
    await answering.regenerate_now(_cid(sid), mode)


@sio.on("end_session")
async def handle_end_session(sid, data=None):
    """The user pressed Stop: free everything now instead of waiting out the reconnect grace period."""
    await _end_session(_cid(sid))


@sio.on("disconnect")
async def handle_disconnect(sid, reason=None):
    cid = sid_to_cid.pop(sid, sid)
    logger.info(f"[{cid}] Socket client disconnected (reason: {reason})")
    if cid in sid_to_cid.values():
        return  # a newer socket for this client already took over
    session = active_sessions.get(cid)
    if session:
        answering.cancel_auto(session)
        # Keep the session briefly: if the browser reconnects (network blip) it resumes with its context intact
        session["cleanup_task"] = asyncio.create_task(_expire_later(cid))
