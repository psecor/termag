# Build, run, deploy and testing

Moved out of [AGENTS.md](../../AGENTS.md), which keeps a short index of it. Paths are from the repository root.

## Build, run, deploy

```bash
# build
cd backend && npm install && npm run build
cd ../frontend && npm install && npm run build

# run main server
sudo systemctl daemon-reload && sudo systemctl enable --now termag

# run per-user agent (as that user, Linux)
mkdir -p ~/.config/systemd/user
cp deploy/termag-agent.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now termag-agent
sudo loginctl enable-linger <username>     # so it runs without an active login

# wire Claude Code hooks (per user)
# add the JSON block from deploy/claude-hooks.md to ~/.claude/settings.json

# build a box AMI
# automatic: the three-hourly `check-box-ami` job (publish-ami.yml) bakes when
# box image inputs changed, the newest image is over 6 hours old, or its full
# bake is over 7 days old.
# on demand: GitHub → Actions → "Publish AMI" → Run workflow → target=box
# (or `both`) + tick `publish`; new boxes then pick up the newest Component=box
# AMI by tag. Without `publish` the result is a Component=box-candidate that
# discovery ignores -- inspect it, promote by retagging. Main only: the bake
# role trusts refs/heads/main, so a branch can't be baked (packer/README.md).
# local fallback (per-template init — `packer init .` errors on dup vars):
cd packer && packer init box.pkr.hcl && packer build box.pkr.hcl

# provision a box: the UI's New project dialog ("a new box…") is the only path
# the orchestrator knows about. boxProvisioner calls EC2 + IAM directly, so whatever a
# `terraform apply` in terraform/box/ creates has no Instance row behind it.

# run the orchestrator as a container (control plane only; boxes stay EC2)
docker build -t termag-orchestrator .
docker run --rm --env-file backend/.env termag-orchestrator npm --prefix backend run db:push   # schema sync
docker run --rm -p 3040:3040 --env-file backend/.env termag-orchestrator                       # serve
```

**Container deployment** — `Dockerfile` + `docs/container-deploy.md` (runtime contract: `/public/status` health, env, DB, auth modes, agent-endpoint requirements, single-replica constraint, EC2→container cutover runbook). CI for the TypeScript + image is `.github/workflows/container-ci.yml`; `publish-image.yml` pushes to ECR.

**Operaton image** (the Agent processes engine) — `operaton/Dockerfile`, built from `operaton/`; design, networking, Aurora IAM auth and the terraform write-up in `docs/operaton-service.md`. Local run: `make operaton-up` (`make operaton-down` drops it), or by hand `docker compose -f operaton/compose.yaml up -d --build`; then `operaton/local/smoke.sh`, `operaton/local/scan.sh termag-operaton:local` (Trivy; fails on fixable HIGH/CRITICAL) and `operaton/local/portability.sh`. CI is `.github/workflows/operaton-image.yml`: smoke, the image scan and Flowable portability on PRs, and a scan then an ECR push on main once its repository Variables exist. It never deploys.

Apache snippet in `deploy/apache.conf`. See `deploy/setup.md` for the canonical first-time walkthrough (covers both Linux/systemd and macOS/launchd for the per-user agent); `deploy/claude-hooks.md` for the hook config; `docs/box-provisioning.md` for the orchestrator-driven box-provisioning design.

**Suburl apps on the orchestrator** — the orchestrator AMI ships an nginx gateway on :3040 that routes `/termag` to the backend (:3100) and any other path prefix to apps registered under `/srv/termag/apps/<name>/` (an nginx snippet + a systemd unit on the persistent volume, re-registered at every boot by `termag-apps-boot`). Never hand-create ALB target groups or listener rules for an app — see `docs/hosted-apps.md`.

**macOS note** — the per-user agent runs under `launchd` instead of `systemd --user`. There's no linger equivalent; the LaunchAgent plist (`~/Library/LaunchAgents/`) handles auto-start at login. See `deploy/setup.md` for the plist template and `launchctl` commands.

**Pre-commit** — a `gitleaks` hook is configured in `.pre-commit-config.yaml` with rules in `.gitleaks.toml`. Run `pre-commit install` once after cloning so leaked AWS / Slack / OAuth credentials get caught before they land in history.

## Testing

**Changes should ship with tests.** The backend runs [vitest](https://vitest.dev):

```bash
cd backend && npm test                       # prisma generate, then vitest run — discovers src/**/*.test.ts
npm test -- src/auth/allowedUsers.test.ts    # one file
npm test -- -t 'domain wildcard'             # one test by name
npm run test:watch
```

**No linter or formatter is configured for the TS/JS here** (the review/merge flow around CI, Bugbot and the approval agent is in `docs/pr-workflow.md`) — `npm run build` (`tsc`)
is the only static check on backend/frontend code. `.github/workflows/container-ci.yml`
runs backend and frontend Vitest, `tsc` and the image build. The backend and
frontend suites are sharded (`vitest --shard=i/N`: 5 backend runners, 4 frontend), with
`tsc`/`vite build` in a job of their own, so a PR's checks take about 5 minutes instead of
17. The jobs named exactly `backend` and `frontend` are aggregates that need their shards
and build: those are the check names to read, and to keep when the layout changes. Each
backend shard provisions Postgres for the `*.integration.test.ts` files that need one (they
skip without `TERMAG_TEST_PG_URL`). The engine client's `*.integration.test.ts` run against a real Operaton and skip without
`TERMAG_TEST_OPERATON_URL`, the engine's base URL with the REST user in it (`http://termag:<password>@127.0.0.1:18080`):
`make operaton-up` starts one and writes the line to `~/.cache/termag-operaton/env`
(`services/agentProcesses/engine/testkit.ts`; each suite works in a tenant of its own). In CI only
`.github/workflows/operaton-client.yml` sets it: it starts `operaton/compose.yaml` and runs the agentProcesses tests
on PRs and main pushes that change `operaton/**`, `backend/src/services/agentProcesses/**` or the workflow, outside the required `backend` check. A test that fails only sharded shares state with another
file: fix it, don't skip it. The image job's two builds share one Actions layer cache. `.github/workflows/box-ami-ci.yml` covers shell + HCL
(`packer/**`, `terraform/box/**`, `deploy/**`). `.github/workflows/agent-ci.yml`
runs every `agent/*.test.js` on Ubuntu 24.04 (Node 24) when `agent/**` or a file
its tests read outside `agent/` changes (the workflow's `paths` list them); a file that can't run there goes in its
`EXCLUDE` list with a reason.

Prefer **extracting logic into pure, side-effect-free modules** and unit-testing
those — importing a route file like `routes/projects.ts` directly drags in a
module-level `PrismaClient` plus the tmux/slack/agentRegistry imports. See
`routes/bulkPin.ts` (+ `bulkPin.test.ts`) and `auth/allowedUsers.ts`
(+ `allowedUsers.test.ts`) for the pattern: the route handler stays a thin wrapper,
the testable logic lives in its own module. Code that needs a database goes in an
`*.integration.test.ts` beside it. The frontend tests with Vitest too
(`cd frontend && npm test`).

**End-to-end stack** — `make e2e-up` starts Postgres, the backend, the frontend and
two stand-in boxes (real `agent/agent.js`, temp homes, private tmux servers) under
one temp dir; `make e2e-down` removes it and `make e2e-test` scripts the whole
flow. Cursor cloud agents boot with it running. Use it to check UI and box-protocol
changes in a browser before a PR; real AWS is not covered, but box provisioning
(`E2E_EC2_LAUNCH`) and the warm pool (`E2E_WARM_POOL`, `scripts/e2e/warm-pool.test.sh`)
run against fakes. Opt-in fakes (`E2E_FAKE_AWS` via Floci, `E2E_FAKE_CLAUDE`, `E2E_FAKE_GITHUB`,
`E2E_TLS`, `E2E_SSHD`, `E2E_EC2_BOXES`, `E2E_EC2_LAUNCH`, `E2E_WARM_POOL`, `E2E_TMUX_FAULTS`, `E2E_OTLP_SINK`) cover
what a feature needs beyond that, and `E2E_FLAGS` sets the stack's flags (TERMAG_FLAGS)
(`AUTH_MODE=local` only); extend them there rather than keeping one-off overlays.
Guide: [`docs/e2e-stack.md`](../e2e-stack.md), which also has recipes for the states a check or demo needs ("Setting up a scene").
A PR's demo, in the format the reviewer checks fastest, and how to record one: `docs/demos.md` and the kit, `scripts/demo-kit/demo-kit.mjs`.
