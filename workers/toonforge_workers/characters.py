"""char_generate: turn a describe / draw design into 4 on-style options."""
from __future__ import annotations

from typing import Any

import psycopg

from . import services
from .imagegen import ImageRequest
from .originality import record as record_check
from .queue import Job
from .style import character_prompt


class DesignError(Exception):
    pass


def _prompt_chain(conn: psycopg.Connection, design_id: str) -> tuple[str, list[str], str | None]:
    """Returns (base prompt, refinements oldest first, reference asset of the refined option)."""
    rows = conn.execute(
        """
        WITH RECURSIVE chain AS (
          SELECT id, prompt, parent_design_id, 0 AS depth FROM character_designs WHERE id = %s
          UNION ALL
          SELECT d.id, d.prompt, d.parent_design_id, c.depth + 1
            FROM character_designs d JOIN chain c ON d.id = c.parent_design_id
           WHERE c.depth < 20)
        SELECT prompt FROM chain ORDER BY depth DESC
        """,
        (design_id,),
    ).fetchall()
    prompts = [r[0] for r in rows if r[0]]
    if not prompts:
        raise DesignError("design has no prompt")
    parent = conn.execute(
        """SELECT o.asset_id FROM character_designs d
             JOIN design_options o ON o.design_id = d.parent_design_id AND o.selected
            WHERE d.id = %s""",
        (design_id,),
    ).fetchone()
    return prompts[0], prompts[1:], (str(parent[0]) if parent else None)


def generate(conn: psycopg.Connection, job: Job) -> dict[str, Any]:
    svc = services.get()
    design_id = job.input["design_id"]
    design = conn.execute(
        """SELECT d.mode, d.sketch_asset_id, c.workspace_id, c.body_type FROM character_designs d
             JOIN characters c ON c.id = d.character_id WHERE d.id = %s""",
        (design_id,),
    ).fetchone()
    if design is None or str(design[2]) != job.workspace_id:
        raise DesignError("design not found")
    mode, sketch_asset_id, _, body_type = design
    conn.execute("UPDATE character_designs SET status = 'generating' WHERE id = %s", (design_id,))
    conn.commit()

    reference_key = None
    if mode == "draw":
        reference_key = conn.execute("SELECT storage_key FROM assets WHERE id = %s", (sketch_asset_id,)).fetchone()[0]
        base, refinements = "the character in the attached drawing, redrawn cleanly", []
        parent_asset = None
    else:
        base, refinements, parent_asset = _prompt_chain(conn, design_id)
        if parent_asset:
            reference_key = conn.execute("SELECT storage_key FROM assets WHERE id = %s", (parent_asset,)).fetchone()[0]
    reference = svc.storage.get(reference_key) if reference_key else None

    n = int(job.input.get("options", 4))
    images = svc.images.generate(ImageRequest(prompt=character_prompt(base, refinements, body_type), n=n, reference_png=reference, safety_id=job.workspace_id))
    if len(images) != n:
        raise DesignError(f"provider returned {len(images)} images, expected {n}")

    judge = svc.lookalike()
    options = []
    blocked = 0
    for png in images:
        verdict = judge.check(png, safety_id=job.workspace_id)
        record_check(conn, job.workspace_id, "design", design_id, verdict)
        if verdict.verdict == "block":
            blocked += 1  # never stored, never shown
            continue
        idx = len(options)
        asset_id = conn.execute(
            """INSERT INTO assets (workspace_id, kind, storage_key, mime, bytes, origin, license_id, uploaded, moderation)
               VALUES (%s, 'image', '', 'image/png', %s, 'ai_generated', 'user_owned', true, %s) RETURNING id""",
            (job.workspace_id, len(png), "flagged" if verdict.verdict == "review" else "pending"),
        ).fetchone()[0]
        key = f"ws/{job.workspace_id}/designs/{design_id}/{idx}.png"
        svc.storage.put(key, png, "image/png")
        conn.execute("UPDATE assets SET storage_key = %s WHERE id = %s", (key, asset_id))
        conn.execute("INSERT INTO design_options (design_id, idx, asset_id) VALUES (%s, %s, %s)", (design_id, idx, asset_id))
        options.append({"idx": idx, "asset_id": str(asset_id)})
    status = "ready" if options else "blocked"
    conn.execute("UPDATE character_designs SET status = %s WHERE id = %s", (status, design_id))
    conn.commit()
    return {"design_id": design_id, "options": options, "blocked": blocked, "provider": svc.images.name}
