import io
import json
import os
import uuid
import wave

import numpy as np
import psycopg
import pytest
from psycopg.types.json import Jsonb

from toonforge_workers import services
from toonforge_workers.acting import emotion_from_direction, emotion_from_voice, perform
from toonforge_workers.audio import analyse, clean, decode, effect_filters
from toonforge_workers.imagegen.fake import FakeProvider
from toonforge_workers.originality import FakeJudge
from toonforge_workers.phonemes import Word, phonemes, visemes_for_words
from toonforge_workers.runner import run_once
from toonforge_workers.storage import LocalStorage
from toonforge_workers.transcribe import OpenAITranscriber, ScriptTimingTranscriber
from toonforge_workers.voice import PlacedLine, plan_reactions

URL = os.environ.get("TEST_DATABASE_URL", "postgres://toonforge:toonforge@localhost:5432/toonforge_test")
RATE = 16000


def speechy_wav(seconds=2.0, f0=140.0, syllables=6, silence=0.3, amp=0.5) -> bytes:
    """A voice-like test signal: a pitched buzz shaped into syllables, with silence around it."""
    t = np.arange(int(seconds * RATE)) / RATE
    buzz = sum(np.sin(2 * np.pi * f0 * k * t) / k for k in range(1, 8))
    env = np.clip(np.sin(np.pi * syllables * t / seconds), 0, 1) ** 0.5
    sig = np.concatenate([np.zeros(int(silence * RATE)), amp * buzz * env / 2.5, np.zeros(int(silence * RATE))])
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes((np.clip(sig, -1, 1) * 32767).astype("<i2").tobytes())
    return buf.getvalue()


# ------------------------------------------------------------ pure functions

def test_presets_build_ffmpeg_filters():
    assert effect_filters(None) == []
    deep = effect_filters({"preset": "deep"})
    assert deep[0].startswith("rubberband=pitch=0.79") and "bass=g=4" in deep
    assert effect_filters({"preset": "natural", "pitch": 3})[0].startswith("rubberband=pitch=1.18")
    assert any(f.startswith("vibrato") for f in effect_filters({"age": 0.8}))


def test_clean_applies_pitch_preset():
    raw = speechy_wav()
    base = analyse(decode(clean(raw, None)))
    squeaky = analyse(decode(clean(raw, {"preset": "squeaky"})))
    med = lambda p: float(np.median(p.pitch_hz[p.pitch_hz > 0]))
    assert 120 < med(base) < 165
    assert med(squeaky) > med(base) * 1.3  # +7 semitones is x1.5
    assert abs(base.duration_ms - 2600) < 60


def test_pitch_shift_keeps_take_length():
    raw = speechy_wav(seconds=2.4)
    n = len(decode(raw))
    for preset in ("deep", "squeaky", "kid"):
        assert abs(len(decode(clean(raw, {"preset": preset}))) - n) <= 16  # within 1 ms


def test_emotion_without_direction_uses_wording():
    # Cases from the live test: a shouted line must not read as happy.
    p = analyse(decode(speechy_wav()))
    read = lambda text, wps=3.0: emotion_from_voice(p, text, wps)[0]
    assert read("Who ate my sandwich? I labelled it! It had my NAME on it!") == "angry"
    assert read("Ha ha, okay, it was me.") == "laughing"
    assert read("I just... I really thought we were friends.", 2.5) == "sad"
    assert read("We won! This is amazing!") == "happy"
    assert read("Where are my keys?") == "confused"
    assert read("The bus leaves at noon.") == "neutral"


def test_phonemes_and_visemes():
    assert phonemes("hello") == ["HH", "AH", "L", "OW"]
    assert phonemes("zorbleflax")  # not in the dictionary: spelling fallback
    cues = visemes_for_words([Word("hello", 300, 700), Word("bob", 1000, 1300)], 1500)
    names = [c.viseme for c in cues]
    assert names[0] == "rest" and "MBP" in names and "O" in names
    assert cues[-1].end_ms == 1500
    assert all(c.end_ms - c.start_ms >= 40 for c in cues)
    assert all(a.end_ms == b.start_ms for a, b in zip(cues, cues[1:]))


def test_performance_from_direction_and_intensity():
    p = analyse(decode(speechy_wav()))
    words = [Word("you", 400, 700), Word("did", 700, 1200), Word("what", 1200, 2000)]
    calm = perform(p, words, "You did what?", "shocked", "subtle", seed="x")
    big = perform(p, words, "You did what?", "shocked", "extreme", seed="x")
    assert calm["format"] == "toonforge.performance/1" and calm["emotion"] == "shocked"
    assert big["expressions"][0]["weight"] > calm["expressions"][0]["weight"]
    assert any(e["name"] == "confused" for e in big["expressions"])  # question ending
    assert calm["blinks"] == perform(p, words, "You did what?", "shocked", "subtle", seed="x")["blinks"]
    assert emotion_from_direction("(yelling)") == "angry" and emotion_from_direction(None) is None


def test_script_timing_finds_voiced_span():
    text, words = ScriptTimingTranscriber().transcribe(speechy_wav(), "one two three")
    assert text == "one two three" and len(words) == 3
    assert 250 <= words[0].start_ms <= 420 and 1850 <= words[-1].end_ms <= 2050  # last syllable ends ~1.97 s


def test_openai_transcriber_request():
    os.environ["OPENAI_API_KEY"] = "test-key"
    seen = {}

    def post(url, body, headers):
        seen.update(url=url, body=body, headers=headers)
        return 200, {"text": "Hi there", "words": [{"word": "Hi", "start": 0.1, "end": 0.3}, {"word": "there", "start": 0.3, "end": 0.7}]}

    try:
        text, words = OpenAITranscriber(post=post).transcribe(b"RIFF", "Hi there")
    finally:
        del os.environ["OPENAI_API_KEY"]
    assert seen["url"].endswith("/audio/transcriptions")
    assert b'name="timestamp_granularities[]"' in seen["body"] and b"verbose_json" in seen["body"]
    assert seen["headers"]["Authorization"] == "Bearer test-key"
    assert text == "Hi there" and words == [Word("Hi", 100, 300), Word("there", 300, 700)]


def test_plan_reactions():
    a, b, c = "A", "B", "C"
    lines = [
        PlacedLine("l1", a, 0, 2000, "neutral", False),
        PlacedLine("l2", b, 2250, 1500, "laughing", False),
        PlacedLine("l3", a, 4000, 1000, "neutral", True),
    ]
    plan = plan_reactions(lines, [a, b, c])
    looks = [r for r in plan if r["name"] == "look_at"]
    assert len(looks) == 6 and all(r["target"] != r["character_id"] for r in looks)
    l1 = [r for r in plan if r["line_id"] == "l1" and r["name"] != "look_at"]
    assert [(r["character_id"], r["name"]) for r in l1] == [(b, "nod")]  # only the next speaker nods
    assert sorted(r["character_id"] for r in plan if r["name"] == "laugh") == [a, c]
    assert {r["name"] for r in plan if r["line_id"] == "l3"} == {"look_at", "think"}
    assert plan == plan_reactions(lines, [a, b, c])


# ------------------------------------------------------------ jobs end to end

@pytest.fixture()
def env(tmp_path):
    storage = LocalStorage(tmp_path)
    services.set_services(services.Services(storage=storage, images=FakeProvider(), judge=FakeJudge(),
                                            transcriber=ScriptTimingTranscriber()))
    with psycopg.connect(URL) as conn:
        # Jobs left queued by the API tests (same database) would be claimed first.
        conn.execute("UPDATE jobs SET status = 'canceled' WHERE status = 'queued'")
        uid = conn.execute("INSERT INTO users (email, display_name) VALUES (%s, 'W') RETURNING id", (f"{uuid.uuid4()}@x.com",)).fetchone()[0]
        ws = str(conn.execute("INSERT INTO workspaces (name, owner_id) VALUES ('W', %s) RETURNING id", (uid,)).fetchone()[0])
        project = conn.execute("INSERT INTO projects (workspace_id, title, form, aspect) VALUES (%s, 'P', 'short', '9:16') RETURNING id", (ws,)).fetchone()[0]
        scene = conn.execute("INSERT INTO scenes (project_id, position, name) VALUES (%s, 0, 'S') RETURNING id", (project,)).fetchone()[0]
        conn.execute("INSERT INTO tracks (scene_id, kind, position) VALUES (%s, 'dialogue', 0)", (scene,))
        chars = []
        for name in ("Gus", "Mo"):
            ch = conn.execute("INSERT INTO characters (workspace_id, name) VALUES (%s, %s) RETURNING id", (ws, name)).fetchone()[0]
            asset = conn.execute(
                "INSERT INTO assets (workspace_id, kind, storage_key, mime, origin, license_id) VALUES (%s, 'rig_json', 'k', 'application/json', 'system', 'user_owned') RETURNING id",
                (ws,),
            ).fetchone()[0]
            rig = conn.execute(
                "INSERT INTO character_rigs (character_id, version, template, rig_asset_id, views, visemes) VALUES (%s, 1, 'tf_adult_v1', %s, '{front}', '{rest}') RETURNING id",
                (ch, asset),
            ).fetchone()[0]
            conn.execute("UPDATE characters SET current_rig_id = %s, status = 'ready' WHERE id = %s", (rig, ch))
            conn.execute("INSERT INTO project_cast (project_id, character_id, rig_id) VALUES (%s, %s, %s)", (project, ch, rig))
            chars.append(str(ch))
        conn.commit()
        yield conn, ws, str(project), str(scene), chars, storage
    services.set_services(None)


def add_take(conn, ws, project, scene, char, text, wav, position, direction=None, effect=None):
    line = conn.execute(
        "INSERT INTO lines (project_id, scene_id, character_id, position, text, direction) VALUES (%s, %s, %s, %s, %s, %s) RETURNING id",
        (project, scene, char, position, text, direction),
    ).fetchone()[0]
    key = f"ws/{ws}/uploads/{uuid.uuid4()}"
    services.get().storage.put(key, wav, "audio/wav")
    asset = conn.execute(
        "INSERT INTO assets (workspace_id, kind, storage_key, mime, origin, license_id, uploaded, moderation) VALUES (%s, 'audio', %s, 'audio/wav', 'user_upload', 'user_owned', true, 'approved') RETURNING id",
        (ws, key),
    ).fetchone()[0]
    rec = conn.execute(
        "INSERT INTO recordings (line_id, workspace_id, take_number, source, raw_asset_id, voice_effect) VALUES (%s, %s, 1, 'mic', %s, %s) RETURNING id",
        (line, ws, asset, Jsonb(effect) if effect else None),
    ).fetchone()[0]
    conn.execute("INSERT INTO jobs (workspace_id, type, input) VALUES (%s, 'audio_clean', %s)", (ws, Jsonb({"recording_id": str(rec)})))
    conn.commit()
    return str(line), str(rec)


def test_take_to_performance_to_reactions(env):
    conn, ws, project, scene, (gus, mo), storage = env
    l1, r1 = add_take(conn, ws, project, scene, gus, "Who ate my sandwich?", speechy_wav(), 0, direction="angry", effect={"preset": "deep"})
    l2, r2 = add_take(conn, ws, project, scene, mo, "Ha ha, not me!", speechy_wav(1.5, f0=220), 1)

    assert run_once(conn, ["audio_clean"]) and run_once(conn, ["audio_clean"])
    rec = conn.execute("SELECT status, duration_ms, transcript, words, clean_asset_id FROM recordings WHERE id = %s", (r1,)).fetchone()
    assert rec[0] == "ready" and abs(rec[1] - 2600) < 60 and rec[2] == "Who ate my sandwich?" and len(rec[3]) == 4
    assert conn.execute("SELECT selected_recording_id FROM lines WHERE id = %s", (l1,)).fetchone()[0] is not None

    assert run_once(conn, ["perform"]) and run_once(conn, ["perform"])
    perf = conn.execute(
        "SELECT p.status, p.analysis, a.storage_key FROM performances p JOIN assets a ON a.id = p.track_data_asset_id WHERE p.recording_id = %s",
        (r1,),
    ).fetchone()
    assert perf[0] == "ready" and perf[1]["emotion"] == "angry"
    doc = json.loads(storage.get(perf[2]))
    assert doc["format"] == "toonforge.performance/1" and doc["visemes"] and doc["visemes"][-1]["t1"] == doc["duration_ms"]
    assert conn.execute("SELECT analysis->>'emotion' FROM performances WHERE recording_id = %s", (r2,)).fetchone()[0] == "laughing"

    rev = conn.execute("SELECT revision FROM projects WHERE id = %s", (project,)).fetchone()[0]
    conn.execute("INSERT INTO jobs (workspace_id, type, input) VALUES (%s, 'reactions', %s)", (ws, Jsonb({"scene_id": scene})))
    conn.commit()
    assert run_once(conn, ["reactions"])
    clips = conn.execute(
        """SELECT t.kind, t.character_id, c.start_ms, c.duration_ms, c.params, c.auto_source FROM clips c JOIN tracks t ON t.id = c.track_id
            WHERE t.scene_id = %s ORDER BY c.start_ms""",
        (scene,),
    ).fetchall()
    dialogue = [c for c in clips if c[0] == "dialogue"]
    assert [c[4]["line_id"] for c in dialogue] == [l1, l2] and dialogue[1][2] == dialogue[0][3] + 250
    reacts = [(str(c[1]), c[4]["name"]) for c in clips if c[5] == "reactions"]
    assert (mo, "flinch") in reacts and (gus, "laugh") in reacts and (gus, "look_at") in reacts
    assert conn.execute("SELECT revision FROM projects WHERE id = %s", (project,)).fetchone()[0] == rev + 1

    # Running it again replaces the reactions instead of stacking them.
    conn.execute("INSERT INTO jobs (workspace_id, type, input) VALUES (%s, 'reactions', %s)", (ws, Jsonb({"scene_id": scene})))
    conn.commit()
    assert run_once(conn, ["reactions"])
    n = conn.execute("SELECT count(*) FROM clips c JOIN tracks t ON t.id = c.track_id WHERE t.scene_id = %s", (scene,)).fetchone()[0]
    assert n == len(clips)


def test_silent_take_fails_without_retry(env):
    conn, ws, project, scene, (gus, _), _ = env
    silent = speechy_wav(amp=0.0)
    _, rec = add_take(conn, ws, project, scene, gus, "Hello?", silent, 0)
    assert run_once(conn, ["audio_clean"])
    job = conn.execute("SELECT status, error FROM jobs WHERE input->>'recording_id' = %s", (rec,)).fetchone()
    assert job[0] == "failed" and "couldn't hear" in job[1]
    assert conn.execute("SELECT status FROM recordings WHERE id = %s", (rec,)).fetchone()[0] == "failed"
