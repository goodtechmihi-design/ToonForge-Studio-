"""Lazily built external services, replaceable in tests."""
from __future__ import annotations

from dataclasses import dataclass

from .imagegen import ImageProvider, provider_from_env
from .originality import LookalikeJudge, judge_from_env
from .storage import Storage, storage_from_env
from .transcribe import Transcriber, transcriber_from_env


@dataclass
class Services:
    storage: Storage
    images: ImageProvider
    judge: LookalikeJudge | None = None
    transcriber: Transcriber | None = None
    _transcriber_loaded: bool = False

    def lookalike(self) -> LookalikeJudge:
        if self.judge is None:
            self.judge = judge_from_env()
        return self.judge

    def speech(self) -> Transcriber | None:
        """The speech-to-text service, or None when TRANSCRIBER=none."""
        if self.transcriber is None and not self._transcriber_loaded:
            self.transcriber = transcriber_from_env()
        self._transcriber_loaded = True
        return self.transcriber


_services: Services | None = None


def get() -> Services:
    global _services
    if _services is None:
        _services = Services(storage=storage_from_env(), images=provider_from_env(), judge=judge_from_env())
    return _services


def set_services(s: Services | None) -> None:
    global _services
    _services = s
