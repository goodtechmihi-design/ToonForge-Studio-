"""OpenAI Images API provider (https://developers.openai.com/api/reference/resources/images).

- New designs: POST /v1/images/generations
- Refinements and draw mode: POST /v1/images/edits with the reference image
  passed as a base64 data URL in `images`.
GPT Image models always return base64 (`data[].b64_json`).

Environment:
  OPENAI_API_KEY        required
  OPENAI_IMAGE_MODEL    default gpt-image-2
  OPENAI_IMAGE_QUALITY  default medium (low | medium | high | auto)
  OPENAI_BASE_URL       default https://api.openai.com/v1
"""
from __future__ import annotations

import base64
import hashlib
import json
import os
import urllib.error
import urllib.request
from typing import Any, Callable

from . import ImageRequest, ProviderNotConfigured


class ProviderError(Exception):
    """A provider call failed. `retryable` says whether the worker should retry."""

    def __init__(self, message: str, retryable: bool) -> None:
        super().__init__(message)
        self.retryable = retryable


class ContentRefused(Exception):
    """The provider's own safety system refused the prompt. Not retried."""


Transport = Callable[[str, dict[str, Any], dict[str, str]], tuple[int, dict[str, Any]]]


def _http_post(url: str, body: dict[str, Any], headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=180) as res:
            return res.status, json.loads(res.read())
    except urllib.error.HTTPError as err:
        try:
            payload = json.loads(err.read())
        except Exception:  # noqa: BLE001
            payload = {"error": {"message": err.reason}}
        return err.code, payload


class OpenAIProvider:
    name = "openai"

    def __init__(self, transport: Transport | None = None) -> None:
        self.api_key = os.environ.get("OPENAI_API_KEY", "")
        if not self.api_key:
            raise ProviderNotConfigured("OPENAI_API_KEY is not set")
        self.model = os.environ.get("OPENAI_IMAGE_MODEL", "gpt-image-2")
        self.quality = os.environ.get("OPENAI_IMAGE_QUALITY", "medium")
        self.base_url = os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/")
        self.transport = transport or _http_post

    def generate(self, req: ImageRequest) -> list[bytes]:
        body: dict[str, Any] = {
            "model": self.model,
            "prompt": req.prompt,
            "n": req.n,
            "size": f"{req.width}x{req.height}",
            "quality": self.quality,
            "background": "opaque",
            "output_format": "png",
        }
        if req.safety_id:
            # A stable, non-identifying id per workspace helps the provider's abuse monitoring.
            body["safety_identifier"] = hashlib.sha256(req.safety_id.encode()).hexdigest()[:32]
        if req.reference_png is not None:
            data_url = "data:image/png;base64," + base64.b64encode(req.reference_png).decode()
            body["images"] = [{"image_url": data_url}]
            path = "/images/edits"
        else:
            path = "/images/generations"
        status, payload = self.transport(
            self.base_url + path,
            body,
            {"Authorization": f"Bearer {self.api_key}", "Content-Type": "application/json"},
        )
        if status >= 400:
            err = payload.get("error") or {}
            message = str(err.get("message") or f"HTTP {status}")
            code = str(err.get("code") or "")
            if code in ("moderation_blocked", "content_policy_violation") or "safety" in message.lower():
                raise ContentRefused(message)
            raise ProviderError(f"OpenAI images {status}: {message}", retryable=status == 429 or status >= 500)
        images = [base64.b64decode(item["b64_json"]) for item in payload.get("data", []) if item.get("b64_json")]
        if len(images) != req.n:
            raise ProviderError(f"OpenAI returned {len(images)} images, expected {req.n}", retryable=True)
        return images
