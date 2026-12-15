---
project: termag
status: production
status_description: 'Multi-user workspace orchestrator. Runs paired tmux sessions per project, web terminals via xterm.js + WebSocket, multi-provider agent choice (Codex, Claude, Mistral/vibe, Devin), Slack + Discord integration, project sharing with collaborators, two-tube thermometer UI tracking agent working time and human activity, pinned/recent-activity-sorted project list, on-demand EC2 box provisioning via the AWS SDK from a Packer-baked AMI ("Add box" button) with projects routed by `Instance`, per-project git-worktree workstreams (every project starts with `main`), and visit/flow-speed telemetry (ProjectVisit + WarpSample) surfaced in the usage overlay.'
last_updated: 2026-11-26
last_updated_by:
  - agent:claude-opus-4-6
  - agent:claude-opus-4-7
  - agent:sweeper-claude-opus-4-7
  - agent:claude-opus-5
  - agent:claude-opus-5-5
wiki_schema_version: 1
---

# AGENTS.md — termag

## What This Is

A multi-user workspace manager for running AI coding agents in parallel. Each project gets a paired set of tmux sessions — an **agent** pane (Codex, Claude Code, or other agents) and a **ctrl** pane (regular terminal for sudo / interactive auth / things the agent can't run). The web UI renders both terminals side-by-side with xterm.js, shows real-time agent status (working/waiting/idle from Claude hooks + Codex app-server), and exposes per-project usage and a Slack `/t` command surface.

Auth is Google OAuth with an `ALLOWED_USERS` allowlist mapping `email:unixuser`.

**This file's budget is 32 KiB.** Codex reads only the first 32 KiB of `AGENTS.md` (its `project_doc_max_bytes` default) and drops the rest silently, so the file stays an index: put detail in `docs/agents/` and link it from here. `backend/src/docsLists.test.ts` fails once the file passes 32 KiB.

## Status

Production. Providers include Claude, Codex, Cursor, Devin, pi and Mistral (vibe); the list is `backend/src/providers/registry.ts`. The orchestrator provisions EC2 boxes on demand and routes each project to an `Instance`; every project has a `main` workstream backed by a git worktree.

## Domain Model

The concepts the rest of this file and the code assume, one paragraph each, in [docs/agents/domain-model.md](docs/agents/domain-model.md): **Project**, **Paired tmux sessions**, **Workstream**, **Instance ("box")**, **Provider registry**, **Per-user agent process**, **Status events**, **Context-token warnings**, **Rate-limit detection**, **Working-time tracking**, **User segments (engagement ladder)**, **Human activity tracking**, **Project visit telemetry**, **Warp / flow-speed telemetry**, **Project sharing**, **Space**, **Automation**, **Admin surface**, **Agent-to-agent asks**, **Desktop bridge**, **Status WebSocket**.

## Repository Layout

The full tree, with each directory's key files and every design doc under `docs/`: [docs/agents/repository-layout.md](docs/agents/repository-layout.md). The top level:

- `backend/` — Express + TS server, port 3040: `src/routes/` (REST), `src/services/` (tmux, poller, status, boxProvisioner, workstreams, …), `src/providers/registry.ts`, `prisma/` (schema + migrations)
- `frontend/` — React 18 + Vite, basename `/termag`; `src/providers/registry.ts` and `src/theme/schema.ts` mirror the backend's and must stay in sync
- `agent/` — the per-user agent (plain JS, no build step): `agent.js`, the Codex status bridge, `initial-AGENTS.md` (seeded into new projects)
- `cli/`, `cli-go/` — the `termag` CLI; `relay/` — Chrome tab-capture relay
- `packer/` — box AMI build; `preview-launcher/` — Go Landlock + seccomp launcher; `terraform/box/` — reference only (boxProvisioner is the live path)
- `deploy/` — systemd units, Apache snippet, `claude-hooks.md`, `setup.md`
- `docs/` — design docs and runbooks; `docs/agents/` holds what this file indexes

## Architecture

Diagram, request routing and the design trade-offs (split backend + per-user agents, Slack Socket Mode, the managed Codex bridge, two provider registries, orchestrator-driven provisioning): [docs/agents/architecture.md](docs/agents/architecture.md). In short:

```
Browser ──https──▶ Apache (:443, /termag/*) ──▶ backend :3040 (REST /termag/api/*, WS /termag/ws/*)
Backend: REST + WebSockets (terminal, status, agent), tmux poller, boxProvisioner (AWS SDK),
         Slack Bolt (Socket Mode), Postgres (Prisma)
Per-user agent (systemd --user, as the unix user) ──WS /termag/ws/agent──▶ backend; node-pty + tmux; Codex bridges
Claude Code hooks ──curl POST──▶ :3040/termag/api/status
```

The web UI serves chat at `/termag/` and Lab at `/termag/labs/`.

### Security design

Start with who can do what today and what access the feature adds. Use the existing
credential and workflow wherever they establish whose authority the operation needs.
Grant only that operation. If access can change while it runs, check again at delivery.
Before adding a token, approval step or table, name the unauthorized action it prevents
and check for shared work that addresses it. If a narrower pilot is enough, document
the specific risk its owner accepts and when to revisit it.

## Data & Schema

`backend/prisma/schema.prisma` is the source of truth. The key models, their notable constraints and the recent migration history are in [docs/agents/data-and-schema.md](docs/agents/data-and-schema.md).

## Configuration

Every service's environment variables, which are secrets, and what differs between dev and prod: [docs/agents/configuration.md](docs/agents/configuration.md).

## Build, Run, Deploy

Every command (build, systemd units, Claude hooks, AMI bake, the container) and the macOS notes: [docs/agents/build-and-test.md](docs/agents/build-and-test.md). First-time setup is `deploy/setup.md`; box provisioning is `docs/box-provisioning.md`; the container is `docs/container-deploy.md`.

```bash
cd backend && npm install && npm run build      # and the same in frontend/
sudo systemctl enable --now termag              # main server; per-user agent: deploy/termag-agent.service
```

- **Box AMI:** merging to main bakes it (`publish-ami.yml`); on demand, Actions → "Publish AMI". The bake role trusts `refs/heads/main` only, so a branch can't be baked (`packer/README.md`).
- **Boxes** are provisioned only from the UI's New project dialog ("a new box…"). A `terraform apply` in `terraform/box/` makes a box with no `Instance` row.
- **Suburl apps** on the orchestrator go through its nginx gateway (`/srv/termag/apps/<name>/`). Never hand-create ALB target groups or listener rules for one (`docs/hosted-apps.md`).
- **macOS:** the per-user agent runs under `launchd`, with no linger equivalent (`deploy/setup.md`).

## Pull requests

Run `pre-commit install` once after cloning to enable the gitleaks hook and its deny-list
(`.gitleaks.toml`). Before pushing, check `git remote -v` and confirm the destination.

When the user asks you to open a PR from a project workstream, run the checks, commit, and push the
branch. On a Termag box, use the `termag-pr` skill to write the description and open the PR; its
instructions are also checked in at [deploy/claude-skills/termag-pr/SKILL.md](deploy/claude-skills/termag-pr/SKILL.md)
for boxes where the skill is not installed. Confirm
the PR exists on GitHub and return its full URL. Fix recoverable publishing errors and retry. If
publishing is blocked, report the blocker and where the branch was left.

Use `type(scope): summary` for the PR title and commit subject. Examples include
`fix(chat): restore the session title` and `feat(cli): add JSON output`.

## Testing

**Changes should ship with tests.** The backend runs vitest; details, the patterns and the e2e fakes are in [docs/agents/build-and-test.md](docs/agents/build-and-test.md#testing).

```bash
cd backend && npm test                       # prisma generate, then vitest run (src/**/*.test.ts)
npm test -- src/auth/allowedUsers.test.ts    # one file;  npm test -- -t 'name'  for one test
```

- No linter or formatter for the TS/JS: `npm run build` (`tsc`) is the only static check. For `packer/**`, `terraform/box/**` and `deploy/**` the checks are `packer validate` and the `deploy/*.test.sh` and `packer/scripts/*.test.sh` scripts.
- Prefer pure modules for unit tests; importing a route file drags in Prisma, tmux and Slack. Pattern: `routes/bulkPin.ts` + `bulkPin.test.ts`. Postgres-backed tests are `*.integration.test.ts` (skipped without `TERMAG_TEST_PG_URL`); the frontend tests with Vitest too.
- **End-to-end stack:** `make e2e-up` / `make e2e-down` / `make e2e-test` (Postgres, backend, frontend, two stand-in boxes; opt-in `E2E_*` fakes, `E2E_FLAGS`). Check UI and box-protocol changes there before a PR: [docs/e2e-stack.md](docs/e2e-stack.md). A PR's demo video, captioned: `scripts/demo-kit/demo-kit.mjs`.

## Observability & Maintenance

Where logs live, how to tail them, health checks and routine operations: [docs/agents/observability.md](docs/agents/observability.md). The product-event list is there; `box.resumed` is the stop and hibernate resume sample. So are the orchestrator's server traces and how to find one ("Server traces").

## Integration Surfaces

The APIs, sockets and events other projects and boxes use, with payload shapes: [docs/agents/integration-surfaces.md](docs/agents/integration-surfaces.md).

## Gotchas

Read the matching entry in [docs/agents/gotchas.md](docs/agents/gotchas.md) before changing code in that area: each lede below is only the rule, not why it holds or what breaks.

One line per gotcha, linking its slug (`<area>-<subject>`, the anchor in gotchas.md), in alphabetical order by slug, the same order as gotchas.md. There are no numbers: cite a gotcha by its subject or its slug. Insert a new one where its slug sorts, in both files, never at the end (`backend/src/docsLists.test.ts` checks that the two lists match). Each line counts toward this file's 32 KiB budget, so keep headings short.

- [admin-env-admins](docs/agents/gotchas.md#admin-env-admins): Env-sourced admins are re-checked against `ADMIN_USERS` on every request; granted admins are not
- [admin-tokens](docs/agents/gotchas.md#admin-tokens): Admin tokens are `agent_tokens` rows with `scope = 'admin'` and must never reach `/ws/agent`
- [agent-bash-tool-shell](docs/agents/gotchas.md#agent-bash-tool-shell): Claude Code's Bash tool runs bash on a box, not the owner's zsh, and bash reads only `$BASH_ENV`
- [agent-launch-probes-first](docs/agents/gotchas.md#agent-launch-probes-first): `ensureAgentSessionsAndLaunch` probes before relaunching
- [agent-linger](docs/agents/gotchas.md#agent-linger): `loginctl enable-linger <user>` is mandatory (Linux)
- [agent-reconnect-backend-view](docs/agents/gotchas.md#agent-reconnect-backend-view): Agent reconnect reconstructs sessions from the backend's view, not the agent's
- [agent-restart-on-change](docs/agents/gotchas.md#agent-restart-on-change): Per-user agent must be restarted on `agent/agent.js` changes
- [ami-by-tag](docs/agents/gotchas.md#ami-by-tag): The box AMI is discovered by tag, not by id
- [ami-first-boot-path-index](docs/agents/gotchas.md#ami-first-boot-path-index): First boot rewrites the baked `/home/termag` path from a bake-time index, and the index step must stay the last provisioner
- [ami-kernel-pin-reviewed-syscalls](docs/agents/gotchas.md#ami-kernel-pin-reviewed-syscalls): The box image's GA kernel pin and the preview launcher's reviewed system-call list change together
- [ask-owner-only](docs/agents/gotchas.md#ask-owner-only): An ask run has the box owner's full access, which is why asks are owner-only
- [ask-push-clone-upstream](docs/agents/gotchas.md#ask-push-clone-upstream): A push-mode ask clone's branch tracks an origin branch, or the thread's chat loses its tools
- [ask-target-pr-history](docs/agents/gotchas.md#ask-target-pr-history): A thread on another PR fetches that PR's history in full, and its publish orders base-branch commits through GitHub
- [auth-allowed-users](docs/agents/gotchas.md#auth-allowed-users): `ALLOWED_USERS` maps email→unixuser
- [auth-canonical-request-paths](docs/agents/gotchas.md#auth-canonical-request-paths): A request path must be canonical: no `.` or `..` segment, `%2E`, `%2F`, `%5C`, backslash or `#`
- [auth-local-mode](docs/agents/gotchas.md#auth-local-mode): `AUTH_MODE=local` is the only sign-in bypass, and it is loopback-only
- [auth-okta-login-on-gesture](docs/agents/gotchas.md#auth-okta-login-on-gesture): A tab never starts the Okta login by itself, and while signed out no tab sends anything
- [auth-routes-source-of-truth](docs/agents/gotchas.md#auth-routes-source-of-truth): `routes/auth.ts` is the source of truth for sign-in modes
- [auth-session-cookie-host-prefix](docs/agents/gotchas.md#auth-session-cookie-host-prefix): Every cookie termag sets is `__Host-`, and only termag's paths receive the session cookie
- [auth-user-suspension](docs/agents/gotchas.md#auth-user-suspension): A suspended user is refused by the `suspendedAt` mark on every path, and a lift brings back only box tokens
- [automation-run-is-chat-turn](docs/agents/gotchas.md#automation-run-is-chat-turn): An automation run is a chat-runner turn, and only the relay or the timeout sweep may finish it
- [automation-webhook-payload-untrusted](docs/agents/gotchas.md#automation-webhook-payload-untrusted): An incoming webhook's payload is data in a nonce fence, and a box's credential never holds a webhook's secret
- [box-auto-update](docs/agents/gotchas.md#box-auto-update): A stale box is asked to update by the orchestrator, behind `box-auto-update-enabled`, and "current" means the newest box AMI's commit
- [box-claim-update](docs/agents/gotchas.md#box-claim-update): A box claimed from the warm pool is updated to the orchestrator's commit before its first launch, and every launch path waits for it
- [box-deploy-reconcile](docs/agents/gotchas.md#box-deploy-reconcile): `deploy/` is the source of truth, but only `termag-reconcile` makes it true on a running box
- [box-dotfiles-private-rerun](docs/agents/gotchas.md#box-dotfiles-private-rerun): A private dotfiles repo is cloned by a rerun, never by the claim's own run
- [box-hibernated-not-stopped](docs/agents/gotchas.md#box-hibernated-not-stopped): `hibernated` is not `stopped`, and hibernation is fixed at launch
- [box-per-unix-user](docs/agents/gotchas.md#box-per-unix-user): Boxes are provisioned per-Unix-user
- [box-quarantine-held-by-status](docs/agents/gotchas.md#box-quarantine-held-by-status): A quarantined box is held by its status: every path that starts, terminates or reconnects a box must refuse `quarantined`
- [box-repo-environment-file](docs/agents/gotchas.md#box-repo-environment-file): A box's default size comes from the repository's own `.termag/environment.json`, which is not a space's `.termag/`
- [box-resize-hibernation-pool](docs/agents/gotchas.md#box-resize-hibernation-pool): A resize stops a hibernated box plainly first, and a resized box may lose hibernation and its pool spec
- [box-routes-alb-bypass](docs/agents/gotchas.md#box-routes-alb-bypass): A route a box calls with its token needs terraform's ALB bypass, or every box gets a 403
- [box-setup-off-core-only](docs/agents/gotchas.md#box-setup-off-core-only): Every `termag-reconcile` item is `core` or `feature`, and a box with termag setup off gets core only
- [box-sg-ascii](docs/agents/gotchas.md#box-sg-ascii): EC2 security-group descriptions must be ASCII
- [box-xclip-shim](docs/agents/gotchas.md#box-xclip-shim): `~/.local/bin/xclip` is a termag shim, not X11 xclip
- [briefing-on-owner-box](docs/agents/gotchas.md#briefing-on-owner-box): The daily briefing runs on the owner's box, never on the orchestrator, and is opt-in
- [browser-pane-guest-chromium](docs/agents/gotchas.md#browser-pane-guest-chromium): The browser pane's guest Chromium runs as `termag-guest`, and its sandbox is root's
- [chat-codex-turn-app-server](docs/agents/gotchas.md#chat-codex-turn-app-server): A Codex chat turn drives `codex app-server` under a CODEX_HOME of the chat's own, runs only with Full access, and its working time is `chat-runner:codex`
- [chat-cursor-turn-trust-and-transcript](docs/agents/gotchas.md#chat-cursor-turn-trust-and-transcript): A Cursor chat turn runs with `--trust` in a workspace of its own, its read tier is plan mode, and its history is a transcript the turn keeps
- [chat-devin-turn-acp-confined](docs/agents/gotchas.md#chat-devin-turn-acp-confined): A Devin chat turn drives `devin acp` from a turn process of termag's, never in the checkout, its read tier is ask mode under a HOME of its own, and its message never starts with a slash command
- [chat-live-turn-stdin](docs/agents/gotchas.md#chat-live-turn-stdin): A live chat turn's stdin closes once, late, and the wrapper says so with `stdin-ended`
- [chat-mermaid-sandboxed-frame](docs/agents/gotchas.md#chat-mermaid-sandboxed-frame): A Mermaid diagram is drawn in a sandboxed frame with svg-pan-zoom and Hammer.js, and Mermaid is only ever imported dynamically
- [chat-open-mode-own-tree](docs/agents/gotchas.md#chat-open-mode-own-tree): A chat turn gets its full tools only on the project's own tree, and a read-only turn tells the model and the person why
- [chat-pi-open-tiers-no-classifier](docs/agents/gotchas.md#chat-pi-open-tiers-no-classifier): pi's open tiers have no classifier, and only `--no-extensions` keeps the owner's MCP servers out
- [chat-pi-process-group-stop](docs/agents/gotchas.md#chat-pi-process-group-stop): A pi chat turn never loads the pi status extension, and is stopped with SIGTERM to its process group
- [chat-pi-turn-end-settled](docs/agents/gotchas.md#chat-pi-turn-end-settled): A pi turn ends on `agent_settled`, and a model error exits 0
- [chat-stream-line-timestamps](docs/agents/gotchas.md#chat-stream-line-timestamps): In Claude's stream-json, only `assistant` and `user` lines carry a time
- [chat-turn-cost-session-total](docs/agents/gotchas.md#chat-turn-cost-session-total): A chat turn's `total_cost_usd` is the session's cost so far, not the turn's
- [cli-go-generated-and-ported](docs/agents/gotchas.md#cli-go-generated-and-ported): A command's help, options or usage lives in `cli-go/internal/cli/spec.go`, the spec's source of truth; a behaviour change to a command in `cli-go/ported.txt` needs a hand-port into Go, and `make -C cli-go generate` rewrites its fixtures
- [cloud-runner-bazel-output-base](docs/agents/gotchas.md#cloud-runner-bazel-output-base): A session checkout's Bazel output base is removed by `termag-claude-runner`, by path hash
- [container-no-local-tmux](docs/agents/gotchas.md#container-no-local-tmux): The container has no local tmux — `LOCAL_SESSIONS_ENABLED=false`
- [db-session-table](docs/agents/gotchas.md#db-session-table): `session` table is `connect-pg-simple`'s, but it IS declared in `schema.prisma`
- [deploy-apache-websocket-order](docs/agents/gotchas.md#deploy-apache-websocket-order): WebSocket upgrade ordering in Apache
- [deploy-db-guard](docs/agents/gotchas.md#deploy-db-guard): `termag.service` runs `db:guard` before every start, and it can refuse
- [deploy-host-homes-cutover](docs/agents/gotchas.md#deploy-host-homes-cutover): Host homes reach a new orchestrator only after the old one terminates, and nothing may touch a host account before that
- [flags-try-early-rules](docs/agents/gotchas.md#flags-try-early-rules): Only flags marked `optIn` may carry Try early's rules, because a browser can claim any `earlyAccess`
- [git-marks-prs-and-commits](docs/agents/gotchas.md#git-marks-prs-and-commits): A PR or commit made on a box is marked as termag's, and authorship is never touched
- [github-broker-ghes-meta](docs/agents/gotchas.md#github-broker-ghes-meta): To `gh`, the GitHub broker is a GitHub Enterprise Server, so the gateway answers its version probe
- [o11y-agent-resource-attributes](docs/agents/gotchas.md#o11y-agent-resource-attributes): Every agent telemetry resource carries the same four attributes
- [o11y-server-tracing](docs/agents/gotchas.md#o11y-server-tracing): Server tracing loads second in `index.ts`, and work outside a request starts its own trace with `rootSpan`
- [page-comments-frame](docs/agents/gotchas.md#page-comments-frame): A space's HTML page runs its own scripts in two sandboxed frames, and the outer one's `frame-src 'none'` is what keeps it off the network
- [pane-alt-screen-no-history](docs/agents/gotchas.md#pane-alt-screen-no-history): Agent panes run their TUI on tmux's alternate screen — capture has no history there
- [pane-pr-checkout-confined](docs/agents/gotchas.md#pane-pr-checkout-confined): A Claude or pi pane in a pull request's checkout never loads the checkout's agent config; a fork's also starts confined, decided by the pane's shell at launch
- [preview-host-never-termag](docs/agents/gotchas.md#preview-host-never-termag): A preview host's request never reaches termag: its dispatch is the first middleware and never calls `next()`
- [project-access-by-membership](docs/agents/gotchas.md#project-access-by-membership): A project is reached by its members, not by `UserProject.userId`: check it with `ownedProject`, list it with `memberOf`
- [project-dir-symlinks](docs/agents/gotchas.md#project-dir-symlinks): Project working dirs may be symlinks
- [project-initial-commit](docs/agents/gotchas.md#project-initial-commit): New projects get a repo and an initial commit automatically, and the helper that does it lives in two files
- [project-list-order](docs/agents/gotchas.md#project-list-order): Project-list ordering is `pinned DESC, lastActiveAt DESC`
- [project-multi-repo-not-git](docs/agents/gotchas.md#project-multi-repo-not-git): A multi-repo project's directory is not a git repository
- [project-rename-conversations](docs/agents/gotchas.md#project-rename-conversations): Claude Code and pi keep a conversation by its checkout's path, so whatever moves a checkout moves its conversation folders
- [project-sharing-owner-agent](docs/agents/gotchas.md#project-sharing-owner-agent): Project sharing routes terminal access through the *owner's* per-user agent
- [project-team-members-one-writer](docs/agents/gotchas.md#project-team-members-one-writer): A team project's members, and the `SpaceMember` rows of its Project files, are written only by `services/projectMembers.ts`
- [provider-registry-two-files](docs/agents/gotchas.md#provider-registry-two-files): Provider registry lives in two files and must stay in sync
- [provider-string-not-enum](docs/agents/gotchas.md#provider-string-not-enum): `agentProvider` is a string, not an enum
- [push-endpoint-url](docs/agents/gotchas.md#push-endpoint-url): A push subscription's endpoint is a URL the server POSTs to
- [push-vapid-subject](docs/agents/gotchas.md#push-vapid-subject): `VAPID_SUBJECT` must be a public contact, or Apple refuses every push
- [review-pane-no-checkout-config](docs/agents/gotchas.md#review-pane-no-checkout-config): A review pane's reviewer loads none of the checkout's own startup config: Claude starts with `--setting-sources user`, Devin and Cursor in a folder of the pane's own
- [simple-ui-launchpad-controls](docs/agents/gotchas.md#simple-ui-launchpad-controls): New simple-UI controls are LaunchPad's, and monospace is for code
- [simple-ui-side-panel-ctrl-shell](docs/agents/gotchas.md#simple-ui-side-panel-ctrl-shell): The simple UI's side panel attaches the ctrl shell, never the agent pane, and shares its tmux window
- [slack-scopes](docs/agents/gotchas.md#slack-scopes): Slack scopes are large
- [slack-t-strips-api-key](docs/agents/gotchas.md#slack-t-strips-api-key): Slack `/t` executor strips `ANTHROPIC_API_KEY` from the spawned env
- [space-local-same-origin](docs/agents/gotchas.md#space-local-same-origin): Spaces on local storage serve members' files from termag's own origin, so every download keeps its sandbox headers
- [space-memory-frozen-prompt](docs/agents/gotchas.md#space-memory-frozen-prompt): A chat session's space memory is frozen into its system prompt at the session's first turn; changes come as a notice in the message
- [spawn-brief-claim](docs/agents/gotchas.md#spawn-brief-claim): An agent spawn's brief is claimed by the first launch, by spawn id or child project id, never by name
- [spawn-handoff-fixed-lines](docs/agents/gotchas.md#spawn-handoff-fixed-lines): A handoff types only fixed lines, and a restart's relaunch is claimed like a spawn's brief
- [status-claude-hooks-background](docs/agents/gotchas.md#status-claude-hooks-background): Claude Code hooks fire `curl ... &` (background)
- [status-cloud-session-key](docs/agents/gotchas.md#status-cloud-session-key): A cloud session's live status is keyed by the runner's tmux session name, not a project
- [status-codex-bridge](docs/agents/gotchas.md#status-codex-bridge): Codex bridge subprocess is owned by the per-user agent
- [status-context-warnings-pane-text](docs/agents/gotchas.md#status-context-warnings-pane-text): Context-token warnings are parsed from agent pane text, not a structured signal
- [status-desktop-thread-checkout](docs/agents/gotchas.md#status-desktop-thread-checkout): A desktop thread's status is filed by its checkout, not its tmux pane
- [status-provider-posts-own](docs/agents/gotchas.md#status-provider-posts-own): A provider that runs on boxes must post its own status, with a registered `source` — the tmux poller only sees the orchestrator's tmux
- [status-rate-limit-pane-text](docs/agents/gotchas.md#status-rate-limit-pane-text): Rate-limit detection is also pane-text parsing
- [status-stale-waiting](docs/agents/gotchas.md#status-stale-waiting): Stale `waiting` status is auto-cleared by the per-user agent
- [status-tmux-poller-patterns](docs/agents/gotchas.md#status-tmux-poller-patterns): tmux poller patterns are provider-specific
- [status-working-time-source](docs/agents/gotchas.md#status-working-time-source): Working-time attribution is per-provider source
- [test-fake-timers-fake-intl](docs/agents/gotchas.md#test-fake-timers-fake-intl): `vi.useFakeTimers()` fakes `Intl` too, so a timezone spy does nothing under it
- [test-root-only-cases](docs/agents/gotchas.md#test-root-only-cases): A test case that needs a file you don't own runs only as root
- [tmux-argv-not-shell-string](docs/agents/gotchas.md#tmux-argv-not-shell-string): Never build a shell string to type text into tmux — spawn `tmux` with an argv array
- [ui-daily-theme-days](docs/agents/gotchas.md#ui-daily-theme-days): A day's theme is CSS and code from an agent: its sprite runs only in the sandboxed frame, and a person reviews each day
- [ui-landing-gate-redirects](docs/agents/gotchas.md#ui-landing-gate-redirects): A landing gate redirects with `GateRedirect`, never a bare `<Navigate>`, and dev mode hides the race it guards
- [ui-theme-settings-two-modules](docs/agents/gotchas.md#ui-theme-settings-two-modules): Theme settings are a JSON column validated by a module that exists twice
- [ui-thermometer-scale](docs/agents/gotchas.md#ui-thermometer-scale): Thermometers use an absolute 8h scale, not p50-relative
- [ui-whats-new-entries](docs/agents/gotchas.md#ui-whats-new-entries): A change people will notice adds or edits its What's new entry, in the PR that makes it live
- [ui-zoom-lock](docs/agents/gotchas.md#ui-zoom-lock): The viewport zoom lock is the workspace's, not the phone's
- [workstream-main](docs/agents/gotchas.md#workstream-main): Every project has a `main` workstream by default
- [workstream-review-pane-role](docs/agents/gotchas.md#workstream-review-pane-role): The Review pane is a fifth session role, and the role list lives in five places
- [worktime-day-is-the-persons](docs/agents/gotchas.md#worktime-day-is-the-persons): A working-time day is the person's own, in the zone their clients last sent

## Related

**Other projects:**
- [agent-wiki](https://github.com/psecor/agent-wiki) — the docs spec this project's `AGENTS.md` follows; consumes nothing from termag at runtime

**Topics:**

**Moved out of this file** (each keeps the full text):
- [docs/agents/domain-model.md](docs/agents/domain-model.md)
- [docs/agents/repository-layout.md](docs/agents/repository-layout.md)
- [docs/agents/architecture.md](docs/agents/architecture.md)
- [docs/agents/build-and-test.md](docs/agents/build-and-test.md)
- [docs/agents/data-and-schema.md](docs/agents/data-and-schema.md)
- [docs/agents/configuration.md](docs/agents/configuration.md)
- [docs/agents/observability.md](docs/agents/observability.md)
- [docs/agents/integration-surfaces.md](docs/agents/integration-surfaces.md)
- [docs/agents/gotchas.md](docs/agents/gotchas.md)
