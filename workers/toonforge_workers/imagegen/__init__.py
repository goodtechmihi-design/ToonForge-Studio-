"""Image generation behind one interface, so the provider can be swapped.

Pick a provider with IMAGE_PROVIDER. Providers: `openai` (production) and `fake`, which returns plainly labelled test images and must never run in
production (the worker refuses it when TOONFORGE_ENV=production).
"""
from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Protocol


@dataclass(frozen=True)
class ImageRequest:
    prompt: str
    n: int = 4
    width: int = 1024
    height: int = 1024
    reference_png: bytes | None = None  # sketch (draw mode) or the option being refined
    seed: int | None = None
    safety_id: str | None = None  # workspace id; hashed before it leaves the worker


class ImageProvider(Protocol):
    name: str

    def generate(self, req: ImageRequest) -> list[bytes]:
        """Returns `req.n` PNG images."""
        ...


class ProviderNotConfigured(Exception):
    pass


def provider_from_env() -> ImageProvider:
    name = os.environ.get("IMAGE_PROVIDER", "fake")
    if name == "fake":
        if os.environ.get("TOONFORGE_ENV") == "production":
            raise ProviderNotConfigured("IMAGE_PROVIDER=fake is not allowed in production")
        from .fake import FakeProvider

        return FakeProvider()
    if name == "sketch":
        if os.environ.get("TOONFORGE_ENV") == "production":
            raise ProviderNotConfigured("IMAGE_PROVIDER=sketch is not allowed in production")
        from .sketch import SketchProvider

        return SketchProvider()
    if name == "openai":
        from .openai_provider import OpenAIProvider

        return OpenAIProvider()
    raise ProviderNotConfigured(f"image provider {name!r} is not implemented yet")
