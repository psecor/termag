"""Exercise the local Gunicorn entrypoints with a deliberately slow fixture model."""
import base64
import contextlib
import io
import http.client
import json
import os
from pathlib import Path
import socket
import stat
import subprocess
import tempfile
import time
import unittest
import wave
from concurrent.futures import ThreadPoolExecutor

from synthesis_progress import HEARTBEAT_HEADER


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__('localhost', timeout=20)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(self.timeout)
        self.sock.connect(str(self.path))


class LocalRuntimeTest(unittest.TestCase):
    def test_status_during_inference_and_writer_restart(self):
        with tempfile.TemporaryDirectory(prefix='voice-') as work, contextlib.ExitStack() as stack:
            directory = Path(work)
            run = directory / 'run'
            sockets = run / 'sockets'
            sockets.mkdir(parents=True)
            ready = sockets / 'writer-ready'
            token = 'local-fixture-token'
            (run / 'token').write_text(token + '\n')
            fixture = directory / 'qwen_model.py'
            fixture.write_text('''
import os
from pathlib import Path
import time
from service import create_app
from test_service import FixtureModel, wav_bytes
import synthesis_progress
synthesis_progress.HEARTBEAT_SECONDS = 0.1
synthesis_progress.MODEL_IDLE_SECONDS = 0.8
synthesis_progress.CANCEL_GRACE_SECONDS = 0.2
class Model(FixtureModel):
    languages = {"en": "English", "qwen-dutch": "dutch"}
    def synthesize(self, text, *_args, **_kwargs):
        Path(os.environ['FIXTURE_ACTIVE']).touch()
        synthesis_progress.report('generating')
        if text == 'stall':
            time.sleep(5)
        for _ in range(80):
            time.sleep(0.05)
            synthesis_progress.checkpoint()
        return wav_bytes()
def app_from_env():
    Path(os.environ['FIXTURE_BOOT']).write_text(str(os.getpid()))
    return create_app(Model(), os.environ['TERMAG_DEMO_VOICE_STATE'], os.environ['TERMAG_DEMO_VOICE_TOKEN'])
''')
            deploy = Path(__file__).resolve().parents[1] / 'deploy/demo-voice'
            launch = (deploy / 'start').read_text().replace('/usr/local/lib/termag/demo-voice', work)
            launch = launch.replace('--timeout 270', '--timeout 2')
            launch = launch.replace('/run/termag-demo-voice', str(run)).replace('/var/lib/termag-demo-voice/venv', str(Path(os.sys.executable).parent.parent))
            (directory / 'check-storage').write_text('#!/bin/sh\nexit 0\n')
            (directory / 'check-storage').chmod(0o700)
            (directory / 'writer.conf.py').write_text((deploy / 'writer.conf.py').read_text().replace('/run/termag-demo-voice', str(run)))
            state = directory / 'state'
            active = directory / 'active'
            boot = directory / 'boot'
            env = {**os.environ, 'PYTHONPATH': str(Path(__file__).resolve().parent),
                   'TERMAG_DEMO_VOICE_STATE': str(state), 'TERMAG_DEMO_VOICE_READY': str(ready),
                   'FIXTURE_ACTIVE': str(active), 'FIXTURE_BOOT': str(boot)}

            def start(kind):
                process = subprocess.Popen(['bash', '-c', launch, 'start', kind], env=env)
                stack.callback(stop, process)
                return process

            def stop(process):
                if process.poll() is None:
                    process.terminate()
                    process.wait(timeout=15)

            def wait_for(path):
                for _ in range(100):
                    if path.exists():
                        return
                    time.sleep(0.05)
                self.fail('local fixture did not become ready')

            def request(worker, profile, *, method='GET', suffix='', body=None, bearer=token, accept='application/json'):
                conn = UnixConnection(sockets / f'{worker}.sock')
                try:
                    conn.request(method, '/v1/profiles/' + profile + suffix, json.dumps(body) if body else None,
                                 {'Authorization': 'Bearer ' + bearer, 'Content-Type': 'application/json', 'Accept': accept,
                                  HEARTBEAT_HEADER: '1'})
                    response = conn.getresponse()
                    return response.status, response.read()
                finally:
                    conn.close()

            reader = start('status')
            self.assertIsNone(reader.poll())
            wait_for(sockets / 'status.sock')
            self.assertEqual(stat.S_IMODE((sockets / 'status.sock').stat().st_mode), 0o770)
            self.assertEqual(request('status', 'a' * 64)[0], 503)
            self.assertEqual(request('status', 'a' * 64, suffix='/languages')[0], 503)
            writer = start('runtime')
            wait_for(ready)
            self.assertEqual(stat.S_IMODE((sockets / 'writer.sock').stat().st_mode), 0o770)
            self.assertEqual(request('status', 'a' * 64, bearer='wrong')[0], 401)
            # Seed the fixture profile with the runtime's public enrollment contract.
            from test_service import enrollment
            self.assertEqual(request('writer', 'a' * 64, method='PUT', body=enrollment())[0], 200)
            stop(writer)
            self.assertEqual(request('status', 'a' * 64)[0], 503)
            start('runtime')
            for _ in range(100):
                code, result = request('status', 'a' * 64)
                if code == 200:
                    break
                time.sleep(0.05)
            self.assertEqual(json.loads(result), {'status': 'ready'})
            expected_languages = {"en": "English", "qwen-dutch": "dutch"}
            for worker in ('status', 'writer'):
                code, result = request(worker, 'a' * 64, suffix='/languages')
                self.assertEqual(code, 200)
                self.assertEqual(json.loads(result), expected_languages)
            code, result = request('status', 'qwen-dutch-' + 'a' * 64)
            self.assertEqual(code, 200)
            self.assertEqual(json.loads(result), {'language': 'qwen-dutch', 'readings': None,
                                                  'source': 'legacy', 'status': 'not_enrolled'})
            with ThreadPoolExecutor(max_workers=1) as pool:
                speech = pool.submit(request, 'writer', 'a' * 64, method='POST', suffix='/speech', body={'text': 'Test.'},
                                     accept='application/x-ndjson')
                wait_for(active)
                then = time.monotonic()
                self.assertEqual(json.loads(request('status', 'b' * 64)[1]), {'status': 'not_enrolled'})
                self.assertLess(time.monotonic() - then, 8)
                self.assertFalse(speech.done())
                status, stream = speech.result()
                self.assertEqual(status, 200)
                events = [json.loads(line) for line in stream.splitlines()]
                self.assertGreater(sum(event.get('heartbeat', False) for event in events), 20)
                self.assertGreaterEqual(time.monotonic() - then, 3)
                with wave.open(io.BytesIO(base64.b64decode(events[-1]['audio'])), 'rb') as wav:
                    self.assertGreater(wav.getnframes(), 0)
                self.assertEqual(json.loads(request('status', 'a' * 64)[1]), {'status': 'ready'})

            pid = boot.read_text()
            try:
                status, stream = request('writer', 'a' * 64, method='POST', suffix='/speech',
                                         body={'text': 'stall'}, accept='application/x-ndjson')
            except http.client.IncompleteRead as error:
                # The worker is intentionally recycled before the final chunk.
                status, stream = 200, error.partial
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(stream.splitlines()[-1])['status'], 500)
            for _ in range(100):
                if boot.read_text() != pid and request('status', 'a' * 64)[0] == 200:
                    break
                time.sleep(0.05)
            else:
                self.fail('writer did not recover after model inactivity')

            with contextlib.closing(UnixConnection(sockets / 'writer.sock')) as conn:
                conn.request('POST', '/v1/profiles/' + 'a' * 64 + '/speech', json.dumps({'text': 'cancel'}),
                             {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json',
                              'Accept': 'application/x-ndjson', HEARTBEAT_HEADER: '1'})
                with conn.getresponse() as response:
                    while json.loads(response.readline()).get('phase') != 'generating':
                        pass
            then = time.monotonic()
            self.assertEqual(request('writer', 'a' * 64, method='DELETE')[0], 204)
            self.assertLess(time.monotonic() - then, 2)
