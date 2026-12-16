"""Live smoke test for M2 voice and auto-acting, no database.

  OPENAI_API_KEY=... python -I scripts/live_voice.py OUT_DIR [--wav FILE "line text" "direction"]...

Without --wav it makes three test lines with OpenAI text-to-speech (a stand-in
for a person at a microphone; the app itself never uses TTS for character
voices in Phase 1). For each line it runs the real pipeline: clean-up with
each voice preset, Whisper word timings, and the acting pass. Writes the
cleaned WAVs, performance JSON files and summary.json to OUT_DIR.
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import sys
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))

from toonforge_workers.acting import perform  # noqa: E402
from toonforge_workers.audio import analyse, clean, decode  # noqa: E402
from toonforge_workers.transcribe import OpenAITranscriber  # noqa: E402

LINES = [
    ("Who ate my sandwich? I labelled it! It had my NAME on it!", "furious", "Speak like an angry, exasperated sitcom dad."),
    ("Ha ha, okay, okay, it was me. But in my defence, it was delicious.", "laughing", "Speak with a guilty laugh, cheeky and playful."),
    ("I just... I really thought we were friends.", "sad", "Speak slowly and sadly, with a sigh."),
]
PRESETS = ["natural", "deep", "squeaky", "robot"]


def tts(text: str, instructions: str) -> bytes:
    body = json.dumps({
        "model": os.environ.get("OPENAI_TTS_MODEL", "gpt-4o-mini-tts"),
        "voice": os.environ.get("OPENAI_TTS_VOICE", "alloy"),
        "input": text,
        "instructions": instructions,
        "response_format": "wav",
    }).encode()
    req = urllib.request.Request(
        os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/") + "/audio/speech",
        data=body,
        headers={"Authorization": f"Bearer {os.environ['OPENAI_API_KEY']}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.read()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--wav", nargs=3, action="append", metavar=("FILE", "TEXT", "DIRECTION"))
    args = ap.parse_args()
    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    samples = [(pathlib.Path(f).read_bytes(), t, d) for f, t, d in args.wav] if args.wav else [(tts(t, i), t, d) for t, d, i in LINES]
    stt = OpenAITranscriber()
    summary = []
    for n, (raw, text, direction) in enumerate(samples, 1):
        (out / f"line{n}_raw.wav").write_bytes(raw)
        for preset in PRESETS:
            wav = clean(raw, {"preset": preset})
            (out / f"line{n}_{preset}.wav").write_bytes(wav)
            p = analyse(decode(wav))
            heard, words = stt.transcribe(wav, text) if preset in ("natural", "robot") else (None, [])
            row = {"line": n, "preset": preset, "duration_ms": p.duration_ms}
            if words:
                for intensity in ("subtle", "normal", "extreme"):
                    doc = perform(p, words, text, direction, intensity, seed=f"{n}{preset}")
                    (out / f"line{n}_{preset}_{intensity}.json").write_text(json.dumps(doc, indent=1))
                row.update(
                    heard=heard,
                    words=len(words),
                    first_word_ms=words[0].start_ms,
                    last_word_ms=words[-1].end_ms,
                    emotion=doc["emotion"],
                    visemes=len(doc["visemes"]),
                    gestures=[g["name"] for g in doc["gestures"]],
                    voice_only_emotion=perform(p, words, text, None, "normal", seed="x")["emotion"],
                )
            summary.append(row)
            print(json.dumps(row))
    (out / "summary.json").write_text(json.dumps(summary, indent=1))


if __name__ == "__main__":
    main()
