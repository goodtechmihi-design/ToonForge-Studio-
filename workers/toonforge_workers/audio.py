"""Audio clean-up, voice effects and analysis for recordings.

Clean-up and effects run through FFmpeg so the same chain works in dev and on
workers. Analysis works on 16 kHz mono float samples with NumPy.
"""
from __future__ import annotations

import math
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

import numpy as np

# Pitch in semitones; extra FFmpeg filters per preset.
VOICE_PRESETS: dict[str, dict] = {
    "natural": {"semitones": 0, "extra": []},
    "deep": {"semitones": -4, "extra": ["bass=g=4"]},
    "squeaky": {"semitones": 7, "extra": ["treble=g=3"]},
    "kid": {"semitones": 5, "extra": []},
    "old_man": {"semitones": -2, "extra": ["vibrato=f=5.5:d=0.25", "highpass=f=180"]},
    "robot": {
        "semitones": 0,
        "extra": ["afftfilt=real='hypot(re,im)*sin(0)':imag='hypot(re,im)*cos(0)':win_size=512:overlap=0.75"],
    },
}


class AudioError(Exception):
    pass


def effect_filters(effect: dict | None) -> list[str]:
    """FFmpeg filters for a voice effect: {"preset": "deep", "pitch": -2, "age": 0}.

    `pitch` adds semitones on top of the preset; `age` (-1 younger .. +1 older)
    nudges pitch and adds a little vibrato for older voices.
    """
    effect = effect or {}
    preset = VOICE_PRESETS.get(str(effect.get("preset", "natural")), VOICE_PRESETS["natural"])
    semis = float(preset["semitones"]) + float(effect.get("pitch", 0) or 0)
    age = max(-1.0, min(1.0, float(effect.get("age", 0) or 0)))
    semis += -2.0 * age
    filters: list[str] = []
    if abs(semis) > 0.01:
        filters.append(f"rubberband=pitch={2 ** (max(-12.0, min(12.0, semis)) / 12):.5f}:formant=preserved")
    filters += preset["extra"]
    if age > 0.3:
        filters.append(f"vibrato=f=5:d={0.15 * age:.2f}")
    return filters


def clean_chain(effect: dict | None, denoise: bool = True, duration_s: float | None = None) -> str:
    chain = ["highpass=f=70", "lowpass=f=12000"]
    shifting = any(f.startswith("rubberband") for f in effect_filters(effect))
    if shifting and duration_s:
        # Pitch shifting can swallow the last few tens of ms; pad, then trim back to the take's length.
        chain.append("apad=pad_dur=0.5")
    if denoise:
        chain.append("afftdn=nr=12:nf=-35")
    chain += effect_filters(effect)
    if shifting and duration_s:
        chain.append(f"atrim=end={duration_s:.3f}")
    chain.append("loudnorm=I=-16:TP=-1.5:LRA=11")
    return ",".join(chain)


def ffmpeg(args: list[str]) -> None:
    proc = subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], capture_output=True, text=True)
    if proc.returncode != 0:
        raise AudioError(proc.stderr.strip()[-500:] or "ffmpeg failed")


def clean(raw: bytes, effect: dict | None, denoise: bool = True) -> bytes:
    """Returns a 48 kHz mono 16-bit WAV with noise reduction, the voice effect and loudness normalisation."""
    with tempfile.TemporaryDirectory() as d:
        src, dst = Path(d, "in"), Path(d, "out.wav")
        src.write_bytes(raw)
        duration_s = len(decode(raw, 8000)) / 8000
        ffmpeg(["-i", str(src), "-ac", "1", "-af", clean_chain(effect, denoise, duration_s), "-ar", "48000", "-c:a", "pcm_s16le", str(dst)])
        return dst.read_bytes()


def decode(audio: bytes, rate: int = 16000) -> np.ndarray:
    """Decodes any audio to mono float32 samples at `rate`."""
    with tempfile.TemporaryDirectory() as d:
        src = Path(d, "in")
        src.write_bytes(audio)
        proc = subprocess.run(
            ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(src), "-ac", "1", "-ar", str(rate), "-f", "f32le", "-"],
            capture_output=True,
        )
        if proc.returncode != 0:
            raise AudioError(proc.stderr.decode(errors="replace")[-500:])
        return np.frombuffer(proc.stdout, dtype=np.float32)


@dataclass
class Prosody:
    frame_ms: int
    rms: np.ndarray  # 0..1 normalised loudness per frame
    pitch_hz: np.ndarray  # 0 where unvoiced
    duration_ms: int


def analyse(samples: np.ndarray, rate: int = 16000, frame_ms: int = 20) -> Prosody:
    hop = int(rate * frame_ms / 1000)
    n = max(1, len(samples) // hop)
    frames = samples[: n * hop].reshape(n, hop) if len(samples) >= hop else np.zeros((1, hop), np.float32)
    rms = np.sqrt(np.mean(frames.astype(np.float64) ** 2, axis=1))
    peak = np.percentile(rms, 98) if rms.size else 0
    rms_n = np.clip(rms / peak, 0, 1) if peak > 1e-6 else np.zeros_like(rms)
    pitch = np.array([_pitch(f, rate) if r > 0.15 else 0.0 for f, r in zip(frames, rms_n)])
    return Prosody(frame_ms, rms_n.astype(np.float32), pitch.astype(np.float32), int(len(samples) * 1000 / rate))


def _pitch(frame: np.ndarray, rate: int, fmin: float = 70, fmax: float = 500) -> float:
    """Autocorrelation pitch estimate for one frame; 0 if unvoiced."""
    x = frame - frame.mean()
    if not np.any(x):
        return 0.0
    corr = np.correlate(x, x, mode="full")[len(x) - 1 :]
    lo, hi = int(rate / fmax), min(int(rate / fmin), len(corr) - 1)
    if hi <= lo:
        return 0.0
    lag = lo + int(np.argmax(corr[lo:hi]))
    if corr[0] <= 0 or corr[lag] / corr[0] < 0.3:
        return 0.0
    return rate / lag


def semitone_spread(pitch_hz: np.ndarray) -> float:
    voiced = pitch_hz[pitch_hz > 0]
    if voiced.size < 3:
        return 0.0
    st = 12 * np.log2(voiced / np.median(voiced))
    return float(np.percentile(st, 90) - np.percentile(st, 10))


def wav_duration_ms(samples: np.ndarray, rate: int = 16000) -> int:
    return int(math.ceil(len(samples) * 1000 / rate))
