"""Speech-to-text with word timestamps, behind one interface.

TRANSCRIBER=openai uses OpenAI's /v1/audio/transcriptions with whisper-1,
response_format=verbose_json and timestamp_granularities[]=word (the model
documented to return word timings). TRANSCRIBER=none skips it: lip-sync then
falls back to loudness only.
"""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
import uuid
from typing import Callable, Protocol

from .imagegen import ProviderNotConfigured
from .imagegen.openai_provider import ProviderError
from .phonemes import Word


class Transcriber(Protocol):
    name: str

    def transcribe(self, wav: bytes, prompt_text: str | None = None) -> tuple[str, list[Word]]: ...


Post = Callable[[str, bytes, dict[str, str]], tuple[int, dict]]


def _post(url: str, body: bytes, headers: dict[str, str]) -> tuple[int, dict]:
    req = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=120) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as err:
        try:
            return err.code, json.loads(err.read())
        except Exception:  # noqa: BLE001
            return err.code, {"error": {"message": err.reason}}


def multipart(fields: list[tuple[str, str]], file_field: str, filename: str, data: bytes, mime: str) -> tuple[bytes, str]:
    boundary = uuid.uuid4().hex
    parts = []
    for name, value in fields:
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
    parts.append(
        f'--{boundary}\r\nContent-Disposition: form-data; name="{file_field}"; filename="{filename}"\r\nContent-Type: {mime}\r\n\r\n'.encode()
        + data
        + b"\r\n"
    )
    parts.append(f"--{boundary}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


class OpenAITranscriber:
    name = "openai_whisper"

    def __init__(self, post: Post | None = None) -> None:
        self.api_key = os.environ.get("OPENAI_API_KEY", "")
        if not self.api_key:
            raise ProviderNotConfigured("OPENAI_API_KEY is not set")
        self.model = os.environ.get("OPENAI_TRANSCRIBE_MODEL", "whisper-1")
        self.base_url = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
        self.post = post or _post

    def transcribe(self, wav: bytes, prompt_text: str | None = None) -> tuple[str, list[Word]]:
        fields = [("model", self.model), ("response_format", "verbose_json"), ("timestamp_granularities[]", "word")]
        if prompt_text:
            # The script line helps spelling of names and made-up words.
            fields.append(("prompt", prompt_text[:800]))
        body, ctype = multipart(fields, "file", "line.wav", wav, "audio/wav")
        status, payload = self.post(
            self.base_url + "/audio/transcriptions", body, {"Authorization": f"Bearer {self.api_key}", "Content-Type": ctype}
        )
        if status >= 400:
            msg = (payload.get("error") or {}).get("message") or f"HTTP {status}"
            raise ProviderError(f"OpenAI transcription {status}: {msg}", retryable=status == 429 or status >= 500)
        words = [
            Word(str(w["word"]), int(round(float(w["start"]) * 1000)), int(round(float(w["end"]) * 1000)))
            for w in payload.get("words", [])
        ]
        return str(payload.get("text", "")).strip(), words


class ScriptTimingTranscriber:
    """No speech recognition: spreads the script line's words across the voiced span.

    Used in dev and tests, and as a fallback when the line text is known.
    """

    name = "script_timing"

    def __init__(self, voiced: tuple[int, int] | None = None) -> None:
        self.voiced = voiced

    def transcribe(self, wav: bytes, prompt_text: str | None = None) -> tuple[str, list[Word]]:
        text = (prompt_text or "").strip()
        tokens = text.split()
        span = self.voiced or voiced_span(wav)
        if not tokens or not span:
            return text, []
        start, end = span
        total = sum(max(len(t), 2) for t in tokens)
        words, t = [], float(start)
        for tok in tokens:
            length = (end - start) * max(len(tok), 2) / total
            words.append(Word(tok, int(t), int(t + length)))
            t += length
        return text, words


def voiced_span(wav: bytes, threshold: float = 0.12) -> tuple[int, int] | None:
    """First and last moment the recording is louder than `threshold`, in ms."""
    from .audio import analyse, decode

    p = analyse(decode(wav))
    idx = [i for i, r in enumerate(p.rms) if r > threshold]
    if not idx:
        return None
    return idx[0] * p.frame_ms, (idx[-1] + 1) * p.frame_ms


def transcriber_from_env() -> Transcriber | None:
    name = os.environ.get("TRANSCRIBER") or ("openai" if os.environ.get("IMAGE_PROVIDER") == "openai" else "script")
    if name == "openai":
        return OpenAITranscriber()
    if name == "none":
        return None
    return ScriptTimingTranscriber()
