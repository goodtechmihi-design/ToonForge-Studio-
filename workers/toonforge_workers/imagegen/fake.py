"""Deterministic placeholder images for development and tests.

Each image is a flat colour card derived from the prompt and option index,
so tests can tell options apart. They are clearly not real characters.
"""
from __future__ import annotations

import hashlib
import struct
import zlib

from . import ImageRequest


def _png(width: int, height: int, rgb: tuple[int, int, int]) -> bytes:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    row = b"\x00" + bytes(rgb) * width
    raw = zlib.compress(row * height, 9)
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", raw) + chunk(b"IEND", b"")


class FakeProvider:
    name = "fake"

    def generate(self, req: ImageRequest) -> list[bytes]:
        images = []
        for i in range(req.n):
            digest = hashlib.sha256(f"{req.prompt}|{i}|{req.seed}".encode()).digest()
            images.append(_png(64, 64, (digest[0], digest[1], digest[2])))
        return images
