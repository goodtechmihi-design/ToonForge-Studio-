"""sfx_suggest: proposes sound effects, an ambience bed and scene-change stings for a scene.

Suggestions are ordinary clips with auto_source = 'sfx_suggest', so the creator
can move, mute or delete them; running the job again replaces only the
suggestions it made before. Only sounds in the workspace's plan tier are used.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any

import psycopg
from psycopg.types.json import Jsonb

from . import services
from .queue import Job

TIER_ORDER = {"limited": 0, "core": 1, "full": 2}

# (pattern on the line's text, sound key, where: 'before' | 'start' | 'end', reason)
KEYWORDS: list[tuple[str, str, str, str]] = [
    (r"\b(knock|knocking|who'?s there)\b", "door_knock", "before", "someone knocks"),
    (r"\b(doorbell|ding[- ]dong)\b", "doorbell", "before", "doorbell"),
    (r"\b(phone|ringing|call(ing)? me)\b", "phone_ring", "before", "phone"),
    (r"\bslam", "door_slam", "end", "door slam"),
    (r"\b(wait,? what|excuse me\?|record scratch)\b", "record_scratch", "start", "record-scratch moment"),
    (r"\b(pie|splat|squish)\b", "splat", "end", "splat"),
    (r"\b(idea|i('ve)? got it|eureka)\b", "ding", "start", "lightbulb moment"),
    (r"\b(oops|uh[- ]oh|ruined|failed|nailed it)\b", "sad_trombone", "end", "fail"),
    (r"\b(ta-?da|surprise|behold)\b", "tada", "end", "reveal"),
    (r"\b(run|hurry|go go go)\b", "cartoon_run", "end", "scramble"),
    (r"\b(sneak|shh+|tiptoe)\b", "tiptoe", "start", "sneaking"),
]
GESTURE_SOUNDS = {"hands_up": "swish", "recoil": "swish", "point": "swish", "arm_wave": "swish"}
EMOTION_SOUNDS = {"shocked": ("dramatic_sting", "start", "shock beat")}
BED_FOR_TAGS = [
    (("rain", "storm"), "rain"),
    (("beach", "sea", "ocean"), "ocean_waves"),
    (("night", "garden", "camp", "park"), "night_crickets"),
    (("cafe", "restaurant", "office", "school", "party", "diner", "mall"), "crowd_murmur"),
    (("outdoor", "street", "rooftop"), "wind"),
]


@dataclass
class LineInfo:
    line_id: str
    text: str
    start_ms: int
    duration_ms: int
    emotion: str
    gestures: list[tuple[int, str]]


def suggest(lines: list[LineInfo], scene_position: int, scene_ms: int, bg_tags: list[str], has_bed: bool,
            listeners_laugh: bool, allowed: set[str]) -> list[dict[str, Any]]:
    """Pure planning step: returns [{key, start_ms, track: sfx|bed|music, reason, loop_ms?}]."""
    out: list[dict[str, Any]] = []

    def add(key: str, at: int, reason: str, track: str = "sfx", prio: int = 1, **extra: Any) -> None:
        if key in allowed:
            out.append({"key": key, "start_ms": max(0, at), "track": track, "reason": reason, "prio": prio, **extra})

    if scene_position > 0:
        add("slap_bass_sting", 0, "scene change", "music")
    for ln in lines:
        text = ln.text.lower()
        for pattern, key, where, reason in KEYWORDS:
            if re.search(pattern, text):
                at = {"before": ln.start_ms - 1100, "start": ln.start_ms, "end": ln.start_ms + ln.duration_ms}[where]
                add(key, at, reason, prio=2)
        if ln.emotion in EMOTION_SOUNDS:
            key, where, reason = EMOTION_SOUNDS[ln.emotion]
            add(key, ln.start_ms if where == "start" else ln.start_ms + ln.duration_ms, reason)
        for t, g in ln.gestures[:2]:
            if g in GESTURE_SOUNDS:
                add(GESTURE_SOUNDS[g], ln.start_ms + t - 80, f"{g.replace('_', ' ')} gesture", prio=0)
    if lines and listeners_laugh:
        last = lines[-1]
        add("rimshot", last.start_ms + last.duration_ms + 150, "punchline", prio=3)
    if not has_bed:
        tags = {t.lower() for t in bg_tags}
        bed = next((k for words, k in BED_FOR_TAGS if tags & set(words)), "room_tone")
        add(bed, 0, "ambience for the setting", "bed", loop_ms=scene_ms)
    # One sound per moment on the sfx track: of sounds within 300 ms, keep the most important
    # (punchline > something said > emotion > gesture).
    out.sort(key=lambda s: (s["track"], s["start_ms"]))
    dedup: list[dict[str, Any]] = []
    for s in out:
        prev = dedup[-1] if dedup else None
        if prev and s["track"] == prev["track"] == "sfx" and s["start_ms"] - prev["start_ms"] < 300:
            if s["prio"] > prev["prio"]:
                dedup[-1] = s
            continue
        dedup.append(s)
    for s in dedup:
        s.pop("prio")
    return dedup


def _track(conn: psycopg.Connection, scene_id: str, kind: str) -> str:
    row = conn.execute("SELECT id FROM tracks WHERE scene_id = %s AND kind = %s ORDER BY position LIMIT 1", (scene_id, kind)).fetchone()
    if row:
        return row[0]
    return conn.execute(
        """INSERT INTO tracks (scene_id, kind, position)
           VALUES (%s, %s, COALESCE((SELECT max(position) + 1 FROM tracks WHERE scene_id = %s), 0)) RETURNING id""",
        (scene_id, kind, scene_id),
    ).fetchone()[0]


def sfx_suggest(conn: psycopg.Connection, job: Job) -> dict[str, Any]:
    scene_id = job.input.get("scene_id")
    tier = job.input.get("sound_tier", "limited")
    row = conn.execute(
        """SELECT s.project_id, s.position, s.duration_ms, COALESCE(b.tags, '{}') FROM scenes s
             JOIN projects p ON p.id = s.project_id LEFT JOIN backgrounds b ON b.id = s.background_id
            WHERE s.id = %s AND p.workspace_id = %s AND p.deleted_at IS NULL""",
        (scene_id, job.workspace_id),
    ).fetchone()
    if row is None:
        from .handlers import PermanentError

        raise PermanentError("scene not found")
    project_id, position, scene_ms, bg_tags = row
    conn.execute("SELECT revision FROM projects WHERE id = %s FOR UPDATE", (project_id,))

    storage = services.get().storage
    lines: list[LineInfo] = []
    for line_id, text, start, dur, perf_key, analysis in conn.execute(
        """SELECT l.id, l.text, c.start_ms, c.duration_ms, a.storage_key, p.analysis
             FROM clips c JOIN tracks t ON t.id = c.track_id
             JOIN lines l ON l.id = (c.params->>'line_id')::uuid
             LEFT JOIN performances p ON p.id = c.ref_id
             LEFT JOIN assets a ON a.id = p.track_data_asset_id
            WHERE t.scene_id = %s AND t.kind = 'dialogue' AND c.kind = 'performance'
            ORDER BY c.start_ms""",
        (scene_id,),
    ).fetchall():
        gestures: list[tuple[int, str]] = []
        if perf_key:
            try:
                doc = json.loads(storage.get(perf_key))
                gestures = [(int(g["t"]), g["name"]) for g in doc.get("gestures", [])]
            except Exception:  # noqa: BLE001 - a missing performance file only loses gesture sounds
                gestures = []
        lines.append(LineInfo(str(line_id), text, start, dur, (analysis or {}).get("emotion", "neutral"), gestures))

    laugh = conn.execute(
        """SELECT EXISTS (SELECT 1 FROM clips c JOIN tracks t ON t.id = c.track_id
            WHERE t.scene_id = %s AND c.auto_source = 'reactions' AND c.params->>'name' = 'laugh')""",
        (scene_id,),
    ).fetchone()[0]
    has_bed = conn.execute(
        """SELECT EXISTS (SELECT 1 FROM clips c JOIN tracks t ON t.id = c.track_id
            WHERE t.scene_id = %s AND t.kind = 'bed' AND COALESCE(c.auto_source, '') <> 'sfx_suggest')""",
        (scene_id,),
    ).fetchone()[0]
    sounds = {
        r[0]: (r[1], r[2], r[3])
        for r in conn.execute(
            "SELECT key, id, duration_ms, tier FROM sound_items WHERE key IS NOT NULL AND workspace_id IS NULL"
        ).fetchall()
    }
    allowed = {k for k, (_, _, t) in sounds.items() if TIER_ORDER[t] <= TIER_ORDER.get(tier, 0)}
    plan = suggest(lines, position, scene_ms, list(bg_tags), has_bed, laugh, allowed)

    conn.execute(
        "DELETE FROM clips WHERE auto_source = 'sfx_suggest' AND track_id IN (SELECT id FROM tracks WHERE scene_id = %s)",
        (scene_id,),
    )
    tracks: dict[str, str] = {}
    for s in plan:
        sound_id, ms, _ = sounds[s["key"]]
        track = tracks.get(s["track"]) or tracks.setdefault(s["track"], _track(conn, scene_id, s["track"]))
        dur = s.get("loop_ms") or ms
        kind = {"sfx": "sfx", "bed": "bed", "music": "music"}[s["track"]]
        conn.execute(
            """INSERT INTO clips (track_id, start_ms, duration_ms, kind, ref_id, params, auto_source)
               VALUES (%s, %s, %s, %s, %s, %s, 'sfx_suggest')""",
            (track, s["start_ms"], max(1, dur), kind, sound_id,
             Jsonb({"sound_key": s["key"], "reason": s["reason"], "gain_db": 0, "loop": bool(s.get("loop_ms"))})),
        )
    conn.execute("UPDATE projects SET revision = revision + 1, updated_at = now() WHERE id = %s", (project_id,))
    conn.commit()
    return {"scene_id": scene_id, "suggested": len(plan), "sounds": [s["key"] for s in plan]}
