"""Opt-in integration check with local NGINX and Gunicorn."""

import base64
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import shutil
import socket
import ssl
import stat
import subprocess
from tempfile import TemporaryDirectory
from threading import Event
import time
import unittest
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from service import TECHNICAL_OPENING, TECHNICAL_READINGS, create_app
from synthesis_progress import HEARTBEAT_HEADER
from test_service import FixtureModel, URL, audible_wav, enrollment, wav_bytes
from write_ingress_auth import write_ingress_auth


FIXTURE_TOKEN = "synthetic-ingress-fixture-" + "test-token"
AUTH = {"Authorization": f"Bearer {FIXTURE_TOKEN}"}


class IngressFixtureModel(FixtureModel):
    def enroll_technical(self, opening, rate, transcript, recordings):
        return self.enroll(opening, rate, transcript)

    def synthesize(self, text, transcript, prompt, *, combined=False, temperature=0.75):
        if combined:
            return audible_wav()
        if text == "queued line":
            Path(os.environ["TEST_VOICE_STATE"]).with_name("synthesis-started").touch()
            time.sleep(7)
            return wav_bytes()
        return super().synthesize(text, transcript, prompt)


def fixture_app():
    return create_app(IngressFixtureModel(), os.environ["TEST_VOICE_STATE"], FIXTURE_TOKEN)


@unittest.skipUnless(os.environ.get("TEST_VOICE_INGRESS"), "set TEST_VOICE_INGRESS=1 for local proxy test")
class IngressTest(unittest.TestCase):
    def start(self, args, **options):
        process = subprocess.Popen(args, **options)

        def stop():
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()

        self.addCleanup(stop)
        return process

    def request(self, method, path, payload=None, *, headers=AUTH, first_event=None):
        data = None if payload is None else json.dumps(payload).encode()
        request = Request(self.base + path, data, {**headers, "Content-Type": "application/json"}, method=method)
        try:
            response = urlopen(request, timeout=15, context=self.tls)
        except HTTPError as error:
            response = error
        with response:
            first = b""
            if first_event is not None:
                first = response.readline()
                self.assertEqual(json.loads(first), {"heartbeat": True})
                first_event.set()
            return response.status, first + response.read()

    def test_http_lifecycle_through_private_socket(self):
        nginx = shutil.which("nginx")
        gunicorn = shutil.which("gunicorn")
        self.assertTrue(nginx and gunicorn, "Install NGINX and put the runtime virtualenv on PATH")
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.assertEqual(stat.S_IMODE(root.stat().st_mode), 0o700)
        sock = root / "gunicorn.sock"
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        self.base = f"https://127.0.0.1:{port}"
        certificate, key = root / "ingress.crt", root / "ingress.key"
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1",
             "-subj", "/CN=TermagDemoVoiceFixture", "-addext", "subjectAltName=IP:127.0.0.1",
             "-addext", "basicConstraints=critical,CA:FALSE", "-addext", "extendedKeyUsage=serverAuth",
             "-keyout", str(key), "-out", str(certificate)],
            check=True, stderr=subprocess.DEVNULL,
        )
        self.tls = ssl.create_default_context(cafile=str(certificate))
        config = root / "nginx.conf"
        auth_file = root / "ingress-auth.conf"
        write_ingress_auth(auth_file, FIXTURE_TOKEN)
        self.assertEqual(stat.S_IMODE(auth_file.stat().st_mode), 0o600)
        config.write_text(Path(__file__).with_name("nginx.conf").read_text().replace(
            "127.0.0.1:8795", f"127.0.0.1:{port}",
        ).replace("/run/termag-demo-voice/gunicorn.sock", str(sock))
         .replace("/run/termag-demo-voice/ingress.crt", str(certificate))
         .replace("/run/termag-demo-voice/ingress.key", str(key))
         .replace("/run/termag-demo-voice/ingress-auth.conf", str(auth_file)))
        proxy_args = [nginx, "-p", f"{root}/", "-c", str(config)]
        subprocess.run([*proxy_args, "-t"], check=True)
        worker = self.start(
            [gunicorn, "--config", "python:synthesis_progress", "--bind", f"unix:{sock}", "--umask", "0o077", "--workers", "1",
             "--worker-class", "sync", "--no-control-socket", "test_ingress:fixture_app()"],
            env={**os.environ, "TEST_VOICE_STATE": str(root / "profiles")},
        )
        proxy = self.start(proxy_args)
        for _ in range(100):
            self.assertIsNone(worker.poll())
            self.assertIsNone(proxy.poll())
            try:
                status, _ = self.request("GET", URL)
                if status == 200:
                    break
            except OSError:
                pass
            time.sleep(0.05)
        else:
            self.fail("Voice ingress did not become ready")
        self.assertEqual(stat.S_IMODE(sock.stat().st_mode) & 0o077, 0)
        # A client without the provisioned trust material cannot reach HTTP.
        with self.assertRaises(URLError) as untrusted:
            urlopen(self.base + URL, timeout=5, context=ssl.create_default_context())
        self.assertIsInstance(untrusted.exception.reason, ssl.SSLCertVerificationError)
        self.assertEqual(self.request("GET", URL, headers={})[0], 401)
        termag_cookie = {"Cookie": "__Host-termag.sid=fixture-session"}
        termag_bearer = {**termag_cookie, "Authorization": "Bearer fixture-termag-user"}
        for headers in (termag_cookie, termag_bearer):
            with self.subTest(credentials=tuple(headers)):
                self.assertEqual(self.request("GET", URL, headers=headers)[0], 401)
                self.assertEqual(self.request("PUT", URL, enrollment(), headers=headers)[0], 401)
                self.assertEqual(self.request("POST", URL + "/speech", {"text": "line"}, headers=headers)[0], 401)
                self.assertEqual(self.request("DELETE", URL, headers=headers)[0], 401)
        self.assertEqual(json.loads(self.request("GET", URL)[1]), {"status": "not_enrolled"})
        audio = wav_bytes(rate=48_000, seconds=30)
        self.assertEqual(self.request("PUT", URL, enrollment(audio=audio))[0], 200)
        with ThreadPoolExecutor(max_workers=1) as executor:
            first_event = Event()
            speech = executor.submit(self.request, "POST", URL + "/speech", {"text": "queued line"},
                                     headers={**AUTH, "Accept": "application/x-ndjson", HEARTBEAT_HEADER: "1"}, first_event=first_event)
            self.assertTrue(first_event.wait(3), "NGINX buffered the synthesis stream")
            deadline = time.monotonic() + 5
            while not (root / "synthesis-started").exists():
                self.assertLess(time.monotonic(), deadline, "Fixture synthesis did not start")
                time.sleep(0.02)
            self.assertEqual(self.request("GET", URL, headers={
                "Authorization": f"Bearer {FIXTURE_TOKEN.upper()}",
            })[0], 401)
            self.assertFalse(speech.done(), "Ingress rejection waited for the runtime worker")
            replacement = enrollment(transcript="Replacement", audio=audio)
            self.assertEqual(self.request("PUT", URL, replacement)[0], 200)
            status, stream = speech.result()
            self.assertEqual(status, 200)
            events = [json.loads(line) for line in stream.splitlines()]
            self.assertGreaterEqual(events.count({"heartbeat": True}), 2)
            self.assertEqual(base64.b64decode(events[-1]["audio"]), wav_bytes())
        self.assertEqual(self.request("POST", URL + "/speech", {"text": "line"}), (200, b"Replacement/line"))
        take = URL + "/styles/walkthrough"
        style_audio = wav_bytes(rate=48_000, seconds=36)
        self.assertEqual(self.request("PUT", take, enrollment(audio=style_audio))[0], 200)
        self.assertEqual(self.request("GET", take), (200, style_audio))
        # Six full readings cross the previous 18 MiB proxy ceiling.
        body = audible_wav(seconds=65)
        takes = [enrollment(text, body) for text in TECHNICAL_READINGS]
        takes[0]["opening"] = enrollment(TECHNICAL_OPENING, audible_wav())
        guided = URL + "/guided/" + "Q" * 32
        self.assertEqual(self.request("PUT", guided, {"takes": takes})[0], 200)
        self.assertEqual(self.request("PATCH", guided)[0], 200)
        self.assertEqual(self.request("DELETE", URL)[0], 204)
        self.assertEqual(json.loads(self.request("GET", URL)[1]), {"status": "not_enrolled"})
        self.assertEqual(list((root / "client-body").iterdir()), [])
