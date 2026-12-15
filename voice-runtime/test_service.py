import base64
import io
import json
from unittest.mock import patch
import sqlite3
import struct
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
import wave

from service import GUIDED_READINGS, MINUTE_READINGS, TECHNICAL_OPENING, TECHNICAL_READINGS, VOICE_SAMPLE, PreviewIncomplete, SceneTooLong, create_app, create_status_app, decode_wav
from synthesis_progress import HEARTBEAT_HEADER, MEDIA_TYPE, report

PROFILE = "ab" * 32
OTHER = "cd" * 32
URL = f"/v1/profiles/{PROFILE}"
OTHER_URL = f"/v1/profiles/{OTHER}"
AUTH = {"Authorization": "Bearer fixture"}


def wav_bytes(rate=16_000, seconds=3, width=2, channels=1, sample=None):
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setparams((channels, width, rate, 0, "NONE", ""))
        wav.writeframes((sample or bytes(width)) * (rate * seconds * channels))
    return output.getvalue()


def audible_wav(rate=24_000, seconds=3, pair=b"\x80\x00\x80\x01"):
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setparams((1, 2, rate, 0, "NONE", ""))
        wav.writeframes(pair * (rate * seconds // 2))
    return output.getvalue()


def enrollment(transcript="Guided reading", audio=None):
    return {"transcript": transcript,
            "audioWavBase64": base64.b64encode(wav_bytes() if audio is None else audio).decode()}


class FixtureModel:
    calls = 0

    def enroll(self, pcm, rate, transcript):
        self.calls += 1
        if transcript == "Fail extraction":
            raise ValueError("private reference details")
        return b"prompt:" + transcript.encode()

    def enroll_minute(self, pcm, rate, transcript, speaker_pcm, speaker_rate):
        return self.enroll(pcm, rate, transcript)

    def synthesize(self, text, transcript, prompt, *, combined=False, temperature=0.75):
        self.calls += 1
        if text == "At the frame limit":
            raise SceneTooLong
        assert prompt == b"prompt:" + transcript.encode()
        return transcript.encode() + b"/" + text.encode()

    def preview(self, text, transcript, prompt, trace, *, combined=False, temperature=0.75):
        if text == "Incomplete":
            raise PreviewIncomplete
        return self.synthesize(text, transcript, prompt, combined=combined, temperature=temperature)


class RuntimeTest(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.model = FixtureModel()
        self.client = create_app(self.model, self.directory, "fixture").test_client()

    def test_status_reader_never_creates_state(self):
        missing = self.directory / "unmounted"
        reader = create_status_app(missing, "fixture").test_client()
        self.assertEqual(reader.get(URL).status_code, 401)
        self.assertEqual(reader.get(URL, headers=AUTH).status_code, 503)
        self.assertFalse(missing.exists())
        reader = create_status_app(self.directory, "fixture").test_client()
        self.assertEqual(reader.put(URL, headers=AUTH, json=enrollment()).status_code, 405)
        self.assertEqual(reader.get(URL, headers=AUTH).json, {"status": "not_enrolled"})
        self.assertEqual(self.client.put(URL, headers=AUTH, json=enrollment()).status_code, 200)
        self.assertEqual(reader.get(URL, headers=AUTH).json, {"status": "ready"})

    def test_expired_mutations_preserve_the_existing_profile(self):
        self.assertEqual(self.client.put(URL, headers=AUTH, json=enrollment("first")).status_code, 200)
        deadline = {**AUTH, "X-Termag-Voice-Mutation-Deadline": "1000000000000"}
        self.assertEqual(self.client.delete(URL, headers=deadline).status_code, 408)
        self.assertEqual(self.client.put(URL, headers=deadline, json=enrollment("replacement")).status_code, 408)
        self.assertEqual(self.speech(URL).data, b"first/line")

    def test_enrollment_that_outlasts_deadline_does_not_commit(self):
        with patch("service.time.time_ns", side_effect=[1_700_000_000_000_000_000, 1_700_000_000_002_000_000]):
            deadline = {**AUTH, "X-Termag-Voice-Mutation-Deadline": "1700000000001"}
            result = self.client.put(URL, headers=deadline, json=enrollment("late"))
        self.assertEqual(result.status_code, 408)
        self.assertEqual(self.client.get(URL, headers=AUTH).json, {"status": "not_enrolled"})

    def test_delete_rolls_back_if_sqlite_work_outlasts_deadline(self):
        self.assertEqual(self.client.put(URL, headers=AUTH, json=enrollment("first")).status_code, 200)
        with patch("service.time.time_ns", side_effect=[1_700_000_000_000_000_000, 1_700_000_000_002_000_000]):
            deadline = {**AUTH, "X-Termag-Voice-Mutation-Deadline": "1700000000001"}
            result = self.client.delete(URL, headers=deadline)
        self.assertEqual(result.status_code, 408)
        self.assertEqual(result.headers.get("X-Termag-Voice-Mutation-Expired"), "1")
        self.assertEqual(self.speech(URL).data, b"first/line")

    def test_auth_and_ids(self):
        for method, url in [("GET", URL), ("PUT", URL), ("DELETE", URL), ("POST", URL + "/speech")]:
            self.assertEqual(self.client.open(url, method=method).status_code, 401)
        self.assertEqual(self.client.get(URL, headers={"Authorization": "Bearer wrong"}).status_code, 401)
        for profile in [PROFILE.upper(), "abcd", "g" * 64]:
            self.assertEqual(self.client.get(f"/v1/profiles/{profile}", headers=AUTH).status_code, 404)
        self.assertEqual(self.model.calls, 0)

    def test_durable_lifecycle_and_speaker_isolation(self):
        self.assertEqual(self.client.get(URL, headers=AUTH).json, {"status": "not_enrolled"})
        self.assertEqual(self.client.put(URL, headers=AUTH, json=enrollment("first")).json, {"status": "ready"})
        self.assertEqual(self.client.post(OTHER_URL + "/speech", headers=AUTH, json={"text": "line"}).status_code, 404)
        self.assertEqual(self.client.put(OTHER_URL, headers=AUTH, json=enrollment("second")).status_code, 200)

        self.client = create_app(FixtureModel(), self.directory, "fixture").test_client()
        self.assertEqual(self.client.get(URL, headers=AUTH).json, {"status": "ready"})
        self.assertEqual(self.speech(URL).data, b"first/line")
        self.assertEqual(self.speech(OTHER_URL).data, b"second/line")
        self.assertEqual(self.client.put(URL, headers=AUTH, json=enrollment("replacement")).status_code, 200)
        self.assertEqual(self.speech(URL).data, b"replacement/line")
        self.assertEqual(self.speech(URL).mimetype, "audio/wav")
        self.assertEqual(self.speech(URL).headers["Cache-Control"], "no-store")
        for _ in range(2):
            self.assertEqual(self.client.delete(URL, headers=AUTH).status_code, 204)
        self.assertEqual(self.client.get(URL, headers=AUTH).json, {"status": "not_enrolled"})
        self.assertEqual(self.speech(URL).status_code, 404)
        self.assertEqual(self.speech(OTHER_URL).data, b"second/line")
        self.assertNotIn(b"prompt:replacement", (self.directory / "profiles.sqlite3").read_bytes())

    def test_request_temperature_defaults_and_validation(self):
        self.client.put(URL, headers=AUTH, json=enrollment("first"))
        with patch.object(self.model, "synthesize", wraps=self.model.synthesize) as model:
            self.assertEqual(self.speech(URL).status_code, 200)
            self.assertEqual(model.call_args.kwargs["temperature"], 0.75)
            for endpoint in ("speech", "preview"):
                response = self.client.post(URL + "/" + endpoint, headers=AUTH,
                                            json={"text": "line", "temperature": 1.2})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(model.call_args.kwargs["temperature"], 1.2)
            for invalid in (True, None, "0.75", 0.59, 1.35, 0.77, float("nan"), float("inf")):
                response = self.client.post(URL + "/speech", headers=AUTH,
                                            json={"text": "line", "temperature": invalid})
                self.assertEqual(response.status_code, 400)
            self.assertEqual(model.call_count, 3)

    def test_frame_limit_returns_error_instead_of_audio(self):
        self.client.put(URL, headers=AUTH, json=enrollment())
        response = self.client.post(URL + "/speech", headers=AUTH, json={"text": "At the frame limit"})
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.mimetype, "application/json")
        self.assertEqual(self.speech(URL).status_code, 200)

    def test_preview_uses_enrolled_prompt_and_reports_incomplete(self):
        self.client.put(URL, headers=AUTH, json=enrollment("first"))
        response = self.client.post(URL + "/preview", headers=AUTH, json={"text": "Fixed sentence"})
        self.assertEqual(response.data, b"first/Fixed sentence")
        response = self.client.post(URL + "/preview", headers=AUTH, json={"text": "Incomplete"})
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.json, {"error": "The voice preview did not finish"})
        self.assertRegex(response.headers["X-Termag-Voice-Trace"], r"^[0-9a-f]{12}$")
        self.assertEqual(self.client.post(OTHER_URL + "/preview", headers=AUTH, json={"text": "Fixed sentence"}).status_code, 404)

    def test_opt_in_stream_reports_phases_and_a_terminal_result(self):
        self.client.put(URL, headers=AUTH, json=enrollment("fixture"))
        synthesize = self.model.synthesize

        def observe(*args, **kwargs):
            report("generating")
            report("rendering")
            return synthesize(*args, **kwargs)

        self.model.synthesize = observe
        headers = {**AUTH, "Accept": MEDIA_TYPE, HEARTBEAT_HEADER: "1"}
        response = self.client.post(URL + "/speech", headers=headers, json={"text": "line"})
        self.assertEqual(response.mimetype, MEDIA_TYPE)
        self.assertEqual(response.headers["Cache-Control"], "no-store")
        self.assertEqual([json.loads(line) for line in response.data.splitlines()], [
            {"heartbeat": True}, {"phase": "preparing"}, {"phase": "generating"}, {"phase": "rendering"},
            {"audio": base64.b64encode(b"fixture/line").decode()},
        ])
        # A reader from before heartbeat negotiation gets only the legacy events.
        legacy = [json.loads(line) for line in self.client.post(
            URL + "/speech", headers={**AUTH, "Accept": MEDIA_TYPE}, json={"text": "line"},
        ).data.splitlines()]
        self.assertFalse([event for event in legacy if event.get("heartbeat")])
        self.assertEqual(legacy[0], {"phase": "preparing"})
        self.assertEqual(legacy[-1], {"audio": base64.b64encode(b"fixture/line").decode()})
        failure = self.client.post(URL + "/preview", headers=headers, json={"text": "Incomplete"})
        events = [json.loads(line) for line in failure.data.splitlines()]
        self.assertEqual(events[1], {"phase": "preparing"})
        self.assertEqual(events[-1]["status"], 422)
        self.assertRegex(events[-1]["trace"], r"^[0-9a-f]{12}$")

    def speech(self, url):
        return self.client.post(url + "/speech", headers=AUTH, json={"text": "line"})

    def test_failed_replacement_keeps_old_prompt(self):
        self.client.put(URL, headers=AUTH, json=enrollment("original"))
        response = self.client.put(URL, headers=AUTH, json=enrollment("Fail extraction"))
        self.assertEqual(response.status_code, 500)
        self.assertNotIn(b"private reference", response.data)
        self.assertEqual(self.speech(URL).data, b"original/line")

    def test_style_lifecycle_isolated_and_atomic(self):
        styles_url = URL + "/styles"
        take = styles_url + "/walkthrough"
        other_take = styles_url + "/story"
        audio = wav_bytes(seconds=32)
        first = self.client.put(take, headers=AUTH, json=enrollment("ordered reading", audio))
        expected = {"quick": False, "active": "walkthrough", "styles": ["walkthrough"]}
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.json, {"status": "ready", "previewUnchanged": False, **expected})
        self.assertEqual(self.client.get(styles_url, headers=AUTH).json, expected)
        self.assertEqual(self.client.put(other_take, headers=AUTH, json=enrollment("second reading")).json["previewUnchanged"], True)
        self.assertEqual(self.client.put(take, headers=AUTH, json=enrollment(audio=wav_bytes(seconds=37))).status_code, 400)
        self.assertEqual(self.client.put(take, headers=AUTH, json=enrollment("Fail extraction")).status_code, 500)
        self.client = create_app(FixtureModel(), self.directory, "fixture").test_client()
        self.assertEqual(self.client.get(take, headers=AUTH).data, audio)
        self.assertEqual(self.client.get(take, headers=AUTH).headers["Cache-Control"], "no-store")
        self.assertEqual(self.client.get(OTHER_URL + "/styles/walkthrough", headers=AUTH).status_code, 404)
        self.assertEqual(self.client.get(take).status_code, 401)
        self.assertEqual(self.speech(URL).data, b"ordered reading/line")
        self.assertEqual(self.client.post(URL + "/preview", headers=AUTH, json={"text": "sample"}).data,
                         b"ordered reading/sample")
        self.assertEqual(self.client.put(take, headers=AUTH, json=enrollment("retry works")).json["previewUnchanged"], False)
        self.assertEqual(self.speech(URL).data, b"retry works/line")
        self.assertEqual(self.client.put(URL, headers=AUTH, json=enrollment("quick")).status_code, 200)
        self.assertEqual(self.speech(URL).data, b"quick/line")
        self.assertEqual(self.client.patch(styles_url, headers=AUTH, json={"style": "story"}).status_code, 200)
        self.assertEqual(self.speech(URL).data, b"second reading/line")
        self.assertEqual(self.client.delete(take, headers=AUTH).json["previewUnchanged"], True)
        removed = self.client.delete(other_take, headers=AUTH).json
        self.assertEqual(removed["active"], "quick")
        self.assertFalse(removed["previewUnchanged"])
        self.assertEqual(self.client.get(other_take, headers=AUTH).status_code, 404)
        self.assertEqual(self.client.delete(URL, headers=AUTH).status_code, 204)
        self.assertEqual(self.client.get(styles_url, headers=AUTH).json, {"quick": False, "active": None, "styles": []})
        self.assertEqual(self.client.get(take, headers=AUTH).status_code, 404)
        self.assertNotIn(b"prompt:retry works", (self.directory / "profiles.sqlite3").read_bytes())

    def test_style_mutations_that_outlast_deadline_preserve_saved_take(self):
        take = URL + "/styles/walkthrough"
        self.assertEqual(self.client.put(take, headers=AUTH, json=enrollment("original")).status_code, 200)
        deadline = {**AUTH, "X-Termag-Voice-Mutation-Deadline": "1700000000001"}
        before, after = 1_700_000_000_000_000_000, 1_700_000_000_002_000_000
        with patch("service.time.time_ns", side_effect=[before, before, after]):
            replacement = self.client.put(take, headers=deadline, json=enrollment("late"))
        with patch("service.time.time_ns", side_effect=[before, after]):
            deletion = self.client.delete(take, headers=deadline)
        for result in (replacement, deletion):
            self.assertEqual(result.status_code, 408)
            self.assertEqual(result.headers["X-Termag-Voice-Mutation-Expired"], "1")
        self.assertEqual(self.speech(URL).data, b"original/line")

    def test_style_selection_deadline_preserves_active_reference(self):
        styles = URL + "/styles"
        for style in ("walkthrough", "story"):
            self.assertEqual(self.client.put(f"{styles}/{style}", headers=AUTH, json=enrollment(style)).status_code, 200)
        deadline = {**AUTH, "X-Termag-Voice-Mutation-Deadline": "1700000000001"}
        before, after = 1_700_000_000_000_000_000, 1_700_000_000_002_000_000
        for readings in ([after], [before, after]):
            with patch("service.time.time_ns", side_effect=readings):
                result = self.client.patch(styles, headers=deadline, json={"style": "story"})
            self.assertEqual(result.status_code, 408)
            self.assertEqual(result.headers["X-Termag-Voice-Mutation-Expired"], "1")
            self.assertEqual(self.speech(URL).data, b"walkthrough/line")

    def test_comparison_database_preserves_active_voice_and_scrubs_retired_prompts(self):
        path = self.directory / "profiles.sqlite3"
        self.client.put(URL, headers=AUTH, json=enrollment("Old Quick"))
        self.client.put(OTHER_URL, headers=AUTH, json=enrollment("Other Quick"))
        with sqlite3.connect(path) as db:
            db.execute("""CREATE TABLE combined_references (
                id TEXT PRIMARY KEY, clips TEXT, transcript TEXT, prompt BLOB, active INTEGER)""")
            db.execute("""CREATE TABLE reference_candidates (
                id TEXT PRIMARY KEY, token TEXT, clips TEXT, transcript TEXT, prompt BLOB)""")
            db.execute("INSERT INTO combined_references VALUES (?, '[]', 'Sample pair', ?, 1)",
                       (PROFILE, b"active-pair-prompt"))
            db.execute("INSERT INTO combined_references VALUES (?, '[]', 'Inactive', ?, 0)",
                       (OTHER, b"retired-inactive-prompt"))
            db.execute("INSERT INTO reference_candidates VALUES (?, 'token', '[]', 'Uncommitted', ?)",
                       (PROFILE, b"retired-candidate-prompt"))
        self.client = create_app(self.model, self.directory, "fixture").test_client()
        self.client = create_app(self.model, self.directory, "fixture").test_client()
        self.assertEqual(self.client.get(URL + "/styles", headers=AUTH).json["active"], "guided")
        with patch.object(self.model, "synthesize", return_value=audible_wav()) as synthesize:
            self.assertEqual(self.speech(URL).status_code, 200)
            synthesize.assert_called_once_with("line", "Sample pair", b"active-pair-prompt", combined=True, temperature=0.75)
        self.assertEqual(self.speech(OTHER_URL).data, b"Other Quick/line")
        self.assertNotIn(b"retired-inactive-prompt", path.read_bytes())
        self.assertNotIn(b"retired-candidate-prompt", path.read_bytes())
        self.assertEqual(self.client.delete(URL, headers=AUTH).status_code, 204)
        self.assertEqual(self.speech(URL).status_code, 404)
        self.assertNotIn(b"active-pair-prompt", path.read_bytes())

    def test_guided_enrollment_pairs_mixed_rate_audio_in_order_and_saves_only_after_sample(self):
        self.client.put(URL + "/styles/walkthrough", headers=AUTH, json=enrollment("Old extended"))
        path = URL + "/guided/" + "A" * 32
        other_path = OTHER_URL + "/guided/" + "A" * 32
        first = audible_wav(16_000)
        second = audible_wav(pair=b"\x60\x00\x60\x01")
        takes = [enrollment(text, wav) for text, wav in zip(GUIDED_READINGS, (first, second))]
        transcript = " ".join(GUIDED_READINGS)
        with patch.object(self.model, "enroll", wraps=self.model.enroll) as enroll, \
                patch.object(self.model, "synthesize", return_value=first) as synthesize:
            incomplete = self.client.put(path, headers=AUTH, json={"takes": takes[:1]})
            self.assertEqual(incomplete.status_code, 400)
            self.assertEqual(self.client.put(path, headers=AUTH, json={"takes": takes[::-1]}).status_code, 409)
            self.assertEqual(self.client.put(path, headers=AUTH, json={"takes": takes}).data, first)
            enroll.assert_called_once()
            pcm, rate, text = enroll.call_args.args
            self.assertEqual((rate, text), (24_000, transcript))
            self.assertEqual(len(pcm), 309_600)
            self.assertEqual(pcm[144_000:165_600], bytes(21_600))
            self.assertEqual(pcm[165_600:], decode_wav(second)[0])
            self.assertNotEqual(pcm[:144_000], decode_wav(second)[0])
            synthesize.assert_called_once_with(VOICE_SAMPLE, transcript, b"prompt:" + transcript.encode(), combined=True, temperature=0.75)
        self.assertEqual(self.speech(URL).data, b"Old extended/line")
        self.assertEqual(self.client.patch(other_path, headers=AUTH).status_code, 404)
        self.assertEqual(self.client.patch(path, headers=AUTH).status_code, 200)
        self.assertEqual(self.client.patch(path, headers=AUTH).status_code, 404)
        self.client = create_app(self.model, self.directory, "fixture").test_client()
        self.assertEqual(self.client.get(URL, headers=AUTH).json, {"status": "ready"})
        with patch.object(self.model, "synthesize", return_value=second) as synthesize:
            self.assertEqual(self.speech(URL).data, second)
            synthesize.assert_called_once_with("line", transcript, b"prompt:" + transcript.encode(), combined=True, temperature=0.75)
        self.assertEqual(self.client.delete(URL, headers=AUTH).status_code, 204)
        self.assertEqual(self.speech(URL).status_code, 404)
        self.assertNotIn(transcript.encode(), (self.directory / "profiles.sqlite3").read_bytes())

    def test_minute_enrollment_selects_a_later_complete_reading_and_saves_that_prompt(self):
        path = URL + "/guided/" + "C" * 32
        recordings = [audible_wav(seconds=seconds) for seconds in (10, 10, 10, 21, 8, 12)]
        takes = [enrollment(text, wav) for text, wav in zip(MINUTE_READINGS, recordings)]
        chosen = MINUTE_READINGS[4]
        with patch.object(self.model, "enroll_minute", wraps=self.model.enroll_minute) as enroll, \
                patch.object(self.model, "synthesize", return_value=recordings[4]) as synthesize:
            self.assertEqual(self.client.put(path, headers=AUTH, json={"takes": takes[:-1]}).status_code, 400)
            self.assertEqual(self.client.put(path, headers=AUTH, json={"takes": takes[::-1]}).status_code, 409)
            silent = [*takes[:-1], enrollment(MINUTE_READINGS[-1])]
            self.assertEqual(self.client.put(path, headers=AUTH, json={"takes": silent}).status_code, 400)
            # An expired mutation deadline must not apply to sample generation.
            headers = {**AUTH, "Accept": MEDIA_TYPE, "X-Termag-Voice-Mutation-Deadline": "1000000000000"}
            response = self.client.put(path, headers=headers, json={"takes": takes})
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.mimetype, MEDIA_TYPE)
            events = [json.loads(line) for line in response.data.splitlines()]
            self.assertIn({"phase": "preparing"}, events)
            self.assertEqual(base64.b64decode(events[-1]["audio"]), recordings[4])
            joined = (b"\0" * (2 * 10_800)).join(decode_wav(recording)[0] for recording in recordings)
            enroll.assert_called_once_with(decode_wav(recordings[4])[0], 24_000, chosen, joined, 24_000)
            self.assertEqual(self.speech(URL).status_code, 404)
            self.assertEqual(self.client.patch(OTHER_URL + "/guided/" + "C" * 32, headers=AUTH).status_code, 404)
            self.assertEqual(self.client.patch(path, headers=AUTH).status_code, 200)
            self.assertEqual(self.speech(URL).status_code, 200)
            synthesize.assert_called_with("line", chosen, b"prompt:" + chosen.encode(), combined=True, temperature=0.75)
            with patch.object(self.model, "enroll_minute", side_effect=PreviewIncomplete):
                self.assertEqual(self.client.put(path, headers=AUTH, json={"takes": takes}).status_code, 422)
            self.assertEqual(self.client.patch(path, headers=AUTH).status_code, 404)
            self.assertEqual(self.speech(URL).status_code, 200)
            self.assertEqual(self.client.delete(URL, headers=AUTH).status_code, 204)
            self.assertEqual(self.speech(URL).status_code, 404)

    def test_technical_enrollment_validates_every_recording_and_stages_the_exact_opening(self):
        path = URL + "/guided/" + "H" * 32
        opening = audible_wav(seconds=2)
        audio = audible_wav(seconds=45)
        takes = [enrollment(text, audio) for text in TECHNICAL_READINGS]
        takes[0]["opening"] = enrollment(TECHNICAL_OPENING, opening)
        with patch.object(self.model, "enroll_technical", create=True, return_value=b"prompt") as enroll, \
                patch.object(self.model, "synthesize", return_value=opening) as synthesize:
            wrong_opening = [{**takes[0], "opening": enrollment("Wrong opening", opening)}, *takes[1:]]
            self.assertEqual(self.client.put(path, headers=AUTH, json={"takes": wrong_opening}).status_code, 409)
            silent = [*takes[:-1], enrollment(TECHNICAL_READINGS[-1], wav_bytes(rate=24_000))]
            self.assertEqual(self.client.put(path, headers=AUTH, json={"takes": silent}).status_code, 400)
            wrong_rate = [*takes[:-1], enrollment(TECHNICAL_READINGS[-1], audible_wav(rate=48_000))]
            self.assertEqual(self.client.put(path, headers=AUTH, json={"takes": wrong_rate}).status_code, 400)
            enroll.assert_not_called()
            self.assertEqual(self.client.put(path, headers=AUTH, json={"takes": takes, "temperature": 1.2}).status_code, 200)
            reference, rate, transcript, bodies = enroll.call_args.args
            self.assertEqual((reference, rate, transcript), (decode_wav(opening, min_seconds=2)[0], 24_000, TECHNICAL_OPENING))
            self.assertEqual(bodies, [decode_wav(audio, max_seconds=150)[0]] * 6)
            synthesize.assert_called_once_with(VOICE_SAMPLE, TECHNICAL_OPENING, b"prompt", combined=True, temperature=1.2)
            self.assertEqual(self.speech(URL).status_code, 404)
            self.assertEqual(self.client.patch(path, headers=AUTH).status_code, 200)
            self.assertEqual(self.client.get(URL, headers=AUTH).headers["X-Termag-Voice-Readings"], "technical-v1")
            self.assertEqual(self.speech(URL).status_code, 200)
            synthesize.assert_called_with("line", TECHNICAL_OPENING, b"prompt", combined=True, temperature=0.75)

    def test_silent_sample_and_silent_narration_are_rejected_cancel_preserves_quick(self):
        self.client.put(URL, headers=AUTH, json=enrollment("Old Quick"))
        path = URL + "/guided/" + "B" * 32
        audible = audible_wav()
        takes = [enrollment(text, audible_wav(seconds=10)) for text in GUIDED_READINGS]
        with patch.object(self.model, "synthesize", return_value=wav_bytes(24_000)):
            self.assertEqual(self.client.put(path, headers=AUTH, json={"takes": takes}).status_code, 422)
            streamed = self.client.put(path, headers={**AUTH, "Accept": MEDIA_TYPE}, json={"takes": takes})
            self.assertEqual([json.loads(line) for line in streamed.data.splitlines()][-1], {"status": 422, "trace": None})
            self.assertEqual(self.client.patch(path, headers=AUTH).status_code, 404)
        with patch.object(self.model, "synthesize", return_value=audible):
            self.assertEqual(self.client.put(path, headers=AUTH, json={"takes": takes}).status_code, 200)
            self.assertEqual(self.client.delete(path, headers=AUTH).status_code, 204)
            self.assertEqual(self.client.patch(path, headers=AUTH).status_code, 404)
        self.assertEqual(self.speech(URL).data, b"Old Quick/line")
        with patch.object(self.model, "synthesize", return_value=audible):
            self.assertEqual(self.client.put(path, headers=AUTH, json={"takes": takes}).status_code, 200)
            self.assertEqual(self.client.patch(path, headers=AUTH).status_code, 200)
        with patch.object(self.model, "synthesize", return_value=wav_bytes(24_000)):
            result = self.speech(URL)
            self.assertEqual(result.status_code, 502)
            self.assertNotEqual(result.mimetype, "audio/wav")

    def test_rejects_invalid_inputs_before_model(self):
        for audio in [b"not a WAV", wav_bytes()[:-2], wav_bytes(channels=2), wav_bytes(width=1),
                      wav_bytes(seconds=2), wav_bytes(seconds=31), wav_bytes(rate=8_000)]:
            with self.subTest(size=len(audio)):
                self.assertEqual(self.client.put(URL, headers=AUTH, json=enrollment(audio=audio)).status_code, 400)
        for text in [None, " ", "é" * 513, "\ud800"]:
            self.assertEqual(self.client.put(URL, headers=AUTH, json=enrollment(text)).status_code, 400)
        self.assertEqual(self.client.put(URL, headers=AUTH, json={"transcript": "a", "audioWavBase64": "!"}).status_code, 400)
        for data, status in [(b"[]", 400), (b"{", 400), (b" " * 4097, 413)]:
            response = self.client.post(URL + "/speech", headers=AUTH, data=data, content_type="application/json")
            self.assertEqual(response.status_code, status)
        response = self.client.post(URL + "/speech", headers=AUTH, json={"text": "é" * 257})
        self.assertEqual(response.status_code, 400)
        self.assertEqual(self.model.calls, 0)

    def test_wav_boundaries_and_format(self):
        for rate, seconds in [(16_000, 3), (48_000, 30)]:
            pcm, decoded_rate = decode_wav(wav_bytes(rate=rate, seconds=seconds))
            self.assertEqual((len(pcm), decoded_rate), (rate * seconds * 2, rate))
        wav = bytearray(wav_bytes())
        struct.pack_into("<H", wav, 34, 15)
        with self.assertRaises(ValueError):
            decode_wav(wav)
        wav = wav_bytes()
        fmt = struct.pack("<HHIIHHHHI", 0xFFFE, 1, 16_000, 32_000, 2, 16, 22, 16, 4)
        fmt += bytes.fromhex("0100000000001000800000aa00389b71")
        body = b"WAVEfmt " + struct.pack("<I", len(fmt)) + fmt + wav[36:]
        self.assertEqual(decode_wav(b"RIFF" + struct.pack("<I", len(body)) + body), decode_wav(wav))


    def test_checkpoint_additions_and_removals_control_targets_without_editorial_copy(self):
        from service import checkpoint_languages

        self.model.languages = checkpoint_languages(["english", "Dutch", "AUTO"])
        client = create_app(self.model, self.directory, "fixture").test_client()
        self.assertEqual(client.get(URL + "/languages", headers=AUTH).json,
                         {"en": "English", "qwen-dutch": "Dutch"})
        self.assertEqual(client.get(f"/v1/profiles/es-{PROFILE}", headers=AUTH).status_code, 400)
        self.assertEqual(client.put(URL, headers=AUTH, json=enrollment("Original reference")).status_code, 200)
        dutch = f"/v1/profiles/qwen-dutch-{PROFILE}"
        self.assertEqual(client.get(dutch, headers=AUTH).json,
                         {"language": "qwen-dutch", "readings": None,
                          "source": "legacy", "status": "not_enrolled"})
        self.assertEqual(client.post(dutch + "/preview", headers=AUTH, json={}).status_code, 400)
        with patch.object(self.model, "synthesize", return_value=audible_wav(seconds=4)) as synthesize:
            text = "Open de instellingen."
            response = client.post(dutch + "/speech", headers=AUTH,
                                   json={"text": text, "temperature": 1.1})
            self.assertEqual(response.status_code, 200)
            args, options = synthesize.call_args
            self.assertEqual(args[:2], (text, "Original reference"))
            self.assertEqual(options["language"], "Dutch")
            self.assertEqual(options["temperature"], 1.1)
            self.assertEqual(client.post(URL + "/speech", headers=AUTH, json={"text": "Old call."}).status_code, 200)
            self.assertNotIn("language", synthesize.call_args.kwargs)

    def test_named_output_reuses_only_this_accounts_saved_reference(self):
        from service import LANGUAGES, language_catalog

        reader = create_status_app(self.directory, "fixture").test_client()
        self.assertEqual(reader.get(URL + "/languages", headers=AUTH).json, LANGUAGES)
        audio = audible_wav(seconds=4)

        def record(language):
            url = f"/v1/profiles/{language}-{PROFILE}"
            passages = language_catalog(language)["passages"]
            takes = [enrollment(p["text"], audio) for p in passages]
            takes[0]["opening"] = enrollment(passages[0]["opening"], audio)
            draft = url + "/guided/" + "H" * 32
            self.assertEqual(self.client.put(draft, headers=AUTH, json={"takes": takes}).status_code, 200)
            self.assertEqual(self.client.patch(draft, headers=AUTH).status_code, 200)
            return passages[0]["opening"]

        japanese = f"/v1/profiles/ja-{PROFILE}"
        text = "変更を保存してから、設定を開き直します。"
        with patch.object(self.model, "enroll_technical", create=True, side_effect=lambda _, __, text, ___: text.encode()), \
                patch.object(self.model, "synthesize", return_value=audio) as synthesize:
            spanish = record("es")
            self.assertEqual(reader.get(japanese, headers=AUTH).json["source"], "es")
            self.assertEqual(reader.get(japanese, headers=AUTH).json["status"], "not_enrolled")
            from service import LOCALIZED_READINGS
            without_japanese = {code: entry for code, entry in LOCALIZED_READINGS.items() if code != "ja"}
            with patch("service.LOCALIZED_READINGS", without_japanese):
                self.assertIn("ja", reader.get(URL + "/languages", headers=AUTH).json)
                self.assertIsNone(reader.get(japanese, headers=AUTH).json["readings"])
                self.assertEqual(self.speech(japanese).status_code, 200)
            self.assertEqual(self.speech(URL).status_code, 404)
            self.assertEqual(self.speech(f"/v1/profiles/ja-{OTHER_URL.rsplit('/', 1)[1]}").status_code, 404)
            speech = {"text": text, "source": "es", "temperature": 1.1}
            self.assertEqual(self.client.post(japanese + "/speech", headers=AUTH, json=speech).status_code, 200)
            synthesize.assert_called_with(text, spanish, spanish.encode(), combined=True, language="Japanese", temperature=1.1)
            self.assertEqual(self.client.post(japanese + "/preview", headers=AUTH, json={}).status_code, 200)
            synthesize.assert_called_with(language_catalog("ja")["preview"], spanish, spanish.encode(),
                                          combined=True, language="Japanese", temperature=0.75)
            self.assertEqual(self.client.delete(japanese, headers=AUTH).status_code, 204)
            self.assertEqual(reader.get(japanese, headers=AUTH).json["source"], "es")
            japanese_opening = record("ja")
            self.assertEqual(reader.get(japanese, headers=AUTH).json["source"], "ja")
            self.assertEqual(self.client.post(japanese + "/speech", headers=AUTH, json=speech).status_code, 409)
            self.assertEqual(self.client.post(japanese + "/speech", headers=AUTH, json={**speech, "source": "ja"}).status_code, 200)
            synthesize.assert_called_with(text, japanese_opening, japanese_opening.encode(), combined=True, language="Japanese", temperature=1.1)
            self.assertEqual(self.client.delete(japanese, headers=AUTH).status_code, 204)
            self.assertEqual(reader.get(japanese, headers=AUTH).json["source"], "es")

    def test_localized_enrollments_use_aligned_reference_and_survive_legacy_delete(self):
        from service import LANGUAGES, language_catalog

        self.assertEqual(self.client.put(URL, headers=AUTH, json=enrollment("Existing custom voice")).status_code, 200)
        self.assertEqual(self.client.put(URL + "/styles/calm", headers=AUTH, json=enrollment("Existing style")).status_code, 200)
        audio = audible_wav(seconds=4)
        reader = create_status_app(self.directory, "fixture").test_client()
        with patch.object(self.model, "enroll_technical", create=True, side_effect=lambda _, __, text, ___: text.encode()) as enroll, \
                patch.object(self.model, "synthesize", return_value=audio) as synthesize:
            for language, qwen_language in LANGUAGES.items():
                with self.subTest(language=language):
                    url = f"/v1/profiles/{language}-{PROFILE}"
                    draft = url + "/guided/" + "H" * 32
                    catalog = language_catalog(language)
                    passages = catalog["passages"]
                    opening = passages[0]["opening"]
                    self.assertEqual(len(passages), 6)
                    self.assertTrue(0 < len(opening.encode()) <= 256)
                    self.assertTrue(0 < len(catalog["preview"].encode()) <= 512)
                    self.assertFalse(passages[0]["text"].startswith(opening))
                    self.assertTrue(all(0 < len(p["text"].encode()) <= 2048 for p in passages))
                    takes = [enrollment(p["text"], audio) for p in passages]
                    takes[0]["opening"] = enrollment(opening, audio)
                    status = reader.get(url, headers=AUTH).json
                    self.assertEqual(status, dict(status="not_enrolled", language=language, source="legacy", readings=passages))
                    self.assertEqual(self.client.put(draft, headers=AUTH, json={"takes": takes}).status_code, 200)
                    enroll.assert_called_with(decode_wav(audio)[0], 24_000, opening, [decode_wav(audio)[0]] * 6)
                    synthesize.assert_called_with(catalog["preview"], opening, opening.encode(), combined=True,
                                                  temperature=0.75, language=qwen_language)
                    self.assertEqual(self.speech(url).status_code, 200)
                    synthesize.assert_called_with("line", "Existing custom voice", b"prompt:Existing custom voice", temperature=0.75, language=qwen_language)
                    self.assertEqual(self.client.patch(draft, headers=AUTH).status_code, 200)
                    self.assertEqual(self.speech(url).status_code, 200)
                    synthesize.assert_called_with("line", opening, opening.encode(), combined=True,
                                                  temperature=0.75, language=qwen_language)
                    self.assertEqual(self.client.post(url + "/preview", headers=AUTH, json={"text": "legacy sample"}).status_code, 200)
                    self.assertEqual(synthesize.call_args.args[0], catalog["preview"])
            self.assertEqual(self.client.delete(URL, headers=AUTH).status_code, 204)
            self.assertEqual(self.speech(URL).status_code, 404)
            self.assertEqual(self.client.get(URL + "/styles", headers=AUTH).json["styles"], [])
            self.assertEqual(self.client.delete(f"/v1/profiles/es-{PROFILE}", headers=AUTH).status_code, 204)
            for language in LANGUAGES:
                expected = "not_enrolled" if language == "es" else "ready"
                self.assertEqual(reader.get(f"/v1/profiles/{language}-{PROFILE}", headers=AUTH).json["status"], expected)

if __name__ == "__main__":
    unittest.main()
