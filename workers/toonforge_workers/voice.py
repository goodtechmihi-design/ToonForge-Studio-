"""M2 job handlers: audio_clean, perform and reactions.

audio_clean  raw take -> cleaned WAV (noise reduction, voice preset, loudness),
             word timings from speech-to-text, then queues a performance for
             the speaking character's rig.
perform      cleaned take + words -> toonforge.performance/1 JSON (lip-sync,
             face, gestures, head, blinks), stored as an asset.
reactions    lays a scene's lines out on its dialogue track and writes listener
             reactions (looks, nods, laughs, eye-rolls...) on the other
             characters' tracks.
"""
from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Any

import numpy as np
import psycopg
from psycopg.types.json import Jsonb

from . import services
from .acting import perform as build_performance
from .audio import analyse, clean, decode, semitone_spread
from .phonemes import Word
from .queue import Job


class VoiceError(Exception):
    """A take that can never be processed (silent, missing, blocked). Not retried."""


SILENCE_RMS = 0.003
LINE_GAP_MS = 250


def _store(conn: psycopg.Connection, workspace_id: str, key: str, data: bytes, kind: str, mime: str, origin: str,
           duration_ms: int | None = None, moderation: str = "pending") -> str:
    services.get().storage.put(key, data, mime)
    return str(
        conn.execute(
            """INSERT INTO assets (workspace_id, kind, storage_key, mime, bytes, duration_ms, origin, license_id, moderation, uploaded)
               VALUES (%s, %s, %s, %s, %s, %s, %s, 'user_owned', %s, true) RETURNING id""",
            (workspace_id, kind, key, mime, len(data), duration_ms, origin, moderation),
        ).fetchone()[0]
    )


def _enqueue(conn: psycopg.Connection, workspace_id: str, type_: str, input_: dict, priority: int = 5) -> str:
    return str(
        conn.execute(
            "INSERT INTO jobs (workspace_id, type, priority, input) VALUES (%s, %s, %s, %s) RETURNING id",
            (workspace_id, type_, priority, Jsonb(input_)),
        ).fetchone()[0]
    )


def queue_performance(conn: psycopg.Connection, workspace_id: str, recording_id: str, rig_id: str, intensity: str) -> tuple[str, str]:
    perf_id = str(
        conn.execute(
            """INSERT INTO performances (recording_id, rig_id, intensity) VALUES (%s, %s, %s)
               ON CONFLICT (recording_id, rig_id, intensity) DO UPDATE SET status = 'queued'
               RETURNING id""",
            (recording_id, rig_id, intensity),
        ).fetchone()[0]
    )
    job_id = _enqueue(conn, workspace_id, "perform", {"performance_id": perf_id})
    return perf_id, job_id


def _rig_for(conn: psycopg.Connection, project_id: str, character_id: str | None) -> str | None:
    if not character_id:
        return None
    row = conn.execute(
        """SELECT COALESCE(
             (SELECT rig_id FROM project_cast WHERE project_id = %s AND character_id = %s),
             (SELECT current_rig_id FROM characters WHERE id = %s))""",
        (project_id, character_id, character_id),
    ).fetchone()
    return str(row[0]) if row and row[0] else None


# ---------------------------------------------------------------- audio_clean

def audio_clean(conn: psycopg.Connection, job: Job) -> dict[str, Any]:
    rec_id = job.input.get("recording_id")
    row = conn.execute(
        """SELECT r.raw_asset_id, r.voice_effect, a.storage_key, a.moderation, l.id, l.text, l.project_id, l.character_id,
                  l.selected_recording_id
             FROM recordings r JOIN assets a ON a.id = r.raw_asset_id LEFT JOIN lines l ON l.id = r.line_id
            WHERE r.id = %s AND r.workspace_id = %s""",
        (rec_id, job.workspace_id),
    ).fetchone()
    if row is None:
        raise VoiceError("recording not found")
    _raw_id, effect, raw_key, moderation, line_id, text, project_id, character_id, selected = row
    if moderation == "blocked":
        raise VoiceError("this recording was blocked by moderation")
    conn.execute("UPDATE recordings SET status = 'processing' WHERE id = %s", (rec_id,))
    conn.commit()

    svc = services.get()
    raw = svc.storage.get(raw_key)
    raw_samples = decode(raw)
    if raw_samples.size == 0 or float(np.sqrt(np.mean(raw_samples.astype(np.float64) ** 2))) < SILENCE_RMS:
        raise VoiceError("We couldn't hear any speech in this take. Check the microphone and try again.")

    wav = clean(raw, effect)
    samples = decode(wav)
    prosody = analyse(samples)
    transcriber = svc.speech()
    transcript, words = (text or "", [])
    if transcriber is not None:
        transcript, words = transcriber.transcribe(wav, text)
    analysis = {
        "duration_ms": prosody.duration_ms,
        "pitch_median_hz": round(float(np.median(prosody.pitch_hz[prosody.pitch_hz > 0])), 1) if np.any(prosody.pitch_hz > 0) else None,
        "pitch_spread_st": round(semitone_spread(prosody.pitch_hz), 2),
        "transcriber": transcriber.name if transcriber else None,
    }

    clean_id = _store(conn, job.workspace_id, f"ws/{job.workspace_id}/voice/{rec_id}.wav", wav, "audio", "audio/wav",
                      "user_upload", prosody.duration_ms, moderation="approved" if moderation == "approved" else "pending")
    conn.execute(
        """UPDATE recordings SET clean_asset_id = %s, duration_ms = %s, transcript = %s, words = %s, analysis = %s, status = 'ready'
            WHERE id = %s""",
        (clean_id, prosody.duration_ms, transcript, Jsonb([w.__dict__ for w in words]), Jsonb(analysis), rec_id),
    )
    if line_id and selected is None:
        conn.execute("UPDATE lines SET selected_recording_id = %s WHERE id = %s", (rec_id, line_id))

    out: dict[str, Any] = {"recording_id": rec_id, "clean_asset_id": clean_id, "duration_ms": prosody.duration_ms, "words": len(words)}
    rig_id = _rig_for(conn, str(project_id), str(character_id) if character_id else None) if project_id else None
    if rig_id:
        out["performance_id"], out["perform_job_id"] = queue_performance(conn, job.workspace_id, rec_id, rig_id, "normal")
    conn.commit()
    return out


# ---------------------------------------------------------------- perform

def perform(conn: psycopg.Connection, job: Job) -> dict[str, Any]:
    perf_id = job.input.get("performance_id")
    row = conn.execute(
        """SELECT p.recording_id, p.intensity, r.words, a.storage_key, l.text, l.direction
             FROM performances p JOIN recordings r ON r.id = p.recording_id
             JOIN assets a ON a.id = r.clean_asset_id LEFT JOIN lines l ON l.id = r.line_id
            WHERE p.id = %s AND r.workspace_id = %s""",
        (perf_id, job.workspace_id),
    ).fetchone()
    if row is None:
        raise VoiceError("performance or its cleaned recording not found")
    rec_id, intensity, words_json, key, text, direction = row
    conn.execute("UPDATE performances SET status = 'processing' WHERE id = %s", (perf_id,))
    conn.commit()

    prosody = analyse(decode(services.get().storage.get(key)))
    words = [Word(w["text"], int(w["start_ms"]), int(w["end_ms"])) for w in (words_json or [])]
    doc = build_performance(prosody, words, text or "", direction, intensity, seed=str(perf_id))
    data = json.dumps(doc, separators=(",", ":")).encode()
    asset_id = _store(conn, job.workspace_id, f"ws/{job.workspace_id}/performances/{perf_id}.json", data,
                      "performance_json", "application/json", "system", doc["duration_ms"], moderation="approved")
    analysis = {
        "emotion": doc["emotion"],
        "duration_ms": doc["duration_ms"],
        "visemes": len(doc["visemes"]),
        "gestures": [g["name"] for g in doc["gestures"]],
        "question": (text or "").strip().endswith("?"),
    }
    conn.execute(
        "UPDATE performances SET track_data_asset_id = %s, analysis = %s, status = 'ready' WHERE id = %s",
        (asset_id, Jsonb(analysis), perf_id),
    )
    conn.commit()
    return {"performance_id": perf_id, "asset_id": asset_id, **analysis}


# ---------------------------------------------------------------- reactions

REACTION_FOR = {
    "happy": "smile",
    "laughing": "laugh",
    "angry": "flinch",
    "smug": "eye_roll",
    "sad": "sympathetic",
    "crying": "sympathetic",
    "scared": "worried",
    "shocked": "surprised",
    "confused": "think",
    "neutral": "nod",
}


@dataclass
class PlacedLine:
    line_id: str
    character_id: str
    start_ms: int
    duration_ms: int
    emotion: str
    question: bool


def plan_reactions(lines: list[PlacedLine], listeners: list[str]) -> list[dict[str, Any]]:
    """Listener reactions for a scene. Deterministic for the same input.

    Every listener looks at whoever is talking. One response beat per line, at
    about 60% through: strong emotions get a reaction from everyone, a plain
    line gets a nod from the next speaker only (so the room doesn't nod in sync).
    """
    out: list[dict[str, Any]] = []
    for i, ln in enumerate(lines):
        others = [c for c in listeners if c != ln.character_id]
        if not others:
            continue
        nxt = next((l.character_id for l in lines[i + 1 :] if l.character_id != ln.character_id), None)
        for c in others:
            out.append({"character_id": c, "start_ms": ln.start_ms + 150, "duration_ms": max(1, ln.duration_ms - 150),
                        "name": "look_at", "target": ln.character_id, "line_id": ln.line_id})
        name = REACTION_FOR.get(ln.emotion, "nod")
        if ln.question and ln.emotion == "neutral":
            name = "think"
        responders = others if ln.emotion not in ("neutral", "confused") else [nxt or others[0]]
        beat = ln.start_ms + int(ln.duration_ms * 0.6)
        for c in responders:
            h = int(hashlib.sha256(f"{ln.line_id}:{c}".encode()).hexdigest()[:4], 16)
            jitter = h % 240 - 120  # listeners react a little apart
            out.append({"character_id": c, "start_ms": max(ln.start_ms, beat + jitter), "duration_ms": 900,
                        "name": name, "target": ln.character_id, "line_id": ln.line_id})
    return out


def reactions(conn: psycopg.Connection, job: Job) -> dict[str, Any]:
    scene_id = job.input.get("scene_id")
    row = conn.execute(
        """SELECT s.project_id, s.duration_ms FROM scenes s JOIN projects p ON p.id = s.project_id
            WHERE s.id = %s AND p.workspace_id = %s AND p.deleted_at IS NULL""",
        (scene_id, job.workspace_id),
    ).fetchone()
    if row is None:
        raise VoiceError("scene not found")
    project_id, scene_ms = row
    # Serialise with editor ops on this project.
    conn.execute("SELECT revision FROM projects WHERE id = %s FOR UPDATE", (project_id,))

    dialogue = conn.execute(
        "SELECT id FROM tracks WHERE scene_id = %s AND kind = 'dialogue' ORDER BY position LIMIT 1", (scene_id,)
    ).fetchone()
    if dialogue is None:
        dialogue = conn.execute(
            """INSERT INTO tracks (scene_id, kind, position)
               VALUES (%s, 'dialogue', COALESCE((SELECT max(position) + 1 FROM tracks WHERE scene_id = %s), 0)) RETURNING id""",
            (scene_id, scene_id),
        ).fetchone()
    dialogue_id = dialogue[0]

    takes = conn.execute(
        """SELECT l.id, l.character_id, r.id, r.duration_ms,
                  (SELECT p.id FROM performances p WHERE p.recording_id = r.id AND p.status = 'ready'
                    ORDER BY (p.intensity = 'normal') DESC, p.created_at DESC LIMIT 1) AS perf_id,
                  (SELECT p.analysis FROM performances p WHERE p.recording_id = r.id AND p.status = 'ready'
                    ORDER BY (p.intensity = 'normal') DESC, p.created_at DESC LIMIT 1) AS analysis
             FROM lines l JOIN recordings r ON r.id = l.selected_recording_id
            WHERE l.scene_id = %s AND r.status = 'ready' AND l.character_id IS NOT NULL
            ORDER BY l.position""",
        (scene_id,),
    ).fetchall()

    existing = {
        (r[0] or ""): (r[1], r[2], r[3])
        for r in conn.execute(
            "SELECT params->>'line_id', id, start_ms, duration_ms FROM clips WHERE track_id = %s AND kind = 'performance'",
            (dialogue_id,),
        ).fetchall()
    }
    cursor = max([s + d for _, s, d in existing.values()] + [0])
    placed: list[PlacedLine] = []
    added = 0
    for line_id, char_id, rec_id, dur, perf_id, analysis in takes:
        line_id, dur = str(line_id), int(dur or 0)
        if dur <= 0:
            continue
        if line_id in existing:
            clip_id, start, _ = existing[line_id]
            conn.execute(
                "UPDATE clips SET duration_ms = %s, ref_id = %s, params = params || %s WHERE id = %s",
                (dur, perf_id, Jsonb({"recording_id": str(rec_id)}), clip_id),
            )
        else:
            start = cursor + (LINE_GAP_MS if cursor else 0)
            conn.execute(
                """INSERT INTO clips (track_id, start_ms, duration_ms, kind, ref_id, params, auto_source)
                   VALUES (%s, %s, %s, 'performance', %s, %s, 'line_layout')""",
                (dialogue_id, start, dur, perf_id, Jsonb({"line_id": line_id, "recording_id": str(rec_id), "character_id": str(char_id)})),
            )
            added += 1
        cursor = max(cursor, start + dur)
        a = analysis or {}
        placed.append(PlacedLine(line_id, str(char_id), int(start), dur, a.get("emotion", "neutral"), bool(a.get("question"))))
    placed.sort(key=lambda p: p.start_ms)

    char_tracks = {
        str(r[1]): r[0]
        for r in conn.execute(
            "SELECT id, character_id FROM tracks WHERE scene_id = %s AND kind = 'character' AND character_id IS NOT NULL",
            (scene_id,),
        ).fetchall()
    }
    listeners = list(dict.fromkeys(list(char_tracks) + [p.character_id for p in placed]))
    for c in listeners:
        if c not in char_tracks:
            char_tracks[c] = conn.execute(
                """INSERT INTO tracks (scene_id, kind, character_id, position)
                   VALUES (%s, 'character', %s, COALESCE((SELECT max(position) + 1 FROM tracks WHERE scene_id = %s), 0)) RETURNING id""",
                (scene_id, c, scene_id),
            ).fetchone()[0]

    conn.execute(
        """DELETE FROM clips WHERE auto_source = 'reactions'
             AND track_id IN (SELECT id FROM tracks WHERE scene_id = %s AND kind = 'character')""",
        (scene_id,),
    )
    plan = plan_reactions(placed, listeners)
    for r in plan:
        conn.execute(
            """INSERT INTO clips (track_id, start_ms, duration_ms, kind, params, auto_source)
               VALUES (%s, %s, %s, 'action', %s, 'reactions')""",
            (char_tracks[r["character_id"]], r["start_ms"], r["duration_ms"],
             Jsonb({"name": r["name"], "target_character_id": r["target"], "line_id": r["line_id"]})),
        )
    if cursor > scene_ms:
        conn.execute("UPDATE scenes SET duration_ms = %s WHERE id = %s", (cursor + 500, scene_id))
    conn.execute("UPDATE projects SET revision = revision + 1, updated_at = now() WHERE id = %s", (project_id,))
    conn.commit()
    return {"scene_id": scene_id, "lines": len(placed), "lines_added": added, "reactions": len(plan)}
