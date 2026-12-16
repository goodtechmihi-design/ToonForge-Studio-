"""Originality gate, layer 2: an image-level lookalike check on generated art.

Layer 1 (the API's prompt screen) only sees text, and an image model can drift
toward a famous show's look even from an innocent prompt. Every generated
option and every rig's front view goes through this check before a creator
can use it.

The OpenAI judge sends the image to a vision model and asks for a structured
verdict. Thresholds:
  score >= BLOCK_AT   -> block (the image is never shown or used)
  score >= REVIEW_AT  -> review (shown, flagged for the moderation queue)
  otherwise           -> pass
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import re
from dataclasses import dataclass
from typing import Any, Protocol

from .imagegen import ProviderNotConfigured
from .imagegen.openai_provider import ProviderError, Transport, _http_post

BLOCK_AT = 0.7
REVIEW_AT = 0.4


@dataclass(frozen=True)
class Verdict:
    verdict: str  # pass | review | block
    score: float
    reason: str
    resembles: str | None  # internal only, never shown to creators
    checker: str


class LookalikeJudge(Protocol):
    name: str

    def check(self, png: bytes, safety_id: str | None = None, kind: str = "character") -> Verdict: ...


def classify(score: float) -> str:
    return "block" if score >= BLOCK_AT else "review" if score >= REVIEW_AT else "pass"


JUDGE_PROMPT = """You review cartoon character art for an animation app that only allows original characters.
Decide whether this image closely resembles any existing copyrighted or trademarked character, or the distinctive
house art style of an existing TV show, film, comic, game or mascot (for example its eye design, face construction,
proportions, line work and colouring conventions taken together). Generic cartoon features alone (outlines, flat
colour, a big head) are not a resemblance.

Reply with JSON only, no other text:
{"score": <0.0 to 1.0, how strongly it resembles a specific existing property or its house style>,
 "resembles": <name of the closest existing character or show, or null>,
 "reason": <one short sentence>}"""


BACKGROUND_JUDGE_PROMPT = """You review cartoon background art for an animation app that only allows original settings.
Decide whether this image closely recreates a specific, recognisable set or location from an existing TV show, film,
comic or game (for example a famous cartoon family's living room, couch and wall layout, or a show's signature
building), or copies that property's distinctive house art style. Generic rooms, streets or parks drawn in a flat
cartoon style are not a resemblance.

Reply with JSON only, no other text:
{"score": <0.0 to 1.0, how strongly it resembles a specific existing set or its house style>,
 "resembles": <name of the closest existing show or location, or null>,
 "reason": <one short sentence>}"""


class OpenAIVisionJudge:
    name = "openai_vision_v1"

    def __init__(self, transport: Transport | None = None) -> None:
        self.api_key = os.environ.get("OPENAI_API_KEY", "")
        if not self.api_key:
            raise ProviderNotConfigured("OPENAI_API_KEY is not set")
        self.model = os.environ.get("OPENAI_VISION_MODEL", "gpt-6.3-astra")
        self.base_url = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
        self.transport = transport or _http_post

    def check(self, png: bytes, safety_id: str | None = None, kind: str = "character") -> Verdict:
        prompt = BACKGROUND_JUDGE_PROMPT if kind == "background" else JUDGE_PROMPT
        body: dict[str, Any] = {
            "model": self.model,
            "input": [
                {
                    "role": "user",
                    "content": [
                        {"type": "input_text", "text": prompt},
                        {"type": "input_image", "image_url": "data:image/png;base64," + base64.b64encode(png).decode(), "detail": "low"},
                    ],
                }
            ],
        }
        if safety_id:
            body["safety_identifier"] = hashlib.sha256(safety_id.encode()).hexdigest()[:32]
        status, payload = self.transport(
            self.base_url + "/responses", body, {"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"}
        )
        if status >= 400:
            msg = (payload.get("error") or {}).get("message") or f"HTTP {status}"
            raise ProviderError(f"OpenAI lookalike check {status}: {msg}", retryable=status == 429 or status >= 500)
        text = _output_text(payload)
        match = re.search(r"\{.*\}", text, re.S)
        if not match:
            raise ProviderError("lookalike check returned no JSON", retryable=True)
        data = json.loads(match.group(0))
        score = max(0.0, min(1.0, float(data.get("score", 1.0))))
        return Verdict(classify(score), score, str(data.get("reason") or ""), data.get("resembles"), self.name)


def _output_text(payload: dict[str, Any]) -> str:
    if isinstance(payload.get("output_text"), str):
        return payload["output_text"]
    parts = []
    for item in payload.get("output", []):
        for c in item.get("content", []) or []:
            if isinstance(c.get("text"), str):
                parts.append(c["text"])
    return "\n".join(parts)


class FakeJudge:
    """Passes everything. Dev and tests only; refused in production."""

    name = "fake"

    def __init__(self, score: float = 0.0) -> None:
        self.score = score
        self.calls = 0

    def check(self, png: bytes, safety_id: str | None = None, kind: str = "character") -> Verdict:
        self.calls += 1
        return Verdict(classify(self.score), self.score, "fake judge", None, self.name)


def judge_from_env() -> LookalikeJudge:
    name = os.environ.get("LOOKALIKE_JUDGE") or ("openai" if os.environ.get("IMAGE_PROVIDER") == "openai" else "fake")
    if name == "fake":
        if os.environ.get("TOONFORGE_ENV") == "production":
            raise ProviderNotConfigured("LOOKALIKE_JUDGE=fake is not allowed in production")
        return FakeJudge()
    if name == "openai":
        return OpenAIVisionJudge()
    raise ProviderNotConfigured(f"lookalike judge {name!r} is not implemented")


def record(conn, workspace_id: str, subject_type: str, subject_id: str | None, v: Verdict) -> None:
    conn.execute(
        """INSERT INTO moderation_checks (workspace_id, subject_type, subject_id, check_type, verdict, score, details)
           VALUES (%s, %s, %s, 'output_similarity', %s, %s, %s)""",
        (workspace_id, subject_type, subject_id, v.verdict, v.score,
         json.dumps({"checker": v.checker, "resembles": v.resembles, "reason": v.reason})),
    )
