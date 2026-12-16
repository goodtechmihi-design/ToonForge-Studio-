"""Postgres job queue: claim with FOR UPDATE SKIP LOCKED, report progress, finish.

The API inserts rows into `jobs`; a trigger publishes every change on the
`job_events` channel, which the API fans out to clients over SSE.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import psycopg
from psycopg.types.json import Jsonb

MAX_ATTEMPTS = 3


@dataclass
class Job:
    id: str
    workspace_id: str
    type: str
    input: dict[str, Any]
    attempts: int


def claim(conn: psycopg.Connection, types: list[str]) -> Job | None:
    """Atomically claim the next queued job of the given types, or None."""
    with conn.transaction():
        row = conn.execute(
            """
            UPDATE jobs SET status = 'running', started_at = now(), attempts = attempts + 1
             WHERE id = (
               SELECT id FROM jobs
                WHERE status = 'queued' AND type = ANY(%s)
                ORDER BY priority, created_at
                FOR UPDATE SKIP LOCKED
                LIMIT 1)
            RETURNING id, workspace_id, type, input, attempts
            """,
            (types,),
        ).fetchone()
    if row is None:
        return None
    return Job(id=str(row[0]), workspace_id=str(row[1]), type=row[2], input=row[3], attempts=row[4])


def progress(conn: psycopg.Connection, job: Job, value: float) -> None:
    conn.execute("UPDATE jobs SET progress = %s WHERE id = %s AND status = 'running'", (max(0.0, min(1.0, value)), job.id))
    conn.commit()


def is_canceled(conn: psycopg.Connection, job: Job) -> bool:
    row = conn.execute("SELECT status FROM jobs WHERE id = %s", (job.id,)).fetchone()
    conn.commit()
    return row is not None and row[0] == "canceled"


def succeed(conn: psycopg.Connection, job: Job, output: dict[str, Any]) -> None:
    conn.execute(
        "UPDATE jobs SET status = 'succeeded', progress = 1, output = %s, finished_at = now() WHERE id = %s AND status = 'running'",
        (Jsonb(output), job.id),
    )
    conn.commit()


def fail(conn: psycopg.Connection, job: Job, error: str, retryable: bool) -> bool:
    """Marks the job failed, or re-queues it if retryable and attempts remain. Returns True if final."""
    final = not retryable or job.attempts >= MAX_ATTEMPTS
    conn.execute(
        """
        UPDATE jobs SET status = %s, error = %s, finished_at = CASE WHEN %s THEN now() END
         WHERE id = %s AND status = 'running'
        """,
        ("failed" if final else "queued", error[:2000], final, job.id),
    )
    conn.commit()
    return final
