import io
import os
import uuid
import wave

import numpy as np
import psycopg
import pytest
from psycopg.types.json import Jsonb

from toonforge_workers import services
from toonforge_workers.backgrounds import PRESETS, seed_presets
from toonforge_workers.imagegen.fake import FakeProvider
from toonforge_workers.library import seed_sounds
from toonforge_workers.originality import FakeJudge
from toonforge_workers.runner import run_once
from toonforge_workers.sfx_suggest import LineInfo, suggest
from toonforge_workers.sfxsynth import CATALOG, SR, render
from toonforge_workers.storage import LocalStorage

URL = os.environ.get("TEST_DATABASE_URL", "postgres://toonforge:toonforge@localhost:5432/toonforge_test")


def test_every_library_sound_renders_cleanly():
    keys = [s.key for s in CATALOG]
    assert len(keys) == len(set(keys)) >= 40
    assert {s.tier for s in CATALOG} == {"limited", "core", "full"}
    for spec in CATALOG:
        wav, ms = render(spec.key)
        with wave.open(io.BytesIO(wav)) as w:
            assert (w.getframerate(), w.getnchannels()) == (SR, 1)
            x = np.frombuffer(w.readframes(w.getnframes()), "<i2").astype(float) / 32767
        assert 100 <= ms <= 20000, spec.key
        assert 0.05 < np.max(np.abs(x)) <= 0.9 and not np.isnan(x).any(), spec.key
        assert abs(x[0]) < 0.01 and abs(x[-1]) < 0.01, spec.key  # no clicks
    assert render("boing") == render("boing")  # deterministic


def test_suggest_plans_sounds_from_script_and_acting():
    allowed = {s.key for s in CATALOG}
    lines = [
        LineInfo("a", "Did someone knock?", 0, 1500, "confused", []),
        LineInfo("b", "Wait, what? You ate it?", 1750, 2000, "shocked", [(400, "hands_up")]),
        LineInfo("c", "Oops.", 4000, 800, "smug", []),
    ]
    plan = suggest(lines, scene_position=1, scene_ms=6000, bg_tags=["cafe"], has_bed=False, listeners_laugh=True, allowed=allowed)
    keys = [(p["key"], p["track"]) for p in plan]
    assert ("slap_bass_sting", "music") in keys and ("crowd_murmur", "bed") in keys
    assert ("door_knock", "sfx") in keys and ("rimshot", "sfx") in keys
    assert ("sad_trombone", "sfx") not in keys  # 150 ms before the punchline rimshot, which wins
    assert ("record_scratch", "sfx") in keys  # dramatic sting at the same moment is de-duplicated
    knock = next(p for p in plan if p["key"] == "door_knock")
    assert knock["start_ms"] == 0  # clamped: "before" the first line
    bed = next(p for p in plan if p["track"] == "bed")
    assert bed["loop_ms"] == 6000
    trial = suggest(lines, 1, 6000, [], False, True, {s.key for s in CATALOG if s.tier == "limited"})
    assert all(p["key"] in {s.key for s in CATALOG if s.tier == "limited"} for p in trial)
    assert suggest(lines, 0, 6000, [], True, False, allowed)[0]["key"] != "slap_bass_sting"


@pytest.fixture()
def env(tmp_path):
    services.set_services(services.Services(storage=LocalStorage(tmp_path), images=FakeProvider(), judge=FakeJudge()))
    with psycopg.connect(URL) as conn:
        conn.execute("UPDATE jobs SET status = 'canceled' WHERE status = 'queued'")
        uid = conn.execute("INSERT INTO users (email, display_name) VALUES (%s, 'W') RETURNING id", (f"{uuid.uuid4()}@x.com",)).fetchone()[0]
        ws = str(conn.execute("INSERT INTO workspaces (name, owner_id) VALUES ('W', %s) RETURNING id", (uid,)).fetchone()[0])
        conn.commit()
        yield conn, ws, tmp_path
    services.set_services(None)


def test_seed_library_is_idempotent(env):
    conn, _, root = env
    conn.execute("DELETE FROM sound_items WHERE pack_id = 'tf_synth_v1'")
    conn.commit()
    assert seed_sounds(conn, only=["boing", "rimshot", "room_tone"]) == 3
    assert seed_sounds(conn, only=["boing", "rimshot", "room_tone"]) == 0
    row = conn.execute(
        "SELECT s.tier, s.loopable, a.origin, a.license_id, a.workspace_id, s.search_tsv @@ to_tsquery('english', 'punchline') FROM sound_items s JOIN assets a ON a.id = s.asset_id WHERE s.key = 'rimshot'"
    ).fetchone()
    assert row == ("limited", False, "library", "tf_library_commercial", None, True)
    assert (root / "library/sounds/tf_synth_v1/rimshot.wav").exists()


def test_text_to_background_and_lookalike_block(env):
    conn, ws, _ = env
    ids = []
    for _ in range(2):
        ids.append(conn.execute(
            "INSERT INTO backgrounds (workspace_id, name, source, prompt, aspect, status) VALUES (%s, 'Lab', 'ai_generated', 'a messy science lab', '9:16', 'queued') RETURNING id",
            (ws,),
        ).fetchone()[0])
        conn.execute("INSERT INTO jobs (workspace_id, type, input) VALUES (%s, 'bg_generate', %s)", (ws, Jsonb({"background_id": str(ids[-1])})))
    conn.commit()
    assert run_once(conn, ["bg_generate"])
    bg = conn.execute("SELECT b.status, a.width, a.height, b.floor_line FROM backgrounds b JOIN assets a ON a.id = b.image_asset_id WHERE b.id = %s", (ids[0],)).fetchone()
    assert bg == ("ready", 1024, 1536, {"y": 0.8})
    services.get().judge = FakeJudge(score=0.9)
    assert run_once(conn, ["bg_generate"])
    assert conn.execute("SELECT status, image_asset_id FROM backgrounds WHERE id = %s", (ids[1],)).fetchone() == ("blocked", None)
    check = conn.execute("SELECT verdict FROM moderation_checks WHERE subject_id = %s", (ids[1],)).fetchone()
    assert check == ("block",)


def test_preset_backgrounds_seed_once(env):
    conn, _, _ = env
    conn.execute("DELETE FROM backgrounds WHERE key LIKE 'living_room%%'")
    conn.commit()
    report = seed_presets(conn, only=["living_room"])
    assert [r["key"] for r in report] == ["living_room_16x9", "living_room_9x16"]
    assert seed_presets(conn, only=["living_room"]) == []
    assert len(PRESETS) >= 12


def test_sfx_suggest_job_writes_and_replaces_clips(env):
    conn, ws, _ = env
    conn.execute("DELETE FROM sound_items WHERE pack_id = 'tf_synth_v1'")
    conn.commit()
    seed_sounds(conn, only=["door_knock", "room_tone", "rimshot", "slap_bass_sting", "tada"])
    proj = conn.execute("INSERT INTO projects (workspace_id, title, form, aspect) VALUES (%s, 'P', 'short', '9:16') RETURNING id", (ws,)).fetchone()[0]
    scene = conn.execute("INSERT INTO scenes (project_id, position, name, duration_ms) VALUES (%s, 0, 'S', 5000) RETURNING id", (proj,)).fetchone()[0]
    dlg = conn.execute("INSERT INTO tracks (scene_id, kind, position) VALUES (%s, 'dialogue', 0) RETURNING id", (scene,)).fetchone()[0]
    line = conn.execute("INSERT INTO lines (project_id, scene_id, position, text) VALUES (%s, %s, 0, 'Knock knock! Surprise!') RETURNING id", (proj, scene)).fetchone()[0]
    conn.execute(
        "INSERT INTO clips (track_id, start_ms, duration_ms, kind, params) VALUES (%s, 1500, 2000, 'performance', %s)",
        (dlg, Jsonb({"line_id": str(line)})),
    )
    for _ in range(2):
        conn.execute("INSERT INTO jobs (workspace_id, type, input) VALUES (%s, 'sfx_suggest', %s)", (ws, Jsonb({"scene_id": str(scene), "sound_tier": "core"})))
    conn.commit()
    assert run_once(conn, ["sfx_suggest"])
    clips = conn.execute(
        "SELECT t.kind, c.params->>'sound_key', c.start_ms, c.duration_ms FROM clips c JOIN tracks t ON t.id = c.track_id WHERE t.scene_id = %s AND c.auto_source = 'sfx_suggest' ORDER BY t.kind, c.start_ms",
        (scene,),
    ).fetchall()
    assert ("bed", "room_tone", 0, 5000) in clips
    assert ("sfx", "door_knock", 400) == clips[1][:3] and ("sfx", "tada", 3500) == clips[2][:3]
    assert run_once(conn, ["sfx_suggest"])
    n = conn.execute("SELECT count(*) FROM clips c JOIN tracks t ON t.id = c.track_id WHERE t.scene_id = %s AND c.auto_source = 'sfx_suggest'", (scene,)).fetchone()[0]
    assert n == len(clips)


def test_sketch_provider_sheets_cut_like_real_ones():
    from toonforge_workers.figures import cut_figures
    from toonforge_workers.imagegen import ImageRequest
    from toonforge_workers.imagegen.sketch import SketchProvider
    from toonforge_workers.style import turnaround_prompt

    png = SketchProvider().generate(ImageRequest(prompt=turnaround_prompt(), n=1, width=1536, height=1024))[0]
    assert cut_figures(png, 4) is not None
