"""Worker loop: `toonforge-worker --types moderate,char_rig`. Render jobs are taken by the Node renderer (apps/renderer)."""
from __future__ import annotations

import argparse
import logging
import os
import signal
import time

import psycopg

from . import queue
from .characters import DesignError
from .rigging import RigError
from .voice import VoiceError
from .backgrounds import BackgroundError
from .audio import AudioError
from .handlers import HANDLERS, NotAvailableYet, PermanentError, on_final_failure
from .imagegen import ProviderNotConfigured
from .imagegen.openai_provider import ContentRefused, ProviderError

log = logging.getLogger("toonforge.worker")


def run_once(conn: psycopg.Connection, types: list[str]) -> bool:
    """Claims and runs one job. Returns False when the queue had nothing."""
    job = queue.claim(conn, types)
    if job is None:
        return False
    handler = HANDLERS.get(job.type)
    try:
        if handler is None:
            raise PermanentError(f"no handler for {job.type}")
        output = handler(conn, job)
        queue.succeed(conn, job, output)
        log.info("job %s %s succeeded", job.type, job.id)
    except ProviderError as err:
        conn.rollback()
        if queue.fail(conn, job, str(err), retryable=err.retryable):
            on_final_failure(conn, job)
        log.warning("job %s %s provider error: %s", job.type, job.id, err)
    except (NotAvailableYet, PermanentError, DesignError, RigError, VoiceError, AudioError, BackgroundError, ProviderNotConfigured, ContentRefused) as err:
        conn.rollback()
        queue.fail(conn, job, str(err), retryable=False)
        on_final_failure(conn, job)
        log.warning("job %s %s failed: %s", job.type, job.id, err)
    except Exception as err:  # noqa: BLE001 - any other error is retried
        conn.rollback()
        if queue.fail(conn, job, f"{type(err).__name__}: {err}", retryable=True):
            on_final_failure(conn, job)
        log.exception("job %s %s errored", job.type, job.id)
    return True


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--types", default=",".join(HANDLERS), help="comma-separated job types this worker takes")
    parser.add_argument("--idle-sleep", type=float, default=1.0)
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    types = [t for t in args.types.split(",") if t]
    url = os.environ.get("DATABASE_URL", "postgres://toonforge:toonforge@localhost:5432/toonforge")
    stopping = False

    def stop(*_: object) -> None:
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    with psycopg.connect(url) as conn:
        log.info("worker started for %s", ", ".join(types))
        while not stopping:
            if not run_once(conn, types):
                time.sleep(args.idle_sleep)


if __name__ == "__main__":
    main()
