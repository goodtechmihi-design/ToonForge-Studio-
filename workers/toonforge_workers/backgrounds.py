"""bg_generate (text-to-background) and the preset background pack.

A background is one image in ToonForge's house style with a floor line for
placing characters. Every generated background, presets included, goes
through the lookalike judge with the background prompt: recreations of a
famous show's set are blocked and never stored.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any

import psycopg
from psycopg.types.json import Jsonb

from . import services
from .imagegen import ImageRequest
from .originality import record as record_check
from .queue import Job
from .style import background_prompt

log = logging.getLogger("toonforge.backgrounds")

SIZES = {"16:9": (1536, 1024), "9:16": (1024, 1536), "wide": (1536, 1024)}
DEFAULT_FLOOR = {"y": 0.8}  # fraction of image height where characters' feet go


class BackgroundError(Exception):
    """Not retried."""


def _store_png(conn: psycopg.Connection, workspace_id: str | None, key: str, png: bytes, w: int, h: int, origin: str, license_id: str,
               moderation: str) -> str:
    services.get().storage.put(key, png, "image/png")
    return str(
        conn.execute(
            """INSERT INTO assets (workspace_id, kind, storage_key, mime, bytes, width, height, origin, license_id, moderation, uploaded)
               VALUES (%s, 'image', %s, 'image/png', %s, %s, %s, %s, %s, %s, true) RETURNING id""",
            (workspace_id, key, len(png), w, h, origin, license_id, moderation),
        ).fetchone()[0]
    )


def generate_one(prompt: str, aspect: str, safety_id: str | None) -> tuple[bytes, Any]:
    w, h = SIZES[aspect]
    svc = services.get()
    png = svc.images.generate(ImageRequest(prompt=background_prompt(prompt, aspect), n=1, width=w, height=h, safety_id=safety_id))[0]
    return png, svc.lookalike().check(png, safety_id, kind="background")


def bg_generate(conn: psycopg.Connection, job: Job) -> dict[str, Any]:
    bg_id = job.input.get("background_id")
    row = conn.execute("SELECT prompt, aspect FROM backgrounds WHERE id = %s AND workspace_id = %s", (bg_id, job.workspace_id)).fetchone()
    if row is None:
        raise BackgroundError("background not found")
    prompt, aspect = row
    png, verdict = generate_one(prompt, aspect, job.workspace_id)
    record_check(conn, job.workspace_id, "background", bg_id, verdict)
    if verdict.verdict == "block":
        conn.execute("UPDATE backgrounds SET status = 'blocked' WHERE id = %s", (bg_id,))
        conn.commit()
        return {"background_id": bg_id, "status": "blocked"}
    w, h = SIZES[aspect]
    asset = _store_png(conn, job.workspace_id, f"ws/{job.workspace_id}/backgrounds/{bg_id}.png", png, w, h, "ai_generated", "user_owned",
                       "flagged" if verdict.verdict == "review" else "pending")
    conn.execute(
        "UPDATE backgrounds SET image_asset_id = %s, floor_line = %s, status = 'ready' WHERE id = %s",
        (asset, Jsonb(DEFAULT_FLOOR), bg_id),
    )
    conn.commit()
    return {"background_id": bg_id, "status": "ready", "asset_id": asset}


@dataclass
class PresetBackground:
    key: str
    name: str
    prompt: str
    tags: list[str]
    min_plan: str | None = None  # None: every plan


PRESETS: list[PresetBackground] = [
    PresetBackground("living_room", "Living room", "a cosy family living room with a lumpy plum sofa, a coffee table, a lamp, a rug and a window", ["home", "indoor", "living room"]),
    PresetBackground("kitchen", "Kitchen", "a bright family kitchen with an island counter, a fridge covered in magnets, hanging pans and a window over the sink", ["home", "indoor", "kitchen"]),
    PresetBackground("bedroom", "Bedroom", "a messy bedroom with an unmade bed, posters, a desk with a laptop and clothes on the floor", ["home", "indoor", "bedroom"]),
    PresetBackground("front_door", "Front porch", "a house's front porch with a door, a doormat, potted plants and steps down to a path", ["home", "outdoor", "door"]),
    PresetBackground("office", "Office", "an open-plan office with desks, computer monitors, a water cooler and a whiteboard", ["office", "indoor", "work"]),
    PresetBackground("cafe", "Café", "a small neighbourhood café with a counter, a coffee machine, chalkboard menu and little round tables", ["cafe", "indoor", "restaurant"]),
    PresetBackground("classroom", "Classroom", "a school classroom with rows of desks, a chalkboard, a globe and a clock on the wall", ["school", "indoor", "classroom"]),
    PresetBackground("school_hallway", "School hallway", "a school hallway with lockers on both sides, notice boards and a water fountain", ["school", "indoor"]),
    PresetBackground("street", "City street", "a sunny city street with shopfronts, a bus stop, a lamp post and a pavement", ["street", "outdoor", "city"]),
    PresetBackground("park", "Park", "a park with a big tree, a bench, a path, bushes and a pond in the distance", ["park", "outdoor", "garden"]),
    PresetBackground("backyard", "Backyard", "a suburban backyard with a wooden fence, a barbecue grill, a paddling pool and a lawn", ["home", "outdoor", "garden"]),
    PresetBackground("supermarket", "Supermarket", "a supermarket aisle with shelves of colourful products and a shopping trolley", ["shop", "indoor", "mall"]),
    PresetBackground("diner", "Diner", "a retro diner with booths, a long counter with stools and a neon-free menu board", ["diner", "indoor", "restaurant"]),
    PresetBackground("car_interior", "Inside a car", "the front seats of a family car seen from the dashboard, with a view of a road through the windscreen", ["car", "indoor", "road"]),
    PresetBackground("beach", "Beach", "a sunny beach with sand, a striped umbrella, a towel, gentle waves and a clear sky", ["beach", "outdoor", "sea"], "starter"),
    PresetBackground("rooftop_night", "Rooftop at night", "a city rooftop at night with a water tower, string lights and a skyline of lit windows", ["rooftop", "outdoor", "night"], "starter"),
]


def seed_presets(conn: psycopg.Connection, aspects: tuple[str, ...] = ("16:9", "9:16"), only: list[str] | None = None) -> list[dict]:
    """Generates any preset background not yet seeded. Blocked or flagged results are skipped and reported."""
    have = {r[0] for r in conn.execute("SELECT key FROM backgrounds WHERE key IS NOT NULL").fetchall()}
    report = []
    for p in PRESETS:
        if only and p.key not in only:
            continue
        for aspect in aspects:
            key = f"{p.key}_{aspect.replace(':', 'x')}"
            if key in have:
                continue
            png, v = generate_one(p.prompt, aspect, None)
            report.append({"key": key, "verdict": v.verdict, "score": v.score, "resembles": v.resembles})
            if v.verdict != "pass":
                log.warning("preset %s not seeded: %s %.2f %s", key, v.verdict, v.score, v.resembles)
                continue
            w, h = SIZES[aspect]
            asset = _store_png(conn, None, f"library/backgrounds/{key}.png", png, w, h, "library", "tf_library_commercial", "approved")
            conn.execute(
                """INSERT INTO backgrounds (key, workspace_id, name, source, prompt, aspect, image_asset_id, floor_line, tags, min_plan, status)
                   VALUES (%s, NULL, %s, 'preset', %s, %s, %s, %s, %s, %s, 'ready')""",
                (key, p.name, p.prompt, aspect, asset, Jsonb(DEFAULT_FLOOR), p.tags, p.min_plan),
            )
            conn.commit()
    return report
