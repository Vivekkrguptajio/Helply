import asyncio
import logging
import re
import time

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


def is_stream_start(chunk: bytes) -> bool:
    """True for the first chunk of a browser recording (WebM, Ogg or MP4), which carries the header."""
    return chunk[:4] in (b"\x1a\x45\xdf\xa3", b"OggS") or chunk[4:8] == b"ftyp"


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

    pending = session["pending"][key]
    if ws is None:
        session["connecting"].discard(key)
        pending.clear()
        logger.error(f"[{cid}] Deepgram ({role}) connection failed — running without that transcription")
        await sio.emit("error", {"message": "Transcription service unavailable. Check API keys."}, to=cid)
        return

    try:
        # Audio captured during the handshake goes first. New chunks keep queueing until this
        # is drained, so they can't overtake it.
        while pending:
            await ws.send(pending.pop(0))
    except Exception as e:
        logger.error(f"[{cid}] Could not send buffered audio ({role}): {e}")
    session["connecting"].discard(key)
    session[key] = ws
    logger.info(f"[{cid}] Real-time audio processing initialized ({role})")


def _start_deepgram(cid: str, session: dict, role: str):
    key = deepgram.WS_KEY[role]
    if session[key] is None and key not in session["connecting"]:
        session["connecting"].add(key)
        session["pending"][key].clear()
        if role == "interviewer":
            session["need_header"] = True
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
        # Audio was lost while the socket was down, so the old transcription stream has a hole in it
        old_ws, session["ws"] = session["ws"], None
        if old_ws is not None:
            asyncio.create_task(deepgram.close(cid, old_ws))
    else:
        logger.info(f"[{cid}] Socket client connected")
        session = new_session()
        active_sessions[cid] = session

    _start_deepgram(cid, session, "interviewer")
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

        # A new transcription socket can't read audio that starts mid-recording
        if key == "ws" and session["need_header"] and isinstance(data, (bytes, bytearray)):
            if not is_stream_start(data):
                if time.monotonic() - session["restart_asked_at"] > 2:
                    session["restart_asked_at"] = time.monotonic()
                    await sio.emit("restart_audio", to=cid)
                return
            session["need_header"] = False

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
    if session:
        if session["finalizing"]:
            return  # a second tap while the first is still being handled
        session["finalizing"] = True
        try:
            await asyncio.sleep(0.2)  # the recorder's last chunk is sent just after this event
            await deepgram.finalize(session)
        finally:
            session["finalizing"] = False
    if not session or not session["buffer"]:
        logger.warning(f"[{cid}] get_answer called but buffer is empty.")
        await sio.emit("ai_answer", {"text": "⚠️ No question detected yet. Please wait for the interviewer to speak."}, to=cid)
        return

    answering.cancel_auto(session)
    logger.info(f"[{cid}] Manual get_answer triggered ({len(session['buffer'])} chars)")
    await answering.answer_now(cid)


@sio.on("finalize")
async def handle_finalize(sid, data=None):
    """The user paused: no more audio is coming, so make the words heard so far final."""
    session = active_sessions.get(_cid(sid))
    if session:
        await deepgram.finalize(session)


@sio.on("delete_text")
async def handle_delete_text(sid, data=None):
    """The user deleted a bubble: stop using its text in answers."""
    session = active_sessions.get(_cid(sid))
    text = str(data.get("text") or "").strip() if isinstance(data, dict) else ""
    if not session or not text:
        return
    if text in session["buffer"]:
        answering.cancel_auto(session)
        session["buffer"] = session["buffer"].replace(text, "", 1).strip()
    else:
        for item in reversed(session["history"]):
            if text in item["text"]:
                item["text"] = item["text"].replace(text, "", 1).strip()
                break
        session["history"] = [item for item in session["history"] if item["text"]]
    if session["last_question"] == text:
        session["last_question"] = ""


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
