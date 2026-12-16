"""Integration tests against the API's test database (run the API tests first to create the schema)."""
import os
import uuid

import psycopg
import pytest

from toonforge_workers.runner import run_once

URL = os.environ.get("TEST_DATABASE_URL", "postgres://toonforge:toonforge@localhost:5432/toonforge_test")


@pytest.fixture()
def conn():
    with psycopg.connect(URL) as c:
        yield c


@pytest.fixture()
def workspace(conn):
    uid = conn.execute(
        "INSERT INTO users (email, display_name) VALUES (%s, 'W') RETURNING id", (f"{uuid.uuid4()}@example.com",)
    ).fetchone()[0]
    ws = conn.execute("INSERT INTO workspaces (name, owner_id) VALUES ('W', %s) RETURNING id", (uid,)).fetchone()[0]
    conn.execute(
        """INSERT INTO subscriptions (workspace_id, plan_id, status, interval, current_period_start, current_period_end)
           VALUES (%s, 'trial', 'trialing', 'trial', now(), now() + interval '7 days')""",
        (ws,),
    )
    conn.commit()
    return ws


def test_moderate_approves_allowed_upload(conn, workspace):
    asset = conn.execute(
        """INSERT INTO assets (workspace_id, kind, storage_key, mime, origin, license_id, uploaded)
           VALUES (%s, 'audio', 'k', 'audio/wav', 'user_upload', 'user_owned', true) RETURNING id""",
        (workspace,),
    ).fetchone()[0]
    job = conn.execute(
        "INSERT INTO jobs (workspace_id, type, input, priority) VALUES (%s, 'moderate', %s, 0) RETURNING id",
        (workspace, psycopg.types.json.Jsonb({"asset_id": str(asset)})),
    ).fetchone()[0]
    conn.commit()
    assert run_once(conn, ["moderate"])
    status = conn.execute("SELECT status FROM jobs WHERE id = %s", (job,)).fetchone()[0]
    moderation = conn.execute("SELECT moderation FROM assets WHERE id = %s", (asset,)).fetchone()[0]
    assert (status, moderation) == ("succeeded", "approved")


def test_failed_render_refunds_export_seconds(conn, workspace):
    period = conn.execute("SELECT current_period_start FROM subscriptions WHERE workspace_id = %s", (workspace,)).fetchone()[0]
    project = conn.execute(
        "INSERT INTO projects (workspace_id, title, form, aspect) VALUES (%s, 'P', 'short', '9:16') RETURNING id", (workspace,)
    ).fetchone()[0]
    snap = conn.execute(
        "INSERT INTO project_snapshots (project_id, revision, doc) VALUES (%s, 0, '{}') RETURNING id", (project,)
    ).fetchone()[0]
    job = conn.execute(
        "INSERT INTO jobs (workspace_id, type, input, priority) VALUES (%s, 'render', '{}', 0) RETURNING id", (workspace,)
    ).fetchone()[0]
    export = conn.execute(
        """INSERT INTO exports (project_id, snapshot_id, preset, aspect, height, watermark, duration_ms, seconds_charged, job_id, status)
           VALUES (%s, %s, 'shorts_tiktok_reels', '9:16', 720, true, 30000, 30, %s, 'queued') RETURNING id""",
        (project, snap, job),
    ).fetchone()[0]
    conn.execute(
        """INSERT INTO usage_ledger (workspace_id, meter, delta, reason, ref_id, period_start)
           VALUES (%s, 'export_seconds', -30, 'export', %s, %s)""",
        (workspace, export, period),
    )
    conn.commit()
    assert run_once(conn, ["render"])
    assert conn.execute("SELECT status, error FROM jobs WHERE id = %s", (job,)).fetchone()[0] == "failed"
    assert conn.execute("SELECT status FROM exports WHERE id = %s", (export,)).fetchone()[0] == "failed"
    net = conn.execute(
        "SELECT sum(delta) FROM usage_ledger WHERE workspace_id = %s AND meter = 'export_seconds'", (workspace,)
    ).fetchone()[0]
    assert net == 0


def test_empty_queue_returns_false(conn):
    assert run_once(conn, ["no_such_type"]) is False
