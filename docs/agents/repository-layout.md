# Repository layout

Moved out of [AGENTS.md](../../AGENTS.md), which keeps a short index of it. Paths are from the repository root.

```
termag/
├── backend/                        Express + TS server, port 3040
│   ├── src/
│   │   ├── auth/                   ALLOWED_USERS parser (incl. domain wildcards) + tests
│   │   ├── routes/                 REST: projects, status, usage, worktime, sharing, auth,
│   │   │                            instances (box CRUD), workstreams, visits, warp
│   │   ├── providers/registry.ts   Provider registry — adding a provider lives here
│   │   ├── services/               tmux, tmuxPoller, status, humanActivity, agentRegistry,
│   │   │                            agentRuntime (session reconstruction on reconnect),
│   │   │                            boxProvisioner (AWS box provisioning), warpSampler,
│   │   │                            workstreams (git-worktree management), usage tracking
│   │   └── middleware/auth.ts      Google OAuth gate + email→unixuser mapping + dev-login bypass
│   └── prisma/                     schema + migrations
├── frontend/                       React 18 + Vite, basename /termag
│   └── src/
│       ├── components/             Terminal (xterm.js), ProjectControl, UsageMini (two-tube
│       │                            thermometers + 7d/30d human-activity charts + visits +
│       │                            flow-speed sections), Hyperspace
│       ├── providers/registry.ts   Mirror of backend provider registry — must stay in sync
│       ├── contexts/               AuthContext, ProjectContext
│       ├── theme/                  schema.ts (mirror of backend/src/theme/schema.ts — must stay
│       │                            in sync), ThemeProvider (CSS variables on <html>), apply.ts
│       └── services/               REST + WebSocket clients
├── agent/                          Per-user agent (plain JS, no build step)
│   ├── agent.js                    main entry — WebSocket to backend, node-pty + tmux attach,
│   │                                heartbeat-driven dead-connection detection
│   ├── codex-status-bridge.js      Codex app-server status normalization
│   ├── codex-status-normalizer.js
│   ├── xclip-shim.sh               fake xclip installed at ~/.local/bin/xclip so Claude Code's
│   │                                Ctrl+V image paste finds the browser's image (+ .test.sh)
│   ├── read-image.js               `read-image` RPC: an image file on the box as base64 (type by magic
│   │                                bytes, no SVG, 10 MiB cap) for the terminal's hover preview of image
│   │                                paths, served by GET /api/projects/:id/image (routes/sessions.ts)
│   ├── agent.config.example.json   sample per-user agent config
│   └── initial-AGENTS.md           template seeded into new projects on creation
├── relay/                          Chrome tab-capture relay (runs on user's laptop)
├── site/                           Internal how-it-works site (GitHub Pages; cites the code, see site/README.md)
├── operaton/                       The Agent processes engine's image (Operaton + the AWS JDBC wrapper for Aurora IAM),
│                                    its local compose run, smoke, image scan and Flowable portability checks
├── packer/                         AMI build for box images (Packer config + scripts)
├── preview-launcher/               Go: termag-preview, the Landlock + seccomp launcher behind `termag preview run`
│                                    (baked into box images; its tests need a box's kernel; see its README)
├── terraform/
│   └── box/                        V1 Terraform shape of a box, reference only (boxProvisioner is the live path)
├── docs/
│   ├── agents/                     What AGENTS.md indexes: domain model, repository layout, architecture, build and test, data and schema, configuration,
│   │                               observability, integration surfaces, gotchas (each in full)
│   ├── box-provisioning.md         Design doc for orchestrator-driven box provisioning
│   ├── environment.schema.json     JSON Schema of an environment definition (.termag/environment.json)
│   └── hosted-apps.md              How to host extra apps on ALB suburls via the nginx gateway
└── deploy/                         systemd units, Apache snippet, claude-hooks.md, setup walkthrough (Linux + macOS)
```
