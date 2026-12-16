"""Auto-acting: turn a recorded line into a performance timeline for a rig.

Output format toonforge.performance/1:
  visemes      [{t0, t1, v}]             lip-sync mouth shapes
  expressions  [{t0, t1, name, weight}]  face, from tone, volume, pace and the line's direction
  gestures     [{t, name, ms}]           body acting on emphasis peaks
  head         [{t, tilt, nod}]          small head moves that follow pitch
  blinks       [t]                       idle blinks
  breath_ms    breathing period for the idle layer
"""
from __future__ import annotations

import hashlib
import random
import re
from dataclasses import asdict
from typing import Any

import numpy as np

from .audio import Prosody, semitone_spread
from .phonemes import Word, visemes_for_words, visemes_from_loudness

INTENSITY = {"subtle": 0.5, "normal": 1.0, "exaggerated": 1.5, "extreme": 2.0}

DIRECTION_WORDS = [
    (r"yell|shout|angry|furious|scream", "angry"),
    (r"laugh|giggl|chuckl", "laughing"),
    (r"cry|sob|weep", "crying"),
    (r"sad|sigh|mourn|depress", "sad"),
    (r"smug|sarcas|deadpan|snark", "smug"),
    (r"scared|afraid|terrif|whisper|nervous", "scared"),
    (r"shock|surpris|gasp|stunned", "shocked"),
    (r"confus|puzzl|unsure", "confused"),
    (r"happy|excit|cheer|delight|joy", "happy"),
]

GESTURE_FOR = {
    "angry": "point",
    "happy": "arm_wave",
    "laughing": "belly_laugh",
    "confused": "shrug",
    "sad": "slump",
    "crying": "face_in_hands",
    "smug": "arms_crossed",
    "scared": "recoil",
    "shocked": "hands_up",
    "neutral": "beat",
}


def emotion_from_direction(direction: str | None) -> str | None:
    if not direction:
        return None
    d = direction.lower()
    for pattern, name in DIRECTION_WORDS:
        if re.search(pattern, d):
            return name
    return None


POSITIVE = re.compile(r"\b(yay|woo+|love|great|awesome|amazing|thank|thanks|best|yes|hooray|congrat\w*|delicious|beautiful|perfect)\b", re.I)
NEGATIVE_SAD = re.compile(r"\b(sorry|miss|alone|lonely|thought we|never mind|sad|hurt|lost|gone|wish)\b", re.I)
FEAR = re.compile(r"\b(help|run|scared|afraid|what was that)\b", re.I)


def emotion_from_voice(p: Prosody, text: str, words_per_sec: float) -> tuple[str, float]:
    """Read of the line with no direction: returns (emotion, confidence 0..1).

    Wording and punctuation carry most of the signal (shouted caps, "!", "...",
    laughter, positive or sad words); the voice's energy, pitch range and pace
    decide between close calls. Live tests showed loudness alone can't tell a
    shout from excitement, so a bare loud line is never read as happy.
    """
    t = text.lower()
    if re.search(r"\b(ha[\s,!.]*){2,}|\bhehe|\blol\b", t):
        return "laughing", 0.8
    voiced = p.rms[p.rms > 0.12]
    energy = float(np.mean(voiced)) if voiced.size else 0.0
    spread = semitone_spread(p.pitch_hz)
    exclaim = text.count("!")
    shouted = bool(re.search(r"\b[A-Z]{3,}\b", text))
    positive = bool(POSITIVE.search(text))
    if (shouted or exclaim >= 2) and not positive:
        return "angry", min(1.0, 0.55 + energy / 3)
    if positive and (exclaim or spread >= 6):
        return "happy", min(1.0, 0.5 + spread / 30)
    if FEAR.search(text) and exclaim:
        return "scared", 0.5
    if NEGATIVE_SAD.search(text) or ("..." in text or "\u2026" in text) and words_per_sec < 2.8:
        return "sad", 0.5
    if text.strip().endswith("?"):
        return "confused", 0.4
    if positive:
        return "happy", 0.4
    return "neutral", 0.3


def emphasis_peaks(p: Prosody, min_gap_ms: int = 900, threshold: float = 0.75) -> list[int]:
    peaks, last = [], -min_gap_ms
    r = p.rms
    for i in range(1, len(r) - 1):
        t = i * p.frame_ms
        if r[i] >= threshold and r[i] >= r[i - 1] and r[i] >= r[i + 1] and t - last >= min_gap_ms:
            peaks.append(t)
            last = t
    return peaks


def perform(
    prosody: Prosody,
    words: list[Word],
    text: str,
    direction: str | None,
    intensity: str,
    seed: str,
) -> dict[str, Any]:
    k = INTENSITY.get(intensity, 1.0)
    dur = prosody.duration_ms
    rng = random.Random(int(hashlib.sha256(seed.encode()).hexdigest()[:8], 16))

    cues = visemes_for_words(words, dur) if words else visemes_from_loudness(prosody.rms.tolist(), prosody.frame_ms)
    spoken = (words[-1].end_ms - words[0].start_ms) / 1000 if words else max(dur / 1000, 0.1)
    wps = len(words) / spoken if words and spoken > 0 else 2.5

    voice_emotion, conf = emotion_from_voice(prosody, text, wps)
    hinted = emotion_from_direction(direction)
    emotion = hinted or voice_emotion
    weight = min(1.0, (0.9 if hinted else 0.4 + conf * 0.5) * k)

    expressions = []
    if emotion != "neutral":
        expressions.append({"t0": 0, "t1": dur, "name": emotion, "weight": round(weight, 2)})
    if text.strip().endswith("?") and emotion != "confused" and words:
        expressions.append({"t0": words[-1].start_ms, "t1": dur, "name": "confused", "weight": round(min(1.0, 0.5 * k), 2)})

    gesture = GESTURE_FOR.get(emotion, "beat")
    peaks = emphasis_peaks(prosody, min_gap_ms=int(900 / max(k, 0.5)), threshold=0.75 if k >= 1 else 0.85)
    budget = max(1, int(round(len(peaks) * min(1.0, 0.5 * k)))) if peaks else 0
    gestures = [{"t": t, "name": gesture if i == 0 else rng.choice([gesture, "beat"]), "ms": 700} for i, t in enumerate(peaks[:budget])]

    head = []
    voiced = prosody.pitch_hz[prosody.pitch_hz > 0]
    median = float(np.median(voiced)) if voiced.size else 0.0
    if median:
        step = max(1, 250 // prosody.frame_ms)
        for i in range(0, len(prosody.pitch_hz), step):
            f = float(prosody.pitch_hz[i])
            if f > 0:
                tilt = float(np.clip(12 * np.log2(f / median) / 12, -1, 1)) * 6 * k
                head.append({"t": i * prosody.frame_ms, "tilt": round(tilt, 2), "nod": 0})
    for t in peaks[:budget]:
        head.append({"t": t, "tilt": 0, "nod": round(0.6 * k, 2)})
    head.sort(key=lambda h: h["t"])

    blinks, t = [], rng.randint(400, 1500)
    while t < dur:
        blinks.append(t)
        t += rng.randint(2500, 5500)

    return {
        "format": "toonforge.performance/1",
        "duration_ms": dur,
        "emotion": emotion,
        "intensity": intensity,
        "visemes": [{"t0": c.start_ms, "t1": c.end_ms, "v": c.viseme} for c in cues],
        "expressions": expressions,
        "gestures": gestures,
        "head": head,
        "blinks": blinks,
        "breath_ms": 3600,
        "words": [asdict(w) for w in words],
    }
