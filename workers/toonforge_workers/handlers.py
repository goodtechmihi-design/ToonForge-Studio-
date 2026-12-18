"""Job handlers. Each takes (conn, job) and returns the job output dict.

Milestone 0 ships the queue, the moderation placeholder and the export
failure path. Generation, rigging, acting and rendering land in M1 to M4;
until then those job types fail with a clear "not available yet" error
rather than returning made-up results.
"""
from __future__ import annotations

from typing import Any, Callable

import psycopg

from .queue import Job
from . import backgrounds, characters, rigging, sfx_suggest, voice


class NotAvailableYet(Exception):
    """A job type whose pipeline is not built yet. Not retried."""


class PermanentError(Exception):
    """A job that can never succeed (bad input). Not retried."""


Handler = Callable[[psycopg.Connection, Job], dict[str, Any]]

ALLOWED_MIME_PREFIXES = ("image/", "audio/")


def moderate(conn: psycopg.Connection, job: Job) -> dict[str, Any]:
    """Placeholder content check: file-type allow list only.

    The real classifier (nudity, violence, hate symbols, and output similarity
    against protected_references) replaces this in M5. Until then, anything
    that is not an allowed type is flagged for human review instead of being
    approved.
    """
    asset_id = job.input.get("asset_id")
    row = conn.execute("SELECT mime FROM assets WHERE id = %s AND workspace_id = %s", (asset_id, job.workspace_id)).fetchone()
    if row is None:
        raise PermanentError("asset not found")
    verdict = "approved" if row[0].startswith(ALLOWED_MIME_PREFIXES) else "flagged"
    conn.execute("UPDATE assets SET moderation = %s WHERE id = %s", (verdict, asset_id))
    conn.execute(
        """INSERT INTO moderation_checks (workspace_id, subject_type, subject_id, check_type, verdict, details)
           VALUES (%s, 'asset', %s, 'content_policy', %s, '{"checker":"mime_allowlist_v0"}')""",
        (job.workspace_id, asset_id, "pass" if verdict == "approved" else "review"),
    )
    conn.commit()
    return {"asset_id": asset_id, "moderation": verdict}


def _not_yet(milestone: str) -> Handler:
    def handler(conn: psycopg.Connection, job: Job) -> dict[str, Any]:
        raise NotAvailableYet(f"{job.type} is not available yet (planned for {milestone})")

    return handler


HANDLERS: dict[str, Handler] = {
    "moderate": moderate,
    "char_generate": characters.generate,
    "char_rig": rigging.build_rig,
    "bg_generate": backgrounds.bg_generate,
    "audio_clean": voice.audio_clean,
    "perform": voice.perform,
    "reactions": voice.reactions,
    "sfx_suggest": sfx_suggest.sfx_suggest,
}


def on_final_failure(conn: psycopg.Connection, job: Job) -> None:
    """Side effects when a job fails for good: refund exports, reset statuses."""
    if job.type == "render":
        row = conn.execute(
            "UPDATE exports SET status = 'failed' WHERE job_id = %s AND status IN ('queued','rendering') RETURNING id, seconds_charged",
            (job.id,),
        ).fetchone()
        if row:
            export_id, seconds = row
            # Refund into the same billing period the export was charged to.
            conn.execute(
                """INSERT INTO usage_ledger (workspace_id, meter, delta, reason, ref_id, period_start)
                   SELECT workspace_id, 'export_seconds', %s, 'refund_failed_render', ref_id, period_start
                     FROM usage_ledger WHERE ref_id = %s AND reason = 'export' LIMIT 1
                   ON CONFLICT (ref_id) WHERE reason = 'refund_failed_render' DO NOTHING""",
                (seconds, export_id),
            )
    elif job.type == "char_rig":
        conn.execute(
            "UPDATE characters SET status = 'failed', updated_at = now() WHERE id = %s AND status = 'rigging'",
            (job.input.get("character_id"),),
        )
    elif job.type == "bg_generate":
        conn.execute("UPDATE backgrounds SET status = 'failed' WHERE id = %s AND status = 'queued'", (job.input.get("background_id"),))
    elif job.type == "audio_clean":
        conn.execute("UPDATE recordings SET status = 'failed' WHERE id = %s", (job.input.get("recording_id"),))
    elif job.type == "perform":
        conn.execute("UPDATE performances SET status = 'failed' WHERE id = %s", (job.input.get("performance_id"),))
    elif job.type == "char_generate":
        conn.execute("UPDATE character_designs SET status = 'failed' WHERE id = %s", (job.input.get("design_id"),))
    conn.commit()
