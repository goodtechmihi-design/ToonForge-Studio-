"""Seeds ToonForge's own sound library (synthesised, see sfxsynth) into storage and the database.

  toonforge-seed-library      # idempotent: skips sounds already seeded

Library assets have no workspace, origin 'library', licence tf_library_commercial.
"""
from __future__ import annotations

import logging
import os

import psycopg

from . import services
from .backgrounds import seed_presets
from .sfxsynth import CATALOG, render

log = logging.getLogger("toonforge.library")
PACK = "tf_synth_v1"


def seed_sounds(conn: psycopg.Connection, only: list[str] | None = None) -> int:
    storage = services.get().storage
    have = {r[0] for r in conn.execute("SELECT key FROM sound_items WHERE key IS NOT NULL").fetchall()}
    added = 0
    for spec in CATALOG:
        if spec.key in have or (only and spec.key not in only):
            continue
        wav, ms = render(spec.key)
        key = f"library/sounds/{PACK}/{spec.key}.wav"
        storage.put(key, wav, "audio/wav")
        asset = conn.execute(
            """INSERT INTO assets (workspace_id, kind, storage_key, mime, bytes, duration_ms, origin, license_id, moderation, uploaded)
               VALUES (NULL, 'audio', %s, 'audio/wav', %s, %s, 'library', 'tf_library_commercial', 'approved', true) RETURNING id""",
            (key, len(wav), ms),
        ).fetchone()[0]
        conn.execute(
            """INSERT INTO sound_items (key, workspace_id, type, category, name, tags, asset_id, duration_ms, loopable, sync_event, tier, pack_id)
               VALUES (%s, NULL, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)""",
            (spec.key, spec.type, spec.category, spec.name, spec.tags, asset, ms, spec.loopable, spec.sync_event, spec.tier, PACK),
        )
        added += 1
    conn.commit()
    return added


def main() -> None:
    """toonforge-seed-library [--backgrounds]: sounds always; preset backgrounds need the image provider."""
    import sys

    logging.basicConfig(level=logging.INFO)
    with psycopg.connect(os.environ["DATABASE_URL"]) as conn:
        log.info("seeded %d sounds", seed_sounds(conn))
        if "--backgrounds" in sys.argv:
            for row in seed_presets(conn):
                log.info("background %s", row)
