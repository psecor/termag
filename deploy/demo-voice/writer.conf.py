import fcntl
import json
from pathlib import Path

ready = Path('/run/termag-demo-voice/sockets/writer-ready')


def post_worker_init(worker):
    from synthesis_progress import post_worker_init as init_synthesis

    init_synthesis(worker)
    # Readiness follows the initialized worker, including abrupt exits.
    worker.voice_readiness = ready.open('r+b' if ready.exists() else 'w+b')
    fcntl.flock(worker.voice_readiness, fcntl.LOCK_EX | fcntl.LOCK_NB)
    marker = worker.voice_readiness
    marker.write(json.dumps(worker.wsgi.config["VOICE_LANGUAGES"]).encode("utf-8"))
    marker.truncate()
    marker.flush()
