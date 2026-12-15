"""Private HTTP contract and durable profile storage."""

from array import array
import base64
import binascii
from contextlib import contextmanager
import fcntl
from hashlib import sha256
import hmac
import json
from math import gcd, isfinite
import os
from pathlib import Path
import re
from secrets import token_hex
import sqlite3
import struct
import time
import sys

import reference_styles as references

from flask import Flask, Response, abort, jsonify, request
from werkzeug.exceptions import HTTPException

from synthesis_progress import HEARTBEAT_HEADER, MEDIA_TYPE, checkpoint, progress_response, report

MAX_WAV_BYTES = 30 * 48_000 * 2 + 4096
MAX_BASE64_BYTES = 4 * ((MAX_WAV_BYTES + 2) // 3)
PROFILE_ID = re.compile(r"(?:([a-z]{2,3}|qwen-[a-z0-9-]{1,80})-)?([0-9a-f]{64})")
MAX_STYLE_WAV_BYTES = references.MAX_SECONDS * 48_000 * 2 + 4096
GUIDED_READINGS = (
    "Let’s open the dashboard and see what changed since our last visit.",
    "Once everything looks right, we can share the update with the team.",
)
MINUTE_READINGS = (
    "Rain tapped on the kitchen window while I sliced a pear and waited for the kettle to boil.",
    "At the station, a woman in a green coat helped me find the right platform for the last train.",
    "The new shelf looked level from across the room, but when I set a marble on it, the marble rolled straight into my coffee cup.",
    "I thought the trail would be crowded on Saturday. By the time we reached the bridge, the only sound was water rushing over the rocks.",
    "Can you bring the blue folder when you come upstairs? I left the receipt inside, next to a photo of the old bakery on Pine Street.",
    "We tried making pizza on the grill. The first crust burned at the edges, so we turned down the heat and gave the second one more time.",
)
TECHNICAL_OPENING = 'I turned the new search on for our support team this morning.'
TECHNICAL_READINGS = (
    "The flag checks for a team attribute on the signed-in account. Everyone else still sees the familiar search box. Let me switch to a test account so you can see both paths. See how the same query brings up a filter on this side? Support can try that filter on real cases and tell us where it gets in the way. Before I leave, I want to check one more thing. Does the regular search still work when the new service is slow? I'll run that test separately.",
    "Watch the chart as we move from five percent to ten. The percentage applies to accounts, so a person shouldn't flip between layouts each time they reload. I usually wait here long enough to see a normal burst of traffic. Error rates look steady, but the checkout chart just jumped. Is that our change, or did the same thing happen for accounts on the old path? Compare the two lines before turning the dial again. If completions drop for the new group, I'll return the flag to five percent while we look at the failed requests. The release can wait.",
    "The reviewer noticed that the save button stayed disabled after a failed request. I'm halfway through another change, so I'll open this pull request in a separate Termag worktree. That gives me a fresh copy of the review branch and leaves the files in my other session alone. First I'll make the failure happen with a fake server response. There it is. The button never comes back, even though the message says to try again. After the fix, I'll click twice to check we still block a duplicate save. Then I'll push the small patch and reply with what I tested.",
    "Could you run the browser test on a separate box while I read the server logs? I'll send the branch name, the setup steps, and the exact action that failed. Open Settings, change the display name, and reload before doing anything else. I want to know whether the old value comes back or just flashes for a moment. Please capture the response status and the time you clicked save. Use the disposable account so nobody changes their own settings by accident. When the result comes back to this Termag chat, I can line up those details with the request trace.",
    "The page feels slow after you click Open, but where is the time going? I have a trace from before the change and another from this morning. Both are for the same test project. The database calls take about as long in each one. Look at the gap after the server has already returned the list. The browser fetches the details for every row before drawing any of them. Let's try drawing the list first and loading details when a row opens. Then we'll repeat the test with a short list and a long one to see what actually improved.",
    "For this pull request, I want the video to show the retry from start to finish. I'll use a disposable account on the branch and make the first save fail on purpose. After the error appears, I'll pause long enough for someone to read it, then save again and reload the page. The narration can say what the second try proves while the form is still visible. I'll check that the captions stay clear of the buttons and that the recording doesn't show account details. Once the approved narration is ready, I'll attach the finished video to the pull request.",
)
MINUTE_TAKE_SECONDS = 24
TECHNICAL_TAKE_SECONDS = 150
TECHNICAL_OPENING_SECONDS = 17


def audio_limits(seconds, rate):
    wav_bytes = seconds * rate * 2 + 4096
    return wav_bytes, 4 * ((wav_bytes + 2) // 3)


TECHNICAL_BODY_LIMIT = (len(TECHNICAL_READINGS) * audio_limits(TECHNICAL_TAKE_SECONDS, 24_000)[1]
                        + audio_limits(TECHNICAL_OPENING_SECONDS, 24_000)[1] + 16_384)
REFERENCE_TARGET_SECONDS = 14
GUIDED_TAKE_SECONDS = 14
GUIDED_RATE = 24_000
GUIDED_GAP_FRAMES = 10_800  # 450 ms
GUIDED_DRAFT_TTL = 600
MAX_GUIDED_DRAFTS = 32
VOICE_SAMPLE = "This is your voice in a Termag demo."
MAX_STYLE_BASE64_BYTES = 4 * ((MAX_STYLE_WAV_BYTES + 2) // 3)


class PreviewIncomplete(Exception):
    pass


class SceneTooLong(Exception):
    pass


class MutationDeadlineElapsed(Exception):
    pass


def read_text(payload, key, limit):
    text = payload.get(key)
    if not isinstance(text, str) or not text.strip():
        abort(400, description=f"{key} must contain text")
    try:
        if len(text.encode("utf-8")) > limit:
            abort(400, description=f"{key} exceeds {limit} UTF-8 bytes")
    except UnicodeEncodeError:
        abort(400, description=f"{key} must be valid Unicode")
    return text.strip()


def decode_wav(audio, max_seconds=30, min_seconds=3, required_rate=None):
    wav_limit = MAX_STYLE_WAV_BYTES if max_seconds > 30 else MAX_WAV_BYTES
    if required_rate is not None:
        wav_limit, _ = audio_limits(max_seconds, required_rate)
    if (len(audio) > wav_limit or len(audio) < 12 or audio[:4] != b"RIFF"
            or audio[8:12] != b"WAVE" or struct.unpack_from("<I", audio, 4)[0] + 8 != len(audio)):
        raise ValueError("Invalid WAV header")
    offset = 12
    fmt = pcm = None
    # Bound parser work even when the file contains many empty ancillary chunks.
    for _ in range(64):
        if offset == len(audio):
            break
        kind, size = struct.unpack_from("<4sI", audio, offset)
        start = offset + 8
        offset = start + size + size % 2
        if offset > len(audio):
            raise ValueError("Truncated WAV chunk")
        if kind == b"fmt " and fmt is None and 16 <= size <= 40:
            fmt = audio[start:start + size]
        elif kind == b"data" and pcm is None and fmt is not None:
            pcm = audio[start:start + size]
        elif kind in (b"fmt ", b"data"):
            raise ValueError("Invalid PCM chunk layout")
    if offset != len(audio) or fmt is None or pcm is None or len(audio) - len(pcm) > 4096:
        raise ValueError("Missing or excessive WAV chunks")
    encoding, channels, rate, byte_rate, alignment, bits = struct.unpack_from("<HHIIHH", fmt)
    # WAVE_FORMAT_EXTENSIBLE with 16 valid bits and the PCM subformat GUID.
    pcm_guid = bytes.fromhex("0100000000001000800000aa00389b71")
    extensible_pcm = (encoding == 0xFFFE and fmt[16:20] == b"\x16\x00\x10\x00"
                      and fmt[24:] == pcm_guid)
    if (not (encoding == 1 or extensible_pcm) or channels != 1 or alignment != 2
            or bits != 16 or byte_rate != rate * 2 or not 16_000 <= rate <= 48_000
            or (required_rate is not None and rate != required_rate)
            or len(pcm) % 2 or not min_seconds * rate * 2 <= len(pcm) <= max_seconds * rate * 2):
        raise ValueError("Invalid PCM format or duration")
    return pcm, rate


def read_audio(payload, max_seconds, required_rate=None, min_seconds=3):
    _, limit = audio_limits(max_seconds, required_rate or 48_000)
    encoded = payload.get("audioWavBase64")
    if not isinstance(encoded, str) or len(encoded) > limit:
        abort(400, description="Invalid audioWavBase64")
    try:
        wav = base64.b64decode(encoded, validate=True)
        pcm, rate = decode_wav(wav, max_seconds, min_seconds, required_rate)
        return wav, pcm, rate
    except (binascii.Error, ValueError, struct.error):
        rate_text = f"{required_rate // 1000} kHz" if required_rate else "16–48 kHz"
        abort(400, description=f"Expected mono PCM16 WAV, {min_seconds}–{max_seconds} seconds at {rate_text}")


def combine_takes(takes):
    transcript = " ".join(text for text, _ in takes)
    recordings = [decode_wav(wav, GUIDED_TAKE_SECONDS) for _, wav in takes]
    return join_recordings(recordings), GUIDED_RATE, transcript


def join_recordings(recordings):
    rate = GUIDED_RATE
    parts = []
    for pcm, original_rate in recordings:
        if original_rate != rate:
            import numpy as np
            from scipy.signal import resample_poly

            divisor = gcd(rate, original_rate)
            samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32)
            adjusted = resample_poly(samples, rate // divisor, original_rate // divisor)
            pcm = np.rint(adjusted).clip(-32768, 32767).astype("<i2").tobytes()
        parts.append(pcm)
    return (b"\0" * (2 * GUIDED_GAP_FRAMES)).join(parts)


def reference_score(pcm, rate):
    """Prefer complete takes inside the codec budget with fewer quiet or clipped frames."""
    samples = array("h", pcm)
    if sys.byteorder != "little":
        samples.byteswap()
    step = rate // 50  # 20 ms windows
    quiet = clipped = 0
    for start in range(0, len(samples), step):
        frame = samples[start:start + step]
        quiet += sum(value * value for value in frame) < len(frame) * (32768 * 0.003) ** 2
        clipped += sum(abs(value) >= 32760 for value in frame)
    duration = len(samples) / rate
    # Above the target, favor the shortest whole recording. Qwen checks the
    # encoded length before accepting the new prompt.
    return (max(0, duration - REFERENCE_TARGET_SECONDS),
            quiet / ((len(samples) + step - 1) // step) + clipped / len(samples),
            duration)


def audible(pcm):
    samples = array("h", pcm)
    if sys.byteorder != "little":
        samples.byteswap()
    # Match the preview's -60 dBFS floor and reject constant/DC-only output.
    if not samples or max(samples) - min(samples) < 66:
        return False
    return sum(sample * sample for sample in samples) >= len(samples) * (32768 * 0.001) ** 2


DEFAULT_VOICE_TEMPERATURE = 0.75


def read_temperature(payload):
    temperature = payload.get("temperature", DEFAULT_VOICE_TEMPERATURE)
    if (type(temperature) not in (int, float) or not 0.6 <= temperature <= 1.3
            or not isfinite(temperature) or abs(temperature * 20 - round(temperature * 20)) >= 1e-9):
        abort(400, description="Invalid voice temperature")
    return temperature


# The first opening is recorded separately to give the model an aligned audio
# and transcript pair. The longer recording starts at the following sentence.
def load_localized_readings():
    catalog = json.loads(Path(__file__).with_name("localized_readings.json").read_text(encoding="utf-8"))
    for entry in catalog.values():
        first = entry["passages"][0]
        opening = first["opening"]
        if not opening or not first["text"].startswith(opening) or first["text"] == opening:
            raise ValueError("The opening must be the first sentence of the passage")
        first["text"] = first["text"][len(opening):].lstrip()
    return catalog


LOCALIZED_READINGS = load_localized_readings()
LANGUAGES = json.loads(Path(__file__).with_name("qwen_languages.json").read_text(encoding="utf-8"))


def checkpoint_languages(names):
    codes = {name.casefold(): code for code, name in LANGUAGES.items()}
    languages = {}
    for value in sorted(set(names)):
        name = value.strip().casefold()
        if not name or name == "auto":
            continue
        code = codes.get(name)
        if code:
            languages[code] = LANGUAGES[code]
        else:
            slug = name if re.fullmatch(r"[a-z]{1,80}", name) else "id-" + sha256(name.encode()).hexdigest()
            languages["qwen-" + slug] = value
    return languages


def profile_language(profile_id, languages):
    language = PROFILE_ID.fullmatch(profile_id).group(1)
    if language and language not in languages:
        abort(400, description="Unsupported demo voice language")
    return language


def language_catalog(language):
    if language == "en":
        titles = ("Search rollout", "Traffic and checkout", "Reviewing a fix", "Browser tests",
                  "Tracing a slow page", "Recording a retry")
        passages = [dict(title=title, opening=TECHNICAL_OPENING if index == 0 else "", text=text)
                    for index, (title, text) in enumerate(zip(titles, TECHNICAL_READINGS))]
        return dict(passages=passages, preview=VOICE_SAMPLE)
    return LOCALIZED_READINGS.get(language)


def inference_options(language):
    return {"language": language} if language else {}


def checked_speech(model, text, transcript, prompt, *, temperature, min_seconds=0.15, language=None):
    audio = model.synthesize(text, transcript, prompt, combined=True, temperature=temperature, **inference_options(language))
    try:
        pcm, _ = decode_wav(audio, max_seconds=32, min_seconds=min_seconds)
    except (ValueError, struct.error) as error:
        raise PreviewIncomplete from error
    if not audible(pcm):
        raise PreviewIncomplete
    return audio


class ProfileStore:
    def __init__(self, directory):
        directory = Path(directory)
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        if directory.stat().st_mode & 0o077:
            raise ValueError("Profile directory must be private (mode 0700)")
        self.path = directory / "profiles.sqlite3"
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("""CREATE TABLE IF NOT EXISTS profiles (
                id TEXT PRIMARY KEY, transcript TEXT NOT NULL, prompt BLOB NOT NULL
            )""")
            references.initialize(db)

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.path, timeout=5)
        try:
            with db:
                db.execute("PRAGMA foreign_keys=ON")
                db.execute("PRAGMA secure_delete=ON")
                db.execute("PRAGMA synchronous=EXTRA")
                yield db
        finally:
            db.close()


def authenticated_app(token):
    if not token or not token.isascii() or any(not 33 <= ord(c) <= 126 for c in token):
        raise ValueError("TERMAG_DEMO_VOICE_TOKEN must be a nonempty ASCII bearer token")
    app = Flask(__name__)
    app.config["MAX_CONTENT_LENGTH"] = MAX_STYLE_BASE64_BYTES + 16_384
    authorization = f"Bearer {token}".encode("ascii")

    @app.before_request
    def authenticate():
        supplied = request.headers.get("Authorization", "").encode("latin-1")
        if not hmac.compare_digest(supplied, authorization):
            abort(401)

    @app.after_request
    def response_headers(response):
        response.headers["Cache-Control"] = "no-store"
        if response.status_code == 401:
            response.headers["WWW-Authenticate"] = "Bearer"
        return response

    @app.errorhandler(HTTPException)
    def request_error(error):
        return jsonify(error=error.description), error.code

    @app.errorhandler(MutationDeadlineElapsed)
    def mutation_deadline_elapsed(_error):
        return jsonify(error="Profile mutation deadline elapsed"), 408, {"X-Termag-Voice-Mutation-Expired": "1"}

    @app.errorhandler(Exception)
    def internal_error(error):
        # Upstream exceptions can include user data.
        app.logger.error("Voice runtime failure (%s)", type(error).__name__)
        return jsonify(error="Voice runtime failed"), 500

    return app


def voice_source(db, profile_id, language, languages):
    account = PROFILE_ID.fullmatch(profile_id).group(2)
    candidates = [(language, profile_id)]
    if language:
        candidates.append((None, account))
        candidates.extend((code, f"{code}-{account}") for code in sorted(LANGUAGES.keys() | languages.keys()) if code != language)
    for code, candidate in candidates:
        row = references.active_prompt(db, candidate)
        if row is not None:
            return (code or "legacy"), row
    return None, None


def profile_status(db, profile_id, languages):
    language = profile_language(profile_id, languages)
    if language:
        source, _ = voice_source(db, profile_id, language, languages)
        catalog = language_catalog(language)
        return jsonify(status="ready" if source == language else "not_enrolled", language=language,
                       source=source, readings=catalog["passages"] if catalog else None)
    status = "ready" if references.collection(db, profile_id)["active"] else "not_enrolled"
    return jsonify(status=status), {"X-Termag-Voice-Readings": "technical-v1"}


def ready_languages(path):
    try:
        with open(path, "rb") as marker:
            try:
                fcntl.flock(marker, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                contents = marker.read()
                if contents:
                    return json.loads(contents)
    except (OSError, ValueError):
        pass
    abort(503, description="Voice model unavailable")


def create_status_app(directory, token, readiness_file=None):
    app = authenticated_app(token)
    @app.get("/v1/profiles/<profile_id>/languages")
    def supported_languages(profile_id):
        return jsonify(ready_languages(readiness_file) if readiness_file is not None else LANGUAGES)

    database = (Path(directory).absolute() / "profiles.sqlite3").as_uri() + "?mode=ro"

    @app.get("/v1/profiles/<profile_id>")
    def status(profile_id):
        if not PROFILE_ID.fullmatch(profile_id):
            abort(404)
        languages = ready_languages(readiness_file) if readiness_file is not None else LANGUAGES
        try:
            db = sqlite3.connect(database, uri=True, timeout=1)
            try:
                db.execute("BEGIN")
                return profile_status(db, profile_id, languages)
            finally:
                db.close()
        except sqlite3.Error:
            abort(503, description="Voice profile store unavailable")

    return app


def status_app_from_env():
    return create_status_app(
        os.environ["TERMAG_DEMO_VOICE_STATE"], os.environ["TERMAG_DEMO_VOICE_TOKEN"],
        os.environ.get("TERMAG_DEMO_VOICE_READY"),
    )


def create_app(model, directory, token):
    app = authenticated_app(token)
    languages = getattr(model, "languages", LANGUAGES)
    app.config["VOICE_LANGUAGES"] = languages

    @app.get("/v1/profiles/<profile_id>/languages")
    def supported_languages(profile_id):
        return jsonify(languages)

    store = ProfileStore(directory)

    def json_payload(limit):
        request.max_content_length = limit
        try:
            payload = request.get_json()
        except RecursionError:
            abort(400, description="JSON nesting is too deep")
        if not isinstance(payload, dict):
            abort(400, description="Expected a JSON object")
        return payload

    def mutation_deadline_check():
        # The backend includes its absolute deadline so time spent queued in
        # the HTTP server also counts. Recheck inside the write transaction so
        # work that exceeded the deadline rolls back, including lock wait.
        raw_deadline = request.headers.get("X-Termag-Voice-Mutation-Deadline")
        if raw_deadline is not None and not re.fullmatch(r"[0-9]{13}", raw_deadline):
            abort(400, description="Invalid profile mutation deadline")
        deadline = int(raw_deadline) if raw_deadline is not None else None

        def check_deadline():
            if deadline is not None and time.time_ns() // 1_000_000 >= deadline:
                raise MutationDeadlineElapsed()

        return check_deadline

    @app.route("/v1/profiles/<profile_id>", methods=["GET", "PUT", "DELETE"])
    def profile(profile_id):
        if not PROFILE_ID.fullmatch(profile_id):
            abort(404)
        if request.method in ("GET", "HEAD"):
            with store.connect() as db:
                db.execute("BEGIN")
                return profile_status(db, profile_id, languages)
        profile_language(profile_id, languages)
        check_deadline = mutation_deadline_check()
        check_deadline()
        if request.method == "DELETE":
            with store.connect() as db:
                db.execute("DELETE FROM guided_drafts WHERE id = ?", (profile_id,))
                db.execute("DELETE FROM guided_profiles WHERE id = ?", (profile_id,))
                db.execute("DELETE FROM reference_styles WHERE id = ?", (profile_id,))
                db.execute("DELETE FROM profiles WHERE id = ?", (profile_id,))
                check_deadline()
            return "", 204
        if profile_language(profile_id, languages):
            abort(400, description="Use guided enrollment for a language profile")
        return save_reference(profile_id, check_deadline)

    def save_reference(profile_id, check_deadline, style=None):
        base64_limit = MAX_STYLE_BASE64_BYTES if style else MAX_BASE64_BYTES
        payload = json_payload(base64_limit + 16_384)
        transcript = read_text(payload, "transcript", 1024)
        max_seconds = references.MAX_SECONDS if style else 30
        wav, pcm, rate = read_audio(payload, max_seconds)
        prompt = model.enroll(pcm, rate, transcript)
        check_deadline()
        # Finish extraction before the transaction so failed replacements preserve the old prompt.
        with store.connect() as db:
            if style:
                db.execute("BEGIN IMMEDIATE")
                previous = references.collection(db, profile_id)["active"]
                db.execute("""INSERT INTO reference_styles VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(id, style) DO UPDATE SET transcript=excluded.transcript,
                        prompt=excluded.prompt, wav=excluded.wav
                """, (profile_id, style, transcript, prompt, wav))
                if references.collection(db, profile_id)["active"] is None:
                    references.select(db, profile_id, style)
                info = references.collection(db, profile_id)
            else:
                db.execute("""INSERT INTO profiles VALUES (?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET transcript=excluded.transcript, prompt=excluded.prompt
                """, (profile_id, transcript, prompt))
                references.select(db, profile_id, "quick")
            db.execute("DELETE FROM guided_drafts WHERE id = ?", (profile_id,))
            check_deadline()
        if style:
            return jsonify(status="ready", previewUnchanged=previous is not None and previous != style and previous == info["active"], **info)
        return jsonify(status="ready")

    @app.route("/v1/profiles/<profile_id>/guided/<draft>", methods=["PUT", "PATCH", "DELETE"])
    def guided(profile_id, draft):
        if not PROFILE_ID.fullmatch(profile_id) or not re.fullmatch(r"[A-Za-z0-9_-]{32}", draft):
            abort(404)
        language = profile_language(profile_id, languages)
        if request.method == "DELETE":
            check_deadline = mutation_deadline_check()
            check_deadline()
            with store.connect() as db:
                db.execute("DELETE FROM guided_drafts WHERE id = ? AND token = ?", (profile_id, draft))
                check_deadline()
            return "", 204
        if request.method == "PATCH":
            check_deadline = mutation_deadline_check()
            check_deadline()
            with store.connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute("SELECT transcript, prompt FROM guided_drafts WHERE id = ? AND token = ? AND expires > ?",
                                 (profile_id, draft, int(time.time()))).fetchone()
                if row is None:
                    abort(404, description="Voice sample expired")
                db.execute("""INSERT INTO guided_profiles VALUES (?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET transcript=excluded.transcript, prompt=excluded.prompt""",
                           (profile_id, *row))
                db.execute("DELETE FROM guided_drafts WHERE id = ?", (profile_id,))
                check_deadline()
            return jsonify(status="ready")

        payload = json_payload(TECHNICAL_BODY_LIMIT)
        temperature = read_temperature(payload)
        takes = payload.get("takes")
        if not isinstance(takes, list) or len(takes) not in (len(GUIDED_READINGS), len(MINUTE_READINGS)):
            abort(400, description="Record every reading")
        legacy = len(takes) == len(GUIDED_READINGS)
        technical = isinstance(takes[0], dict) and "opening" in takes[0]
        catalog = language_catalog(language) if language else None
        opening_text = catalog["passages"][0]["opening"] if catalog else TECHNICAL_OPENING
        if language and not catalog:
            abort(400, description="Guided readings are unavailable for this language")
        if language and not technical:
            abort(400, description="Record every technical reading")
        if legacy and technical:
            abort(400, description="Record every technical reading")
        if technical:
            readings = [item["text"] for item in catalog["passages"]] if catalog else TECHNICAL_READINGS
            max_seconds = TECHNICAL_TAKE_SECONDS
            opening = takes[0]["opening"]
            if not isinstance(opening, dict) or opening.get("transcript") != opening_text:
                abort(409, description="The readings changed. Reload Settings to try again.")
            _, opening_pcm, _ = read_audio(opening, TECHNICAL_OPENING_SECONDS, GUIDED_RATE, min_seconds=2)
            if not audible(opening_pcm):
                abort(400, description="The opening sentence was too quiet")
        else:
            readings = GUIDED_READINGS if legacy else MINUTE_READINGS
            max_seconds = GUIDED_TAKE_SECONDS if legacy else MINUTE_TAKE_SECONDS
        recordings = []
        candidates = []
        for index, (transcript, take) in enumerate(zip(readings, takes)):
            if not isinstance(take, dict) or (index and "opening" in take):
                abort(400, description="Expected a reading and its recording")
            if take.get("transcript") != transcript:
                abort(409, description="The readings changed. Reload Settings to try again.")
            wav, pcm, rate = read_audio(take, max_seconds, GUIDED_RATE if technical else None)
            if not audible(pcm):
                abort(400, description="A recording was too quiet")
            if technical:
                recordings.append(pcm)
            elif legacy:
                recordings.append((transcript, wav))
            else:
                candidates.append((reference_score(pcm, rate), pcm, rate, transcript))

        def prepare():
            report("preparing")
            try:
                if legacy:
                    pcm, rate, transcript = combine_takes(recordings)
                    checkpoint()
                    prompt = model.enroll(pcm, rate, transcript)
                elif technical:
                    transcript = opening_text
                    prompt = model.enroll_technical(opening_pcm, GUIDED_RATE, transcript, recordings)
                else:
                    _, pcm, rate, transcript = min(candidates, key=lambda candidate: candidate[0])
                    speaker_pcm = join_recordings((take, hz) for _, take, hz, _ in candidates)
                    checkpoint()
                    prompt = model.enroll_minute(pcm, rate, transcript, speaker_pcm, GUIDED_RATE)
                checkpoint()
                audio = checked_speech(model, catalog["preview"] if catalog else VOICE_SAMPLE, transcript, prompt, temperature=temperature, min_seconds=1, language=languages.get(language))
            except (PreviewIncomplete, SceneTooLong):
                return Response(status=422)
            with store.connect() as db:
                db.execute("BEGIN IMMEDIATE")
                now = int(time.time())
                db.execute("DELETE FROM guided_drafts WHERE expires <= ? OR id = ?", (now, profile_id))
                db.execute("""DELETE FROM guided_drafts WHERE id IN
                    (SELECT id FROM guided_drafts ORDER BY expires DESC LIMIT -1 OFFSET ?)""", (MAX_GUIDED_DRAFTS - 1,))
                db.execute("INSERT INTO guided_drafts VALUES (?, ?, ?, ?, ?)",
                           (profile_id, draft, now + GUIDED_DRAFT_TTL, transcript, prompt))
                checkpoint()
            return Response(audio, mimetype="audio/wav")

        streamed = request.headers.get("Accept") == MEDIA_TYPE
        return progress_response(prepare, streamed=streamed,
                                 heartbeat=streamed and request.headers.get(HEARTBEAT_HEADER) == "1")

    @app.route("/v1/profiles/<profile_id>/styles", methods=["GET", "PATCH"])
    def styles(profile_id):
        if not PROFILE_ID.fullmatch(profile_id) or profile_language(profile_id, languages):
            abort(404)
        with store.connect() as db:
            if request.method == "PATCH":
                check_deadline = mutation_deadline_check()
                check_deadline()
                style = read_text(json_payload(1024), "style", 32)
                db.execute("BEGIN IMMEDIATE")
                if not references.select(db, profile_id, style):
                    abort(404, description="Reference is not enrolled")
                db.execute("DELETE FROM guided_drafts WHERE id = ?", (profile_id,))
                check_deadline()
            else:
                db.execute("BEGIN")
            return jsonify(references.collection(db, profile_id))

    @app.route("/v1/profiles/<profile_id>/styles/<style>", methods=["GET", "PUT", "DELETE"])
    def style_clip(profile_id, style):
        if not PROFILE_ID.fullmatch(profile_id) or profile_language(profile_id, languages) or style not in references.STYLES:
            abort(404)
        if request.method in ("PUT", "DELETE"):
            check_deadline = mutation_deadline_check()
            check_deadline()
        if request.method == "PUT":
            return save_reference(profile_id, check_deadline, style)
        with store.connect() as db:
            if request.method == "DELETE":
                db.execute("BEGIN IMMEDIATE")
                previous = references.collection(db, profile_id)["active"]
                db.execute("DELETE FROM reference_styles WHERE id = ? AND style = ?", (profile_id, style))
                info = references.collection(db, profile_id)
                if info["active"] is None and info["styles"]:
                    references.select(db, profile_id, info["styles"][0])
                check_deadline()
                updated = references.collection(db, profile_id)
                return jsonify(previewUnchanged=previous is not None and previous == updated["active"], **updated)
            row = db.execute("SELECT wav FROM reference_styles WHERE id = ? AND style = ?",
                             (profile_id, style)).fetchone()
        if row is None:
            abort(404)
        return Response(row[0], mimetype="audio/wav")

    @app.post("/v1/profiles/<profile_id>/speech", defaults={"preview": False})
    @app.post("/v1/profiles/<profile_id>/preview", defaults={"preview": True})
    def speech(profile_id, preview):
        if not PROFILE_ID.fullmatch(profile_id):
            abort(404)
        payload = json_payload(4096)
        language = profile_language(profile_id, languages)
        if preview and language:
            catalog = language_catalog(language)
            if not catalog:
                abort(400, description="A fixed preview is unavailable for this language")
            text = catalog["preview"]
        else:
            text = read_text(payload, "text", 512)
        temperature = read_temperature(payload)
        with store.connect() as db:
            db.execute("BEGIN")
            source, row = voice_source(db, profile_id, language, languages)
        if row is None:
            abort(404, description="Profile not enrolled")
        if "source" in payload and payload["source"] != source:
            abort(409, description="The saved reference changed. Retry narration.")
        transcript, prompt, combined = row
        trace = token_hex(6) if preview else None
        def generate():
            try:
                if combined or (preview and language):
                    audio = checked_speech(model, text, transcript, prompt, temperature=temperature, language=languages.get(language))
                elif preview:
                    audio = model.preview(text, transcript, prompt, trace, temperature=temperature, **inference_options(languages.get(language)))
                else:
                    audio = model.synthesize(text, transcript, prompt, temperature=temperature, **inference_options(languages.get(language)))
            except SceneTooLong:
                return Response(status=422)
            except PreviewIncomplete:
                return Response(status=422 if preview else 502,
                                headers={"X-Termag-Voice-Trace": trace} if trace else {})
            if language:
                with store.connect() as db:
                    db.execute("BEGIN")
                    if voice_source(db, profile_id, language, languages) != (source, row):
                        return Response(status=409)
            response = Response(audio, mimetype="audio/wav")
            if trace:
                response.headers["X-Termag-Voice-Trace"] = trace
            return response

        if request.headers.get("Accept") == MEDIA_TYPE:
            return progress_response(generate, heartbeat=request.headers.get(HEARTBEAT_HEADER) == "1")
        response = progress_response(generate, streamed=False)
        if response.status_code == 422:
            if not preview:
                abort(422, description="Split the narration into shorter scenes")
            response.set_data(app.json.dumps({"error": "The voice preview did not finish"}))
            response.mimetype = "application/json"
        return response

    return app
