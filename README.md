# Helply: Interview Copilot

A real-time interview assistant. It transcribes the interviewer's speech (English, Hindi or Hinglish) and suggests answers, using your resume and the job description as context.

## Features

- Live transcription with Deepgram
- AI answers with Groq, in short, normal or detailed length
- Resume upload (PDF, DOCX, TXT, MD)
- Job context, including screenshots of job postings (PNG, JPG, WEBP)
- Auto-answer when the interviewer finishes a question
- Two audio sources:
  - **My Microphone**: use Pause while you speak
  - **System Audio**: captures only the call audio, not your mic (desktop Chrome or Edge; choose "Entire screen" and tick "Share system audio")
- Transcript download

## Tech stack

- **Frontend:** React, Vite, Tailwind CSS, Socket.IO client
- **Backend:** FastAPI, python-socketio, Uvicorn

## Requirements

- Python 3 (tested with 3.13)
- Node.js 20.19+ or 22.12+
- A [Deepgram](https://deepgram.com) API key and a [Groq](https://groq.com) API key

## Setup

Create `backend/.env`:

```env
DEEPGRAM_API_KEY=your_deepgram_key
GROQ_API_KEY=your_groq_key
```

Create `frontend/.env`:

```env
VITE_BACKEND_URL=http://127.0.0.1:8000
```

Install dependencies:

```bash
cd backend
pip install -r requirements.txt

cd ../frontend
npm install
```

## Run

Use two terminals, both starting from the project folder.

**Backend**

```bash
cd backend
python -m uvicorn main:sio_app --host 127.0.0.1 --port 8000 --ws-per-message-deflate false
```

**Frontend**

```bash
cd frontend
npm run dev
```

Open http://localhost:5173.

## Keyboard shortcuts (during a session)

| Key | Action |
| --- | --- |
| Space | Get answer |
| P | Pause or resume |
| R | Regenerate answer |
| S | Shorter answer |

## Tests

```bash
cd backend
pip install pytest
python -m pytest
```

## Optional backend settings

| Variable | Default |
| --- | --- |
| `GROQ_MODEL` | `openai/gpt-oss-120b` |
| `VISION_MODEL` | `qwen/qwen3.8-27b` |
| `DEEPGRAM_MODEL` | `nova-3` |
| `DEEPGRAM_LANGUAGE` | `multi` |
| `LOG_TRANSCRIPTS` | `0` (set `1` to write transcripts to the logs) |

## Deployment

[render.yaml](render.yaml) defines both services for Render: the backend as a Python web service and the frontend as a static site. Set `DEEPGRAM_API_KEY`, `GROQ_API_KEY` and `VITE_BACKEND_URL` in the Render dashboard.
