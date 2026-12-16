"""Lazily built external services, replaceable in tests."""
from __future__ import annotations

from dataclasses import dataclass

from .imagegen import ImageProvider, provider_from_env
from .storage import Storage, storage_from_env


@dataclass
class Services:
    storage: Storage
    images: ImageProvider


_services: Services | None = None


def get() -> Services:
    global _services
    if _services is None:
        _services = Services(storage=storage_from_env(), images=provider_from_env())
    return _services


def set_services(s: Services | None) -> None:
    global _services
    _services = s
