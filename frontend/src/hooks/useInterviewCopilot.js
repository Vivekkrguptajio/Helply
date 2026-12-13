import { useState, useEffect, useRef, useCallback } from 'react';
import { io } from 'socket.io-client';
import NoSleep from 'nosleep.js';

import { BACKEND_URL } from '../config';
const RESUME_STORAGE_KEY = 'helply_resume';
const AUDIO_SOURCE_KEY = 'helply_audio_source';

const AUTO_ANSWER_KEY = 'helply_auto_answer';
const LENGTH_KEY = 'helply_answer_length';
const CONTEXT_KEY = 'helply_job_context';

// Changes the newest entry that matches, even if newer bubbles were added after it
function updateLast(list, matches, change) {
    for (let i = list.length - 1; i >= 0; i--) {
        if (matches(list[i])) return list.map((item, j) => (j === i ? change(item) : item));
    }
    return null;
}

const isOpenQuestion = (item) => item.role === 'interviewer' && item.accumulating;
const isStreaming = (item) => item.role === 'ai' && item.streaming;

function loadLength() {
    try {
        const saved = localStorage.getItem(LENGTH_KEY);
        return ['short', 'normal', 'detailed'].includes(saved) ? saved : 'normal';
    } catch {
        return 'normal';
    }
}

function loadContext() {
    try {
        return localStorage.getItem(CONTEXT_KEY) || '';
    } catch {
        return '';
    }
}

// Desktop browsers can capture system audio (interviewer only, your mic is never used), so that is the default.
// 'both' also records your own mic, so it is never remembered: it must be picked on purpose each time.
function loadAudioSource() {
    try {
        const saved = localStorage.getItem(AUDIO_SOURCE_KEY);
        if (saved === 'mic' || saved === 'system') return saved;
    } catch { /* storage unavailable */ }
    return navigator.mediaDevices?.getDisplayMedia ? 'system' : 'mic';
}

function loadAutoAnswer() {
    try {
        return localStorage.getItem(AUTO_ANSWER_KEY) !== 'off'; // on by default
    } catch {
        return true;
    }
}

// Stable per-tab id: lets the server hand a reconnecting browser back its own session (resume, context, options)
function getClientId() {
    try {
        let id = sessionStorage.getItem('helply_client_id');
        if (!id) {
            id = crypto.randomUUID ? crypto.randomUUID() : `c${Date.now()}${Math.random().toString(36).slice(2)}`;
            sessionStorage.setItem('helply_client_id', id);
        }
        return id;
    } catch {
        return undefined;
    }
}

function loadStoredResume() {
    try {
        const raw = localStorage.getItem(RESUME_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        return parsed?.text ? parsed : null;
    } catch {
        return null;
    }
}

export function useInterviewCopilot() {
    const [resume, setResume] = useState(loadStoredResume); // { name, text } | null
    const [resumeLoading, setResumeLoading] = useState(false);
    const [resumeError, setResumeError] = useState("");
    const resumeRef = useRef(resume);

    // 'mic' = your microphone, 'system' = computer/tab audio (interviewer on a call; your own voice is not captured),
    // 'both' = system audio as the interviewer + your mic as the candidate (heard for context, never answered)
    const [audioSource, setAudioSourceState] = useState(loadAudioSource);
    const [autoAnswer, setAutoAnswerState] = useState(loadAutoAnswer);
    const autoAnswerRef = useRef(autoAnswer);
    const [answerLength, setAnswerLengthState] = useState(loadLength); // 'short' | 'normal' | 'detailed'
    const [jobContext, setJobContextState] = useState(loadContext); // target role / JD / company
    const answerLengthRef = useRef(answerLength);
    const jobContextRef = useRef(jobContext);
    const [isRecording, setIsRecording] = useState(false);
    const [status, setStatus] = useState('idle'); // 'idle' | 'connecting' | 'live'
    const [notice, setNotice] = useState(""); // error/info banner text
    const [transcript, setTranscript] = useState([]);
    const [interimTranscript, setInterimTranscript] = useState("");
    const [isPaused, setIsPaused] = useState(false);

    const isPausedRef = useRef(false);

    const socketRef = useRef(null);
    const mediaRecorderRef = useRef(null);
    const mediaStreamRef = useRef(null);
    const micRecorderRef = useRef(null);
    const micStreamRef = useRef(null);
    const noSleepRef = useRef(null);
    const keepAliveIntervalRef = useRef(null);

    useEffect(() => {
        // Initialize NoSleep
        noSleepRef.current = new NoSleep();

        // Cleanup on unmount
        return () => {
            if (socketRef.current) {
                socketRef.current.disconnect();
            }
            if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
                mediaRecorderRef.current.stop();
            }
            if (micRecorderRef.current && micRecorderRef.current.state !== 'inactive') {
                micRecorderRef.current.stop();
            }
            if (noSleepRef.current && noSleepRef.current.isEnabled) {
                noSleepRef.current.disable();
            }
            if (keepAliveIntervalRef.current) {
                clearInterval(keepAliveIntervalRef.current);
            }
        };
    }, []);

    const applyResume = useCallback((next) => {
        resumeRef.current = next;
        setResume(next);
        try {
            if (next) localStorage.setItem(RESUME_STORAGE_KEY, JSON.stringify(next));
            else localStorage.removeItem(RESUME_STORAGE_KEY);
        } catch { /* storage unavailable — resume just won't persist */ }
        // Push to a live session straight away
        if (socketRef.current?.connected) {
            socketRef.current.emit('set_resume', { text: next?.text || "" });
        }
    }, []);

    const uploadResume = useCallback(async (file) => {
        setResumeError("");
        setResumeLoading(true);
        try {
            const body = new FormData();
            body.append('file', file);
            const res = await fetch(`${BACKEND_URL}/resume/parse`, { method: 'POST', body });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.detail || `Upload failed (${res.status})`);
            applyResume({ name: data.filename || file.name, text: data.text });
        } catch (err) {
            setResumeError(err.message || "Could not upload resume.");
        } finally {
            setResumeLoading(false);
        }
    }, [applyResume]);

    const removeResume = useCallback(() => {
        setResumeError("");
        applyResume(null);
    }, [applyResume]);

    const deleteTranscript = useCallback((index) => {
        const item = transcript[index];
        if (item && socketRef.current?.connected) {
            socketRef.current.emit('delete_text', { text: item.text });
        }
        if (item?.accumulating) setInterimTranscript("");
        setTranscript(prev => prev.filter((_, i) => i !== index));
    }, [transcript]);

    const stopKeepAlive = useCallback(() => {
        if (keepAliveIntervalRef.current) {
            clearInterval(keepAliveIntervalRef.current);
            keepAliveIntervalRef.current = null;
        }
    }, []);

    // Keeps the Deepgram connection alive while audio is paused (never stacks two intervals)
    const startKeepAlive = useCallback(() => {
        stopKeepAlive();
        keepAliveIntervalRef.current = setInterval(() => {
            if (socketRef.current?.connected) {
                socketRef.current.emit('audio_data', 'KeepAlive');
                socketRef.current.emit('mic_audio', 'KeepAlive');
            }
        }, 3000);
    }, [stopKeepAlive]);

    // Pause the recorder itself: dropping chunks from a running recorder punches holes in the
    // audio stream, and the transcription service can then stop understanding it.
    const setPaused = useCallback((paused) => {
        isPausedRef.current = paused;
        setIsPaused(paused);
        for (const recorder of [mediaRecorderRef.current, micRecorderRef.current]) {
            if (paused && recorder?.state === 'recording') {
                recorder.requestData(); // flush what was said before the pause
                recorder.pause();
            } else if (!paused && recorder?.state === 'paused') {
                recorder.resume();
            }
        }
        if (paused) {
            // No more audio is coming, so have the words heard so far made final
            setTimeout(() => {
                if (isPausedRef.current && socketRef.current?.connected) {
                    socketRef.current.emit('finalize');
                }
            }, 250);
            startKeepAlive();
        } else {
            stopKeepAlive();
        }
    }, [startKeepAlive, stopKeepAlive]);

    const togglePause = useCallback(() => setPaused(!isPausedRef.current), [setPaused]);

    const setAudioSource = useCallback((source) => {
        // Only 'mic' or 'system' exist in the UI; 'system' never touches your microphone
        if (source !== 'mic' && source !== 'system') return;
        setAudioSourceState(source);
        try { localStorage.setItem(AUDIO_SOURCE_KEY, source); } catch { /* ignore */ }
    }, []);

    const setAutoAnswer = useCallback((on) => {
        autoAnswerRef.current = on;
        setAutoAnswerState(on);
        try { localStorage.setItem(AUTO_ANSWER_KEY, on ? 'on' : 'off'); } catch { /* ignore */ }
        if (socketRef.current?.connected) {
            socketRef.current.emit('set_options', { auto: on });
        }
    }, []);

    const setAnswerLength = useCallback((length) => {
        answerLengthRef.current = length;
        setAnswerLengthState(length);
        try { localStorage.setItem(LENGTH_KEY, length); } catch { /* ignore */ }
        if (socketRef.current?.connected) {
            socketRef.current.emit('set_options', { length });
        }
    }, []);

    const [contextImageLoading, setContextImageLoading] = useState(false);
    const [contextImageError, setContextImageError] = useState("");

    // Shrinks big screenshots (faster upload, stays under the server limit) before they are read
    const compressImage = async (file) => {
        if (file.size < 600 * 1024) return file;
        try {
            const bitmap = await createImageBitmap(file);
            const scale = Math.min(1, 1800 / Math.max(bitmap.width, bitmap.height));
            const canvas = document.createElement('canvas');
            canvas.width = Math.round(bitmap.width * scale);
            canvas.height = Math.round(bitmap.height * scale);
            canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
            const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
            return blob || file;
        } catch {
            return file;
        }
    };

    const setJobContext = useCallback((text) => {
        jobContextRef.current = text;
        setJobContextState(text);
        try { localStorage.setItem(CONTEXT_KEY, text); } catch { /* ignore */ }
    }, []);

    // Reads a screenshot (job posting, notes, ...) and appends its text to the target role / context box
    const addContextImage = useCallback(async (file) => {
        setContextImageError("");
        setContextImageLoading(true);
        try {
            const image = await compressImage(file);
            const body = new FormData();
            body.append('file', image, image.type === 'image/jpeg' ? 'context.jpg' : file.name || 'context.png');
            const res = await fetch(`${BACKEND_URL}/context/image`, { method: 'POST', body });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.detail || `Upload failed (${res.status})`);
            const current = jobContextRef.current.trim();
            setJobContext((current ? `${current}\n\n` : '') + data.text);
        } catch (err) {
            setContextImageError(err.message || 'Could not read the image.');
        } finally {
            setContextImageLoading(false);
        }
    }, [setJobContext]);

    // Redo / Shorter / Simpler for the last answered question
    const regenerate = useCallback((mode) => {
        if (socketRef.current?.connected) {
            socketRef.current.emit('regenerate', { mode });
        }
    }, []);

    // System / tab audio (the interviewer on a call). Video is required by the API, so it is dropped right away.
    const getSystemStream = async () => {
        if (!navigator.mediaDevices?.getDisplayMedia) {
            throw new Error('System audio capture is not supported on this device. Use desktop Chrome/Edge, or switch to Microphone.');
        }
        const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
        const audioTracks = display.getAudioTracks();
        display.getVideoTracks().forEach(track => track.stop());
        if (audioTracks.length === 0) {
            throw new Error('No audio was shared. In the share window pick "Entire screen" and tick "Share system audio" (or pick the call tab and tick "Share tab audio").');
        }
        // If the user clicks the browser's "Stop sharing" bar, end the session cleanly
        audioTracks[0].addEventListener('ended', () => stopRecording());
        return new MediaStream(audioTracks);
    };

    const getMicStream = () => navigator.mediaDevices.getUserMedia({
        audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
        },
    });

    const startRecording = async () => {
        try {
            // Enable NoSleep (must be triggered by user action)
            if (noSleepRef.current && !noSleepRef.current.isEnabled) {
                noSleepRef.current.enable();
            }

            // 1. Get microphone access FIRST (before socket, so user sees the permission prompt immediately)
            // Main stream = the interviewer: system audio, or the mic in single-source mic mode.
            const stream = audioSource === 'mic' ? await getMicStream() : await getSystemStream();
            mediaStreamRef.current = stream;
            // 'both': additionally capture the candidate's own mic (context only, never answered)
            if (audioSource === 'both') {
                micStreamRef.current = await getMicStream();
            }
            setNotice("");
            // Show the controls (incl. Stop) right away so the mic can always be released,
            // even if the server is slow to respond (e.g. Render cold start).
            setIsRecording(true);
            setStatus('connecting');

            // 2. Initialize MediaRecorder but DON'T start yet
            const createRecorder = () => {
                const recorder = new MediaRecorder(stream);
                recorder.ondataavailable = (event) => {
                    if (event.data.size > 0 && socketRef.current?.connected) {
                        socketRef.current.emit('audio_data', event.data);
                    }
                };
                mediaRecorderRef.current = recorder;
            };
            createRecorder();

            if (micStreamRef.current) {
                const micRecorder = new MediaRecorder(micStreamRef.current);
                micRecorderRef.current = micRecorder;
                micRecorder.ondataavailable = (event) => {
                    if (event.data.size > 0 && socketRef.current?.connected) {
                        socketRef.current.emit('mic_audio', event.data);
                    }
                };
            }

            // 3. Create Socket.io connection
            const backendUrl = BACKEND_URL;
            console.log('[Socket] Connecting to backend:', backendUrl);
            socketRef.current = io(backendUrl, {
                transports: ['websocket', 'polling'],
                auth: { clientId: getClientId() },
                reconnectionDelayMax: 3000,
            });

            // 4. Start MediaRecorder ONLY after socket is confirmed connected
            socketRef.current.on('connect', () => {
                console.log('Socket connected! Starting audio capture.');
                setStatus('live');
                setNotice("");
                if (resumeRef.current?.text) {
                    socketRef.current.emit('set_resume', { text: resumeRef.current.text });
                }
                socketRef.current.emit('set_options', {
                    auto: autoAnswerRef.current,
                    candidate: audioSource === 'both',
                    length: answerLengthRef.current,
                    context: jobContextRef.current,
                });
                if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'inactive') {
                    mediaRecorderRef.current.start(200);
                }
                if (micRecorderRef.current && micRecorderRef.current.state === 'inactive') {
                    micRecorderRef.current.start(200);
                }
            });

            // The server opened a new transcription connection, which needs the audio from its start
            // (the header is only in a recorder's first chunk), so start a fresh recorder.
            socketRef.current.on('restart_audio', () => {
                const old = mediaRecorderRef.current;
                if (!old || old.state === 'inactive') return;
                old.ondataavailable = null;
                old.stop();
                createRecorder();
                mediaRecorderRef.current.start(200);
                if (isPausedRef.current) mediaRecorderRef.current.pause();
            });

            // Log connection errors — do NOT stopRecording here (that breaks local too)
            socketRef.current.on('connect_error', (err) => {
                console.error('[Socket] Connection error:', err.message, '| Backend URL:', backendUrl);
                setNotice(`Can't reach the server at ${backendUrl}. Retrying… (a free server can take up to a minute to wake up)`);
            });

            // Handle backend error events (e.g. Deepgram failure)
            socketRef.current.on('error', (data) => {
                console.error('[Backend Error]', data.message);
                setNotice(data.message);
            });

            socketRef.current.on('interviewer_transcription', (data) => {
                if (data.text) {
                    // Update the open question, or start a new one
                    const entry = { role: 'interviewer', text: data.text, accumulating: true };
                    setTranscript(prev => updateLast(prev, isOpenQuestion, () => entry) || [...prev, entry]);
                    setInterimTranscript(""); // Clear interim when final
                }
            });

            // The candidate's own speech (heard for context, never answered)
            socketRef.current.on('candidate_transcription', (data) => {
                if (data.text) {
                    setTranscript(prev => {
                        const last = prev[prev.length - 1];
                        if (last && last.role === 'you') {
                            return [...prev.slice(0, -1), { role: 'you', text: `${last.text} ${data.text}` }];
                        }
                        return [...prev, { role: 'you', text: data.text }];
                    });
                }
            });

            socketRef.current.on('interviewer_interim', (data) => {
                if (data.text) {
                    setInterimTranscript(data.text);
                }
            });

            socketRef.current.on('ai_answer_chunk', (data) => {
                if (data.text) {
                    // Append to the answer being written, even if the interviewer has spoken since
                    setTranscript(prev =>
                        updateLast(prev, isStreaming, (item) => ({ ...item, text: item.text + data.text }))
                        || [...prev, { role: 'ai', text: data.text, streaming: true }]);
                }
            });

            // Specifics in the answer that the resume doesn't back up
            socketRef.current.on('ai_answer_flags', (data) => {
                if (data.items?.length) {
                    setTranscript(prev =>
                        updateLast(prev, (item) => item.role === 'ai', (item) => ({ ...item, flags: data.items })) || prev);
                }
            });

            // Non-streamed message from backend (e.g. "no question detected yet")
            socketRef.current.on('ai_answer', (data) => {
                if (data.text) {
                    setTranscript(prev => [...prev, { role: 'ai', text: data.text }]);
                }
            });

            socketRef.current.on('ai_answer_done', () => {
                setTranscript(prev =>
                    updateLast(prev, isStreaming, (item) => ({ role: 'ai', text: item.text })) || prev);
            });

            // The server is answering this question now, so later speech starts a new bubble
            socketRef.current.on('question_taken', () => {
                setTranscript(prev =>
                    updateLast(prev, isOpenQuestion, (item) => ({ role: 'interviewer', text: item.text })) || prev);
            });

            // Keep the mic running and let socket.io reconnect; 'connect' re-sends resume/options on success.
            socketRef.current.on('disconnect', (reason) => {
                console.warn('Socket disconnected from server:', reason);
                setStatus('connecting');
                setNotice(`Connection lost (${reason}). Reconnecting…`);
                if (reason === 'io server disconnect') {
                    socketRef.current?.connect(); // the server closed it, so socket.io won't retry by itself
                }
            });

        } catch (err) {
            console.error('Error starting recording:', err);
            setNotice(`Audio error: ${err.message || err.name || 'Unknown error'}. Check browser permissions and make sure the site is on HTTPS.`);
        }
    };

    const stopRecording = () => {
        if (mediaRecorderRef.current && mediaRecorderRef.current.state !== 'inactive') {
            mediaRecorderRef.current.stop();
        }

        // Stop all mic tracks via the stored stream reference
        if (mediaStreamRef.current) {
            mediaStreamRef.current.getTracks().forEach(track => track.stop());
            mediaStreamRef.current = null;
        }
        mediaRecorderRef.current = null;

        if (micRecorderRef.current && micRecorderRef.current.state !== 'inactive') {
            micRecorderRef.current.stop();
        }
        micRecorderRef.current = null;
        if (micStreamRef.current) {
            micStreamRef.current.getTracks().forEach(track => track.stop());
            micStreamRef.current = null;
        }

        if (socketRef.current) {
            socketRef.current.off('connect');
            socketRef.current.off('candidate_transcription');
            socketRef.current.off('interviewer_transcription');
            socketRef.current.off('interviewer_interim');
            socketRef.current.off('ai_answer_chunk');
            socketRef.current.off('ai_answer');
            socketRef.current.off('ai_answer_flags');
            socketRef.current.off('ai_answer_done');
            socketRef.current.off('question_taken');
            socketRef.current.off('connect_error');
            socketRef.current.off('restart_audio');
            socketRef.current.off('error');
            socketRef.current.off('disconnect');
            socketRef.current.emit('end_session'); // lets the server free its Deepgram sockets right away
            socketRef.current.disconnect();
            socketRef.current = null;
        }

        if (noSleepRef.current && noSleepRef.current.isEnabled) {
            noSleepRef.current.disable();
        }

        stopKeepAlive();

        setInterimTranscript("");
        setIsRecording(false);
        setStatus('idle');
        setIsPaused(false);
        isPausedRef.current = false;
    };

    const requestAnswer = () => {
        if (socketRef.current?.connected) {
            socketRef.current.emit('get_answer');

            // Auto-pause the mic so the user can speak the answer undisturbed.
            // Not needed for system audio, which never picks up the user's own voice.
            if (audioSource === 'mic' && !isPausedRef.current) {
                setPaused(true);
                setInterimTranscript(""); // Hide the LISTENING... bubble immediately
            }
        }
    };

    const clearTranscript = useCallback(() => {
        setTranscript([]);
        setInterimTranscript("");
        // Auto-resume if paused
        if (isPausedRef.current) setPaused(false);
        // Also clear the backend buffer so old text doesn't mix in
        if (socketRef.current?.connected) {
            socketRef.current.emit('clear_buffer');
        }
    }, [setPaused]);

    return {
        resume,
        resumeLoading,
        resumeError,
        uploadResume,
        removeResume,
        audioSource,
        setAudioSource,
        autoAnswer,
        setAutoAnswer,
        answerLength,
        setAnswerLength,
        jobContext,
        setJobContext,
        addContextImage,
        contextImageLoading,
        contextImageError,
        regenerate,
        isRecording,
        status,
        notice,
        dismissNotice: () => setNotice(""),
        isPaused,
        transcript,
        interimTranscript,
        hasTranscript: transcript.length > 0 || interimTranscript.length > 0,
        startRecording,
        stopRecording,
        togglePause,
        requestAnswer,
        deleteTranscript,
        clearTranscript,
    };
}
