import os
import uuid

import psycopg
import pytest
from psycopg.types.json import Jsonb

from toonforge_workers import services
from toonforge_workers.imagegen.fake import FakeProvider
from toonforge_workers.runner import run_once
from toonforge_workers.storage import LocalStorage
from toonforge_workers.style import character_prompt

URL = os.environ.get("TEST_DATABASE_URL", "postgres://toonforge:toonforge@localhost:5432/toonforge_test")


class RecordingProvider(FakeProvider):
    def __init__(self):
        self.requests = []

    def generate(self, req):
        self.requests.append(req)
        return super().generate(req)


@pytest.fixture()
def env(tmp_path):
    provider = RecordingProvider()
    services.set_services(services.Services(storage=LocalStorage(tmp_path), images=provider))
    with psycopg.connect(URL) as conn:
        uid = conn.execute("INSERT INTO users (email, display_name) VALUES (%s, 'W') RETURNING id", (f"{uuid.uuid4()}@x.com",)).fetchone()[0]
        ws = conn.execute("INSERT INTO workspaces (name, owner_id) VALUES ('W', %s) RETURNING id", (uid,)).fetchone()[0]
        char = conn.execute("INSERT INTO characters (workspace_id, name) VALUES (%s, 'Gus') RETURNING id", (ws,)).fetchone()[0]
        conn.commit()
        yield conn, str(ws), str(char), provider, tmp_path
    services.set_services(None)


def queue_design(conn, ws, char, prompt, parent=None):
    design = conn.execute(
        "INSERT INTO character_designs (character_id, mode, prompt, parent_design_id, status) VALUES (%s, 'describe', %s, %s, 'queued') RETURNING id",
        (char, prompt, parent),
    ).fetchone()[0]
    conn.execute(
        "INSERT INTO jobs (workspace_id, type, input, priority) VALUES (%s, 'char_generate', %s, 0)",
        (ws, Jsonb({"design_id": str(design), "character_id": char, "options": 4})),
    )
    conn.commit()
    return str(design)


def test_describe_creates_four_stored_options(env):
    conn, ws, char, provider, root = env
    design = queue_design(conn, ws, char, "a tall lazy dad with a green polo shirt")
    assert run_once(conn, ["char_generate"])
    status = conn.execute("SELECT status FROM character_designs WHERE id = %s", (design,)).fetchone()[0]
    assert status == "ready"
    rows = conn.execute(
        "SELECT o.idx, a.storage_key, a.origin, a.license_id FROM design_options o JOIN assets a ON a.id = o.asset_id WHERE o.design_id = %s ORDER BY o.idx",
        (design,),
    ).fetchall()
    assert [r[0] for r in rows] == [0, 1, 2, 3]
    assert all(r[2] == "ai_generated" and r[3] == "user_owned" for r in rows)
    assert all((root / r[1]).read_bytes().startswith(b"\x89PNG") for r in rows)
    assert "green polo shirt" in provider.requests[0].prompt
    assert "bold clean black outlines" in provider.requests[0].prompt


def test_refinement_uses_prompt_chain_and_selected_option(env):
    conn, ws, char, provider, _ = env
    first = queue_design(conn, ws, char, "a tall lazy dad")
    run_once(conn, ["char_generate"])
    conn.execute("UPDATE design_options SET selected = (idx = 2) WHERE design_id = %s", (first,))
    conn.commit()
    queue_design(conn, ws, char, "make the nose bigger", parent=first)
    run_once(conn, ["char_generate"])
    req = provider.requests[-1]
    assert req.prompt == character_prompt("a tall lazy dad", ["make the nose bigger"])
    assert req.reference_png is not None and req.reference_png.startswith(b"\x89PNG")


def test_unconfigured_provider_fails_without_retry(env, monkeypatch):
    conn, ws, char, _, _ = env
    services.set_services(None)
    monkeypatch.setenv("IMAGE_PROVIDER", "nope")
    design = queue_design(conn, ws, char, "a kid with a cap")
    run_once(conn, ["char_generate"])
    job = conn.execute("SELECT status, attempts, error FROM jobs WHERE input->>'design_id' = %s", (design,)).fetchone()
    assert job[0] == "failed" and job[1] == 1 and "not implemented" in job[2]
    assert conn.execute("SELECT status FROM character_designs WHERE id = %s", (design,)).fetchone()[0] == "failed"


def test_draw_mode_sends_sketch_as_reference(env):
    conn, ws, char, provider, root = env
    services.get().storage.put("ws/sketch.png", b"\x89PNGsketch", "image/png")
    sketch = conn.execute(
        """INSERT INTO assets (workspace_id, kind, storage_key, mime, origin, license_id, uploaded)
           VALUES (%s, 'image', 'ws/sketch.png', 'image/png', 'user_drawn', 'user_owned', true) RETURNING id""",
        (ws,),
    ).fetchone()[0]
    design = conn.execute(
        "INSERT INTO character_designs (character_id, mode, sketch_asset_id, status) VALUES (%s, 'draw', %s, 'queued') RETURNING id",
        (char, sketch),
    ).fetchone()[0]
    conn.execute(
        "INSERT INTO jobs (workspace_id, type, input, priority) VALUES (%s, 'char_generate', %s, 0)",
        (ws, Jsonb({"design_id": str(design), "character_id": char, "options": 4})),
    )
    conn.commit()
    run_once(conn, ["char_generate"])
    assert provider.requests[-1].reference_png == b"\x89PNGsketch"
    assert conn.execute("SELECT status FROM character_designs WHERE id = %s", (design,)).fetchone()[0] == "ready"
