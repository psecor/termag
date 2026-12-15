"""Progress, cancellation and worker liveness for voice synthesis."""

import base64
from contextvars import ContextVar
import json
import logging
import os
from queue import Empty, Queue
from threading import Event, Thread
from time import monotonic

from flask import Response

LOG = logging.getLogger(__name__)
MEDIA_TYPE = "application/x-ndjson"
# Callers opt into heartbeats explicitly. Readers from before this negotia-
# tion reject unknown events, so a mixed-version upgrade must get the plain
# phase stream.
HEARTBEAT_HEADER = "X-Termag-Voice-Heartbeat"
HEARTBEAT_SECONDS = 5
MODEL_IDLE_SECONDS = 240
CANCEL_GRACE_SECONDS = 10
_notify_worker = lambda: None
_checkpoint = ContextVar("synthesis_checkpoint", default=lambda: None)
_report = ContextVar("synthesis_progress", default=lambda phase: None)


class SynthesisCancelled(Exception):
    pass


def post_worker_init(worker):
    global _notify_worker
    _notify_worker = worker.notify


def checkpoint():
    _checkpoint.get()()


def report(phase):
    checkpoint()
    _report.get()(phase)


def progress_response(generate, *, streamed=True, heartbeat=False):
    def run_generation():
        events = Queue()
        cancelled = Event()
        last_progress = monotonic()

        def advance():
            nonlocal last_progress
            if cancelled.is_set():
                raise SynthesisCancelled
            last_progress = monotonic()

        def run():
            _checkpoint.set(advance)
            _report.set(lambda phase: events.put({"phase": phase}))
            try:
                report("preparing")
                result = generate()
                checkpoint()
                events.put(result)
            except SynthesisCancelled:
                return
            except Exception as error:
                LOG.error("Voice runtime failure (%s)", type(error).__name__)
                events.put(Response(status=500))

        # Flush headers before starting inference, so a dead queued client
        # cannot consume an entire model run when the writer reaches it.
        if streamed and heartbeat:
            yield {"heartbeat": True}
        worker = Thread(target=run, daemon=True)
        worker.start()
        try:
            while True:
                _notify_worker()
                if monotonic() - last_progress >= MODEL_IDLE_SECONDS:
                    LOG.error("Voice synthesis stopped making model progress")
                    yield Response(status=500)
                    return
                try:
                    event = events.get(timeout=HEARTBEAT_SECONDS)
                except Empty:
                    if streamed and heartbeat:
                        yield {"heartbeat": True}
                    continue
                yield event
                if isinstance(event, Response):
                    return
        finally:
            cancelled.set()
            worker.join(CANCEL_GRACE_SECONDS)
            if worker.is_alive():
                # A native model call can fail to return to a checkpoint.
                # Recycle the writer before it can accept another request.
                LOG.error("Voice synthesis did not stop after cancellation")
                os._exit(1)

    if not streamed:
        with_result = run_generation()
        try:
            for event in with_result:
                if isinstance(event, Response):
                    return event
        finally:
            with_result.close()

    def stream():
        events = run_generation()
        try:
            for event in events:
                if isinstance(event, Response):
                    event = ({"audio": base64.b64encode(event.get_data()).decode("ascii")}
                             if event.status_code == 200 else {
                                 "status": event.status_code,
                                 "trace": event.headers.get("X-Termag-Voice-Trace"),
                             })
                yield json.dumps(event) + "\n"
        finally:
            events.close()

    return Response(stream(), mimetype=MEDIA_TYPE, headers={"X-Accel-Buffering": "no"})
