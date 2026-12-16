"""Words with timestamps -> timed mouth shapes (visemes) for lip-sync.

Pronunciations come from the CMU Pronouncing Dictionary (via `pronouncing`);
unknown words fall back to simple spelling rules. Each word's phonemes share
the word's time span, weighted so vowels last longer than consonants.
"""
from __future__ import annotations

import re
from dataclasses import dataclass

import pronouncing

# ARPAbet phoneme -> viseme from the shared 12-shape set.
PHONEME_TO_VISEME = {
    "AA": "AI", "AE": "AI", "AH": "AI", "AY": "AI", "AW": "O", "EH": "E", "EY": "E", "IH": "E", "IY": "E",
    "ER": "E", "AO": "O", "OW": "O", "OY": "O", "UH": "U", "UW": "U",
    "M": "MBP", "B": "MBP", "P": "MBP", "F": "FV", "V": "FV", "L": "L", "W": "WQ", "R": "WQ",
    "TH": "CDGKNRSThYZ", "DH": "CDGKNRSThYZ", "S": "CDGKNRSThYZ", "Z": "CDGKNRSThYZ", "T": "CDGKNRSThYZ",
    "D": "CDGKNRSThYZ", "N": "CDGKNRSThYZ", "K": "CDGKNRSThYZ", "G": "CDGKNRSThYZ", "NG": "CDGKNRSThYZ",
    "Y": "CDGKNRSThYZ", "SH": "CDGKNRSThYZ", "ZH": "CDGKNRSThYZ", "CH": "CDGKNRSThYZ", "JH": "CDGKNRSThYZ",
    "HH": "etc",
}
VOWELS = {"AA", "AE", "AH", "AO", "AW", "AY", "EH", "ER", "EY", "IH", "IY", "OW", "OY", "UH", "UW"}

_SPELLING = [
    ("tion", ["SH", "AH", "N"]), ("ch", ["CH"]), ("sh", ["SH"]), ("th", ["TH"]), ("ph", ["F"]), ("oo", ["UW"]),
    ("ee", ["IY"]), ("ea", ["IY"]), ("ou", ["AW"]), ("ow", ["OW"]), ("ai", ["EY"]), ("ay", ["EY"]),
    ("a", ["AE"]), ("e", ["EH"]), ("i", ["IH"]), ("o", ["AA"]), ("u", ["AH"]), ("y", ["IY"]),
    ("b", ["B"]), ("c", ["K"]), ("d", ["D"]), ("f", ["F"]), ("g", ["G"]), ("h", ["HH"]), ("j", ["JH"]),
    ("k", ["K"]), ("l", ["L"]), ("m", ["M"]), ("n", ["N"]), ("p", ["P"]), ("q", ["K"]), ("r", ["R"]),
    ("s", ["S"]), ("t", ["T"]), ("v", ["V"]), ("w", ["W"]), ("x", ["K", "S"]), ("z", ["Z"]),
]


@dataclass(frozen=True)
class Word:
    text: str
    start_ms: int
    end_ms: int


@dataclass(frozen=True)
class Cue:
    start_ms: int
    end_ms: int
    viseme: str


def phonemes(word: str) -> list[str]:
    clean = re.sub(r"[^a-z']", "", word.lower())
    if not clean:
        return []
    found = pronouncing.phones_for_word(clean)
    if found:
        return [re.sub(r"\d", "", p) for p in found[0].split()]
    out: list[str] = []
    i = 0
    while i < len(clean):
        for spelling, phs in _SPELLING:
            if clean.startswith(spelling, i):
                out += phs
                i += len(spelling)
                break
        else:
            i += 1
    return out


def visemes_for_words(words: list[Word], duration_ms: int, min_cue_ms: int = 40) -> list[Cue]:
    """Timed visemes, with 'rest' in gaps longer than 120 ms and at the start and end."""
    cues: list[Cue] = []
    cursor = 0
    for w in words:
        if w.start_ms - cursor > 120:
            cues.append(Cue(cursor, w.start_ms, "rest"))
            cursor = w.start_ms
        phs = phonemes(w.text) or ["AH"]
        weights = [2.0 if p in VOWELS else 1.0 for p in phs]
        span = max(w.end_ms - w.start_ms, min_cue_ms)
        t = float(max(w.start_ms, cursor))
        for p, wt in zip(phs, weights):
            length = span * wt / sum(weights)
            vis = PHONEME_TO_VISEME.get(p, "etc")
            start, end = int(round(t)), int(round(t + length))
            if cues and cues[-1].viseme == vis:
                cues[-1] = Cue(cues[-1].start_ms, end, vis)
            elif end - start >= min_cue_ms or not cues:
                cues.append(Cue(start, end, vis))
            else:
                cues[-1] = Cue(cues[-1].start_ms, end, cues[-1].viseme)
            t += length
        cursor = int(round(t))
    if duration_ms > cursor:
        cues.append(Cue(cursor, duration_ms, "rest"))
    return cues


def visemes_from_loudness(rms: list[float], frame_ms: int) -> list[Cue]:
    """Fallback with no transcript: open the mouth with loudness."""
    cues: list[Cue] = []
    for i, r in enumerate(rms):
        vis = "rest" if r < 0.12 else "etc" if r < 0.35 else "E" if r < 0.6 else "AI"
        s, e = i * frame_ms, (i + 1) * frame_ms
        if cues and cues[-1].viseme == vis:
            cues[-1] = Cue(cues[-1].start_ms, e, vis)
        else:
            cues.append(Cue(s, e, vis))
    return cues
