# Private Qwen3-TTS demo voice runtime

The production orchestrator uses the local deployment runbook. The HTTPS example below is for standalone deployments.

This standalone Linux service uses the [Qwen3-TTS 12Hz 0.6B Base checkpoint](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-Base). The guided reading and its verbatim transcript become an in-context voice prompt through `create_voice_clone_prompt`. `generate_voice_clone` reuses that prompt for each narration request. The [product-demos reference plugin](https://github.com/example-team/ps-agent-skills/tree/main/plugins/product-demos) uses MLX for Qwen cloning on Apple Silicon. This service uses PyTorch CPU with SDPA.

The writer derives its spoken targets from `get_supported_languages()` at
startup and excludes Auto. `qwen_languages.json` preserves the existing ISO
codes and display names. Newly reported names get a `qwen-` code derived from
the name. Keep an assigned code stable when adding localized readings so any
saved enrollment keeps its address. Without localized copy, a target can use
a saved voice for narration, with guided recording and fixed preview unavailable.
The writer publishes the live capability map through its readiness marker so
the status worker can serve it without loading model weights. Deploy and restart
the writer and status worker together before deploying the web app and CLIs.

## Install on Linux

Use CPython 3.12, `uv`, and glibc 2.28 or newer on ARM64 or x86-64. The lock resolves CPU wheels for both architectures. The real model was exercised on ARM64. Start with four CPU cores, 8 GiB RAM, and 6 GiB disk for the environment and the 2.5 GB checkpoint. Budget for CPU latency. A short sentence took about 15 seconds on four Neoverse-V2 cores. SoX can be installed to suppress the upstream import warning. The service supplies decoded PCM directly to Qwen.

The wheel builder verifies the upstream Qwen 0.1.1 source archive and packages the model library as `0.1.1+termag.1` with the optional Gradio demo CLI removed. Qwen pins Transformers 4.57.3 and its Hugging Face Hub 0.x dependency. Gradio versions that support Pillow 13 require Hub 1.x or later. Omitting the unused CLI lets the runtime install Pillow 13.0.0 with a consistent dependency graph.

From the repository root, run the install and checkpoint download explicitly. The Termag build and test entry points do not download weights.

```sh
cd voice-runtime
umask 077
uv venv --python 3.12 .venv
voice_root="$HOME/.local/share/termag-demo-voice"
mkdir -p "$voice_root"
.venv/bin/python build_qwen_wheel.py "$voice_root/wheels"
uv pip sync --strict --find-links "$voice_root/wheels" --python .venv/bin/python requirements-linux-cpu.txt
uv pip check --python .venv/bin/python
export TERMAG_DEMO_VOICE_MODEL="$voice_root/qwen-0.6b-base-5d83992"
HF_HUB_DISABLE_XET=1 .venv/bin/hf download Qwen/Qwen3-TTS-12Hz-0.6B-Base \
  --revision 5d83992436eae1d760afd27aff78a71d676296fc \
  --include '*.json' '*.txt' '*.safetensors' --local-dir "$TERMAG_DEMO_VOICE_MODEL"
```

## Launch and deploy

Run under a dedicated unprivileged service account on the backend host. Give it read access to the installed runtime and checkpoint. Mount a persistent local filesystem for state and create the state directory with mode `0700`. Keep the Bearer token in the service supervisor's private environment or secret store. Set the same `TERMAG_DEMO_VOICE_TOKEN` on the Termag backend and set its `TERMAG_DEMO_VOICE_URL` to `https://127.0.0.1:8795`. Give project boxes and clients access through the authenticated backend only. For separate hosts, use a private interface and a certificate with a subject alternative name matching the backend URL. Keep Gunicorn on its private socket.

Install OpenSSL and NGINX with its HTTP SSL, proxy, and limit-connection modules. Provision a dedicated server certificate through a trusted administrative channel. For a local-only install, generate a self-signed server certificate with an IP subject alternative name under the voice service account:

```sh
umask 077
mkdir -p "$voice_root/tls"
openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 365 \
  -subj /CN=TermagDemoVoice -addext subjectAltName=IP:127.0.0.1 \
  -addext basicConstraints=critical,CA:FALSE -addext extendedKeyUsage=serverAuth \
  -keyout "$voice_root/tls/ingress.key" -out "$voice_root/tls/ingress.crt"
```

Install a trusted copy of the **certificate only** where the backend service can read it and only the administrator can replace it. Set `NODE_EXTRA_CA_CERTS` in the backend supervisor to that path, or append the certificate to its existing extra CA bundle. The backend reads this at Node startup. Keep verification enabled and restart the backend when its trust file changes. Provision the next certificate before expiry and coordinate ingress and backend trust rotation. Keep the private key with the voice service account. If moving an existing plaintext deployment to HTTPS and the bearer may have been exposed, rotate the bearer in both supervisors.

Provision `/run/termag-demo-voice` as mode `0700`, owned by the dedicated service account, at each boot. For instance, use `RuntimeDirectory=termag-demo-voice` and `RuntimeDirectoryMode=0700` in the Gunicorn supervisor unit. From `voice-runtime/`, with the token and model path already exported, run Gunicorn under that account:

```sh
export TERMAG_DEMO_VOICE_STATE="$voice_root/profiles"
export TERMAG_DEMO_VOICE_THREADS=4
export HF_HUB_OFFLINE=1
install -d -m 700 "$TERMAG_DEMO_VOICE_STATE"
exec .venv/bin/gunicorn --config python:synthesis_progress --bind unix:/run/termag-demo-voice/gunicorn.sock \
  --umask 0o077 --workers 1 --worker-class sync \
  --backlog 8 --timeout 270 --no-control-socket 'qwen_model:app_from_env()'
```

After the runtime directory exists, stage the certificate, key, and bearer authorization map there on each startup. Use a 32–128 character URL-safe random service token, for example the output of `openssl rand -hex 32`. Supply the same token through the private supervisor environment of the ingress, runtime, and backend. Restrict access to the generated map just like the private key. Run the loopback HTTPS ingress as a separate supervised process under the same dedicated account:

```sh
install -m 600 "$voice_root/tls/ingress.crt" /run/termag-demo-voice/ingress.crt
install -m 600 "$voice_root/tls/ingress.key" /run/termag-demo-voice/ingress.key
.venv/bin/python write_ingress_auth.py /run/termag-demo-voice/ingress-auth.conf
nginx -t -p /run/termag-demo-voice/ -c "$PWD/nginx.conf"
exec nginx -p /run/termag-demo-voice/ -c "$PWD/nginx.conf"
```

NGINX checks bearer authorization before applying its request connection limit or buffering the body. It buffers authenticated requests up to 57 MiB in the private runtime directory before forwarding them. Gunicorn checks the bearer again before parsing bodies or running the model. When rotating the bearer, regenerate the map and coordinate restarts of the ingress, runtime, and backend. Keep the listener on a backend-only host or network namespace when local users are untrusted, since TCP and TLS handshakes precede HTTP authentication. The browser and project boxes use the authenticated Termag backend.

One synchronous worker loads the checkpoint and serializes inference and mutations. Run one service instance per state directory. During synthesis, the stream loop refreshes Gunicorn’s 270-second process watchdog. The loop sends a transport heartbeat every five seconds when idle, while model stage and codec checkpoints track synthesis progress separately. Four minutes without a model checkpoint fails the job. An interrupted model gets ten seconds to unwind before the writer is recycled. Gunicorn retains its watchdog for startup, other requests and a stalled stream loop. CPU time varies with clip length and script. A scene that reaches the approximately 30-second audio codec cap returns HTTP 422.

NGINX upstream send and read timeouts measure inactivity. Preserve the full-body request buffer, early ingress authentication, bounded connection count and client header/body timeouts. Pass through `X-Accel-Buffering: no` on progress responses and propagate client disconnects. Keep request and access logs and body tracing disabled wherever they could retain voice data or IDs.

Existing Quick profiles keep a transcript, codec sequence and speaker embedding. Existing Extended styles also retain their original WAV. Technical enrollment sends six ordered readings of up to 150 seconds per body, with an independently captured opening sentence of 2–17 seconds attached to reading one. All seven audio segments use mono PCM16 WAV at 24 kHz. The request ceiling is 58,742,632 bytes. The worker verifies both the ordered scripts and the exact opening text. Qwen encodes the opening audio and its exact text for in-context learning, with a maximum of 212 codec steps. It extracts speaker embeddings from the opening and consecutive, evenly divided chunks of up to 20 seconds from the remaining audio. It pools the embeddings weighted by sample count into one float32 speaker tensor. Stale clients may still submit the previous six short passages, using the shortest suitable complete reading for the codec and the joined six readings for the speaker encoder. Two-passage clients still submit the two legacy scripts. The prepared prompt is staged only after an audible full-ICL sample, with at most one draft per account, 32 drafts total, each eligible for save for up to 10 minutes. Saving the draft replaces the active voice in one SQLite transaction. Guided enrollment stores the transcript and prompt, without retaining raw WAVs. Existing Quick and Extended references remain readable by the legacy API until whole-profile deletion. If the database comes from the comparison build, startup imports the active combination and securely removes inactive combinations and candidate prompts.

Guided sample and speech both use Qwen’s full ICL, Auto language and normal generation budget. Both require EOS and audible PCM. Split narration at the normal scene input and codec limits. Treat the database, rollback journals, disks, snapshots and backups as sensitive voice data. Govern backup retention separately so a restore cannot resurrect deleted profiles. Plan for re-enrollment when changing checkpoints or prompt formats.

## Private API

All routes require `Authorization: Bearer <token>`. The caller must translate its authenticated user ID to a lowercase 64-character SHA-256 hex ID. The bearer is a service credential with access to every profile.

The authenticated Termag orchestrator owns the `demo-voice-enabled` boolean evaluation for the requesting user (false fallback, no Try early). Provisioning the model, ingress, and backend URL and token makes the runtime available to that service. User-facing demo voice also requires the orchestrator integration and an enabled flag evaluation. Keep the runtime origin and bearer server-side. Termag session cookies and user tokens confer no runtime access. The runtime accepts service authentication and leaves user targeting to the orchestrator.

| Request | Successful response |
| --- | --- |
| `GET /v1/profiles/{id}` | `200` with `{"status":"not_enrolled"}` or `{"status":"ready"}` |
| `PUT /v1/profiles/{id}` with `audioWavBase64` and `transcript` | `200` with `{"status":"ready"}` after durable enrollment |
| `DELETE /v1/profiles/{id}` | `204`, including when already absent |
| `POST /v1/profiles/{id}/speech` with `text` | `200 audio/wav`, mono PCM16 at 24 kHz |
| `POST /v1/profiles/{id}/preview` with the fixed Settings sentence in `text` | `200 audio/wav`, mono PCM16 at 24 kHz |

`PUT /v1/profiles/{id}/guided/{draft}` accepts an ordered `takes` array of six (or two legacy) `audioWavBase64` and `transcript` pairs. The runtime validates every script so a stale browser cannot pair new transcripts with old recordings. It streams the same synthesis progress protocol as speech, or returns the sample WAV directly. `PATCH` on the same URL commits the prepared prompt. `DELETE` discards it. The orchestrator checks account access, same origin, consent and the prepared audio job before committing. Deleting the profile discards any draft and all saved references. Legacy `/styles` requests still support existing Extended enrollments.

The speech, preview and guided preparation requests accept an optional numeric `temperature` from 0.60 to 1.30 in steps of 0.05. Missing values use 0.75. The orchestrator reads the saved preference for the authenticated speaker and sends it with each new synthesis. It applies to primary talker sampling. A legacy preview can still fall back to its existing recovery prompt and sampling settings.

Roll out the updated voice runtime before exposing the Settings control. Older runtime builds accept the additional request field but ignore it. Apply the additive `users.demoVoiceTemperature` migration before starting the updated backend. Older orchestrators can call the updated runtime without the field and receive the 0.75 default. Existing profile files and CLI clients work with the updated runtime and orchestrator.

Termag sends `X-Termag-Voice-Mutation-Deadline` on PUT, PATCH and DELETE as epoch milliseconds. Keep the backend and runtime clocks synchronized. Expired mutations roll back and return `408`. A lost save response still requires a status check. The normal preview for legacy enrollments retains its shorter, seeded retry path. Both attempts use the requested temperature. Missing profiles and expired drafts return `404`. Oversized bodies return `413` and invalid fields return `400`.

## Test

The HTTP/storage tests use a fixture model and use SciPy for mixed-rate reference assembly. To run the local ingress check, put NGINX, OpenSSL, and the runtime virtualenv on `PATH` and set `TEST_VOICE_INGRESS=1` when running the tests. The smoke script uses the real service and an explicitly permitted or synthetic reading. It enrolls a random disposable profile, generates a WAV and deletes the profile. Keep reference and output paths private.

```sh
.venv/bin/python -m unittest discover -v
.venv/bin/python smoke.py /private/reading.wav \
  'The exact words from the guided reading go here.' /private/narration.wav \
  --cacert /run/termag-demo-voice/ingress.crt
```

## Generation progress

The backend can opt into `Accept: application/x-ndjson` on the private speech and preview requests. Heartbeats are negotiated separately with `X-Termag-Voice-Heartbeat: 1`, so a reader from before this change still gets only the legacy phase events and terminal WAV during a runtime-first upgrade. With both headers the runtime flushes an initial heartbeat, periodic heartbeats and phase events followed by a terminal WAV (base64) or a sanitized failure. Existing clients can continue to request the WAV directly. Keep proxy response buffering disabled so intermediate events reach the backend while Qwen is running.

With pinned `qwen-tts` 0.1.1, `generate_voice_clone` returns the waveform and sample rate after synthesis. The advertised model streaming architecture and `non_streaming_mode` setting do not turn this call into an incremental waveform API. The adapter observes entry into the pinned talker's generation call and its return before codec decoding. A preview retry is reported only when the adapter actually starts the second attempt. The runtime's first event means it accepted the request and is preparing the input. Before that event the backend is waiting for the runtime, which can include the synchronous worker's queue. With older runtimes or buffered connections the UI may only see waiting before completion. A poll can skip a brief phase. Elapsed time is measured at the backend and includes time spent waiting. The codec cap is a safety bound and supplies no percentage or estimated time remaining.
