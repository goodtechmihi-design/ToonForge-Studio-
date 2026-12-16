import os
import uuid

import psycopg
import pytest
from psycopg.types.json import Jsonb

from toonforge_workers import services
from toonforge_workers.imagegen.fake import FakeProvider
from toonforge_workers.originality import FakeJudge, Verdict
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
    services.set_services(services.Services(storage=LocalStorage(tmp_path), images=provider, judge=FakeJudge()))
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
    assert "ToonForge house-style" in provider.requests[0].prompt
    assert "must not resemble any existing cartoon" in provider.requests[0].prompt


def test_refinement_uses_prompt_chain_and_selected_option(env):
    conn, ws, char, provider, _ = env
    first = queue_design(conn, ws, char, "a tall lazy dad")
    run_once(conn, ["char_generate"])
    conn.execute("UPDATE design_options SET selected = (idx = 2) WHERE design_id = %s", (first,))
    conn.commit()
    queue_design(conn, ws, char, "make the nose bigger", parent=first)
    run_once(conn, ["char_generate"])
    req = provider.requests[-1]
    assert req.prompt == character_prompt("a tall lazy dad", ["make the nose bigger"], "man")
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


def test_auto_rig_cuts_sheets_into_a_manifest(env):
    import json

    from toonforge_workers.imagegen.fake import _png

    conn, ws, char, provider, root = env
    # Fake sheets big enough to cut: 120 x 60.
    from tests.test_figures import sheet

    def gen(req):
        provider.requests.append(req)
        if "turnaround" in req.prompt:
            return [sheet([(20, 120), (230, 330), (360, 520), (650, 760)])] * req.n
        return [_png(120, 60, (200, 100, 50))] * req.n

    provider.generate = gen
    design = queue_design(conn, ws, char, "a tall lazy dad")
    conn.execute("DELETE FROM jobs WHERE type = 'char_generate'")
    conn.commit()
    services.get().storage.put("opt.png", _png(8, 8, (1, 2, 3)), "image/png")
    asset = conn.execute(
        """INSERT INTO assets (workspace_id, kind, storage_key, mime, origin, license_id, uploaded)
           VALUES (%s, 'image', 'opt.png', 'image/png', 'ai_generated', 'user_owned', true) RETURNING id""",
        (ws,),
    ).fetchone()[0]
    option = conn.execute(
        "INSERT INTO design_options (design_id, idx, asset_id, selected) VALUES (%s, 0, %s, true) RETURNING id", (design, asset)
    ).fetchone()[0]
    conn.execute(
        "INSERT INTO jobs (workspace_id, type, input, priority) VALUES (%s, 'char_rig', %s, 0)",
        (ws, Jsonb({"character_id": char, "option_id": str(option)})),
    )
    conn.commit()
    assert run_once(conn, ["char_rig"])
    rig = conn.execute("SELECT version, rig_asset_id, views FROM character_rigs WHERE character_id = %s", (char,)).fetchone()
    assert rig[0] == 1 and rig[2] == ["front", "three_quarter", "profile", "back"]
    key = conn.execute("SELECT storage_key FROM assets WHERE id = %s", (rig[1],)).fetchone()[0]
    manifest = json.loads((root / key).read_bytes())
    assert len(manifest["views"]) == 4 and len(manifest["expressions"]) == 9 and len(manifest["visemes"]) == 12
    from PIL import Image
    import io

    front_key = conn.execute("SELECT storage_key FROM assets WHERE id = %s", (manifest["views"]["front"],)).fetchone()[0]
    assert Image.open(io.BytesIO((root / front_key).read_bytes())).size[0] == 125
    assert all(r.reference_png for r in provider.requests[-3:])
    status, thumb = conn.execute("SELECT status, thumbnail_asset_id FROM characters WHERE id = %s", (char,)).fetchone()
    assert status == "draft" and str(thumb) == manifest["views"]["front"]



class SequenceJudge:
    name = "seq"

    def __init__(self, scores):
        self.scores = list(scores)

    def check(self, png, safety_id=None):
        from toonforge_workers.originality import classify

        s = self.scores.pop(0)
        return Verdict(classify(s), s, "t", "Some Show", self.name)


def test_lookalikes_are_dropped_and_logged(env):
    conn, ws, char, provider, _ = env
    services.get().judge = SequenceJudge([0.1, 0.9, 0.5, 0.0])
    design = queue_design(conn, ws, char, "a tall lazy dad")
    run_once(conn, ["char_generate"])
    rows = conn.execute(
        "SELECT o.idx, a.moderation FROM design_options o JOIN assets a ON a.id = o.asset_id WHERE design_id = %s ORDER BY idx", (design,)
    ).fetchall()
    assert rows == [(0, "pending"), (1, "flagged"), (2, "pending")]
    verdicts = [r[0] for r in conn.execute(
        "SELECT verdict FROM moderation_checks WHERE subject_id = %s AND check_type = 'output_similarity' ORDER BY created_at, verdict", (design,)
    ).fetchall()]
    assert sorted(verdicts) == ["block", "pass", "pass", "review"]


def test_all_lookalikes_blocks_the_design(env):
    conn, ws, char, _, _ = env
    services.get().judge = SequenceJudge([0.95] * 4)
    design = queue_design(conn, ws, char, "a tall lazy dad")
    run_once(conn, ["char_generate"])
    assert conn.execute("SELECT status FROM character_designs WHERE id = %s", (design,)).fetchone()[0] == "blocked"
    assert conn.execute("SELECT count(*) FROM design_options WHERE design_id = %s", (design,)).fetchone()[0] == 0


def test_child_body_type_shapes_prompt_and_rig_template(env):
    conn, ws, char, provider, _ = env
    conn.execute("UPDATE characters SET body_type = 'girl' WHERE id = %s", (char,))
    conn.commit()
    queue_design(conn, ws, char, "a 6-year-old with puffy pigtails and a mustard raincoat")
    run_once(conn, ["char_generate"])
    prompt = provider.requests[-1].prompt
    assert "a young girl around 7" in prompt and "age-appropriate" in prompt
    from toonforge_workers.style import template_for

    assert template_for("girl") == "tf_child_v1" and template_for(None) == "tf_adult_v1"
