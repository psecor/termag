"""Exercise the real HTTP service with a synthetic or permitted guided reading."""

import argparse
import base64
import hashlib
import io
import json
import os
import ssl
from pathlib import Path
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen
import uuid
import wave


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reference", type=Path)
    parser.add_argument("transcript")
    parser.add_argument("output", type=Path)
    parser.add_argument("--url", default="https://127.0.0.1:8795")
    parser.add_argument("--cacert", type=Path, help="Trusted ingress certificate or CA bundle")
    args = parser.parse_args()
    tls = ssl.create_default_context(cafile=args.cacert)
    token = os.environ["TERMAG_DEMO_VOICE_TOKEN"]
    profile = hashlib.sha256(uuid.uuid4().bytes).hexdigest()
    path = f"/v1/profiles/{profile}"

    def call(method, expected, *, suffix="", payload=None, authenticate=True):
        headers = {"Authorization": f"Bearer {token}"} if authenticate else {}
        body = None
        if payload is not None:
            headers["Content-Type"] = "application/json"
            body = json.dumps(payload).encode()
        req = Request(args.url.rstrip("/") + path + suffix, body, headers, method=method)
        start = time.monotonic()
        try:
            response = urlopen(req, timeout=185, context=tls)
        except HTTPError as error:
            response = error
        with response:
            if response.status != expected:
                raise RuntimeError(f"{method}{suffix} returned {response.status}, expected {expected}")
            print(f"{method}{suffix} {response.status} ({time.monotonic() - start:.2f}s)", flush=True)
            return response.read(2_000_000), response.headers.get_content_type()

    call("GET", 401, authenticate=False)
    assert json.loads(call("GET", 200)[0]) == {"status": "not_enrolled"}
    try:
        payload = {
            "audioWavBase64": base64.b64encode(args.reference.read_bytes()).decode(),
            "transcript": args.transcript,
        }
        assert json.loads(call("PUT", 200, payload=payload)[0]) == {"status": "ready"}
        assert json.loads(call("GET", 200)[0]) == {"status": "ready"}
        speech = {"text": "Open the project and select a feature to see its settings."}
        audio, mime = call("POST", 200, suffix="/speech", payload=speech)
        assert mime == "audio/wav"
        with wave.open(io.BytesIO(audio)) as wav:
            assert (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) == (1, 2, 24_000)
            assert wav.getnframes() > 0
            print(f"WAV mono PCM16 at 24000 Hz, {wav.getnframes() / 24_000:.2f}s")
        with args.output.open("xb") as output:
            output.write(audio)
    finally:
        call("DELETE", 204)
    assert json.loads(call("GET", 200)[0]) == {"status": "not_enrolled"}
    call("POST", 404, suffix="/speech", payload={"text": "Deleted profile"})


if __name__ == "__main__":
    main()
