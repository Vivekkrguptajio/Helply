import asyncio
import base64
import re

from app.config import MAX_CONTEXT_CHARS, VISION_MODEL
from app.services import llm

PROMPT = (
    "This image is background for a job interview: usually a job posting, job description, company page or interview notes. "
    "Transcribe it into clean plain text, keeping everything relevant: company, role title, required skills, responsibilities, "
    "requirements, location, pay and any other details. Skip ads, banners and navigation. "
    "Output plain text only: no markdown, no code fences, no commentary."
)


class VisionError(RuntimeError):
    """Raised when text can't be read from an uploaded image."""


def clean_extracted(text: str) -> str:
    text = re.sub(r"```[^\n]*\n?", "", text)  # models sometimes wrap the answer in a fence despite the instruction
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()[:MAX_CONTEXT_CHARS]


async def extract_context_from_image(data: bytes, mime: str) -> str:
    """Reads a job posting / notes screenshot with a vision model and returns plain text."""
    if llm.groq_client is None:
        raise VisionError("GROQ_API_KEY is not configured on the server.")

    b64 = base64.b64encode(data).decode()
    try:
        response = await asyncio.wait_for(
            llm.groq_client.chat.completions.create(
                model=VISION_MODEL,
                temperature=0.1,
                max_completion_tokens=2000,
                messages=[{
                    "role": "user",
                    "content": [
                        {"type": "text", "text": PROMPT},
                        {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{b64}"}},
                    ],
                }],
            ),
            timeout=60,
        )
    except asyncio.TimeoutError as e:
        raise VisionError("Reading the image took too long. Try a smaller image.") from e
    except Exception as e:
        raise VisionError(f"Couldn't read the image: {e}") from e

    text = clean_extracted(response.choices[0].message.content or "")
    if not text:
        raise VisionError("No readable text found in the image.")
    return text
