"""char_rig, auto-rig v1: a replacement ("sprite-swap") rig.

From the approved design, the worker asks the image model for three strict-grid
sheets (turnaround, expressions, mouth shapes), cuts each cell into its own
sprite, and writes a rig manifest the editor and renderer read:

  views:        front / three_quarter / profile / back full-body sprites
  expressions:  9 head sprites
  visemes:      12 mouth sprites for lip-sync
  parts, bones: from the shared template for the character's body type

Skeletal limb animation (walk, run, sit cycles) needs part segmentation and
is the next step after this; the manifest already carries the template's
bone names so it can be added without changing the rig format.
"""
from __future__ import annotations

import io
import json
from typing import Any

import psycopg
from PIL import Image

from . import services
from .figures import crop_mouth, cut_figures
from .imagegen import ImageRequest
from .originality import record as record_check
from .queue import Job
from .style import (
    TURNAROUND_VIEWS,
    template_for,
    VISEME_DESCRIPTIONS,
    expressions_prompt,
    mouths_prompt,
    turnaround_prompt,
)

EXPRESSIONS = ["happy", "sad", "angry", "shocked", "smug", "scared", "laughing", "crying", "confused"]
VISEMES = ["rest", "AI", "E", "O", "U", "MBP", "FV", "L", "WQ", "CDGKNRSThYZ", "etc", "smile"]


class RigError(Exception):
    pass


def cut_grid(png: bytes, cols: int, rows: int) -> list[bytes]:
    """Cuts an image into cols x rows equal cells, reading left to right, top to bottom."""
    img = Image.open(io.BytesIO(png)).convert("RGBA")
    w, h = img.size
    cells = []
    for r in range(rows):
        for c in range(cols):
            box = (round(c * w / cols), round(r * h / rows), round((c + 1) * w / cols), round((r + 1) * h / rows))
            out = io.BytesIO()
            img.crop(box).save(out, format="PNG")
            cells.append(out.getvalue())
    return cells


def _store(conn: psycopg.Connection, workspace_id: str, key: str, data: bytes, kind: str, mime: str) -> str:
    services.get().storage.put(key, data, mime)
    return str(
        conn.execute(
            """INSERT INTO assets (workspace_id, kind, storage_key, mime, bytes, origin, license_id, uploaded)
               VALUES (%s, %s, %s, %s, %s, 'ai_generated', 'user_owned', true) RETURNING id""",
            (workspace_id, kind, key, mime, len(data)),
        ).fetchone()[0]
    )


def build_rig(conn: psycopg.Connection, job: Job) -> dict[str, Any]:
    svc = services.get()
    character_id = job.input["character_id"]
    option_id = job.input["option_id"]
    row = conn.execute(
        """SELECT a.storage_key, c.body_type FROM design_options o
             JOIN character_designs d ON d.id = o.design_id
             JOIN characters c ON c.id = d.character_id
             JOIN assets a ON a.id = o.asset_id
            WHERE o.id = %s AND c.id = %s AND c.workspace_id = %s""",
        (option_id, character_id, job.workspace_id),
    ).fetchone()
    if row is None:
        raise RigError("selected design option not found")
    reference = svc.storage.get(row[0])
    template = template_for(row[1])

    def sheet(prompt: str, width: int, height: int) -> bytes:
        images = svc.images.generate(
            ImageRequest(prompt=prompt, n=1, width=width, height=height, reference_png=reference, safety_id=job.workspace_id)
        )
        return images[0]

    # Views are cut by detected figure bounds; one retry if the sheet does not separate cleanly.
    turnaround = sheet(turnaround_prompt(), 1536, 1024)
    view_pngs = cut_figures(turnaround, len(TURNAROUND_VIEWS))
    if view_pngs is None:
        turnaround = sheet(turnaround_prompt(), 1536, 1024)
        view_pngs = cut_figures(turnaround, len(TURNAROUND_VIEWS))
    if view_pngs is None:
        # Figures touching (e.g. hands) after two tries: fall back to equal columns, as the sheet is drawn evenly spaced.
        view_pngs = cut_grid(turnaround, len(TURNAROUND_VIEWS), 1)
    verdict = svc.lookalike().check(view_pngs[0], safety_id=job.workspace_id)
    record_check(conn, job.workspace_id, "character", character_id, verdict)
    conn.commit()
    if verdict.verdict == "block":
        raise RigError("the rig came out too close to an existing character; pick another option or refine it")
    sheets = {
        "turnaround": turnaround,
        "expressions": sheet(expressions_prompt(EXPRESSIONS), 1024, 1024),
        "mouths": sheet(mouths_prompt(VISEMES, VISEME_DESCRIPTIONS), 1536, 1024),
    }
    from .queue import progress

    progress(conn, job, 0.7)

    version = conn.execute(
        "SELECT COALESCE(max(version), 0) + 1 FROM character_rigs WHERE character_id = %s", (character_id,)
    ).fetchone()[0]
    base = f"ws/{job.workspace_id}/characters/{character_id}/rig/v{version}"

    sheet_assets = {k: _store(conn, job.workspace_id, f"{base}/{k}.png", v, "image", "image/png") for k, v in sheets.items()}
    views = {
        name: _store(conn, job.workspace_id, f"{base}/views/{name}.png", png, "image", "image/png")
        for name, png in zip(TURNAROUND_VIEWS, view_pngs)
    }
    expressions = {
        name: _store(conn, job.workspace_id, f"{base}/expressions/{name}.png", png, "image", "image/png")
        for name, png in zip(EXPRESSIONS, cut_grid(sheets["expressions"], 3, 3))
    }
    visemes = {
        name: _store(conn, job.workspace_id, f"{base}/visemes/{name}.png", png, "image", "image/png")
        for name, png in zip(VISEMES, [crop_mouth(c) for c in cut_grid(sheets["mouths"], 4, 3)])
    }
    manifest = {
        "format": "toonforge.rig/1",
        "template": template,
        "kind": "replacement",
        "views": views,
        "expressions": expressions,
        "visemes": visemes,
        "idle": {"blink_interval_ms": [2500, 5500], "breath_period_ms": 3600},
    }
    data = json.dumps(manifest, indent=2).encode()
    rig_asset = _store(conn, job.workspace_id, f"{base}/rig.json", data, "rig_json", "application/json")

    rig_id = conn.execute(
        """INSERT INTO character_rigs (character_id, version, template, source_option_id, rig_asset_id, views, visemes)
           VALUES (%s, %s, %s, %s, %s, %s, %s) RETURNING id""",
        (character_id, version, template, option_id, rig_asset, TURNAROUND_VIEWS, VISEMES),
    ).fetchone()[0]
    conn.execute(
        "INSERT INTO character_sheets (rig_id, kind, asset_id) VALUES (%s, 'turnaround', %s), (%s, 'expressions', %s)",
        (rig_id, sheet_assets["turnaround"], rig_id, sheet_assets["expressions"]),
    )
    # Back to draft until the creator approves the rig in Rig Review.
    conn.execute(
        "UPDATE characters SET status = 'draft', thumbnail_asset_id = %s, updated_at = now() WHERE id = %s",
        (views["front"], character_id),
    )
    conn.commit()
    return {"character_id": character_id, "rig_id": str(rig_id), "version": version}
