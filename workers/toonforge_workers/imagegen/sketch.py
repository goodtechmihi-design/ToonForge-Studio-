"""IMAGE_PROVIDER=sketch: simple drawn placeholders for local development and demos.

Draws stick-simple cartoon figures, expression heads, mouth charts and rooms
with Pillow, laid out the way the real sheets are, so the whole pipeline
(auto-rig cutting, lip-sync, staging, preview) can run without an API key.
Never used in production.
"""
from __future__ import annotations

import hashlib
import io

from PIL import Image, ImageDraw

from . import ImageRequest

BG = (236, 236, 236)
INK = (74, 48, 34)
PALETTE = [(31, 138, 138), (224, 112, 79), (217, 165, 33), (122, 75, 140), (240, 225, 200)]
SKIN = [(246, 211, 180), (222, 170, 130), (176, 122, 86), (120, 80, 56)]


def _rng(prompt: str, i: int) -> bytes:
    return hashlib.sha256(f"{prompt}|{i}".encode()).digest()


def _png(img: Image.Image) -> bytes:
    out = io.BytesIO()
    img.save(out, format="PNG")
    return out.getvalue()


def _face(d: ImageDraw.ImageDraw, cx: float, cy: float, r: float, skin, mood: str = "neutral", mouth: str | None = "smile", eyes_dir: float = 0) -> None:
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=skin, outline=INK, width=max(2, int(r / 12)))
    ex = r * 0.38
    for sx in (-1, 1):
        x = cx + sx * ex + eyes_dir * r * 0.15
        d.ellipse([x - r * 0.16, cy - r * 0.32, x + r * 0.16, cy + r * 0.02], fill=(255, 255, 255), outline=INK, width=2)
        d.ellipse([x - r * 0.07 + eyes_dir * r * 0.06, cy - r * 0.2, x + r * 0.07 + eyes_dir * r * 0.06, cy - r * 0.06], fill=(31, 138, 138))
        brow = {"angry": (0.12, -0.12), "sad": (-0.1, 0.1), "shocked": (0, 0), "scared": (-0.08, 0.08), "smug": (0.05, -0.02), "confused": (sx * 0.1, -sx * 0.1)}.get(mood, (0, 0))
        y0 = cy - r * 0.48
        d.line([x - r * 0.2, y0 + brow[0] * r * sx, x + r * 0.2, y0 + brow[1] * r * sx], fill=INK, width=3)
    if mouth:
        _mouth(d, cx, cy + r * 0.45, r * 0.42, mouth)


def _mouth(d: ImageDraw.ImageDraw, cx: float, cy: float, w: float, shape: str) -> None:
    h = {"rest": 0.08, "AI": 0.7, "E": 0.3, "O": 0.7, "U": 0.35, "MBP": 0.05, "FV": 0.2, "L": 0.45, "WQ": 0.4, "CDGKNRSThYZ": 0.25,
         "etc": 0.3, "smile": 0.25, "laughing": 0.7, "shocked": 0.8, "sad": 0.2, "angry": 0.35, "crying": 0.5, "scared": 0.4, "smug": 0.15,
         "happy": 0.35, "confused": 0.15}.get(shape, 0.2)
    ww = w * (0.55 if shape in ("O", "U", "WQ", "shocked") else 1.0)
    if h < 0.1:
        d.line([cx - ww, cy, cx + ww, cy], fill=INK, width=4)
        return
    box = [cx - ww, cy - w * h / 2, cx + ww, cy + w * h / 2]
    if shape in ("sad", "crying"):
        d.arc([cx - ww, cy, cx + ww, cy + w * 0.8], 200, 340, fill=INK, width=4)
    elif shape in ("smile", "happy", "smug"):
        d.chord(box, 0, 180, fill=(120, 30, 40), outline=INK, width=3)
    else:
        d.ellipse(box, fill=(120, 30, 40), outline=INK, width=3)
        if shape in ("FV", "E", "etc", "CDGKNRSThYZ"):
            d.rectangle([cx - ww * 0.6, cy - w * h / 2, cx + ww * 0.6, cy - w * h / 2 + w * 0.08], fill=(255, 255, 255))


def _figure(d: ImageDraw.ImageDraw, cx: float, top: float, height: float, seed: bytes, view: str = "front") -> None:
    skin, shirt, pants = SKIN[seed[0] % 4], PALETTE[seed[1] % 4], PALETTE[(seed[1] + 2) % 4]
    child = height < 500
    head_r = height * (0.15 if child else 0.11)
    hy = top + head_r
    body_top, body_h = hy + head_r * 0.9, height * (0.38 if not child else 0.36)
    bw = head_r * 1.4
    if view == "profile":
        bw *= 0.6
    legs_top = body_top + body_h
    # legs and feet
    for sx in ((-0.25, 0.25) if view != "profile" else (0,)):
        d.rectangle([cx + sx * bw * 2 - bw * 0.25, legs_top, cx + sx * bw * 2 + bw * 0.25, top + height - head_r * 0.3], fill=pants, outline=INK, width=3)
        d.ellipse([cx + sx * bw * 2 - bw * 0.35, top + height - head_r * 0.45, cx + sx * bw * 2 + bw * 0.45, top + height], fill=INK)
    # body and arms
    d.rounded_rectangle([cx - bw, body_top, cx + bw, legs_top + 6], radius=int(bw / 2), fill=shirt, outline=INK, width=3)
    if view != "profile":
        for sx in (-1, 1):
            ax = cx + sx * bw * 1.05
            d.rounded_rectangle([ax - bw * 0.22, body_top + 8, ax + bw * 0.22, legs_top - 10], radius=8, fill=shirt, outline=INK, width=3)
            d.ellipse([ax - bw * 0.22, legs_top - 18, ax + bw * 0.22, legs_top + 12], fill=skin, outline=INK, width=2)
    if view == "back":
        d.ellipse([cx - head_r, hy - head_r, cx + head_r, hy + head_r], fill=(70, 45, 30), outline=INK, width=3)
    else:
        _face(d, cx, hy, head_r, skin, mouth="smile" if view == "front" else "rest", eyes_dir={"front": 0, "three_quarter": 0.7, "profile": 1.4}[view])
        d.chord([cx - head_r, hy - head_r * 1.05, cx + head_r, hy + head_r * 0.2], 180, 360, fill=(70, 45, 30), outline=INK, width=3)


def _room(w: int, h: int, prompt: str) -> Image.Image:
    seed = _rng(prompt, 0)
    img = Image.new("RGB", (w, h), PALETTE[4])
    d = ImageDraw.Draw(img)
    floor_y = int(h * 0.8)
    wall = tuple(min(255, c + 40) for c in PALETTE[seed[0] % 4])
    d.rectangle([0, 0, w, floor_y], fill=wall)
    d.rectangle([0, floor_y, w, h], fill=(196, 160, 120))
    d.line([0, floor_y, w, floor_y], fill=INK, width=4)
    d.rectangle([w * 0.62, h * 0.18, w * 0.86, h * 0.5], fill=(190, 225, 240), outline=INK, width=4)
    d.line([w * 0.74, h * 0.18, w * 0.74, h * 0.5], fill=INK, width=3)
    d.rounded_rectangle([w * 0.08, h * 0.52, w * 0.36, floor_y], radius=20, fill=PALETTE[(seed[1] + 3) % 4], outline=INK, width=4)
    d.rectangle([w * 0.42, h * 0.62, w * 0.5, floor_y], fill=PALETTE[2], outline=INK, width=3)
    d.text((w * 0.02, h * 0.02), "sketch placeholder", fill=INK)
    return img


class SketchProvider:
    name = "sketch"

    def generate(self, req: ImageRequest) -> list[bytes]:
        p = req.prompt
        out = []
        for i in range(req.n):
            seed = _rng(p.split(". ")[1] if ". " in p else p, i) if "same character" not in p else b"\x01\x02"
            img = Image.new("RGB", (req.width, req.height), BG)
            d = ImageDraw.Draw(img)
            W, H = req.width, req.height
            if "turnaround" in p:
                for k, view in enumerate(["front", "three_quarter", "profile", "back"]):
                    _figure(d, W * (k + 0.5) / 4, H * 0.08, H * 0.86, seed, view)
            elif "expression sheet" in p:
                moods = ["happy", "sad", "angry", "shocked", "smug", "scared", "laughing", "crying", "confused"]
                for k, m in enumerate(moods):
                    cx, cy = W * ((k % 3) + 0.5) / 3, H * ((k // 3) + 0.45) / 3
                    r = min(W, H) / 9
                    d.rounded_rectangle([cx - r * 1.3, cy + r * 0.8, cx + r * 1.3, cy + r * 1.9], radius=20, fill=PALETTE[1], outline=INK, width=3)
                    _face(d, cx, cy, r, SKIN[0], mood=m, mouth=m)
            elif "mouth chart" in p:
                shapes = ["rest", "AI", "E", "O", "U", "MBP", "FV", "L", "WQ", "CDGKNRSThYZ", "etc", "smile"]
                for k, s in enumerate(shapes):
                    cx, cy = W * ((k % 4) + 0.5) / 4, H * ((k // 4) + 0.5) / 3
                    d.ellipse([cx - W / 10, cy - H / 9, cx + W / 10, cy + H / 9], fill=SKIN[0])
                    _mouth(d, cx, cy, W / 16, s)
            elif "background" in p:
                img = _room(W, H, p)
            else:
                _figure(d, W / 2, H * 0.06, H * 0.88, seed, "front")
            out.append(_png(img))
        return out
