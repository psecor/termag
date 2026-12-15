# cli-go: the Go build of termag's CLI

One static `termag` binary that runs the commands it has ported itself and hands every other
command to the Node CLI in `cli/`, unchanged. It's a strangler: the Node CLI stays the fallback
for anything not ported yet, so every consumer (termag-desktop, webapp's `termag-cli-ensure`,
the Claude hooks, the box agent, skills) keeps working from the first commit. Each command that
gets ported moves into the Go dispatch table. Since 2026-11-23 the `box-cli-go-enabled` and
`laptop-cli-go-enabled` flags default on, so every box and laptop runs this binary once its
launcher has a verified one; anything opted out, or without a binary yet, still runs Node.

**New functionality goes here, not to the Node CLI.** The Node CLI in `cli/` is deprecated for
new work: it remains the fallback for the commands it already has until the Go rollout's testing
period ends, and is then due for cleanup — the remaining commands get ported and the fallback
goes. A new command is declared in this CLI's own spec (`internal/cli/spec.go`'s `commandSpecs`,
the table that was generated from `cli/src/args.ts` until the inversion) and implemented in
`cli-go/internal/cli/` only, with no Node handler.
Anyone still on Node (`cli-go.skip`, a failed install) cannot run it; say so in the PR.
`docs/agents/gotchas.md` (`cli-go-generated-and-ported`) has the regenerate/hand-port rules.

The plan, the parity matrix and the consumer contracts are in the termag space at
`plans/termag-cli-go-migration/inventory.md`.

## What runs where

| Go (ported) | Node (through the fallback) |
|---|---|
| `--help` and `help <cmd>` for every command, `--version`, every parse error | everything else |
| `login`, `logout`, `whoami`, `doctor` (which `login` runs after signing in) | |
| `box list`, `project list`, `box create/start/stop/keep/set/rm/update/rename/resize`, `project create` (`--new-box` too), `project rename`, `project archive` | |
| `space ls/get/put/url/rm/mv/share/unshare/boxes/create/members/slack` | |
| `space memory context/sync/ls/cat/add/edit/rm/log/pane-claude`, `space sync` | |
| every other space command (`ls/get/url/rm/mv/share/unshare` with Project files and My files too) | |
| `ask` (send, `--thread`, `--no-wait`, `--reply`, `--cancel`, `--inbox`, `--targets`, `--find`, `--new-box`) | |
| `pr attach` (and `--check`) | |
| `bug report`, `bug list`, `bug show`, `bug triage` | |
| `events`, `forward` (protocol v2 and v1), `ssh`, `ssh-proxy`, `ssh-config`, `attach`, `releases`, `releases pr`, `update`, `preview list/publish/revoke/request/run`, `environment list/create/show/edit/share/unshare/history/delete` | `tui` (deprecated, to be removed) |
| `send` (and `--find`, `--address`), `feedback`, `models`, `handoff` (and `--wait`) | |
| `automation list/show/create/edit/pause/resume/run/stop/rm` | |

`ported.txt` lists every command Go runs itself, one per line, from the dispatch table (`TestPortedListIsCurrent`
checks it, `make generate` rewrites it). `internal/cli/run.go` lists the remaining ports as TODOs where
their dispatch entries go. When a `cli/` change needs a regenerate and when a hand-port: the gotcha
`cli-go-generated-and-ported` (`docs/agents/gotchas.md`).

The fallback execs `node "$TERMAG_CLI_CHECKOUT/cli/bin/termag.js" "$@"` with the same argv,
environment and terminal; the process becomes Node, so the exit code is Node's.

- **The checkout:** `TERMAG_CLI_CHECKOUT` (the launcher exports it), else the checkout the binary
  sits in (`<checkout>/cli-go/dist/termag`).
- **Node:** `TERMAG_CLI_NODE`, else `node` on `PATH`. The launcher pins the Node it was installed
  with, so a Go launcher should export `TERMAG_CLI_NODE` too, since under ssh's ProxyCommand,
  systemd or a non-login shell a version manager's `node` isn't on `PATH`.

A handler can also return `errFallback` before doing anything, which hands that one run to Node.
No command does any more: `space put` resolves Project files and My files itself (`TestSpacePutMatchesNode`),
and so do `space ls/get/url/rm/mv/share/unshare` (`TestSpaceFilesMatchNode`), `space memory` and `ask`
(`TestSpaceMemoryWritesMatchNode`, `TestAskNewBoxMatchesNode`). What still reaches Node is a command
line behind the launcher that the binary can't parse, which may know a newer command or option.

## The launcher

`cli/install.sh` writes a sh launcher, not a symlink, and three consumers read it: webapp's
`termag-cli-ensure` greps for `^# termag-cli-launcher` and reads `TERMAG_CLI_CHECKOUT='…'` with
`sed`, and `termag update` and `install.sh --check` rely on it. All of that stays.

Every install path — `make install-cli`, a bake, `termag update`, `termag-reconcile`'s
`install.sh --cli-go` — writes the dormant block before the Node `exec`. That block execs the
verified Go binary only while the machine is opted in, and in every other case falls through to
Node. While that test holds (and the tree is clean and not shallow), `install.sh` does not
maintain the Node build: the fallback dist stays as it is, and an opt-out or a failed Go install
rebuilds it on the next run — a stale fallback behind a verified binary is the "latest when
behind main" state, accepted above.

```sh
# termag-cli-go: the Go build when this box opted in (termag-credentials cli-go) and deploy/termag-cli-go-install verified it; else Node, below.
go_dir='<home>/.local/share/termag/cli-go'
if [ -f '<home>/.config/termag/cli-go.enabled' ] && [ -x "$go_dir/termag" ] && [ -f "$go_dir/verified" ] && ! [ "$go_dir/termag" -nt "$go_dir/verified" ]; then
  TERMAG_CLI_NODE=$node TERMAG_CLI_GO_LAUNCHER=1
  export TERMAG_CLI_NODE TERMAG_CLI_GO_LAUNCHER
  exec "$go_dir/termag" "$@"
fi
```

Opting in is the flag `box-cli-go-enabled`, delivered as the `cli-go` credential
step. `deploy/termag-cli-go-install` fetches the binary for the checkout's key ("Box binaries",
below) and writes `verified`; `install.sh` reruns it after `termag update`. `TERMAG_CLI_BIN` keeps naming the launcher, not
the Go binary, because `termag update` reinstalls into `dirname "$TERMAG_CLI_BIN"`
(`cli/src/update.ts`, and its Go port `internal/cli/update.go`, which pins the launcher's
`TERMAG_CLI_NODE` where Node pins its own `process.execPath`).

## Build, test, generate

```sh
make build            # dist/termag, static (CGO_ENABLED=0), stamped with ./version.sh
make dist             # dist/termag-{darwin,linux}-{arm64,amd64}
make test vet         # go test ./... and go vet ./...
make generate         # rewrite the help and parse fixtures from spec.go, and ported.txt (no node needed)
make check-generated  # the fixture tests alone
```

The command table (`internal/cli/spec.go`) — every command's summary, usage, options, details and
argument limit — is the spec's source of truth now, hand-maintained: it was generated from
`cli/src/args.ts` until the inversion (the Node CLI's generators `tools/genspec.mjs`,
`genconnect.mjs` and `genboxscript.mjs` are gone). The golden fixtures are frozen Node output and
stay as the pin: every command's `--help` and the parser's verdict on a list of command lines
(`make -C cli-go generate` rewrites those two from the spec table's own output, no node involved),
and the Node parity artifacts `testdata/helpers.json` and `testdata/connect.json`, which only Node's implementations produced. Plain `go test ./...`
compares the spec and the parser against the fixtures.

### Box binaries

`make box-dist` writes `dist/box/`: `termag-linux-arm64` and `termag-linux-amd64`, with
`SHA256SUMS` and `VERSION` beside them. CI (`.github/workflows/cli-go-ci.yml`, job `box-dist`)
builds it on every run and, on a push to `main`, uploads it as the Actions artifact
`termag-cli-go-<key>` for 90 days. The key is `./version.sh --key`: the latest commit touching
`cli/` or `cli-go/`, the one whose sha8 the binaries' `--version` carries. That is what a box that
opted in to the Go CLI fetches for its own checkout (the switch-over spec,
`artifacts/cli-go-switch-over/spec.md` in the termag space).

A box runs the Go CLI when the flag `box-cli-go-enabled` (`user+box`) says so —
on by default since 2026-11-23, so the flag is the opt-out, per box or for everyone:
the orchestrator sends the box a `credentials-apply cli-go` step (`backend/src/services/cliGoDelivery.ts`)
at every connect and within a minute of a flag change, and `termag-credentials apply cli-go` writes
`~/.config/termag/cli-go.enabled` and starts `deploy/termag-cli-go-install`. Off is a remove: the next
`termag` runs Node. On the box, `termag-credentials skip cli-go` keeps it on Node whatever the flag
says, and `termag-credentials status` shows which runs.

When the box's key has no artifact (CI still building it, a failed run), a box whose agent announces
`cli-go-fallback-v1` follows "latest when behind main", as a laptop does (below): the orchestrator adds
`fallback: true` to the apply, `termag-credentials` records it in `~/.config/termag/cli-go.fallback`,
and its install, `termag-reconcile`'s and `termag update`'s pass `--ancestor-ok`. The installer fetches
`main` from the checkout's remote for `example-org/termag`. A key on main's history takes main's
newest build, even one newer than the checkout: main's commits that change `cli/` or `cli-go/`, walked
down from its tip (the same 200-commit window), the first with an artifact a box accepts (of a rerun's
several, the newest), its VERSION checked against git. It says which build it installed, from which
commit, how many commits older or newer than the checkout, and for a newer one that a box update
(`termag-box-update`) brings the checkout up to it. A key on a branch, ahead of main or unpushed
takes none, and Node runs the box's own tree. The build stays until the key's own is there (`--retry`
keeps looking for it), and `--check` names it. An agent without the capability gets no `fallback`,
and its box keeps only its key's own build.

Behind a box's launcher (`TERMAG_CLI_GO_LAUNCHER=1`) the binary may be older than the checkout's Node
CLI, so a command line it can't parse runs in Node, which may know the command or option;
anywhere else Go reports the parse error itself. On a checkout behind main the binary may also be
newer than its Node ("latest when behind main", below): a line the newer binary refuses then runs in
the checkout's older Node, as it would with no Go build at all, and a line it hands back to Node
with an option that Node doesn't know yet fails there as a usage error, fixed by `git pull`. The
files both write (credentials, the ssh and AWS config blocks, space state, sync locks) have the same
format on both sides.

### Laptop binaries

`make laptop-dist` writes `dist/laptop/`: `termag-darwin-arm64` and `termag-darwin-amd64`, with
`SHA256SUMS` and `VERSION` beside them. CI (job `laptop-dist`) builds them on `macos-latest` and
checks them there: the arm64 one carries the ad-hoc signature Apple silicon needs (Go's linker
writes it, cross-compiled or not), neither carries `com.apple.quarantine`, and the native one prints
the checkout's version. On a push to `main` it uploads them as the Actions artifact
`termag-cli-go-darwin-<key>` for 90 days, with the same key as the box binaries. A laptop that opted
in gets them through the orchestrator, which needs no GitHub login on the laptop (the laptop spec,
`artifacts/cli-go-laptop/spec.md` in the termag space). A Linux laptop takes the box binaries.

On a laptop, `cli/install.sh` (and so `termag update`, `make install-cli`, the `dev` repo's bootstrap
and webapp's `termag-cli-ensure`) asks termag's orchestrator, before it writes the launcher, whether
the person is opted in (`laptop-cli-go-enabled`; `cli/src/cliGoLaptop.ts`, built as
`cli/dist/cliGoLaptop.js`). Opted in, the orchestrator checks the artifact's provenance with the
person's stored GitHub credential and hands back GitHub's short-lived download link and the zip's
digest; the laptop checks the digest, then `deploy/termag-cli-go-install --from-zip` checks and places
the binary, and the launcher gets the Go block. When the checkout's key has no artifact (CI is still
building it, or the commit changed nothing CI builds), the rule is "latest when behind main"
(11-20). A key on main's history, merely behind it, gets **main's newest build**, even one
newer than the checkout: the first commit down from main's tip, in GitHub's commit list, whose push
has an artifact (of several, from a rerun, the newest), up to 200 commits down. A prebuilt binary
isn't held back by a stale clone, and the orchestrator it talks to is newer anyway. A key on a
branch, ahead of main, diverged or unpushed gets none: Node runs the person's own tree, so a
contributor's changes to commands already ported are never shadowed by a main build. The installer
checks both again in git (`--ancestor-ok --key`), against main fetched from the checkout's remote for
`example-org/termag`: the checkout's key and the build's commit are both on main's history, and the
zip's VERSION is the version at that commit. It says which build it installed, from which commit,
and how many commits older or newer than the checkout it is. That build stays until the key's own
is there; `termag --version` then prints the Go binary's own version, that commit's. Boxes do the same
from their own fetch (above). Opted out, the launcher is the Node one, byte for byte. Signed out or offline,
nothing changes but a stamp that no longer fits the checkout (neither its key's build nor a main
build while the key is on main: Node runs).
Only `DEFAULT_HOST` decides, never another orchestrator the person is signed in to.
`touch ~/.config/termag/cli-go.skip` keeps a laptop on Node whatever the flag says. An opt-out
takes effect at the next `termag update`.

### Version

`--version`, the `User-Agent` (`termag-cli-go/<v>`, its own client kind on the Software tab, since
the number runs ahead of the Node CLI's `termag-cli/<v>`), usage reports and bug reports carry
`<major>.<minor>.<commits touching cli/ or cli-go/>+<sha8>[.dirty]`. That is the Node CLI's scheme
(`cli/buildVersion.mjs`) counted over both directories, so the number keeps growing: it's never
below the Node CLI's for the same commit, and a commit that only touches `cli-go/` still gets a
new one. `version.sh` prints it and `make build` stamps it with
`-ldflags -X github.com/example-org/termag/cli-go/internal/cli.Version=…`. An unstamped build
says `0.1.0+unknown`.

## Behaviour kept on purpose

- **Credentials:** `${XDG_CONFIG_HOME:-$HOME/.config}/termag/credentials.json`, on macOS too (never
  `os.UserConfigDir`). The format is the same: other hosts' entries and unknown fields keep their
  order, timestamps are `…T…:…:….000Z`, the directory is 0700 and the file 0600, replaced atomically.
  Hosts are keyed by `NormalizeHost`, which follows the WHATWG URL parser for the parts it keeps
  (lowercase host, no default port, IPv6 compressed, dot segments resolved, no trailing slash,
  `/termag` by default, `http` for loopback).
- **Errors:** `termag: <message>` on stderr, or with `--json` anywhere in argv one line
  `{"error":{"code","message"}}` on stderr and nothing on stdout. Exit codes are 0/1/2/3/4/5/6/7/8, and
  10–12 are `releases pr`'s (not yet, unknown, never). 7 is `refused` (a 413 `quota_exceeded`: retrying
  won't help until a person acts) and 8 `throttled` (a 429 `rate_limited`: retry only with backoff); both
  end stderr with a guidance line holding `error: <API code>` and `retry: never` or `retry: backoff`, or
  with `--json` the fields `apiCode`, `retry` and (when the 429 sent one) `retryAfter`
  (`CliError.RetryGuidance`, `cli/README.md`).
- **JSON:** `JSON.stringify(v, null, 2)`, with key order coming from ordered structs or `*Object`
  and never from a Go map. Server objects pass through as they were sent.
- **HTTP:** redirects aren't followed (a 3xx is the edge asking for a browser sign-in), there's one
  refresh-and-retry on a 401, and a 15 s timeout covers the body.
- **Proxies, a deliberate change from Node:** `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` (and their
  lowercase forms) are honoured by the API client, the S3 transfers, the usage sender and the
  WebSocket dials of `events` and `forward`. Loopback is never proxied. Node's built-in fetch ignores
  them (rollout decision, 2026-11-12).
- **An automation's default zone:** `automation create` without `--tz` sends this machine's zone,
  as Node's `Intl` does: `TZ`, else `/etc/localtime`'s zoneinfo name, any of UTC's names as `UTC`
  and an unknown `TZ` as `UTC`. tzdata's legacy single names are canonicalized the way Node does it
  (measured on Node 24: `EST` is `America/Panama`, `MST` `America/Phoenix`, `HST`
  `Pacific/Honolulu`, `CET` and `MET` `Europe/Brussels`, `WET` `Europe/Lisbon`, `EET`
  `Europe/Athens`, `W-SU` `Europe/Moscow`), and a POSIX-style dual name through a tzdata directory
  (`posix/EST5EDT`) is `UTC` — ICU cannot resolve it there — where the bare name (`TZ=EST5EDT`)
  keeps itself. Beyond those, ICU's alias table is not reproduced, so a zone it renames (it calls
  `Asia/Kolkata` `Asia/Calcutta`, `US/Pacific` `America/Los_Angeles`) goes as the system
  names it. Both are IANA names the orchestrator takes.
- **SIGPIPE:** `termag … | head -1` and `| true` exit cleanly. A write after the reader goes away
  fails with EPIPE and is dropped, and the command carries on to its own exit code. The binary uses
  `signal.Notify` rather than `signal.Ignore` for this, because an ignored signal would stay
  ignored in the children it execs.
- **Usage reports:** one `POST /usage` per run, skipped with `TERMAG_TELEMETRY=0` or `DO_NOT_TRACK`.
  A run that made no request of its own (the hooks' `space memory context`) hands its report to a
  detached copy of this binary (`termag __usage-post`, with the request on stdin) and exits at once.

## Open questions for review

1. ~~Distribution~~: decided 2026-11-16, a prebuilt binary per commit, from CI's `box-dist`
   artifact (above).
2. ~~Rollout~~: decided 2026-11-16 as a per-box opt-in (`box-cli-go-enabled`); default on since 2026-11-23. Still
   open: CI diffing Go against Node for every ported command on each `cli/` change.
3. **Versioning:** is counting over `cli/ cli-go/` the right call, or should the minor be bumped
   when Go takes over?
4. ~~Proxy environment~~: decided 2026-11-12, honoured (above).
