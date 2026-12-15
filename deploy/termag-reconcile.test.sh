#!/bin/sh
# Tests deploy/termag-reconcile.
#
# Scope is the properties that make it safe to run on every boot, since that is
# what makes it different from a bake step:
#
#   * it writes only on a real difference (a reconciled boot must be silent)
#   * it installs with the right mode, and units are distinguished from binaries
#     because only a unit change warrants a daemon-reload
#   * it never touches claude-settings.json, which box owners edit
#   * an artifact missing from an older checkout is skipped, not an error
#   * --check reports without changing anything
#   * MetaTerm's Claude Code config is merged in additively: its own
#     ~/.claude.json key and three settings.json approvals, nothing else
#   * ~/.claude.json gets hasCompletedOnboarding, so a fresh box's Claude pane
#     does not wait on the theme picker; the trust prompt is left alone
#   * pi gets the same server in ~/.pi/agent/mcp.json, with no approvals merge
#     (pi runs tool calls without prompting, so there is nothing to allow-list)
#   * Playwright's MCP server goes to both files on a box with the pinned
#     Playwright, unless the owner has a Playwright server of their own
#   * Devin's status hooks are merged into ~/.config/devin/config.json the same
#     additive way: termag-status entries replaced per event, the rest kept
#   * enable=enable units get their default.target.wants symlink, and that is
#     checked independently of file content -- the whole point, since a box built
#     before this script existed has the right unit files and no symlinks
#   * the termag CLI is installed through cli/install.sh only when its --check
#     reports drift, and a failed install does not fail the run
#   * so is the t3 server, through deploy/termag-t3-install, bounded by
#     TERMAG_T3_INSTALL_TIMEOUT
#   * the box-update service and script are installed; the service is not
#     enabled (the orchestrator starts it over the agent's box-update RPC)
#   * the Claude Code updater, its floor file and its boot unit are installed,
#     and the boot unit is enabled (it runs at every boot, before the agent)
#   * the retired ask sandbox: the old setup and exec scripts are removed;
#     the termag-subagent user and its root go only with sudo -n and no
#     process of the user running; --check reports them and changes nothing;
#     a box that can't remove them is not drift
#   * the guest browser setup runs through sudo -n, for this user, only on a
#     box: --check reports its drift and applies nothing; a host, a box
#     without passwordless sudo, or a checkout without the script is no drift;
#     a failed setup is reported and does not fail the run
#   * so does the terminfo setup (deploy/termag-terminfo-setup), the same way
#   * a launched box without the box marker (baked before it) gets it and its
#     /etc/zsh/zshenv lines through sudo -n, so the steps it gates run;
#     --check reports it; a wrong one is repaired, a half-written one removed;
#     a host never gets one, nor does one where another home holds termag
#     state; without sudo it is no drift, and says why
#   * ~/.local and ~/.local/state lose group and other write (created when
#     missing); nothing else about their mode changes, and --check only reports
#   * a uv tool whose entry points, pyvenv.cfg or receipt still name the
#     bake's /home/termag gets this home instead (boxes baked with an empty
#     home-path index); --check only reports, and a home that is still the
#     baked one, or a baked home that still exists, is left alone
#   * an agent config on the legacy orchestrator host gets the URL termag-box-update
#     delivers (TERMAG_AGENT_WS_URL), token, mode and other keys kept; any other host,
#     no delivered URL and a malformed config are left alone
#   * termag setup off: every artifact and step is classified core or feature, a
#     box with setup off installs core only, and --strip removes the bake's feature
#     copies (files still identical, termag's own config entries) and keeps
#     the owner's edits
#
# `systemctl` is stubbed: the real one would reach this user's actual manager.
#
# Run: sh deploy/termag-reconcile.test.sh
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/termag-reconcile"
unset DOCKER_CONFIG
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

failures=0
fail() {
  echo "FAIL: $1"
  echo "      want: $2"
  echo "      got:  $3"
  failures=$((failures + 1))
}

HOME_DIR="$WORK/home"
CHECKOUT="$WORK/checkout"
STUB="$WORK/stub"
mkdir -p "$HOME_DIR" "$CHECKOUT/deploy" "$STUB"
# Every run writes git config under the scratch home, never the caller's.
XDG_CONFIG_HOME="$HOME_DIR/.config"; export XDG_CONFIG_HOME
# HOME alone does not isolate the runner's inherited nvm installation.
NVM_DIR="$HOME_DIR/.nvm"; export NVM_DIR
# The ask sandbox's retirement never reaches the host's real user or root.
TERMAG_ASK_SANDBOX_ROOT="$WORK/old-sandbox"; TERMAG_ASK_SANDBOX_USER=termag-test-no-such-user
TERMAG_ASK_SANDBOX_SUDO=false; export TERMAG_ASK_SANDBOX_ROOT TERMAG_ASK_SANDBOX_USER TERMAG_ASK_SANDBOX_SUDO
# Nor does the guest browser setup: no sudo, and not a box.
TERMAG_GUEST_BROWSER_SUDO=false; TERMAG_GUEST_BROWSER_BOX_MARKER="$WORK/no-box-marker"
export TERMAG_GUEST_BROWSER_SUDO TERMAG_GUEST_BROWSER_BOX_MARKER
# Nor the terminfo setup.
TERMAG_TERMINFO_SUDO=false; TERMAG_TERMINFO_BOX_MARKER="$WORK/no-box-marker"
export TERMAG_TERMINFO_SUDO TERMAG_TERMINFO_BOX_MARKER
TERMAG_GH_UPDATE_SUDO=false; TERMAG_GH_UPDATE_BOX_MARKER="$WORK/no-box-marker"
export TERMAG_GH_UPDATE_SUDO TERMAG_GH_UPDATE_BOX_MARKER
TERMAG_AWS_UPDATE_SUDO=false; TERMAG_AWS_UPDATE_BOX_MARKER="$WORK/no-box-marker"
export TERMAG_AWS_UPDATE_SUDO TERMAG_AWS_UPDATE_BOX_MARKER
TERMAG_DOCKER_UPDATE_SUDO=false; TERMAG_DOCKER_UPDATE_BOX_MARKER="$WORK/no-box-marker"
export TERMAG_DOCKER_UPDATE_SUDO TERMAG_DOCKER_UPDATE_BOX_MARKER
TERMAG_PREVIEW_SYSCTL_SUDO=false; TERMAG_PREVIEW_SYSCTL_BOX_MARKER="$WORK/no-box-marker"
export TERMAG_PREVIEW_SYSCTL_SUDO TERMAG_PREVIEW_SYSCTL_BOX_MARKER
TERMAG_PREVIEW_LAUNCHER_SUDO=false; TERMAG_PREVIEW_LAUNCHER_BOX_MARKER="$WORK/no-box-marker"
export TERMAG_PREVIEW_LAUNCHER_SUDO TERMAG_PREVIEW_LAUNCHER_BOX_MARKER
TERMAG_DISK_RECLAIM_SUDO=false; TERMAG_DISK_RECLAIM_BOX_MARKER="$WORK/no-box-marker"
export TERMAG_DISK_RECLAIM_SUDO TERMAG_DISK_RECLAIM_BOX_MARKER
# Nor the box marker: not a launched or baked box, no sudo.
TERMAG_BOX_MARKER="$WORK/no-box-marker"; TERMAG_BOX_MARKER_SUDO=false
TERMAG_BOX_LAUNCH_LOG="$WORK/no-launch-log"; TERMAG_BOX_ZSHENV="$WORK/no-zsh/zshenv"
TERMAG_BOX_HOMES="$WORK/no-homes"
export TERMAG_BOX_MARKER TERMAG_BOX_MARKER_SUDO TERMAG_BOX_LAUNCH_LOG TERMAG_BOX_ZSHENV TERMAG_BOX_HOMES

# The baked home the uv-tool repair looks for: one that does not exist, so the
# runner's own /home/termag never matters.
TERMAG_BAKED_HOME="$WORK/baked-home/termag"; export TERMAG_BAKED_HOME
# The pinned Playwright CLI: absent until the Playwright section creates one,
# so running this test on a baked box behaves the same as on a host without it.
TERMAG_PLAYWRIGHT_CLI="$WORK/no-playwright-cli.js"; export TERMAG_PLAYWRIGHT_CLI

# Record daemon-reload calls instead of issuing them.
cat > "$STUB/systemctl" <<'STUBEOF'
#!/bin/sh
echo "$*" >> "$RELOAD_LOG"
exit 0
STUBEOF
chmod 755 "$STUB/systemctl"
RELOAD_LOG="$WORK/reloads"; export RELOAD_LOG
: > "$RELOAD_LOG"

run() {
  HOME="$HOME_DIR" TERMAG_CHECKOUT="$CHECKOUT" PATH="$STUB:$PATH" "$SCRIPT" "$@"
}

seed_source() { printf '%s\n' "$2" > "$CHECKOUT/deploy/$1"; }

# A minimal but realistic checkout.
seed_source termag-agent.service         'v1-unit'
seed_source termag-reconcile.service     'v1-reconcile-unit'
seed_source termag-on-warm.service       'v1-on-warm-unit'
seed_source termag-on-claim.service      'v1-on-claim-unit'
seed_source termag-status                'v1-status'
seed_source termag-hooks-update          'v1-hooks-update'
seed_source termag-reconcile             'v1-reconcile'
seed_source termag-box-update            'v1-box-update'
seed_source termag-box-update.service    'v1-box-update-unit'
seed_source termag-project-clone         'v1-project-clone'
seed_source 'termag-project-clone@.service' 'v1-project-clone-unit'
seed_source termag-env                   'v1-env'
seed_source termag-hook-run              'v1-hook-run'
seed_source termag-credentials           'v1-credentials'
seed_source termag-claude-token          'v1-claude-token'

seed_source termag-metaterm-mcp          'v1-metaterm-mcp'
mkdir -p "$CHECKOUT/deploy/claude-skills/metaterm" "$CHECKOUT/deploy/pi-skills/metaterm"
seed_source claude-skills/metaterm/SKILL.md 'v1-skill'
seed_source pi-skills/metaterm/SKILL.md     'v1-pi-skill'
mkdir -p "$CHECKOUT/deploy/claude-skills/decision-log" "$CHECKOUT/deploy/pi-skills/decision-log"
seed_source claude-skills/decision-log/SKILL.md 'v1-decision-log-skill'
seed_source pi-skills/decision-log/SKILL.md     'v1-pi-decision-log-skill'
seed_source termag-pr-body               'v1-pr-body'
seed_source termag-pr-create             'v1-pr-create'
mkdir -p "$CHECKOUT/scripts/demo-kit"
cp "$HERE/termag-compose-demo" "$CHECKOUT/deploy/termag-compose-demo"
cp "$HERE/../scripts/demo-kit/demo-kit.mjs" "$CHECKOUT/scripts/demo-kit/demo-kit.mjs"
cp "$HERE/../scripts/demo-kit/narrated-demo.md" "$CHECKOUT/scripts/demo-kit/narrated-demo.md"
seed_source termag-commit-msg            '# termag-commit-msg v1'
for provider in claude pi; do
  for skill in termag-pr termag-verify; do
    mkdir -p "$CHECKOUT/deploy/$provider-skills/$skill"
    cp "$HERE/$provider-skills/$skill/SKILL.md" "$CHECKOUT/deploy/$provider-skills/$skill/SKILL.md"
  done
done
mkdir -p "$CHECKOUT/deploy/claude-skills/termag-spaces" "$CHECKOUT/deploy/pi-skills/termag-spaces"
seed_source claude-skills/termag-spaces/SKILL.md 'v1-spaces-skill'
seed_source pi-skills/termag-spaces/SKILL.md     'v1-pi-spaces-skill'
mkdir -p "$CHECKOUT/deploy/claude-skills/termag-handoff" "$CHECKOUT/deploy/pi-skills/termag-handoff"
seed_source claude-skills/termag-handoff/SKILL.md 'v1-handoff-skill'
seed_source pi-skills/termag-handoff/SKILL.md     'v1-pi-handoff-skill'
seed_source termag-overlap               'v1-overlap'
mkdir -p "$CHECKOUT/deploy/claude-skills/termag-overlap" "$CHECKOUT/deploy/pi-skills/termag-overlap"
seed_source claude-skills/termag-overlap/SKILL.md 'v1-overlap-skill'
seed_source pi-skills/termag-overlap/SKILL.md     'v1-pi-overlap-skill'
mkdir -p "$CHECKOUT/deploy/claude-skills/termag-bug-report" "$CHECKOUT/deploy/pi-skills/termag-bug-report"
seed_source claude-skills/termag-bug-report/SKILL.md 'v1-bug-report-skill'
seed_source pi-skills/termag-bug-report/SKILL.md     'v1-pi-bug-report-skill'
mkdir -p "$CHECKOUT/deploy/claude-skills/termag-feedback" "$CHECKOUT/deploy/pi-skills/termag-feedback"
seed_source claude-skills/termag-feedback/SKILL.md 'v1-feedback-skill'
seed_source pi-skills/termag-feedback/SKILL.md     'v1-pi-feedback-skill'
mkdir -p "$CHECKOUT/deploy/claude-skills/agent-send" "$CHECKOUT/deploy/pi-skills/agent-send"
seed_source claude-skills/agent-send/SKILL.md 'v1-send-skill'
seed_source pi-skills/agent-send/SKILL.md     'v1-pi-send-skill'
mkdir -p "$CHECKOUT/deploy/claude-skills/agent-orchestrator"
seed_source claude-skills/agent-orchestrator/SKILL.md 'v1-orchestrator-skill'
seed_source termag-pi-fireworks          'v1-pi-fireworks'
seed_source termag-agent-otel            'v1-agent-otel'
seed_source termag-claude-runner         'v1-claude-runner'
seed_source termag-claude-update         'v1-claude-update'
seed_source claude-code-floor            '2.1.308'
seed_source termag-bash-env              'v1-bash-env'
seed_source termag-claude-update-boot.service 'v1-claude-update-boot-unit'
seed_source 'termag-claude-update@.service' 'v1-claude-update-run-unit'
seed_source termag-tool-update-lib       'v1-tool-update-lib'
seed_source termag-codex-update          'v1-codex-update'
seed_source 'termag-codex-update@.service' 'v1-codex-update-run-unit'
seed_source termag-cursor-update         'v1-cursor-update'
seed_source 'termag-cursor-update@.service' 'v1-cursor-update-run-unit'
seed_source termag-devin-update          'v1-devin-update'
seed_source 'termag-devin-update@.service' 'v1-devin-update-run-unit'
seed_source termag-pi-update             'v1-pi-update'
seed_source 'termag-pi-update@.service'  'v1-pi-update-run-unit'
seed_source termag-node-update           'v1-node-update'
seed_source 'termag-node-update@.service' 'v1-node-update-run-unit'
seed_source termag-node-release-keys.asc 'v1-node-release-keys'
seed_source termag-python-update         'v1-python-update'
seed_source 'termag-python-update@.service' 'v1-python-update-run-unit'
seed_source termag-briefing              'v1-briefing'
mkdir -p "$CHECKOUT/deploy/pi-ext"
seed_source pi-ext/termag-status.ts      'v1-pi-ext'
seed_source pi-ext/termag-status-core.ts 'v1-pi-ext-core'
seed_source pi-ext/termag-otel.ts        'v1-pi-otel'
seed_source pi-ext/termag-otel-core.ts   'v1-pi-otel-core'
mkdir -p "$CHECKOUT/deploy/claude-runner-hooks"
seed_source claude-runner-hooks/command      'v1-hook-command'
seed_source claude-runner-hooks/post-session 'v1-hook-post-session'

# ── --list ──────────────────────────────────────────────────────────────────
got="$(run --list | wc -l | tr -d ' ')"
[ "$got" = 103 ] || fail '--list prints every artifact' 103 "$got"

# ── no checkout is not an error ─────────────────────────────────────────────
out="$(HOME="$HOME_DIR" TERMAG_CHECKOUT="$WORK/absent" PATH="$STUB:$PATH" "$SCRIPT" 2>&1)"
got=$?
[ "$got" = 0 ] || fail 'a missing checkout exits 0' 0 "$got"
case "$out" in
  *'nothing to reconcile'*) : ;;
  *) fail 'a missing checkout says so' 'nothing to reconcile' "$out" ;;
esac

# ── first run installs ──────────────────────────────────────────────────────
run >/dev/null 2>&1
for f in "$HOME_DIR/.config/systemd/user/termag-agent.service" \
         "$HOME_DIR/.config/systemd/user/termag-box-update.service" \
         "$HOME_DIR/.config/systemd/user/termag-project-clone@.service" \
         "$HOME_DIR/.local/bin/termag-box-update" \
         "$HOME_DIR/.local/bin/termag-project-clone" \
         "$HOME_DIR/.local/bin/termag-env" \
         "$HOME_DIR/.local/bin/termag-status" \
         "$HOME_DIR/.local/bin/termag-hooks-update" \
         "$HOME_DIR/.local/bin/termag-pi-fireworks" \
         "$HOME_DIR/.local/bin/termag-claude-runner" \
         "$HOME_DIR/.local/bin/termag-claude-update" \
         "$HOME_DIR/.local/share/termag/claude-code-floor" \
         "$HOME_DIR/.local/share/termag/bash-env" \
         "$HOME_DIR/.config/systemd/user/termag-claude-update-boot.service" \
         "$HOME_DIR/.config/systemd/user/termag-claude-update@.service" \
         "$HOME_DIR/.local/bin/termag-tool-update-lib" \
         "$HOME_DIR/.local/bin/termag-codex-update" \
         "$HOME_DIR/.config/systemd/user/termag-codex-update@.service" \
         "$HOME_DIR/.local/bin/termag-cursor-update" \
         "$HOME_DIR/.config/systemd/user/termag-cursor-update@.service" \
         "$HOME_DIR/.local/bin/termag-devin-update" \
         "$HOME_DIR/.config/systemd/user/termag-devin-update@.service" \
         "$HOME_DIR/.local/bin/termag-pi-update" \
         "$HOME_DIR/.config/systemd/user/termag-pi-update@.service" \
         "$HOME_DIR/.local/bin/termag-node-update" \
         "$HOME_DIR/.config/systemd/user/termag-node-update@.service" \
         "$HOME_DIR/.local/share/termag/termag-node-release-keys.asc" \
         "$HOME_DIR/.local/bin/termag-python-update" \
         "$HOME_DIR/.config/systemd/user/termag-python-update@.service" \
         "$HOME_DIR/.local/share/termag/pi-ext/termag-status.ts" \
         "$HOME_DIR/.local/share/termag/pi-ext/termag-status-core.ts" \
         "$HOME_DIR/.local/share/termag/pi-ext/termag-otel.ts" \
         "$HOME_DIR/.local/share/termag/pi-ext/termag-otel-core.ts" \
         "$HOME_DIR/.local/bin/termag-agent-otel" \
         "$HOME_DIR/.local/lib/termag/claude-runner-hooks/command" \
         "$HOME_DIR/.local/lib/termag/claude-runner-hooks/post-session" \
         "$HOME_DIR/.local/bin/termag-reconcile"; do
  [ -f "$f" ] || fail "installs $(basename "$f")" 'present' 'absent'
done

# Modes: units are not executable, scripts are.
got="$(stat -c %a "$HOME_DIR/.config/systemd/user/termag-agent.service" 2>/dev/null)"
[ "$got" = 644 ] || fail 'unit installed 644' 644 "$got"
got="$(stat -c %a "$HOME_DIR/.local/bin/termag-status" 2>/dev/null)"
[ "$got" = 755 ] || fail 'script installed 755' 755 "$got"
got="$(stat -c %a "$HOME_DIR/.local/bin/termag-claude-update" 2>/dev/null)"
[ "$got" = 755 ] || fail 'the Claude Code updater installed 755' 755 "$got"
got="$(stat -c %a "$HOME_DIR/.local/share/termag/claude-code-floor" 2>/dev/null)"
[ "$got" = 644 ] || fail 'the Claude Code floor installed 644' 644 "$got"
got="$(stat -c %a "$HOME_DIR/.local/bin/termag-codex-update" 2>/dev/null)"
[ "$got" = 755 ] || fail 'the Codex updater installed 755' 755 "$got"
# Sourced, never run: not executable, though it sits in ~/.local/bin beside its callers.
got="$(stat -c %a "$HOME_DIR/.local/bin/termag-tool-update-lib" 2>/dev/null)"
[ "$got" = 644 ] || fail 'the shared updater lib installed 644' 644 "$got"
# Ahead of its callers, so a reconcile that stops halfway never leaves a new updater on an old lib.
lib_at=$(run --list | grep -n '^termag-tool-update-lib:' | cut -d: -f1)
upd_at=$(run --list | grep -n '^termag-claude-update:' | cut -d: -f1)
[ -n "$lib_at" ] && [ -n "$upd_at" ] && [ "$lib_at" -lt "$upd_at" ] || fail 'the shared lib is installed before the updaters' "lib before claude-update" "lib $lib_at, claude-update $upd_at"
got="$(stat -c %a "$HOME_DIR/.local/share/termag/bash-env" 2>/dev/null)"
[ "$got" = 644 ] || fail 'the Bash tool BASH_ENV file installed 644 (sourced, not run)' 644 "$got"

# A unit changed, so exactly one daemon-reload should have been issued.
got="$(grep -c 'daemon-reload' "$RELOAD_LOG" 2>/dev/null)"
[ "$got" = 1 ] || fail 'a unit change triggers one daemon-reload' 1 "$got"

# Reconcile never starts a unit: a start mid-reconcile would run against a
# half-installed tree, and the box-update service in particular is the
# orchestrator's to start.
got="$(grep -c -- ' start ' "$RELOAD_LOG" 2>/dev/null)"
[ "$got" = 0 ] || fail 'nothing is started by reconcile' 0 "$(cat "$RELOAD_LOG")"

# ── second run is silent and reloads nothing ────────────────────────────────
: > "$RELOAD_LOG"
out="$(run 2>&1)"
[ -z "$out" ] || fail 'a reconciled boot is silent' '(no output)' "$out"
got="$(wc -l < "$RELOAD_LOG" | tr -d ' ')"
[ "$got" = 0 ] || fail 'no daemon-reload when nothing changed' 0 "$got"

# ── --check reports drift without changing anything ─────────────────────────
seed_source termag-status 'v2-status'
out="$(run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail '--check exits 1 on drift' 1 "$got"
case "$out" in
  *DRIFT*termag-status*) : ;;
  *) fail '--check names the drifted file' 'DRIFT ... termag-status' "$out" ;;
esac
got="$(cat "$HOME_DIR/.local/bin/termag-status")"
[ "$got" = 'v1-status' ] || fail '--check changes nothing' 'v1-status' "$got"

# ── a script-only change must not trigger a daemon-reload ───────────────────
: > "$RELOAD_LOG"
run >/dev/null 2>&1
got="$(cat "$HOME_DIR/.local/bin/termag-status")"
[ "$got" = 'v2-status' ] || fail 'reconciles a changed script' 'v2-status' "$got"
got="$(wc -l < "$RELOAD_LOG" | tr -d ' ')"
[ "$got" = 0 ] || fail 'a script-only change issues no daemon-reload' 0 "$got"

# ── claude-settings.json is never touched ───────────────────────────────────
# Box owners add their own hooks to it; reconciling it every boot would discard
# that silently. It must not appear in the table, and a source copy must be
# ignored even when one exists.
run --list | grep -q 'claude-settings' \
  && fail 'claude-settings.json is excluded from the table' 'absent' 'present'
mkdir -p "$HOME_DIR/.claude"
printf 'my-own-hooks\n' > "$HOME_DIR/.claude/settings.json"
seed_source claude-settings.json 'upstream-defaults'
run >/dev/null 2>&1
got="$(cat "$HOME_DIR/.claude/settings.json")"
[ "$got" = 'my-own-hooks' ] || fail 'user claude settings survive' 'my-own-hooks' "$got"
rm -f "$HOME_DIR/.claude/settings.json"
run >/dev/null 2>&1

# ── an artifact absent from an older checkout is skipped, not an error ──────
rm -f "$CHECKOUT/deploy/termag-hooks-update" "$HOME_DIR/.local/bin/termag-hooks-update"
out="$(run 2>&1)"
got=$?
[ "$got" = 0 ] || fail 'a source missing from the checkout exits 0' 0 "$got"
case "$out" in
  *termag-hooks-update*) fail 'a missing source is silent' '(no mention)' "$out" ;;
esac

# ── missing destination is reported as MISSING, not DRIFT ───────────────────
seed_source termag-hooks-update 'v1-hooks-update'
out="$(run --check 2>&1)"
case "$out" in
  *MISSING*termag-hooks-update*) : ;;
  *) fail 'an uninstalled artifact reports MISSING' 'MISSING ... termag-hooks-update' "$out" ;;
esac

# ── unit enablement ─────────────────────────────────────────────────────────
WANTS="$HOME_DIR/.config/systemd/user/default.target.wants"

# The enable=enable units must be linked; the noenable ones must not.
# The Claude Code boot update runs at every boot, so it is enabled too.
for u in termag-reconcile.service termag-claude-update-boot.service; do
  got="$(readlink "$WANTS/$u" 2>/dev/null)"
  [ "$got" = "../$u" ] || fail "enables $u" "../$u" "${got:-(no symlink)}"
done
if [ -e "$WANTS/termag-agent.service" ]; then
  fail 'does not enable termag-agent.service' '(no symlink)' 'symlink present'
fi
# Nothing on the box starts the update service on its own: the orchestrator
# does, over the agent's box-update RPC; enabling it would run an update at
# every login.
if [ -e "$WANTS/termag-box-update.service" ]; then
  fail 'does not enable termag-box-update.service' '(no symlink)' 'symlink present'
fi
if [ -e "$WANTS/termag-project-clone@.service" ]; then
  fail 'does not enable termag-project-clone@.service' '(no symlink)' 'symlink present'
fi
# The Claude Code run unit is a template the agent starts per orchestrator run.
if [ -e "$WANTS/termag-claude-update@.service" ]; then
  fail 'does not enable termag-claude-update@.service' '(no symlink)' 'symlink present'
fi
if [ -e "$WANTS/termag-codex-update@.service" ]; then
  fail 'does not enable termag-codex-update@.service' '(no symlink)' 'symlink present'
fi
if [ -e "$WANTS/termag-cursor-update@.service" ]; then
  fail 'does not enable termag-cursor-update@.service' '(no symlink)' 'symlink present'
fi
if [ -e "$WANTS/termag-devin-update@.service" ]; then
  fail 'does not enable termag-devin-update@.service' '(no symlink)' 'symlink present'
fi
if [ -e "$WANTS/termag-pi-update@.service" ]; then
  fail 'does not enable termag-pi-update@.service' '(no symlink)' 'symlink present'
fi
if [ -e "$WANTS/termag-node-update@.service" ]; then
  fail 'does not enable termag-node-update@.service' '(no symlink)' 'symlink present'
fi
if [ -e "$WANTS/termag-python-update@.service" ]; then
  fail 'does not enable termag-python-update@.service' '(no symlink)' 'symlink present'
fi
# Enabling this one would be wrong rather than merely surprising: the backend
# starts it through the agent so the on-claim credential is minted immediately
# before use, and a boot-time start would run it with no credential.
if [ -e "$WANTS/termag-on-warm.service" ]; then
  fail 'does not enable termag-on-warm.service' '(no symlink)' 'symlink present'
fi
if [ -e "$WANTS/termag-on-claim.service" ]; then
  fail 'does not enable termag-on-claim.service' '(no symlink)' 'symlink present'
fi

# This is the property the whole mechanism turns on: a box can have byte-identical
# unit files and still no symlinks, because only the AMI bake ever created them.
# Enablement must therefore be detected with the content already matching.
rm -f "$WANTS/termag-reconcile.service"
out="$(run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail '--check exits 1 on a missing symlink alone' 1 "$got"
case "$out" in
  *NOT-ENABLED*termag-reconcile.service*) : ;;
  *) fail '--check reports an un-enabled unit whose content matches' \
       'NOT-ENABLED termag-reconcile.service' "$out" ;;
esac
case "$out" in
  *DRIFT*termag-reconcile.service*) fail '--check must not call it drift' 'NOT-ENABLED only' "$out" ;;
esac
[ -e "$WANTS/termag-reconcile.service" ] && fail '--check does not enable' '(no symlink)' 'created one'

# ...and reconciling then creates it, with a daemon-reload, without rewriting the file.
: > "$RELOAD_LOG"
before="$(cat "$HOME_DIR/.config/systemd/user/termag-reconcile.service")"
out="$(run 2>&1)"
case "$out" in
  *'enabled: termag-reconcile.service'*) : ;;
  *) fail 'reconcile enables the unit' 'enabled: termag-reconcile.service' "$out" ;;
esac
got="$(readlink "$WANTS/termag-reconcile.service" 2>/dev/null)"
[ "$got" = '../termag-reconcile.service' ] || fail 'symlink target is relative' '../termag-reconcile.service' "$got"
got="$(grep -c 'daemon-reload' "$RELOAD_LOG" 2>/dev/null)"
[ "$got" = 1 ] || fail 'enabling triggers a daemon-reload' 1 "$got"
got="$(cat "$HOME_DIR/.config/systemd/user/termag-reconcile.service")"
[ "$got" = "$before" ] || fail 'enabling does not rewrite the unit file' "$before" "$got"

# Idempotent: a second pass reports nothing and reloads nothing.
: > "$RELOAD_LOG"
out="$(run 2>&1)"
[ -z "$out" ] || fail 'enablement is idempotent' '(no output)' "$out"
got="$(wc -l < "$RELOAD_LOG" | tr -d ' ')"
[ "$got" = 0 ] || fail 'no reload when already enabled' 0 "$got"

# A symlink pointing somewhere else is repaired rather than left wrong.
ln -sfn /dev/null "$WANTS/termag-reconcile.service"
run >/dev/null 2>&1
got="$(readlink "$WANTS/termag-reconcile.service" 2>/dev/null)"
[ "$got" = '../termag-reconcile.service' ] || fail 'repairs a wrong symlink target' '../termag-reconcile.service' "$got"

# ── MetaTerm's Claude Code config ───────────────────────────────────────────
# Only once the checkout carries the server: an older checkout registers nothing.
jq -e '.mcpServers.metaterm' "$HOME_DIR/.claude.json" >/dev/null 2>&1 \
  && fail 'no MetaTerm registration without the server' 'absent' 'present'
[ -e "$HOME_DIR/.pi/agent/mcp.json" ] && fail 'no pi MetaTerm registration without the server' 'absent' 'present'
got="$(stat -c %a "$HOME_DIR/.claude/skills/metaterm/SKILL.md" 2>/dev/null)"
[ "$got" = 644 ] || fail 'skill installed 644' 644 "$got"
got="$(stat -c %a "$HOME_DIR/.pi/agent/skills/metaterm/SKILL.md" 2>/dev/null)"
[ "$got" = 644 ] || fail 'pi skill installed 644' 644 "$got"
got="$(stat -c %a "$HOME_DIR/.local/bin/termag-pr-body" 2>/dev/null)"
[ "$got" = 755 ] || fail 'termag-pr-body installed 755' 755 "$got"
got="$(stat -c %a "$HOME_DIR/.local/bin/termag-pr-create" 2>/dev/null)"
[ "$got" = 755 ] || fail 'termag-pr-create installed 755' 755 "$got"
for skill in termag-pr termag-verify; do
  cmp -s "$HERE/claude-skills/$skill/SKILL.md" "$HERE/pi-skills/$skill/SKILL.md" || fail "$skill provider parity" matching different
  for provider in .claude .agents .cursor .pi/agent; do
    cmp -s "$HERE/claude-skills/$skill/SKILL.md" "$HOME_DIR/$provider/skills/$skill/SKILL.md" || fail "$skill installation for $provider" matching different
  done
done
cmp -s "$HERE/../scripts/demo-kit/narrated-demo.md" "$HOME_DIR/.local/share/termag/narrated-demo.md" || fail 'installed narration recipe' matching different
got="$(cat "$HOME_DIR/.claude/skills/termag-spaces/SKILL.md" "$HOME_DIR/.pi/agent/skills/termag-spaces/SKILL.md" 2>/dev/null | tr '\n' ' ')"
[ "$got" = 'v1-spaces-skill v1-pi-spaces-skill ' ] || fail 'spaces skills installed' 'v1-spaces-skill v1-pi-spaces-skill' "$got"
for skill in agent-send agent-orchestrator termag-pr termag-spaces termag-overlap termag-bug-report termag-feedback; do
  cmp -s "$HOME_DIR/.agents/skills/$skill/SKILL.md" "$CHECKOUT/deploy/claude-skills/$skill/SKILL.md" || fail "installs $skill for Codex" matching absent
done
[ ! -e "$HOME_DIR/.agents/skills/metaterm" ] || fail 'Codex gets CLI-backed skills' absent present
for skill in metaterm agent-send agent-orchestrator termag-pr termag-spaces termag-handoff termag-overlap termag-bug-report termag-feedback; do
  cmp -s "$HOME_DIR/.cursor/skills/$skill/SKILL.md" "$CHECKOUT/deploy/claude-skills/$skill/SKILL.md" || fail "installs $skill for Cursor" matching absent
done
for provider in .claude .agents .cursor; do
  [ ! -e "$HOME_DIR/$provider/skills/termag-narrated-demo/SKILL.md" ] ||
    fail "narrated demo is absent from $provider discovery" absent present
done
# Exact installed preview bytes from 7e23fdcc3, before recipe retirement.
preview_skill="$HERE/test-fixtures/narrated-demo-preview.md"
owner_skill="$WORK/owner-narrated-demo.md"
cp "$preview_skill" "$owner_skill"
printf '\nOwner note.\n' >> "$owner_skill"
for provider in .claude .agents .cursor; do
  mkdir -p "$HOME_DIR/$provider/skills/termag-narrated-demo"
  cp "$preview_skill" \
    "$HOME_DIR/$provider/skills/termag-narrated-demo/SKILL.md"
done
cp "$owner_skill" "$HOME_DIR/.agents/skills/termag-narrated-demo/SKILL.md"
out="$(run --check 2>&1)"
case "$out" in
  *'would remove preview skill'*) : ;;
  *) fail 'check reports the old preview skill' stale "$out" ;;
esac
[ -f "$HOME_DIR/.claude/skills/termag-narrated-demo/SKILL.md" ] ||
  fail 'check leaves old preview skill in place' present absent
run >/dev/null 2>&1
for provider in .claude .cursor; do
  [ ! -e "$HOME_DIR/$provider/skills/termag-narrated-demo/SKILL.md" ] ||
    fail "retires the preview skill in $provider" absent present
done
cmp -s "$owner_skill" "$HOME_DIR/.agents/skills/termag-narrated-demo/SKILL.md" ||
  fail 'preserves an owner-modified skill' matching changed

dotfiles_skill="$WORK/dotfiles/narrated"
mkdir -p "$dotfiles_skill"
cp "$preview_skill" "$dotfiles_skill/SKILL.md"
rmdir "$HOME_DIR/.cursor/skills/termag-narrated-demo"
ln -s "$dotfiles_skill" "$HOME_DIR/.cursor/skills/termag-narrated-demo"
out="$(run --check 2>&1)"
case "$out" in
  *'would remove preview skill'*) fail 'check ignores dotfiles-managed skill' 'no report' "$out" ;;
esac
run >/dev/null 2>&1
cmp -s "$dotfiles_skill/SKILL.md" "$preview_skill" ||
  fail 'apply preserves the dotfiles-managed skill' matching absent

cmp -s "$HOME_DIR/.local/share/termag/demo-kit.mjs" "$HERE/../scripts/demo-kit/demo-kit.mjs" ||
  fail 'installs demo kit' matching absent
got="$(stat -c %a "$HOME_DIR/.local/bin/termag-compose-demo" 2>/dev/null)"
[ "$got" = 755 ] || fail 'installs executable composer' 755 "$got"
got="$(cat "$HOME_DIR/.claude/skills/termag-handoff/SKILL.md" "$HOME_DIR/.pi/agent/skills/termag-handoff/SKILL.md" 2>/dev/null | tr '\n' ' ')"
[ "$got" = 'v1-handoff-skill v1-pi-handoff-skill ' ] || fail 'handoff skills installed' 'v1-handoff-skill v1-pi-handoff-skill' "$got"
got="$(stat -c %a "$HOME_DIR/.local/bin/termag-overlap" 2>/dev/null)"
[ "$got" = 755 ] || fail 'termag-overlap installed 755' 755 "$got"
got="$(cat "$HOME_DIR/.claude/skills/termag-overlap/SKILL.md" "$HOME_DIR/.pi/agent/skills/termag-overlap/SKILL.md" 2>/dev/null | tr '\n' ' ')"
[ "$got" = 'v1-overlap-skill v1-pi-overlap-skill ' ] || fail 'overlap skills installed' 'v1-overlap-skill v1-pi-overlap-skill' "$got"
got="$(cat "$HOME_DIR/.claude/skills/termag-bug-report/SKILL.md" "$HOME_DIR/.pi/agent/skills/termag-bug-report/SKILL.md" 2>/dev/null | tr '\n' ' ')"
[ "$got" = 'v1-bug-report-skill v1-pi-bug-report-skill ' ] || fail 'bug-report skills installed' 'v1-bug-report-skill v1-pi-bug-report-skill' "$got"
got="$(cat "$HOME_DIR/.claude/skills/termag-feedback/SKILL.md" "$HOME_DIR/.pi/agent/skills/termag-feedback/SKILL.md" 2>/dev/null | tr '\n' ' ')"
[ "$got" = 'v1-feedback-skill v1-pi-feedback-skill ' ] || fail 'feedback skills installed' 'v1-feedback-skill v1-pi-feedback-skill' "$got"
got="$(cat "$HOME_DIR/.claude/skills/agent-send/SKILL.md" "$HOME_DIR/.pi/agent/skills/agent-send/SKILL.md" 2>/dev/null | tr '\n' ' ')"
[ "$got" = 'v1-send-skill v1-pi-send-skill ' ] || fail 'send skills installed' 'v1-send-skill v1-pi-send-skill' "$got"
got="$(cat "$HOME_DIR/.claude/skills/agent-orchestrator/SKILL.md" 2>/dev/null)"
[ "$got" = 'v1-orchestrator-skill' ] || fail 'orchestrator skill installed for Claude Code' 'v1-orchestrator-skill' "$got"
got="$(stat -c %a "$HOME_DIR/.claude/skills/agent-orchestrator/SKILL.md" 2>/dev/null)"
[ "$got" = 644 ] || fail 'orchestrator skill installed 644' 644 "$got"

mkdir -p "$CHECKOUT/metaterm"
printf 'server\n' > "$CHECKOUT/metaterm/mcp-server.mjs"
# An owner's own config, which must survive untouched apart from our additions.
printf '%s\n' '{"numStartups":3,"mcpServers":{"mine":{"command":"x"}}}' > "$HOME_DIR/.claude.json"
chmod 640 "$HOME_DIR/.claude.json"
printf '%s\n' '{"hooks":{"Stop":[]},"permissions":{"allow":["Bash(ls)","mcp__metaterm__capture_pane"],"deny":["Bash(rm)"]}}' \
  > "$HOME_DIR/.claude/settings.json"

out="$(run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail '--check exits 1 on missing MetaTerm config' 1 "$got"
case "$out" in
  *'DRIFT: MetaTerm MCP server missing'*'DRIFT: MetaTerm read-tool approvals'*'would create with MetaTerm MCP server (pi)'*) : ;;
  *) fail '--check reports all three MetaTerm merges' 'DRIFT x3' "$out" ;;
esac
got="$(jq -c '.mcpServers | keys' "$HOME_DIR/.claude.json")"
[ "$got" = '["mine"]' ] || fail '--check does not merge' '["mine"]' "$got"
[ -e "$HOME_DIR/.pi/agent/mcp.json" ] && fail '--check does not write the pi config' 'absent' 'present'
run >/dev/null 2>&1
got="$(jq -c '.mcpServers.metaterm' "$HOME_DIR/.claude.json")"
case "$got" in
  *'"command":"sh"'*'$HOME/.local/bin/termag-metaterm-mcp'*'"METATERM_SEND_KEYS_DEFAULT":"off"'*) : ;;
  *) fail 'registers the server, read-only by default' 'sh -c ... $HOME ... off' "$got" ;;
esac
grep -q '/home/\|'"$HOME_DIR" "$HOME_DIR/.claude.json" \
  && fail 'the registration holds no absolute home path' 'none' "$(cat "$HOME_DIR/.claude.json")"
got="$(jq -c '[.numStartups, (.mcpServers.mine.command)]' "$HOME_DIR/.claude.json")"
[ "$got" = '[3,"x"]' ] || fail "keeps the owner's own ~/.claude.json" '[3,"x"]' "$got"
got="$(stat -c %a "$HOME_DIR/.claude.json")"
[ "$got" = 640 ] || fail 'keeps the ~/.claude.json mode' 640 "$got"
got="$(jq -c '.permissions.allow' "$HOME_DIR/.claude/settings.json")"
want='["Bash(ls)","mcp__metaterm__capture_pane","mcp__metaterm__list_sessions","mcp__metaterm__search_sessions","mcp__metaterm__session_status","mcp__metaterm__activity_ledger","mcp__metaterm__latest_briefing","mcp__metaterm__list_spawns","mcp__metaterm__report_back","mcp__metaterm__slack_inbox","mcp__metaterm__spawn_budget"]'
[ "$got" = "$want" ] || fail 'appends only the missing approvals, in place' "$want" "$got"
got="$(jq -c '[.hooks.Stop, .permissions.deny]' "$HOME_DIR/.claude/settings.json")"
[ "$got" = '[[],["Bash(rm)"]]' ] || fail 'keeps hooks and deny rules' '[[],["Bash(rm)"]]' "$got"
jq -e '.permissions.allow | index("mcp__metaterm__send_keys")' "$HOME_DIR/.claude/settings.json" >/dev/null \
  && fail 'never pre-approves send_keys' 'absent' 'present'
jq -e '.permissions.allow | index("mcp__metaterm__draft_slack_message")' "$HOME_DIR/.claude/settings.json" >/dev/null \
  && fail 'never pre-approves draft_slack_message' 'absent' 'present'

out="$(run 2>&1)"
[ -z "$out" ] || fail 'a merged config is silent next boot' '(no output)' "$out"

# A new box with neither file gets both, the registry file private.
rm -f "$HOME_DIR/.claude.json" "$HOME_DIR/.claude/settings.json"
run >/dev/null 2>&1
got="$(stat -c %a "$HOME_DIR/.claude.json" 2>/dev/null)"
[ "$got" = 600 ] || fail 'creates ~/.claude.json 0600' 600 "$got"
got="$(jq -c '.permissions.allow | length' "$HOME_DIR/.claude/settings.json" 2>/dev/null)"
[ "$got" = 10 ] || fail 'creates settings.json with the approvals' 10 "$got"

# Unparseable config is the owner's problem, not ours to replace.
printf 'not json\n' > "$HOME_DIR/.claude.json"
out="$(run 2>&1)"
case "$out" in
  *'not valid JSON'*) : ;;
  *) fail 'says why it skipped unparseable JSON' 'not valid JSON' "$out" ;;
esac
got="$(cat "$HOME_DIR/.claude.json")"
[ "$got" = 'not json' ] || fail 'leaves unparseable JSON alone' 'not json' "$got"

# ── Claude Code's first-run onboarding ─────────────────────────────────────
# A fresh box's pane has nobody to answer the theme picker, so the flag is set;
# nothing else in ~/.claude.json changes, and the trust prompt is not answered.
printf '%s\n' '{"numStartups":0,"projects":{"/p":{"hasTrustDialogAccepted":false}}}' > "$HOME_DIR/.claude.json"
out="$(run --check 2>&1)"
case "$out" in
  *'DRIFT: Claude Code onboarding done missing'*) : ;;
  *) fail '--check reports the missing onboarding flag' 'DRIFT: Claude Code onboarding done' "$out" ;;
esac
got="$(jq -c '.hasCompletedOnboarding' "$HOME_DIR/.claude.json")"
[ "$got" = null ] || fail '--check does not set the onboarding flag' null "$got"
run >/dev/null 2>&1
got="$(jq -c '[.hasCompletedOnboarding, .numStartups, .projects["/p"].hasTrustDialogAccepted]' "$HOME_DIR/.claude.json")"
[ "$got" = '[true,0,false]' ] || fail 'sets onboarding only, trust untouched' '[true,0,false]' "$got"
out="$(run 2>&1)"
[ -z "$out" ] || fail 'an onboarded config is silent next boot' '(no output)' "$out"
# termag-credentials holds its ~/.claude.json lock: reconcile waits for it,
# and gives up without writing when it is held too long.
if command -v flock >/dev/null 2>&1; then
  printf '%s\n' '{"numStartups":0}' > "$HOME_DIR/.claude.json"
  mkdir -p "$HOME_DIR/.config/termag"
  flock "$HOME_DIR/.config/termag/claude-json.lock" sleep 3 &
  holder=$!
  sleep 0.5
  out="$(TERMAG_CLAUDE_JSON_LOCK_WAIT=1 run 2>&1)"
  case "$out" in
    *'held its lock too long; not adding Claude Code onboarding done'*) : ;;
    *) fail 'reconcile gives up on a held ~/.claude.json lock' 'held its lock too long' "$out" ;;
  esac
  got="$(jq -c '.hasCompletedOnboarding' "$HOME_DIR/.claude.json")"
  [ "$got" = null ] || fail 'reconcile writes nothing while the lock is held' null "$got"
  run >/dev/null 2>&1
  got="$(jq -c '.hasCompletedOnboarding' "$HOME_DIR/.claude.json")"
  [ "$got" = true ] || fail 'reconcile waits for the lock, then sets onboarding' true "$got"
  wait "$holder"
else
  echo 'SKIP: flock is not installed; the ~/.claude.json lock test needs it'
fi

# ── the SessionStart PATH hook ──────────────────────────────────────────────
# Claude Code's Bash tool reads no startup file, so ~/.local/bin reaches it only
# through this hook; boxes seeded before it get it here.
SETTINGS="$HOME_DIR/.claude/settings.json"
got="$(jq -r '.hooks.SessionStart[0].hooks[0].command' "$SETTINGS")"
case "$got" in
  *'termag-status" session-start'*) : ;;
  *) fail 'a new settings.json gets the SessionStart hook' 'termag-status" session-start' "$got" ;;
esac
printf '%s\n' '{"hooks":{"SessionStart":[{"matcher":"startup","hooks":[{"type":"command","command":"echo mine"}]}],"Stop":[{"hooks":[{"type":"command","command":"x"}]}]}}' > "$SETTINGS"
out="$(run --check 2>&1)"
case "$out" in
  *'DRIFT: SessionStart PATH hook missing'*) : ;;
  *) fail '--check reports the missing hook' 'DRIFT: SessionStart PATH hook' "$out" ;;
esac
run >/dev/null 2>&1
got="$(jq -c '[.hooks.SessionStart[].hooks[].command | sub("termag-status.*"; "termag")], .hooks.Stop[0].hooks[0].command' "$SETTINGS" | tr '\n' ' ')"
[ "$got" = '["echo mine","\"$HOME/.local/bin/termag"] "x" ' ] \
  || fail "appends the hook after the owner's, keeps the rest" '["echo mine","…termag"] "x"' "$got"
out="$(run 2>&1)"
case "$out" in
  *SessionStart*) fail 'the hook is added once' '(no SessionStart output)' "$out" ;;
esac
got="$(jq -c '.hooks.SessionStart | length' "$SETTINGS")"
[ "$got" = 2 ] || fail 'the hook is not appended twice' 2 "$got"
# Entries without a command (a prompt hook, a bare matcher) don't stop the merge.
printf '%s\n' '{"hooks":{"SessionStart":[{"hooks":[{"type":"prompt","prompt":"p"}]},{"matcher":"m"}]}}' > "$SETTINGS"
out="$(run 2>&1)"
case "$out" in
  *'settings.json is not valid JSON'*) fail 'a hook without a command is not invalid JSON' '(merged)' "$out" ;;
esac
got="$(jq -c '.hooks.SessionStart | length' "$SETTINGS")"
[ "$got" = 3 ] || fail 'appends next to command-less entries' 3 "$got"
# An owner's own variant of the line counts as present.
printf '%s\n' '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"~/.local/bin/termag-status session-start"}]}]}}' > "$SETTINGS"
run >/dev/null 2>&1
got="$(jq -c '.hooks.SessionStart | length' "$SETTINGS")"
[ "$got" = 1 ] || fail "an owner's session-start entry is not duplicated" 1 "$got"

# ── the termag CLI ──────────────────────────────────────────────────────────
# cli/install.sh is stubbed: it records its arguments and reports drift while
# $CLI_STATE says so. cli/install.test.sh covers the real installer.
rm -f "$HOME_DIR/.claude.json"
run >/dev/null 2>&1
mkdir -p "$CHECKOUT/cli" "$WORK/nodebin"
mkdir -p "$CHECKOUT/agent"
cp "$(dirname "$SCRIPT")/../agent/run-node.sh" "$CHECKOUT/agent/run-node.sh"
CLI_LOG="$WORK/cli-calls"; CLI_STATE="$WORK/cli-state"; export CLI_LOG CLI_STATE
cat > "$CHECKOUT/cli/install.sh" <<'STUBEOF'
#!/bin/sh
echo "$*" >> "$CLI_LOG"
echo "${TERMAG_CLI_GO_SKIP_INSTALL:-unset}" > "$CLI_LOG.skip-go"
case " $* " in
  *' --check '*) [ "$(cat "$CLI_STATE")" = current ] && exit 0; echo "STALE: cli/dist"; exit 1 ;;
esac
[ "$(cat "$CLI_STATE")" = broken ] && { echo 'npm ci failed'; exit 1; }
echo current > "$CLI_STATE"
STUBEOF
printf '#!/bin/sh\n' > "$WORK/nodebin/node"
chmod 755 "$WORK/nodebin/node"
cli_run() { HOME="$HOME_DIR" TERMAG_CHECKOUT="$CHECKOUT" PATH="$WORK/nodebin:$STUB:$PATH" "$SCRIPT" "$@"; }

echo stale > "$CLI_STATE"; : > "$CLI_LOG"
out="$(cli_run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail '--check exits 1 on a stale CLI' 1 "$got"
case "$out" in
  *'STALE: cli/dist'*) : ;;
  *) fail '--check passes on the installer report' 'STALE: cli/dist' "$out" ;;
esac
[ "$(cat "$CLI_STATE")" = stale ] || fail '--check does not install the CLI' stale "$(cat "$CLI_STATE")"

out="$(cli_run 2>&1)"
case "$out" in
  *'reconciled: termag CLI'*) : ;;
  *) fail 'installs a stale CLI' 'reconciled: termag CLI' "$out" ;;
esac
want="--quiet --node $WORK/nodebin/node --bin-dir $HOME_DIR/.local/bin"
grep -qxF -- "$want" "$CLI_LOG" || fail 'installs with the found Node into ~/.local/bin' "$want" "$(cat "$CLI_LOG")"

: > "$CLI_LOG"
out="$(cli_run 2>&1)"
[ -z "$out" ] || fail 'a current CLI is silent' '(no output)' "$out"
got="$(grep -c -- '--quiet' "$CLI_LOG")"
[ "$got" = 0 ] || fail 'a current CLI is only checked' 0 "$got"

# A checkout carrying its own Node pins the CLI to it.
mkdir -p "$CHECKOUT/node/bin"
printf '#!/bin/sh\n' > "$CHECKOUT/node/bin/node"
chmod 755 "$CHECKOUT/node/bin/node"
: > "$CLI_LOG"
cli_run >/dev/null 2>&1
grep -qF -- "--node $CHECKOUT/node/bin/node" "$CLI_LOG" || fail "prefers the checkout's own Node" "--node $CHECKOUT/node/bin/node" "$(cat "$CLI_LOG")"
rm -rf "$CHECKOUT/node"

# A stale default must not leave the box without its CLI while the agent works.
mkdir -p "$HOME_DIR/.nvm/versions/node/v24.21.0/bin"
printf '#!/bin/sh\nexit 0\n' > "$HOME_DIR/.nvm/versions/node/v24.21.0/bin/node"
chmod 755 "$HOME_DIR/.nvm/versions/node/v24.21.0/bin/node"
printf 'nvm() { return 3; }\n' > "$HOME_DIR/.nvm/nvm.sh"
echo stale > "$CLI_STATE"; : > "$CLI_LOG"
out="$(cli_run 2>&1)"
want="--quiet --node $HOME_DIR/.nvm/versions/node/v24.21.0/bin/node --bin-dir $HOME_DIR/.local/bin"
grep -qxF -- "$want" "$CLI_LOG" || fail 'CLI uses the installed fallback like the agent' "$want" "$(cat "$CLI_LOG")"
rm -rf "$HOME_DIR/.nvm"

# An install.sh that knows --cli-go gets it: the launcher carries the dormant Go block.
echo '# --cli-go) is known here' >> "$CHECKOUT/cli/install.sh"
echo stale > "$CLI_STATE"; : > "$CLI_LOG"
cli_run >/dev/null 2>&1
want="--quiet --node $WORK/nodebin/node --bin-dir $HOME_DIR/.local/bin --cli-go"
grep -qxF -- "$want" "$CLI_LOG" || fail 'passes --cli-go to an install.sh that knows it' "$want" "$(cat "$CLI_LOG")"
# Its Go install is left to reconcile_cli_go, under its own bound, so a Go fetch never eats the
# Node rebuild's 45 s (Devin, #1905).
[ "$(cat "$CLI_LOG.skip-go")" = 1 ] || fail 'install.sh is told to leave the Go install to reconcile_cli_go' 1 "$(cat "$CLI_LOG.skip-go")"
sed -i.bak '/--cli-go) is known here/d' "$CHECKOUT/cli/install.sh" && rm -f "$CHECKOUT/cli/install.sh.bak"

echo broken > "$CLI_STATE"
out="$(cli_run 2>&1)"
got=$?
[ "$got" = 0 ] || fail 'a failed CLI install does not fail the boot' 0 "$got"
case "$out" in
  *'did not install'*'npm ci failed'*) : ;;
  *) fail 'reports why the CLI did not install' 'did not install ... npm ci failed' "$out" ;;
esac

# No Node anywhere: said, and not an error. HOME has no nvm; a runner with a
# system node in /usr/bin cannot test this.
if [ ! -e /usr/bin/node ] && [ ! -e /bin/node ]; then
  echo stale > "$CLI_STATE"
  out="$(HOME="$HOME_DIR" TERMAG_CHECKOUT="$CHECKOUT" PATH="$STUB:/usr/bin:/bin" "$SCRIPT" 2>&1)"
  got=$?
  [ "$got" = 0 ] || fail 'no Node exits 0' 0 "$got"
  case "$out" in
    *'no Node.js found'*) : ;;
    *) fail 'says no Node was found' 'no Node.js found' "$out" ;;
  esac
fi
rm -rf "$CHECKOUT/cli"

# ── MetaTerm's pi config ──────────────────────────────────────────────────
# Merged by the same runs that did the Claude config above.
got="$(jq -c '.mcpServers.metaterm' "$HOME_DIR/.pi/agent/mcp.json")"
case "$got" in
  *'"command":"~/.local/bin/termag-metaterm-mcp"'*'"METATERM_SEND_KEYS_DEFAULT":"off"'*'"METATERM_SEND_KEYS_PROJECT":"off"'*'"METATERM_SPAWN_DEFAULT":"off"'*'"METATERM_HANDOFF_DEFAULT":"off"'*) : ;;
  *) fail 'registers the server for pi, send_keys doubly off' 'env keys off' "$got" ;;
esac
grep -q "$HOME_DIR" "$HOME_DIR/.pi/agent/mcp.json" \
  && fail 'the pi registration holds no absolute home path' 'none' "$(cat "$HOME_DIR/.pi/agent/mcp.json")"
got="$(stat -c %a "$HOME_DIR/.pi/agent/mcp.json")"
[ "$got" = 600 ] || fail 'creates ~/.pi/agent/mcp.json 0600' 600 "$got"

# An owner's own pi config survives, apart from the added server, mode kept.
# Unrelated top-level pi keys (autoEnableCodemode) survive too.
printf '%s\n' '{"autoEnableCodemode":false,"mcpServers":{"mine":{"url":"https://example.com/mcp"}}}' > "$HOME_DIR/.pi/agent/mcp.json"
chmod 640 "$HOME_DIR/.pi/agent/mcp.json"
run >/dev/null 2>&1
got="$(jq -c '[.autoEnableCodemode, .mcpServers.mine.url, .mcpServers.metaterm.type]' "$HOME_DIR/.pi/agent/mcp.json")"
[ "$got" = '[false,"https://example.com/mcp","stdio"]' ] || fail "keeps the owner's own pi mcp.json" 'top-level keys + mine + metaterm' "$got"
got="$(stat -c %a "$HOME_DIR/.pi/agent/mcp.json")"
[ "$got" = 640 ] || fail 'keeps the pi mcp.json mode' 640 "$got"

# Owner-tunable knobs on the pi entry survive a reconcile: enabled (the only
# durable off-switch), exposure, toolExposure, timeout, cwd. The rest of the
# entry is rewritten to the canonical value.
jq '.mcpServers.metaterm += {"enabled":false,"exposure":"direct","timeout":30,"command":"/stale/path"}' \
  "$HOME_DIR/.pi/agent/mcp.json" > "$HOME_DIR/.pi/agent/mcp.json.tmp" && mv "$HOME_DIR/.pi/agent/mcp.json.tmp" "$HOME_DIR/.pi/agent/mcp.json"
run >/dev/null 2>&1
got="$(jq -c '[.mcpServers.metaterm.enabled, .mcpServers.metaterm.exposure, .mcpServers.metaterm.timeout, .mcpServers.metaterm.command]' "$HOME_DIR/.pi/agent/mcp.json")"
[ "$got" = '[false,"direct",30,"~/.local/bin/termag-metaterm-mcp"]' ] || fail 'keeps owner knobs, rewrites the rest' '[false,direct,30,canonical command]' "$got"

# Drift on the pi entry is reported: a changed canonical field is a DRIFT
# line, and --check leaves the file as it found it.
jq '.mcpServers.metaterm.env.METATERM_SEND_KEYS_DEFAULT = "on"' \
  "$HOME_DIR/.pi/agent/mcp.json" > "$HOME_DIR/.pi/agent/mcp.json.tmp" && mv "$HOME_DIR/.pi/agent/mcp.json.tmp" "$HOME_DIR/.pi/agent/mcp.json"
out="$(run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail '--check exits 1 on pi drift' 1 "$got"
case "$out" in
  *'DRIFT: MetaTerm MCP server (pi)'*) : ;;
  *) fail '--check reports pi drift' 'DRIFT (pi)' "$out" ;;
esac
got="$(jq -c '.mcpServers.metaterm.env.METATERM_SEND_KEYS_DEFAULT' "$HOME_DIR/.pi/agent/mcp.json")"
[ "$got" = '"on"' ] || fail '--check does not rewrite pi drift' 'unchanged' "$got"

# termag-credentials writes the MCP connectors into the same file under its
# lock (mcp-broker-v2): reconcile waits for it there too.
if command -v flock >/dev/null 2>&1; then
  printf '%s\n' '{"mcpServers":{}}' > "$HOME_DIR/.pi/agent/mcp.json"
  # Long enough to outlast the ~/.claude.json merges' own waits before pi's.
  flock "$HOME_DIR/.config/termag/claude-json.lock" sleep 8 &
  holder=$!
  sleep 0.5
  out="$(TERMAG_CLAUDE_JSON_LOCK_WAIT=1 run 2>&1)"
  case "$out" in
    *'held its lock too long; not adding MetaTerm MCP server (pi)'*) : ;;
    *) fail "reconcile gives up on a held lock for pi's mcp.json" 'held its lock too long' "$out" ;;
  esac
  got="$(jq -c '.mcpServers.metaterm' "$HOME_DIR/.pi/agent/mcp.json")"
  [ "$got" = null ] || fail "reconcile writes nothing to pi's mcp.json while the lock is held" null "$got"
  wait "$holder"
  run >/dev/null 2>&1
fi

# Unparseable pi config is skipped, not replaced.
printf 'not json\n' > "$HOME_DIR/.pi/agent/mcp.json"
out="$(run 2>&1)"
case "$out" in
  *'not valid JSON'*) : ;;
  *) fail 'says why it skipped unparseable pi JSON' 'not valid JSON' "$out" ;;
esac
got="$(cat "$HOME_DIR/.pi/agent/mcp.json")"
[ "$got" = 'not json' ] || fail 'leaves unparseable pi JSON alone' 'not json' "$got"

# A scalar .mcpServers.metaterm is malformed, not unparseable: heal it to the
# canonical entry instead of failing on it forever. The owner's own servers
# and the file mode survive.
printf '%s\n' '{"mcpServers":{"metaterm":"oops","mine":{"url":"https://example.com/mcp"}}}' > "$HOME_DIR/.pi/agent/mcp.json"
chmod 640 "$HOME_DIR/.pi/agent/mcp.json"
out="$(run 2>&1)"
case "$out" in
  *'not valid JSON'*) fail 'heals a scalar metaterm entry' 'no error' "$out" ;;
esac
got="$(jq -c '[.mcpServers.metaterm.type, .mcpServers.metaterm.env.METATERM_SEND_KEYS_PROJECT, .mcpServers.mine.url]' "$HOME_DIR/.pi/agent/mcp.json")"
[ "$got" = '["stdio","off","https://example.com/mcp"]' ] || fail 'heals a scalar metaterm entry' 'canonical' "$got"
got="$(stat -c %a "$HOME_DIR/.pi/agent/mcp.json")"
[ "$got" = 640 ] || fail 'keeps the pi mcp.json mode across a heal' 640 "$got"

# ── Playwright's MCP server ──────────────────────────────────────────────────
# Only where the image has the pinned Playwright (TERMAG_PLAYWRIGHT_CLI stands in for it).
rm -f "$HOME_DIR/.claude.json" "$HOME_DIR/.pi/agent/mcp.json" "$HOME_DIR/.cursor/mcp.json"
run >/dev/null 2>&1
got="$(jq -c '.mcpServers.playwright' "$HOME_DIR/.claude.json")"
[ "$got" = null ] || fail 'no Playwright server without the pinned Playwright' null "$got"
got="$(jq -c '.mcpServers.playwright' "$HOME_DIR/.pi/agent/mcp.json")"
[ "$got" = null ] || fail 'no pi Playwright server without the pinned Playwright' null "$got"
got="$(jq -c '.mcpServers.playwright' "$HOME_DIR/.cursor/mcp.json")"
[ "$got" = null ] || fail 'no Cursor Playwright server without the pinned Playwright' null "$got"
: > "$WORK/playwright-cli.js"
TERMAG_PLAYWRIGHT_CLI="$WORK/playwright-cli.js"
export TERMAG_PLAYWRIGHT_CLI
out="$(run --check 2>&1)"
case "$out" in
  *'DRIFT: Playwright MCP server missing'*'DRIFT: Playwright MCP server (pi) missing'*'DRIFT: Playwright MCP server (Cursor) missing'*) : ;;
  *) fail '--check reports all three Playwright merges' 'DRIFT x3' "$out" ;;
esac
run >/dev/null 2>&1
for f in .claude.json .pi/agent/mcp.json; do
  got="$(jq -c '.mcpServers.playwright' "$HOME_DIR/$f")"
  case "$got" in
    *'"command":"sh"'*"exec /bin/bash \\\"$CHECKOUT/agent/run-node.sh\\\""*'/opt/playwright/node_modules/playwright/cli.js mcp --headless --browser chromium --isolated'*'$HOME/.cache/termag/playwright-mcp'*'"PLAYWRIGHT_BROWSERS_PATH":"/opt/ms-playwright"'*'"TERMAG_MCP":"playwright"'*) : ;;
    *) fail "registers Playwright's server in $f" 'sh -c ... cli.js mcp --headless ...' "$got" ;;
  esac
  grep -q "$HOME_DIR" "$HOME_DIR/$f" && fail "the Playwright registration in $f holds no absolute home path" none "$(cat "$HOME_DIR/$f")"
done
got="$(jq -c '[.mcpServers.metaterm.type, (.mcpServers.playwright.description | type)]' "$HOME_DIR/.pi/agent/mcp.json")"
[ "$got" = '["stdio","string"]' ] || fail 'pi gets both servers, Playwright with a description' '["stdio","string"]' "$got"
out="$(run 2>&1)"
[ -z "$out" ] || fail 'a registered Playwright server is silent next boot' '(no output)' "$out"
# pi's owner-tunable fields survive; a stale termag entry is brought current.
jq '.mcpServers.playwright.enabled = false | .mcpServers.playwright.args = ["old"]' "$HOME_DIR/.pi/agent/mcp.json" \
  > "$HOME_DIR/.pi/agent/mcp.json.tmp" && mv "$HOME_DIR/.pi/agent/mcp.json.tmp" "$HOME_DIR/.pi/agent/mcp.json"
jq '.mcpServers.playwright.args = ["old"]' "$HOME_DIR/.claude.json" > "$HOME_DIR/.claude.json.tmp" && mv "$HOME_DIR/.claude.json.tmp" "$HOME_DIR/.claude.json"
run >/dev/null 2>&1
got="$(jq -c '[.mcpServers.playwright.enabled, (.mcpServers.playwright.args | length)]' "$HOME_DIR/.pi/agent/mcp.json")"
[ "$got" = '[false,2]' ] || fail "keeps pi's enabled, rewrites the rest of termag's Playwright entry" '[false,2]' "$got"
got="$(jq -c '.mcpServers.playwright.args | length' "$HOME_DIR/.claude.json")"
[ "$got" = 2 ] || fail "rewrites a stale termag Playwright entry" 2 "$got"
# An owner's server added after termag's replaces it rather than running beside it.
jq '.mcpServers.pw = {"command":"npx","args":["@playwright/mcp@latest"]}' "$HOME_DIR/.claude.json" > "$HOME_DIR/.claude.json.tmp" && mv "$HOME_DIR/.claude.json.tmp" "$HOME_DIR/.claude.json"
run >/dev/null 2>&1
got="$(jq -c '.mcpServers | keys' "$HOME_DIR/.claude.json")"
[ "$got" = '["metaterm","pw"]' ] || fail "an owner's later Playwright server drops termag's" '["metaterm","pw"]' "$got"
# The default checkout is named through $HOME, not as an absolute path.
mkdir -p "$HOME_DIR/src" && ln -s "$CHECKOUT" "$HOME_DIR/src/termag"
HOME="$HOME_DIR" TERMAG_CHECKOUT="$HOME_DIR/src/termag" PATH="$STUB:$PATH" "$SCRIPT" >/dev/null 2>&1
got="$(jq -r '.mcpServers.playwright.args[1]' "$HOME_DIR/.pi/agent/mcp.json")"
case "$got" in 'exec /bin/bash "$HOME/src/termag/agent/run-node.sh" '*) : ;; *) fail 'the default checkout stays $HOME-relative' '"$HOME/src/termag/agent/run-node.sh"' "$got" ;; esac
rm "$HOME_DIR/src/termag" && rmdir "$HOME_DIR/src"
# A relative TERMAG_CHECKOUT is written as an absolute path: the server starts in another project.
(cd "$CHECKOUT" && HOME="$HOME_DIR" TERMAG_CHECKOUT=. PATH="$STUB:$PATH" "$SCRIPT" >/dev/null 2>&1)
got="$(jq -r '.mcpServers.playwright.args[1]' "$HOME_DIR/.pi/agent/mcp.json")"
want="exec /bin/bash \"$(cd "$CHECKOUT" && pwd)/agent/run-node.sh\" "
case "$got" in "$want"*) : ;; *) fail 'a relative TERMAG_CHECKOUT is made absolute' "$want..." "$got" ;; esac
run >/dev/null 2>&1
# An owner's own Playwright server, under any name, means termag adds none.
printf '%s\n' '{"mcpServers":{"pw":{"command":"npx","args":["@playwright/mcp@latest"]}}}' > "$HOME_DIR/.claude.json"
printf '%s\n' '{"mcpServers":{"playwright":{"command":"mine"}}}' > "$HOME_DIR/.pi/agent/mcp.json"
run >/dev/null 2>&1
got="$(jq -c '.mcpServers | [keys, .pw.args]' "$HOME_DIR/.claude.json")"
[ "$got" = '[["metaterm","pw"],["@playwright/mcp@latest"]]' ] || fail "an owner's own Playwright server keeps termag's out" '[["metaterm","pw"],...]' "$got"
got="$(jq -c '.mcpServers.playwright' "$HOME_DIR/.pi/agent/mcp.json")"
[ "$got" = '{"command":"mine"}' ] || fail "an owner's own pi playwright entry is left alone" '{"command":"mine"}' "$got"
rm -f "$HOME_DIR/.pi/agent/mcp.json"
run >/dev/null 2>&1

# ── Devin's status hooks (deploy/devin-hooks.json → ~/.config/devin/config.json) ──
DEVCFG="$HOME_DIR/.config/devin/config.json"
rm -f "$DEVCFG"
run >/dev/null 2>&1
[ ! -e "$DEVCFG" ] || fail 'no Devin hooks without the canonical file (older checkout)' 'no config.json' "$(cat "$DEVCFG")"

cp "$(dirname "$SCRIPT")/devin-hooks.json" "$CHECKOUT/deploy/devin-hooks.json"
run >/dev/null 2>&1
got="$(jq -cS '.hooks' "$DEVCFG")"
want="$(jq -cS '.hooks' "$CHECKOUT/deploy/devin-hooks.json")"
[ "$got" = "$want" ] || fail 'creates the Devin config holding the canonical hooks' "$want" "$got"
got="$(stat -c %a "$DEVCFG")"
[ "$got" = 600 ] || fail 'creates ~/.config/devin/config.json 0600' 600 "$got"
out="$(run 2>&1)"
[ -z "$out" ] || fail 'merged Devin hooks are silent next boot' '(no output)' "$out"

# The owner's config survives: Devin's own keys, an owner hook on a termag
# event and on another event. A stale termag-status entry is replaced, not
# duplicated. Mode kept.
printf '%s\n' '{"version":1,"permissions":{"allow":["Exec(git)"]},"hooks":{"Stop":[{"matcher":"","hooks":[{"type":"command","command":"notify-send done"}]},{"matcher":"","hooks":[{"type":"command","command":"$HOME/.local/bin/termag-status idle"}]}],"PreCompact":[{"matcher":"","hooks":[{"type":"command","command":"mine"}]}]}}' > "$DEVCFG"
chmod 640 "$DEVCFG"
run >/dev/null 2>&1
got="$(jq -c '[.version, .permissions.allow, .hooks.PreCompact[0].hooks[0].command, (.hooks.Stop | map(.hooks[0].command | test("termag-status")))]' "$DEVCFG")"
[ "$got" = '[1,["Exec(git)"],"mine",[false,true]]' ] || fail "keeps the owner's Devin config, replaces the stale termag entry" '[1,[Exec(git)],mine,[false,true]]' "$got"
got="$(jq -r '.hooks.Stop[1].hooks[0].command' "$DEVCFG")"
case "$got" in *'stop --source devin-hooks'*) : ;; *) fail 'the Stop entry is the canonical one' 'stop --source devin-hooks' "$got" ;; esac
got="$(stat -c %a "$DEVCFG")"
[ "$got" = 640 ] || fail 'keeps the Devin config mode' 640 "$got"
out="$(run 2>&1)"
[ -z "$out" ] || fail 'a merged owner config is silent next boot' '(no output)' "$out"

# A stale termag hook sharing a group with an owner hook goes alone; one under
# an event devin-hooks.json no longer lists goes too, with the event it empties.
printf '%s\n' '{"hooks":{"PreToolUse":[{"matcher":"exec","hooks":[{"type":"command","command":"mine-pre"},{"type":"command","command":"termag-status working"}]}],"SessionStart":[{"matcher":"","hooks":[{"type":"command","command":"termag-status idle --source devin-hooks"}]}],"Notification":[{"matcher":"","hooks":[{"type":"command","command":"mine-note"},{"type":"command","command":"termag-status waiting --notify"}]}],"PreCompact":[]}}' > "$DEVCFG"
run >/dev/null 2>&1
got="$(jq -c '[(.hooks.PreToolUse | map(.hooks | map(.command | test("termag-status") | if . then "t" else "o" end) | join(""))), (.hooks | has("SessionStart")), (.hooks.Notification | map(.hooks[].command)), .hooks.PreCompact]' "$DEVCFG")"
[ "$got" = '[["o","t"],false,["mine-note"],[]]' ] || fail 'drops termag hooks per hook and under every event' '[[o,t],false,[mine-note],[]]' "$got"

# Drift is reported by --check and left alone.
jq 'del(.hooks.SessionEnd)' "$DEVCFG" > "$DEVCFG.tmp" && mv "$DEVCFG.tmp" "$DEVCFG"
out="$(run --check 2>&1)"
case "$out" in *'DRIFT: termag status hooks (Devin)'*) : ;; *) fail '--check reports Devin hook drift' 'DRIFT (Devin)' "$out" ;; esac
got="$(jq -c '.hooks.SessionEnd' "$DEVCFG")"
[ "$got" = null ] || fail '--check does not rewrite Devin drift' null "$got"
run >/dev/null 2>&1

# Unparseable (e.g. JSONC with comments, which Devin accepts) is skipped, not replaced.
printf '// mine\n{}\n' > "$DEVCFG"
out="$(run 2>&1)"
case "$out" in *'not valid JSON'*) : ;; *) fail 'says why it skipped an unparseable Devin config' 'not valid JSON' "$out" ;; esac
got="$(cat "$DEVCFG")"
[ "$got" = "$(printf '// mine\n{}')" ] || fail 'leaves an unparseable Devin config alone' '// mine {}' "$got"
rm -f "$DEVCFG"
run >/dev/null 2>&1

# ── Cursor's MCP servers (metaterm + playwright → ~/.cursor/mcp.json) ────────
CURMCP="$HOME_DIR/.cursor/mcp.json"
got="$(jq -c '.mcpServers.metaterm' "$CURMCP")"
case "$got" in
  *'"command":"sh"'*'$HOME/.local/bin/termag-metaterm-mcp'*'"METATERM_SEND_KEYS_DEFAULT":"off"'*) : ;;
  *) fail 'registers MetaTerm in ~/.cursor/mcp.json' 'sh + $HOME/.local/bin/termag-metaterm-mcp + send_keys off' "$got" ;;
esac
case "$got" in *'"type":'*) fail 'Cursor metaterm entry omits type (matching broker entries)' 'no type' "$got" ;; esac
got="$(jq -c '.mcpServers.playwright' "$CURMCP")"
case "$got" in
  *'"command":"sh"'*"exec /bin/bash \\\"$CHECKOUT/agent/run-node.sh\\\""*'"TERMAG_MCP":"playwright"'*) : ;;
  *) fail 'registers Playwright in ~/.cursor/mcp.json' 'playwright MCP entry' "$got" ;;
esac
case "$got" in *'"type":'*) fail 'Cursor playwright entry omits type' 'no type' "$got" ;; esac

# A preexisting owner metaterm entry in ~/.cursor/mcp.json is never overwritten.
printf '%s\n' '{"mcpServers":{"metaterm":{"url":"https://mine.example/mcp"}}}' > "$CURMCP"
run >/dev/null 2>&1
got="$(jq -c '.mcpServers.metaterm' "$CURMCP")"
[ "$got" = '{"url":"https://mine.example/mcp"}' ] || fail 'keeps an owner metaterm entry in ~/.cursor/mcp.json' '{"url":"https://mine.example/mcp"}' "$got"
rm -f "$CURMCP"
run >/dev/null 2>&1

# ── Cursor's status and sessionStart hooks (deploy/cursor-hooks.json → ~/.cursor/hooks.json) ──
CURHOOKS="$HOME_DIR/.cursor/hooks.json"
rm -f "$CURHOOKS"
run >/dev/null 2>&1
[ ! -e "$CURHOOKS" ] || fail 'no Cursor hooks without the canonical file (older checkout)' 'no hooks.json' "$(cat "$CURHOOKS")"

cp "$(dirname "$SCRIPT")/cursor-hooks.json" "$CHECKOUT/deploy/cursor-hooks.json"
run >/dev/null 2>&1
got="$(jq -cS '.hooks' "$CURHOOKS")"
want="$(jq -cS '.hooks' "$CHECKOUT/deploy/cursor-hooks.json")"
[ "$got" = "$want" ] || fail 'creates ~/.cursor/hooks.json holding the canonical hooks' "$want" "$got"
got="$(jq -r '.version' "$CURHOOKS")"
[ "$got" = 1 ] || fail 'sets version: 1 in ~/.cursor/hooks.json' 1 "$got"
got="$(stat -c %a "$CURHOOKS")"
[ "$got" = 600 ] || fail 'creates ~/.cursor/hooks.json 0600' 600 "$got"
out="$(run 2>&1)"
[ -z "$out" ] || fail 'merged Cursor hooks are silent next boot' '(no output)' "$out"

# Preserves termag-cursor-otel-hook (managed by termag-credentials), owner hooks
# (including ones whose filename happens to contain "termag-status"), and other
# events; replaces stale managed termag-status entries without duplicating;
# drops events emptied by removing a stale managed hook while keeping
# intentionally empty events.
printf '%s\n' '{"version":1,"hooks":{"stop":[{"command":"./mine.sh"},{"command":"./notify-termag-status.sh"},{"command":"/path/termag-cursor-otel-hook"},{"command":"$HOME/.local/bin/termag-status stop --source cursor-hooks"}],"subagentStop":[{"command":"/path/termag-cursor-otel-hook"}],"afterShellExecution":[{"command":"termag-status working --source cursor-hooks"}],"afterFileEdit":[]}}' > "$CURHOOKS"
chmod 640 "$CURHOOKS"
run >/dev/null 2>&1
got="$(jq -c '[(.hooks.stop | map(.command | if test("termag-cursor-otel-hook") then "otel" elif test("--source cursor-hooks") then "status" else . end)), (.hooks.subagentStop[0].command), (.hooks | has("afterShellExecution")), .hooks.afterFileEdit]' "$CURHOOKS")"
[ "$got" = '[["./mine.sh","./notify-termag-status.sh","otel","status"],"/path/termag-cursor-otel-hook",false,[]]' ] \
  || fail 'preserves otel and owner Cursor hooks while replacing termag-status' '[["./mine.sh","./notify-termag-status.sh","otel","status"],"/path/termag-cursor-otel-hook",false,[]]' "$got"
got="$(stat -c %a "$CURHOOKS")"
[ "$got" = 640 ] || fail 'keeps ~/.cursor/hooks.json mode' 640 "$got"
out="$(run 2>&1)"
[ -z "$out" ] || fail 'merged owner Cursor hooks are silent next boot' '(no output)' "$out"

# Drift is reported by --check and left alone.
jq 'del(.hooks.sessionEnd)' "$CURHOOKS" > "$CURHOOKS.tmp" && mv "$CURHOOKS.tmp" "$CURHOOKS"
out="$(run --check 2>&1)"
case "$out" in *'DRIFT: termag status hooks (Cursor)'*) : ;; *) fail '--check reports Cursor hook drift' 'DRIFT (Cursor)' "$out" ;; esac
got="$(jq -c '.hooks.sessionEnd' "$CURHOOKS")"
[ "$got" = null ] || fail '--check does not rewrite Cursor drift' null "$got"
run >/dev/null 2>&1

# Unparseable hooks.json is skipped, not replaced.
printf 'not json\n' > "$CURHOOKS"
out="$(run 2>&1)"
case "$out" in *'not valid JSON'*) : ;; *) fail 'says why it skipped an unparseable Cursor hooks file' 'not valid JSON' "$out" ;; esac
got="$(cat "$CURHOOKS")"
[ "$got" = 'not json' ] || fail 'leaves an unparseable Cursor hooks file alone' 'not json' "$got"
rm -f "$CURHOOKS"
run >/dev/null 2>&1

# ── the retired ask sandbox ─────────────────────────────────────────────────
mkdir -p "$CHECKOUT/deploy/claude-skills/agent-ask"
seed_source claude-skills/agent-ask/SKILL.md 'v1-ask-skill'
mkdir -p "$HOME_DIR/.local/lib/termag" "$TERMAG_ASK_SANDBOX_ROOT/threads/t1"
echo old > "$HOME_DIR/.local/bin/termag-subagent-setup"
echo old > "$HOME_DIR/.local/lib/termag/termag-subagent-exec"
# A sudo -n that works: it logs, runs rm and true, and only records userdel.
cat > "$STUB/fake-sudo" <<'SUDOEOF'
#!/bin/sh
echo "sudo $*" >> "$SUDO_LOG"
case $1 in userdel) exit 0 ;; esac
exec "$@"
SUDOEOF
cat > "$STUB/pgrep" <<'PGREPEOF'
#!/bin/sh
[ -f "$PGREP_FINDS" ]
PGREPEOF
chmod 755 "$STUB/fake-sudo" "$STUB/pgrep"
SUDO_LOG="$WORK/sudo-log"; PGREP_FINDS="$WORK/pgrep-finds"; export SUDO_LOG PGREP_FINDS
: > "$SUDO_LOG"
sandbox_run() { TERMAG_ASK_SANDBOX_USER="$(id -un)" TERMAG_ASK_SANDBOX_SUDO="$STUB/fake-sudo" run "$@"; }

# Without sudo: the scripts go, the user and root stay and are not drift.
out="$(run 2>&1)"
case "$out" in *"retired: $HOME_DIR/.local/bin/termag-subagent-setup"*) ;; *) fail 'retires the old setup script' 'retired: …termag-subagent-setup' "$out" ;; esac
[ -e "$HOME_DIR/.local/lib/termag/termag-subagent-exec" ] && fail 'retires the old exec script' absent present
[ -f "$HOME_DIR/.claude/skills/agent-ask/SKILL.md" ] || fail 'installs the agent-ask skill' present absent
[ -d "$TERMAG_ASK_SANDBOX_ROOT" ] || fail 'keeps the root without sudo' present absent
TERMAG_ASK_SANDBOX_USER="$(id -un)" run --check >/dev/null 2>&1
got=$?
[ "$got" = 0 ] || fail 'a sandbox nothing can remove is no drift' 0 "$got"

# An old run still going: kept for the next reconcile.
touch "$PGREP_FINDS"
sandbox_run --check >/dev/null 2>&1
got=$?
[ "$got" = 0 ] || fail 'a sandbox with a live run is left alone' 0 "$got"
rm -f "$PGREP_FINDS"

# With sudo and nothing running: --check reports and changes nothing, then a run retires both.
out="$(sandbox_run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'a removable sandbox is drift' 1 "$got"
case "$out" in *"STALE: user $(id -un)"*"STALE: $TERMAG_ASK_SANDBOX_ROOT"*) ;; *) fail '--check names the user and root' 'STALE: user / STALE: root' "$out" ;; esac
[ -d "$TERMAG_ASK_SANDBOX_ROOT" ] || fail '--check removes nothing' present absent
grep -q userdel "$SUDO_LOG" && fail '--check deletes no user' 'no userdel' "$(cat "$SUDO_LOG")"
out="$(sandbox_run 2>&1)"
[ -d "$TERMAG_ASK_SANDBOX_ROOT" ] && fail 'retires the sandbox root' absent present
grep -q "sudo userdel $(id -un)" "$SUDO_LOG" || fail 'deletes the sandbox user' "sudo userdel $(id -un)" "$(cat "$SUDO_LOG")"
case "$out" in *"retired: user $(id -un)"*) ;; *) fail 'says so' 'retired: user' "$out" ;; esac
rm -f "$STUB/pgrep"

# ── the guest browser setup ─────────────────────────────────────────────────
# A stand-in setup in the checkout: it logs its arguments, reports drift while
# $GUEST_DRIFT exists, and fails a real run while $GUEST_FAILS exists.
cat > "$CHECKOUT/deploy/termag-guest-browser-setup" <<'SETUPEOF'
echo "setup $*" >> "$GUEST_LOG"
case " $* " in
  *" --check "*) [ -f "$GUEST_DRIFT" ] && { echo 'DRIFT: user termag-guest is missing'; exit 1; }; exit 0 ;;
esac
[ -f "$GUEST_FAILS" ] && { echo 'termag-guest-browser-setup: could not create user termag-guest' >&2; exit 1; }
echo 'created: user termag-guest'
rm -f "$GUEST_DRIFT"
SETUPEOF
GUEST_LOG="$WORK/guest-log"; GUEST_DRIFT="$WORK/guest-drift"; GUEST_FAILS="$WORK/guest-fails"
export GUEST_LOG GUEST_DRIFT GUEST_FAILS
touch "$WORK/box-marker" "$GUEST_DRIFT"; : > "$GUEST_LOG"
guest_run() { TERMAG_GUEST_BROWSER_BOX_MARKER="$WORK/box-marker" TERMAG_GUEST_BROWSER_SUDO="$STUB/fake-sudo" run "$@"; }

# Not a box, or no sudo: never run, and no drift.
TERMAG_GUEST_BROWSER_SUDO="$STUB/fake-sudo" run --check >/dev/null 2>&1
got=$?
[ "$got" = 0 ] || fail 'the guest setup is no drift off a box' 0 "$got"
TERMAG_GUEST_BROWSER_BOX_MARKER="$WORK/box-marker" run --check >/dev/null 2>&1
got=$?
[ "$got" = 0 ] || fail 'the guest setup is no drift without sudo' 0 "$got"
[ -s "$GUEST_LOG" ] && fail 'the guest setup never runs off a box or without sudo' 'empty log' "$(cat "$GUEST_LOG")"

# On a box with sudo: --check reports and applies nothing, then a run applies, as this user.
out="$(guest_run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'the guest setup drift is drift' 1 "$got"
case "$out" in *'DRIFT: guest browser: user termag-guest is missing'*) ;; *) fail '--check names the guest drift' 'DRIFT: guest browser: …' "$out" ;; esac
got="$(cat "$GUEST_LOG")"
[ "$got" = "setup --agent-user $(id -un) --check" ] || fail '--check only checks, for this user' "setup --agent-user $(id -un) --check" "$got"
grep -q "sudo bash $CHECKOUT/deploy/termag-guest-browser-setup" "$SUDO_LOG" || fail 'the guest setup goes through sudo' 'sudo bash …setup' "$(cat "$SUDO_LOG")"
out="$(guest_run 2>&1)"
case "$out" in *'reconciled: guest browser: created: user termag-guest'*) ;; *) fail 'applies the guest setup' 'reconciled: guest browser: …' "$out" ;; esac
grep -qx "setup --agent-user $(id -un)" "$GUEST_LOG" || fail 'applies for this user' "setup --agent-user $(id -un)" "$(cat "$GUEST_LOG")"
guest_run --check >/dev/null 2>&1
got=$?
[ "$got" = 0 ] || fail 'a set-up guest browser is no drift' 0 "$got"

# A failed setup: said on stderr, the run still succeeds.
touch "$GUEST_DRIFT" "$GUEST_FAILS"
out="$(guest_run 2>&1)"
got=$?
[ "$got" = 0 ] || fail 'a failed guest setup does not fail the run' 0 "$got"
case "$out" in *'termag-reconcile: the guest browser setup failed'*) ;; *) fail 'says the guest setup failed' 'the guest browser setup failed' "$out" ;; esac
rm -f "$GUEST_FAILS"

# ── the box marker ──────────────────────────────────────────────────────────
# A box baked before /etc/profile.d/termag-box.sh existed: launched (cloud-init's
# log), no marker. Every step the marker gates skipped there and reported
# clean, so it never got guest mode.
MARK="$WORK/termag-box.sh"; LAUNCH="$WORK/termag-cloudinit.log"; HOMES="$WORK/homes"
ZSHENV="$WORK/zsh/zshenv"; mkdir -p "$WORK/zsh" "$HOMES"
LOCAL_BIN_LINE="$(sed -n "s/^ZSHENV_LOCAL_BIN='\(.*\)'\$/\1/p" "$(dirname "$SCRIPT")/../packer/scripts/box-lib.sh")"
[ -n "$LOCAL_BIN_LINE" ] || fail 'finds ZSHENV_LOCAL_BIN in box-lib.sh' 'a line' ''
PANE_SHELL_LINE="$(sed -n "s/^ZSHENV_PANE_SHELL='\(.*\)'\$/\1/p" "$(dirname "$SCRIPT")/../packer/scripts/box-lib.sh")"
[ -n "$PANE_SHELL_LINE" ] || fail 'finds ZSHENV_PANE_SHELL in box-lib.sh' 'a line' ''
rm -f "$MARK"; touch "$GUEST_DRIFT"; : > "$GUEST_LOG"; : > "$SUDO_LOG"
old_box_run() {
  TERMAG_BOX_MARKER="$MARK" TERMAG_BOX_MARKER_SUDO="${BOX_SUDO:-$STUB/fake-sudo}" TERMAG_BOX_LAUNCH_LOG="$LAUNCH" \
    TERMAG_BOX_ZSHENV="$ZSHENV" TERMAG_BOX_HOMES="$HOMES" TERMAG_GUEST_BROWSER_BOX_MARKER="$MARK" \
    TERMAG_GUEST_BROWSER_SUDO="$STUB/fake-sudo" run "$@"
}
# Not launched (a shared host, or one with only a bake's provenance): nothing, and no drift.
mkdir -p "$HOME_DIR/.termag"; touch "$HOME_DIR/.termag/baked-repos.json"
old_box_run --check >/dev/null 2>&1
got=$?
[ "$got" = 0 ] || fail 'a host without the marker is no drift' 0 "$got"
[ -e "$MARK" ] && fail 'a host gets no box marker' absent present
[ -s "$GUEST_LOG" ] && fail 'a host gets no guest setup' 'empty log' "$(cat "$GUEST_LOG")"
rm -f "$HOME_DIR/.termag/baked-repos.json"
# Launched, but another home holds termag state (several termag users): nothing, and it says why.
touch "$LAUNCH"; mkdir -p "$HOMES/alice/.termag"
out="$(old_box_run --check 2>&1)"
got=$?
[ "$got" = 0 ] || fail 'a launched host with other termag homes is no drift' 0 "$got"
case "$out" in *"other homes hold termag state ($HOMES/alice)"*) ;; *) fail 'says another home holds termag state' "($HOMES/alice)" "$out" ;; esac
old_box_run >/dev/null 2>&1
[ -e "$MARK" ] && fail 'a host with other termag homes gets no box marker' absent present
[ -s "$ZSHENV" ] && fail 'a host with other termag homes gets no zshenv lines' empty "$(cat "$ZSHENV")"
rm -rf "$HOMES/alice"
# Launched, the box user's home only: the marker and zshenv, then guest setup.
mkdir -p "$HOME_DIR/.termag"; ln -sfn "$HOME_DIR" "$HOMES/box"
printf '# zsh package\n' > "$ZSHENV"
out="$(old_box_run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'a launched box without the marker is drift' 1 "$got"
case "$out" in *"DRIFT: $MARK is missing"*) ;; *) fail '--check names the missing marker' "DRIFT: $MARK is missing" "$out" ;; esac
case "$out" in *"DRIFT: $ZSHENV does not set TERMAG_BOX"*) ;; *) fail '--check names the zshenv marker' "DRIFT: $ZSHENV does not set TERMAG_BOX" "$out" ;; esac
[ -e "$MARK" ] && fail '--check writes no marker' absent present
out="$(old_box_run 2>&1)"
case "$out" in *"reconciled: $MARK (the box marker)"*) ;; *) fail 'writes the box marker' "reconciled: $MARK" "$out" ;; esac
[ "$(cat "$MARK" 2>/dev/null)" = 'export TERMAG_BOX=1' ] || fail 'the marker sets TERMAG_BOX' 'export TERMAG_BOX=1' "$(cat "$MARK" 2>/dev/null)"
[ "$(stat -c %a "$MARK" 2>/dev/null)" = 644 ] || fail 'the marker is 0644' 644 "$(stat -c %a "$MARK" 2>/dev/null)"
grep -q "sudo tee $MARK" "$SUDO_LOG" || fail 'the marker goes through sudo' "sudo tee $MARK" "$(cat "$SUDO_LOG")"
grep -qxF 'export TERMAG_BOX=1' "$ZSHENV" || fail 'zshenv sets TERMAG_BOX' 'export TERMAG_BOX=1' "$(cat "$ZSHENV")"
grep -qxF "$LOCAL_BIN_LINE" "$ZSHENV" || fail "zshenv gets box-lib.sh's ~/.local/bin line" "$LOCAL_BIN_LINE" "$(cat "$ZSHENV")"
grep -qxF "$PANE_SHELL_LINE" "$ZSHENV" || fail "zshenv gets box-lib.sh's termag-pane-shell line" "$PANE_SHELL_LINE" "$(cat "$ZSHENV")"
[ "$(grep -cxF "$PANE_SHELL_LINE" "$ZSHENV")" = 1 ] || fail 'the termag-pane-shell line is added once' 1 "$(grep -cxF "$PANE_SHELL_LINE" "$ZSHENV")"
grep -qx '# zsh package' "$ZSHENV" || fail 'zshenv is appended to' '# zsh package' "$(cat "$ZSHENV")"
case "$out" in *'reconciled: guest browser: created: user termag-guest'*) ;; *) fail 'the same run then sets up the guest browser' 'reconciled: guest browser: …' "$out" ;; esac
old_box_run --check >/dev/null 2>&1
got=$?
[ "$got" = 0 ] || fail 'a marked, set-up box is no drift' 0 "$got"
old_box_run >/dev/null 2>&1
[ "$(grep -cxF 'export TERMAG_BOX=1' "$ZSHENV")" = 1 ] || fail 'zshenv lines are added once' 1 "$(grep -cxF 'export TERMAG_BOX=1' "$ZSHENV")"
# A wrong marker (empty, wrong mode) is drift and is repaired.
: > "$MARK"; chmod 600 "$MARK"
out="$(old_box_run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'a wrong marker is drift' 1 "$got"
case "$out" in *"DRIFT: $MARK is not 'export TERMAG_BOX=1', mode 0644"*) ;; *) fail '--check names the wrong marker' "DRIFT: $MARK is not …" "$out" ;; esac
old_box_run >/dev/null 2>&1
[ "$(cat "$MARK" 2>/dev/null):$(stat -c %a "$MARK" 2>/dev/null)" = 'export TERMAG_BOX=1:644' ] \
  || fail 'a wrong marker is repaired' 'export TERMAG_BOX=1:644' "$(cat "$MARK" 2>/dev/null):$(stat -c %a "$MARK" 2>/dev/null)"
# A write that half-fails (chmod) leaves no marker, so the next run retries.
cat > "$STUB/chmod-fails-sudo" <<'SUDOEOF'
#!/bin/sh
case $1 in chmod) exit 1 ;; esac
exec "$@"
SUDOEOF
chmod 755 "$STUB/chmod-fails-sudo"
rm -f "$MARK"
out="$(BOX_SUDO="$STUB/chmod-fails-sudo" old_box_run 2>&1)"
case "$out" in *"could not write $MARK"*) ;; *) fail 'says the marker write failed' "could not write $MARK" "$out" ;; esac
[ -e "$MARK" ] && fail 'a half-written marker is removed' absent present
rm -f "$HOMES/box"
# Without sudo: not drift, but it says why the gated steps are skipped.
rm -f "$MARK"; touch "$LAUNCH" "$GUEST_DRIFT"; : > "$GUEST_LOG"
out="$(TERMAG_BOX_MARKER="$MARK" TERMAG_BOX_LAUNCH_LOG="$LAUNCH" TERMAG_GUEST_BROWSER_BOX_MARKER="$MARK" run --check 2>&1)"
got=$?
[ "$got" = 0 ] || fail 'a missing marker without sudo is no drift' 0 "$got"
case "$out" in *"no $MARK and no passwordless sudo"*) ;; *) fail 'says why the box steps are skipped' "no $MARK and no passwordless sudo" "$out" ;; esac
rm -f "$MARK" "$LAUNCH"
rm -f "$CHECKOUT/deploy/termag-guest-browser-setup" "$GUEST_DRIFT" "$GUEST_FAILS"

# ── the gh updater setup ────────────────────────────────────────────────────
# A stand-in like the guest browser's: logs, drifts while $GHU_DRIFT exists.
cat > "$CHECKOUT/deploy/termag-gh-update-setup" <<'SETUPEOF'
echo "setup $*" >> "$GHU_LOG"
case " $* " in
  *" --check "*) [ -f "$GHU_DRIFT" ] && { echo 'DRIFT: /etc/sudoers.d/termag-gh-update is missing'; exit 1; }; exit 0 ;;
esac
echo 'installed: /etc/sudoers.d/termag-gh-update'
rm -f "$GHU_DRIFT"
SETUPEOF
GHU_LOG="$WORK/ghu-log"; GHU_DRIFT="$WORK/ghu-drift"
export GHU_LOG GHU_DRIFT
touch "$WORK/box-marker" "$GHU_DRIFT"; : > "$GHU_LOG"
ghu_run() { TERMAG_GH_UPDATE_BOX_MARKER="$WORK/box-marker" TERMAG_GH_UPDATE_SUDO="$STUB/fake-sudo" run "$@"; }
TERMAG_GH_UPDATE_SUDO="$STUB/fake-sudo" run --check >/dev/null 2>&1
[ -s "$GHU_LOG" ] && fail 'the gh updater setup never runs off a box' 'empty log' "$(cat "$GHU_LOG")"
out="$(ghu_run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'the gh updater setup drift is drift' 1 "$got"
case "$out" in *'DRIFT: gh updater: /etc/sudoers.d/termag-gh-update is missing'*) ;; *) fail '--check names the gh updater drift' 'DRIFT: gh updater: …' "$out" ;; esac
grep -q "sudo bash $CHECKOUT/deploy/termag-gh-update-setup" "$SUDO_LOG" || fail 'the gh updater setup goes through sudo' 'sudo bash …setup' "$(cat "$SUDO_LOG")"
out="$(ghu_run 2>&1)"
case "$out" in *'reconciled: gh updater: installed: /etc/sudoers.d/termag-gh-update'*) ;; *) fail 'applies the gh updater setup' 'reconciled: gh updater: …' "$out" ;; esac
grep -qx "setup --agent-user $(id -un)" "$GHU_LOG" || fail 'applies the gh updater setup for this user' "setup --agent-user $(id -un)" "$(cat "$GHU_LOG")"
rm -f "$CHECKOUT/deploy/termag-gh-update-setup" "$GHU_DRIFT"

# ── the preview sysctl setup ─────────────────────────────────────────────────
# A stand-in like the gh updater's: logs, drifts while $TFO_DRIFT exists.
cat > "$CHECKOUT/deploy/termag-preview-sysctl-setup" <<'SETUPEOF'
echo "setup $*" >> "$TFO_LOG"
case " $* " in
  *" --check "*) [ -f "$TFO_DRIFT" ] && { echo 'DRIFT: net.ipv4.tcp_fastopen is 1, not 0'; exit 1; }; exit 0 ;;
esac
echo 'applied: net.ipv4.tcp_fastopen = 0'
rm -f "$TFO_DRIFT"
SETUPEOF
TFO_LOG="$WORK/tfo-log"; TFO_DRIFT="$WORK/tfo-drift"
export TFO_LOG TFO_DRIFT
touch "$WORK/box-marker" "$TFO_DRIFT"; : > "$TFO_LOG"
tfo_run() { TERMAG_PREVIEW_SYSCTL_BOX_MARKER="$WORK/box-marker" TERMAG_PREVIEW_SYSCTL_SUDO="$STUB/fake-sudo" run "$@"; }
TERMAG_PREVIEW_SYSCTL_SUDO="$STUB/fake-sudo" run --check >/dev/null 2>&1
[ -s "$TFO_LOG" ] && fail 'the preview sysctl setup never runs off a box' 'empty log' "$(cat "$TFO_LOG")"
out="$(tfo_run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'client tcp fast open on is preview sysctl drift' 1 "$got"
case "$out" in *'DRIFT: preview sysctls: net.ipv4.tcp_fastopen is 1, not 0'*) ;; *) fail '--check names the tcp fast open drift' 'DRIFT: preview sysctls: …' "$out" ;; esac
grep -q "sudo bash $CHECKOUT/deploy/termag-preview-sysctl-setup" "$SUDO_LOG" || fail 'the preview sysctl setup goes through sudo' 'sudo bash …setup' "$(cat "$SUDO_LOG")"
out="$(tfo_run 2>&1)"
case "$out" in *'reconciled: preview sysctls: applied: net.ipv4.tcp_fastopen = 0'*) ;; *) fail 'applies the preview sysctl setup' 'reconciled: preview sysctls: …' "$out" ;; esac
rm -f "$CHECKOUT/deploy/termag-preview-sysctl-setup" "$TFO_DRIFT"

# ── the preview launcher setup ───────────────────────────────────────────────
# A stand-in like the gh updater's: logs, drifts while $PLU_DRIFT exists.
cat > "$CHECKOUT/deploy/termag-preview-launcher-setup" <<'SETUPEOF'
echo "setup $*" >> "$PLU_LOG"
case " $* " in
  *" --check "*) [ -f "$PLU_DRIFT" ] && { echo 'DRIFT: /usr/local/bin/termag-preview is missing'; exit 1; }; exit 0 ;;
esac
echo 'installed: /usr/local/bin/termag-preview'
rm -f "$PLU_DRIFT"
SETUPEOF
PLU_LOG="$WORK/plu-log"; PLU_DRIFT="$WORK/plu-drift"
export PLU_LOG PLU_DRIFT
touch "$WORK/box-marker" "$PLU_DRIFT"; : > "$PLU_LOG"
plu_run() { TERMAG_PREVIEW_LAUNCHER_BOX_MARKER="$WORK/box-marker" TERMAG_PREVIEW_LAUNCHER_SUDO="$STUB/fake-sudo" run "$@"; }
TERMAG_PREVIEW_LAUNCHER_SUDO="$STUB/fake-sudo" run --check >/dev/null 2>&1
[ -s "$PLU_LOG" ] && fail 'the preview launcher setup never runs off a box' 'empty log' "$(cat "$PLU_LOG")"
out="$(plu_run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'a missing preview launcher is drift' 1 "$got"
case "$out" in *'DRIFT: preview launcher: /usr/local/bin/termag-preview is missing'*) ;; *) fail '--check names the preview launcher drift' 'DRIFT: preview launcher: …' "$out" ;; esac
grep -q "sudo bash $CHECKOUT/deploy/termag-preview-launcher-setup" "$SUDO_LOG" || fail 'the preview launcher setup goes through sudo' 'sudo bash …setup' "$(cat "$SUDO_LOG")"
out="$(plu_run 2>&1)"
case "$out" in *'reconciled: preview launcher: installed: /usr/local/bin/termag-preview'*) ;; *) fail 'applies the preview launcher setup' 'reconciled: preview launcher: …' "$out" ;; esac
grep -qx "setup --agent-user $(id -un)" "$PLU_LOG" || fail 'applies the preview launcher setup for this user' "setup --agent-user $(id -un)" "$(cat "$PLU_LOG")"
rm -f "$CHECKOUT/deploy/termag-preview-launcher-setup" "$PLU_DRIFT"

# ── the aws updater setup ────────────────────────────────────────────────────
# A stand-in like the guest browser's: logs, drifts while $AWSU_DRIFT exists.
cat > "$CHECKOUT/deploy/termag-aws-update-setup" <<'SETUPEOF'
echo "setup $*" >> "$AWSU_LOG"
case " $* " in
  *" --check "*) [ -f "$AWSU_DRIFT" ] && { echo 'DRIFT: /etc/sudoers.d/termag-aws-update is missing'; exit 1; }; exit 0 ;;
esac
echo 'installed: /etc/sudoers.d/termag-aws-update'
rm -f "$AWSU_DRIFT"
SETUPEOF
AWSU_LOG="$WORK/awsu-log"; AWSU_DRIFT="$WORK/awsu-drift"
export AWSU_LOG AWSU_DRIFT
touch "$WORK/box-marker" "$AWSU_DRIFT"; : > "$AWSU_LOG"
awsu_run() { TERMAG_AWS_UPDATE_BOX_MARKER="$WORK/box-marker" TERMAG_AWS_UPDATE_SUDO="$STUB/fake-sudo" TERMAG_AWS_UPDATE_CLI="$STUB/fake-sudo" run "$@"; }
# A box without the AWS CLI (the minimal flavor): never run, and no drift (Bugbot on #1110).
TERMAG_AWS_UPDATE_BOX_MARKER="$WORK/box-marker" TERMAG_AWS_UPDATE_SUDO="$STUB/fake-sudo" TERMAG_AWS_UPDATE_CLI="$WORK/no-aws" run --check >/dev/null 2>&1
[ -s "$AWSU_LOG" ] && fail 'the aws updater setup never runs on a box without the AWS CLI' 'empty log' "$(cat "$AWSU_LOG")"
TERMAG_AWS_UPDATE_SUDO="$STUB/fake-sudo" run --check >/dev/null 2>&1
[ -s "$AWSU_LOG" ] && fail 'the aws updater setup never runs off a box' 'empty log' "$(cat "$AWSU_LOG")"
out="$(awsu_run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'the aws updater setup drift is drift' 1 "$got"
case "$out" in *'DRIFT: aws updater: /etc/sudoers.d/termag-aws-update is missing'*) ;; *) fail '--check names the aws updater drift' 'DRIFT: aws updater: …' "$out" ;; esac
grep -q "sudo bash $CHECKOUT/deploy/termag-aws-update-setup" "$SUDO_LOG" || fail 'the aws updater setup goes through sudo' 'sudo bash …setup' "$(cat "$SUDO_LOG")"
out="$(awsu_run 2>&1)"
case "$out" in *'reconciled: aws updater: installed: /etc/sudoers.d/termag-aws-update'*) ;; *) fail 'applies the aws updater setup' 'reconciled: aws updater: …' "$out" ;; esac
grep -qx "setup --agent-user $(id -un)" "$AWSU_LOG" || fail 'applies the aws updater setup for this user' "setup --agent-user $(id -un)" "$(cat "$AWSU_LOG")"
rm -f "$CHECKOUT/deploy/termag-aws-update-setup" "$AWSU_DRIFT"

# ── the docker updater setup ─────────────────────────────────────────────────
# A stand-in like the gh updater's: logs, drifts while $DKU_DRIFT exists.
cat > "$CHECKOUT/deploy/termag-docker-update-setup" <<'SETUPEOF'
echo "setup $*" >> "$DKU_LOG"
case " $* " in
  *" --check "*) [ -f "$DKU_DRIFT" ] && { echo 'DRIFT: termag-docker-update.service is not enabled'; exit 1; }; exit 0 ;;
esac
echo 'installed: enabled termag-docker-update.service'
rm -f "$DKU_DRIFT"
SETUPEOF
DKU_LOG="$WORK/dku-log"; DKU_DRIFT="$WORK/dku-drift"
export DKU_LOG DKU_DRIFT
touch "$WORK/box-marker" "$DKU_DRIFT"; : > "$DKU_LOG"
dku_run() { TERMAG_DOCKER_UPDATE_BOX_MARKER="$WORK/box-marker" TERMAG_DOCKER_UPDATE_SUDO="$STUB/fake-sudo" run "$@"; }
TERMAG_DOCKER_UPDATE_SUDO="$STUB/fake-sudo" run --check >/dev/null 2>&1
[ -s "$DKU_LOG" ] && fail 'the docker updater setup never runs off a box' 'empty log' "$(cat "$DKU_LOG")"
out="$(dku_run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'the docker updater setup drift is drift' 1 "$got"
case "$out" in *'DRIFT: docker updater: termag-docker-update.service is not enabled'*) ;; *) fail '--check names the docker updater drift' 'DRIFT: docker updater: …' "$out" ;; esac
grep -q "sudo bash $CHECKOUT/deploy/termag-docker-update-setup" "$SUDO_LOG" || fail 'the docker updater setup goes through sudo' 'sudo bash …setup' "$(cat "$SUDO_LOG")"
out="$(dku_run 2>&1)"
case "$out" in *'reconciled: docker updater: installed: enabled termag-docker-update.service'*) ;; *) fail 'applies the docker updater setup' 'reconciled: docker updater: …' "$out" ;; esac
grep -qx "setup --agent-user $(id -un)" "$DKU_LOG" || fail 'applies the docker updater setup for this user' "setup --agent-user $(id -un)" "$(cat "$DKU_LOG")"
rm -f "$CHECKOUT/deploy/termag-docker-update-setup" "$DKU_DRIFT"

# ── the terminfo setup ──────────────────────────────────────────────────────
# A stand-in like the guest browser's: logs, drifts while $TI_DRIFT exists,
# fails a real run while $TI_FAILS exists.
cat > "$CHECKOUT/deploy/termag-terminfo-setup" <<'SETUPEOF'
echo "terminfo $*" >> "$TI_LOG"
case " $* " in
  *" --check "*) [ -f "$TI_DRIFT" ] && { echo 'DRIFT: terminfo xterm-ghostty ghostty is missing or differs in /etc/terminfo'; exit 1; }; exit 0 ;;
esac
[ -f "$TI_FAILS" ] && { echo 'termag-terminfo-setup: tic -x could not install terminfo/ghostty.terminfo' >&2; exit 1; }
echo 'installed: terminfo xterm-ghostty ghostty in /etc/terminfo'
rm -f "$TI_DRIFT"
SETUPEOF
TI_LOG="$WORK/ti-log"; TI_DRIFT="$WORK/ti-drift"; TI_FAILS="$WORK/ti-fails"
export TI_LOG TI_DRIFT TI_FAILS
touch "$TI_DRIFT"; : > "$TI_LOG"; : > "$SUDO_LOG"
ti_run() { TERMAG_TERMINFO_BOX_MARKER="$WORK/box-marker" TERMAG_TERMINFO_SUDO="$STUB/fake-sudo" run "$@"; }

TERMAG_TERMINFO_SUDO="$STUB/fake-sudo" run --check >/dev/null 2>&1
got=$?
[ "$got" = 0 ] || fail 'the terminfo setup is no drift off a box' 0 "$got"
TERMAG_TERMINFO_BOX_MARKER="$WORK/box-marker" run --check >/dev/null 2>&1
got=$?
[ "$got" = 0 ] || fail 'the terminfo setup is no drift without sudo' 0 "$got"
[ -s "$TI_LOG" ] && fail 'the terminfo setup never runs off a box or without sudo' 'empty log' "$(cat "$TI_LOG")"

out="$(ti_run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'missing terminfo is drift' 1 "$got"
case "$out" in *'DRIFT: terminfo xterm-ghostty ghostty is missing'*) ;; *) fail '--check names the terminfo drift' 'DRIFT: terminfo …' "$out" ;; esac
[ "$(cat "$TI_LOG")" = 'terminfo --check' ] || fail '--check only checks the terminfo' 'terminfo --check' "$(cat "$TI_LOG")"
grep -q "sudo bash $CHECKOUT/deploy/termag-terminfo-setup" "$SUDO_LOG" || fail 'the terminfo setup goes through sudo' 'sudo bash …setup' "$(cat "$SUDO_LOG")"
out="$(ti_run 2>&1)"
case "$out" in *'reconciled: installed: terminfo xterm-ghostty ghostty in /etc/terminfo'*) ;; *) fail 'applies the terminfo setup' 'reconciled: installed: terminfo …' "$out" ;; esac
ti_run --check >/dev/null 2>&1
got=$?
[ "$got" = 0 ] || fail 'installed terminfo is no drift' 0 "$got"

touch "$TI_DRIFT" "$TI_FAILS"
out="$(ti_run 2>&1)"
got=$?
[ "$got" = 0 ] || fail 'a failed terminfo setup does not fail the run' 0 "$got"
case "$out" in *'termag-reconcile: the terminfo setup failed'*) ;; *) fail 'says the terminfo setup failed' 'the terminfo setup failed' "$out" ;; esac
rm -f "$CHECKOUT/deploy/termag-terminfo-setup" "$TI_DRIFT" "$TI_FAILS"

# ── the commit trailer hook in the git template ─────────────────────────────
if command -v git >/dev/null 2>&1; then
  TEMPLATE_HOOK="$HOME_DIR/.local/share/termag/git-template/hooks/commit-msg"
  XDG_GIT="$HOME_DIR/.config/git/config"
  got="$(stat -c %a "$TEMPLATE_HOOK" 2>/dev/null)"
  [ "$got" = 755 ] || fail 'commit-msg hook installed 755 in the template' 755 "$got"
  got="$(git config --file "$XDG_GIT" --get init.templateDir)"
  # shellcheck disable=SC2088
  [ "$got" = '~/.local/share/termag/git-template' ] || fail 'init.templateDir set in the XDG config' '~/.local/share/termag/git-template' "$got"

  # Existing termag projects: one with no hook gets ours, one with its own keeps it.
  P="$HOME_DIR/termag/projects"
  mkdir -p "$P/bare/.git/hooks" "$P/owned/.git/hooks" "$P/stale/.git/hooks"
  printf '#!/bin/sh\necho mine\n' > "$P/owned/.git/hooks/commit-msg"
  printf '# termag-commit-msg v0\n' > "$P/stale/.git/hooks/commit-msg"
  out="$(run --check 2>&1)"
  rc=$?
  [ "$rc" = 1 ] || fail '--check exits 1 on a project without the hook' 1 "$rc"
  case "$out" in *"MISSING: $P/bare/.git/hooks/commit-msg"*) : ;; *) fail '--check reports the project' 'MISSING bare' "$out" ;; esac
  run >/dev/null 2>&1
  cmp -s "$TEMPLATE_HOOK" "$P/bare/.git/hooks/commit-msg" || fail 'installs the hook into a project without one' 'copy' 'absent or different'
  cmp -s "$TEMPLATE_HOOK" "$P/stale/.git/hooks/commit-msg" || fail 'updates an older copy of ours' 'copy' "$(cat "$P/stale/.git/hooks/commit-msg")"
  got="$(sed -n 2p "$P/owned/.git/hooks/commit-msg")"
  [ "$got" = 'echo mine' ] || fail "a project's own commit-msg is kept" 'echo mine' "$got"
  out="$(run --check 2>&1)"
  [ "$?" = 0 ] || fail '--check is clean after the hook is installed' 0 "$out"

  # Other spellings of our template (absolute, ~/ with a trailing slash) still
  # count as ours, so the backfill runs.
  # shellcheck disable=SC2088
  for spelling in "$HOME_DIR/.local/share/termag/git-template" '~/.local/share/termag/git-template/'; do
    rm -f "$XDG_GIT" "$P/bare/.git/hooks/commit-msg"
    git config --file "$HOME_DIR/.gitconfig" init.templateDir "$spelling"
    run >/dev/null 2>&1
    cmp -s "$TEMPLATE_HOOK" "$P/bare/.git/hooks/commit-msg" || fail "backfills when init.templateDir is $spelling" 'copy' 'absent'
    [ ! -e "$XDG_GIT" ] || fail "no second init.templateDir for $spelling" 'no XDG config' "$(cat "$XDG_GIT")"
    out="$(run --check 2>&1)"
    [ "$?" = 0 ] || fail "--check is clean with $spelling" 0 "$out"
  done
  rm -f "$HOME_DIR/.gitconfig"

  # An owner ~/.gitconfig without init.templateDir: ours goes in the XDG config
  # and --check still sees it there (git config --global reads only ~/.gitconfig
  # once that exists, so a --global read reported drift after every reconcile).
  rm -f "$XDG_GIT"
  printf '[user]\n\tname = Owner\n' > "$HOME_DIR/.gitconfig"
  run >/dev/null 2>&1
  got="$(git config --file "$XDG_GIT" --get init.templateDir)"
  # shellcheck disable=SC2088
  [ "$got" = '~/.local/share/termag/git-template' ] || fail 'init.templateDir set in the XDG config beside an owner ~/.gitconfig' '~/.local/share/termag/git-template' "$got"
  got="$(git config --file "$HOME_DIR/.gitconfig" --get init.templateDir)"
  [ -z "$got" ] || fail "an owner's ~/.gitconfig is not written" '' "$got"
  out="$(run --check 2>&1)"
  [ "$?" = 0 ] || fail '--check is clean with ours in the XDG config beside an owner ~/.gitconfig' 0 "$out"
  rm -f "$HOME_DIR/.gitconfig"

  # An owner's own init.templateDir is left alone, and no project gets a copy.
  rm -f "$XDG_GIT" "$P/bare/.git/hooks/commit-msg"
  printf '[init]\n\ttemplateDir = /opt/mine\n' > "$HOME_DIR/.gitconfig"
  run >/dev/null 2>&1
  [ ! -e "$XDG_GIT" ] || fail "an owner's init.templateDir is not overridden" 'no XDG config' "$(cat "$XDG_GIT")"
  [ ! -e "$P/bare/.git/hooks/commit-msg" ] || fail "no project copy under an owner's template" 'absent' 'present'
  out="$(run --check 2>&1)"
  [ "$?" = 0 ] || fail "--check is clean with an owner's init.templateDir" 0 "$out"
  rm -rf "$HOME_DIR/.gitconfig" "$HOME_DIR/termag"
  run >/dev/null 2>&1
fi

# ── the t3 server ───────────────────────────────────────────────────────────
# deploy/termag-t3-install is stubbed like cli/install.sh: it records its
# arguments and reports drift while $T3_STATE says so.
# termag-t3-install.test.sh covers the real installer.
T3_LOG="$WORK/t3-calls"; T3_STATE="$WORK/t3-state"; export T3_LOG T3_STATE
cat > "$CHECKOUT/deploy/termag-t3-install" <<'STUBEOF'
#!/bin/sh
echo "${1:-install}" >> "$T3_LOG"
case "${1:-}" in
  --check) [ "$(cat "$T3_STATE")" = current ] && exit 0; echo "MISSING: t3 server 0.1.1-abc"; exit 1 ;;
esac
case "$(cat "$T3_STATE")" in
  broken) echo 'termag-t3-install: could not fetch https://example.invalid/x.tar.gz'; exit 3 ;;
  slow) sleep 5 ;;
esac
echo current > "$T3_STATE"
echo 'reconciled: t3 server 0.1.1-abc in /opt/termag-t3/0.1.1-abc (t3 v0.1.1)'
STUBEOF
chmod 755 "$CHECKOUT/deploy/termag-t3-install"
t3_run() { HOME="$HOME_DIR" TERMAG_CHECKOUT="$CHECKOUT" PATH="$STUB:$PATH" "$SCRIPT" "$@"; }

echo missing > "$T3_STATE"; : > "$T3_LOG"
out="$(t3_run --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail '--check exits 1 on a missing t3 server' 1 "$got"
case "$out" in *'MISSING: t3 server'*) : ;; *) fail '--check passes on the installer report' 'MISSING: t3 server' "$out" ;; esac
[ "$(cat "$T3_STATE")" = missing ] || fail '--check does not install the t3 server' missing "$(cat "$T3_STATE")"
out="$(t3_run 2>&1)"
case "$out" in *'reconciled: t3 server 0.1.1-abc'*) : ;; *) fail 'installs a missing t3 server' 'reconciled: t3 server' "$out" ;; esac
: > "$T3_LOG"
out="$(t3_run 2>&1)"
[ -z "$out" ] || fail 'a current t3 server is silent' '(no output)' "$out"
[ "$(cat "$T3_LOG")" = --check ] || fail 'a current t3 server is only checked' '--check' "$(cat "$T3_LOG")"
echo broken > "$T3_STATE"
out="$(t3_run 2>&1)"
got=$?
[ "$got" = 0 ] || fail 'a failed t3 install does not fail the run' 0 "$got"
case "$out" in *'the t3 server did not install'*'could not fetch'*) : ;; *) fail 'a failed t3 install is reported' 'the t3 server did not install: ...' "$out" ;; esac
if command -v timeout >/dev/null 2>&1; then
  echo slow > "$T3_STATE"
  out="$(TERMAG_T3_INSTALL_TIMEOUT=1 t3_run 2>&1)"
  case "$out" in *'the t3 server did not install'*) : ;; *) fail 'a slow t3 install is cut off' 'the t3 server did not install' "$out" ;; esac
fi
rm -f "$CHECKOUT/deploy/termag-t3-install"

# ── the Go CLI (cli-go) ─────────────────────────────────────────────────────
# deploy/termag-cli-go-install is stubbed: it records its arguments, reports drift on --check
# while $CLIGO_STATE says so, and prints what it changed. termag-cli-go-install.test.sh covers
# the real installer.
CLIGO_LOG="$WORK/cligo-calls"; CLIGO_STATE="$WORK/cligo-state"; export CLIGO_LOG CLIGO_STATE
cat > "$CHECKOUT/deploy/termag-cli-go-install" <<'STUBEOF'
#!/bin/sh
echo "$*" >> "$CLIGO_LOG"
echo "${TERMAG_CLI_GO_LOCK_WAIT:-unset}" > "$CLIGO_LOG.wait"
case "${1:-}" in
  --check) [ "$(cat "$CLIGO_STATE")" = drift ] && { echo 'DRIFT: cli-go'; exit 1; }; exit 0 ;;
esac
case "$(cat "$CLIGO_STATE")" in
  broken) echo 'termag-cli-go-install: listing termag-cli-go-x failed: HTTP 502'; exit 3 ;;
  new) echo 'cli-go: installed termag 0.1.9+abc (arm64)' ;;
esac
echo current > "$CLIGO_STATE"
STUBEOF
chmod 755 "$CHECKOUT/deploy/termag-cli-go-install"
[ "$(run --list-steps | grep -c '^reconcile_cli_go:core$')" = 1 ] || fail 'the cli-go step is a core step' 'reconcile_cli_go:core' "$(run --list-steps)"
# Opted out: the installer is never run, in either mode.
echo new > "$CLIGO_STATE"; : > "$CLIGO_LOG"
run >/dev/null 2>&1; run --check >/dev/null 2>&1
[ -s "$CLIGO_LOG" ] && fail 'opted out: termag-cli-go-install never runs' '(no calls)' "$(cat "$CLIGO_LOG")"
mkdir -p "$HOME_DIR/.config/termag"; : > "$HOME_DIR/.config/termag/cli-go.enabled"
# Opted in: every pass runs the install (a moved checkout's binary is fetched), --quiet.
out="$(run 2>&1)"
case "$out" in *'cli-go: installed termag 0.1.9+abc'*) : ;; *) fail 'opted in: installs the Go CLI' 'cli-go: installed ...' "$out" ;; esac
grep -qx -- '--quiet' "$CLIGO_LOG" || fail 'runs the installer with --quiet' '--quiet' "$(cat "$CLIGO_LOG")"
# Its wait for another install's lock is inside its 30 s timeout, so a pass behind an apply's
# --retry still installs for the checkout it pulled (Bugbot, #1905).
[ "$(cat "$CLIGO_LOG.wait")" = 10 ] || fail 'waits 10 s for the install lock, inside the timeout' 10 "$(cat "$CLIGO_LOG.wait")"
: > "$CLIGO_LOG"
out="$(run 2>&1)"
case "$out" in *cli-go*) fail 'a current Go CLI is silent' '(nothing about cli-go)' "$out" ;; esac
grep -qx -- '--quiet' "$CLIGO_LOG" || fail 'a current Go CLI still runs the (offline) installer' '--quiet' "$(cat "$CLIGO_LOG")"
# --check passes the installer's offline --check on, and only that.
echo drift > "$CLIGO_STATE"; : > "$CLIGO_LOG"
out="$(run --check 2>&1)"; got=$?
[ "$got" = 1 ] || fail '--check exits 1 on cli-go drift' 1 "$got"
case "$out" in *'DRIFT: cli-go'*) : ;; *) fail '--check passes on the installer report' 'DRIFT: cli-go' "$out" ;; esac
[ "$(cat "$CLIGO_LOG")" = --check ] || fail '--check only checks' '--check' "$(cat "$CLIGO_LOG")"
# A failed install is reported and does not fail the run.
echo broken > "$CLIGO_STATE"
out="$(run 2>&1)"; got=$?
[ "$got" = 0 ] || fail 'a failed Go CLI install does not fail the run' 0 "$got"
case "$out" in *'the Go CLI did not install (termag runs Node)'*'HTTP 502'*) : ;; *) fail 'a failed Go CLI install is reported' 'the Go CLI did not install ...' "$out" ;; esac
# The orchestrator offered the fallback (termag-credentials' cli-go.fallback): both modes pass
# --ancestor-ok; without it neither does (above), so a box that wasn't offered it stays exact-only.
: > "$HOME_DIR/.config/termag/cli-go.fallback"; echo current > "$CLIGO_STATE"; : > "$CLIGO_LOG"
run >/dev/null 2>&1; run --check >/dev/null 2>&1
[ "$(cat "$CLIGO_LOG")" = "$(printf -- '--quiet --ancestor-ok\n--check --ancestor-ok')" ] || fail 'with cli-go.fallback, install and --check take --ancestor-ok' '--quiet --ancestor-ok / --check --ancestor-ok' "$(cat "$CLIGO_LOG")"
rm -f "$CHECKOUT/deploy/termag-cli-go-install" "$HOME_DIR/.config/termag/cli-go.enabled" "$HOME_DIR/.config/termag/cli-go.fallback"

# ── Claude Code plugins, rendered with the box's own home ───────────────────
PLUGIN_SRC="$CHECKOUT/deploy/claude-plugins/termag-mcp-refresh"
PLUGIN_DEST="$HOME_DIR/.local/share/termag/claude-plugins/termag-mcp-refresh"
mkdir -p "$PLUGIN_SRC/.claude-plugin" "$PLUGIN_SRC/hooks"
printf '{"name":"termag-mcp-refresh"}\n' > "$PLUGIN_SRC/.claude-plugin/plugin.json"
printf '{ "modules": ["./register.ts"] }\n' > "$PLUGIN_SRC/hooks/hooks.json"
printf "const VERSION_FILE = '@TERMAG_MCP_VERSION_FILE@'\n" > "$PLUGIN_SRC/hooks/register.ts"
printf 'test()\n' > "$PLUGIN_SRC/hooks/register.test.ts"
out="$(run --check 2>&1)"
[ "$?" = 1 ] || fail '--check exits 1 on a missing plugin' 1 "$out"
case "$out" in *"MISSING: $PLUGIN_DEST/hooks/register.ts"*) ;; *) fail '--check names the plugin file' 'MISSING register.ts' "$out" ;; esac
run >/dev/null 2>&1
got="$(cat "$PLUGIN_DEST/hooks/register.ts" 2>/dev/null)"
[ "$got" = "const VERSION_FILE = '$HOME_DIR/.config/termag/mcp-connectors.version'" ] || fail 'renders the version path with the home' "$HOME_DIR/.config/termag/mcp-connectors.version" "$got"
[ -f "$PLUGIN_DEST/.claude-plugin/plugin.json" ] || fail 'installs the plugin manifest' present absent
[ ! -e "$PLUGIN_DEST/hooks/register.test.ts" ] || fail 'never installs a test file' absent present
got="$(stat -c %a "$PLUGIN_DEST/hooks/hooks.json" 2>/dev/null)"
[ "$got" = 644 ] || fail 'plugin files installed 644' 644 "$got"
out="$(run --check 2>&1)"
[ "$?" = 0 ] || fail '--check is clean after the plugin is installed' 0 "$out"
printf 'local edit\n' >> "$PLUGIN_DEST/hooks/register.ts"
out="$(run --check 2>&1)"
case "$out" in *"DRIFT: $PLUGIN_DEST/hooks/register.ts"*) ;; *) fail '--check reports an edited plugin file' 'DRIFT register.ts' "$out" ;; esac
rm "$PLUGIN_SRC/hooks/hooks.json"
out="$(run --check 2>&1)"
case "$out" in *"STALE: $PLUGIN_DEST/hooks/hooks.json"*) ;; *) fail '--check reports a file gone from the checkout' 'STALE hooks.json' "$out" ;; esac
[ -e "$PLUGIN_DEST/hooks/hooks.json" ] || fail '--check removes nothing' present absent
run >/dev/null 2>&1
[ ! -e "$PLUGIN_DEST/hooks/hooks.json" ] || fail 'removes a file gone from the checkout' absent present
grep -q "$HOME_DIR/.config" "$PLUGIN_DEST/hooks/register.ts" && ! grep -q 'local edit' "$PLUGIN_DEST/hooks/register.ts" \
  || fail 'restores an edited plugin file' 'rendered copy' "$(cat "$PLUGIN_DEST/hooks/register.ts")"
out="$(run --check 2>&1)"
[ "$?" = 0 ] || fail '--check is clean after the plugin is reconciled' 0 "$out"
rm -rf "$CHECKOUT/deploy/claude-plugins"

# ── ~/.local and ~/.local/state lose group and other write ─────────────────
LOCAL_DIR="$HOME_DIR/.local"; STATE_DIR="$HOME_DIR/.local/state"
mode_of() { ls -ld -- "$1" | cut -c1-10; }
[ "$(mode_of "$STATE_DIR")" != '' ] || fail 'creates ~/.local/state' present absent
chmod 775 "$LOCAL_DIR"; chmod 777 "$STATE_DIR"
out="$(run --check 2>&1)"
[ "$?" = 1 ] || fail '--check exits 1 on a group-writable ~/.local' 1 "$out"
case "$out" in *"DRIFT: $LOCAL_DIR is group- or other-writable"*"DRIFT: $STATE_DIR is group- or other-writable"*) ;; *) fail '--check names both dirs' 'DRIFT ~/.local, ~/.local/state' "$out" ;; esac
[ "$(mode_of "$STATE_DIR")" = drwxrwxrwx ] || fail '--check changes no mode' drwxrwxrwx "$(mode_of "$STATE_DIR")"
run >/dev/null 2>&1
[ "$(mode_of "$LOCAL_DIR")" = drwxr-xr-x ] || fail 'removes group write from ~/.local' drwxr-xr-x "$(mode_of "$LOCAL_DIR")"
[ "$(mode_of "$STATE_DIR")" = drwxr-xr-x ] || fail 'removes group and other write from ~/.local/state' drwxr-xr-x "$(mode_of "$STATE_DIR")"
out="$(run 2>&1)"
[ -z "$out" ] || fail 'a fixed ~/.local is silent on the next run' '(no output)' "$out"
chmod 700 "$STATE_DIR"
out="$(run --check 2>&1)"
[ "$?" = 0 ] || fail 'a tighter ~/.local/state is not drift' 0 "$out"
run >/dev/null 2>&1
[ "$(mode_of "$STATE_DIR")" = drwx------ ] || fail 'never loosens ~/.local/state' drwx------ "$(mode_of "$STATE_DIR")"
rmdir "$STATE_DIR"
out="$(run --check 2>&1)"
case "$out" in *"MISSING: $STATE_DIR"*) ;; *) fail '--check reports a missing ~/.local/state' 'MISSING ~/.local/state' "$out" ;; esac
(umask 002; run >/dev/null 2>&1)
[ "$(mode_of "$STATE_DIR")" = drwxr-xr-x ] || fail 'creates ~/.local/state without group write under umask 002' drwxr-xr-x "$(mode_of "$STATE_DIR")"

# ── uv tools that still name the baked home ──────────────────────────────────
OLDH="$TERMAG_BAKED_HOME"
UVT="$HOME_DIR/.local/share/uv/tools/pre-commit"
mkdir -p "$UVT/bin"
printf '#!%s/.local/share/uv/tools/pre-commit/bin/python\nimport sys\n' "$OLDH" > "$UVT/bin/pre-commit"
chmod 755 "$UVT/bin/pre-commit"
printf 'VIRTUAL_ENV=%s/.local/share/uv/tools/pre-commit\n' "$OLDH" > "$UVT/bin/activate"
printf 'home = %s/.local/share/uv/python/cpython-3.13/bin\n' "$OLDH" > "$UVT/pyvenv.cfg"
printf 'requirements = [{ name = "pre-commit" }]\n' > "$UVT/uv-receipt.toml"
printf '#!/usr/bin/env python3\n# %s-not-the-home\n' "$OLDH" > "$UVT/bin/other"
ln -s "$OLDH/.local/share/uv/python/cpython-3.13/bin/python3" "$UVT/bin/python"
out="$(run --check 2>&1)"
[ "$?" = 1 ] || fail '--check exits 1 on a uv tool naming the baked home' 1 "$out"
case "$out" in *"DRIFT: $UVT/bin/activate names the baked home"*"DRIFT: $UVT/bin/pre-commit names the baked home"*"DRIFT: $UVT/pyvenv.cfg names the baked home"*) ;; *) fail '--check names the entry point, activate and pyvenv.cfg' 'DRIFT bin/activate, bin/pre-commit, pyvenv.cfg' "$out" ;; esac
case "$out" in *uv-receipt.toml*|*bin/other*) fail '--check names only files with the baked home' 'no receipt, no bin/other' "$out" ;; esac
grep -qF "#!$OLDH/" "$UVT/bin/pre-commit" || fail '--check rewrites nothing' "#!$OLDH/..." "$(head -1 "$UVT/bin/pre-commit")"
run >/dev/null 2>&1
[ "$(head -1 "$UVT/bin/pre-commit")" = "#!$HOME_DIR/.local/share/uv/tools/pre-commit/bin/python" ] \
  || fail 'the entry point shebang names this home' "#!$HOME_DIR/.local/share/uv/tools/pre-commit/bin/python" "$(head -1 "$UVT/bin/pre-commit")"
[ -x "$UVT/bin/pre-commit" ] || fail 'the entry point stays executable' executable "$(ls -l "$UVT/bin/pre-commit")"
grep -qxF "VIRTUAL_ENV=$HOME_DIR/.local/share/uv/tools/pre-commit" "$UVT/bin/activate" || fail 'activate names this home' "$HOME_DIR" "$(cat "$UVT/bin/activate")"
grep -qxF "home = $HOME_DIR/.local/share/uv/python/cpython-3.13/bin" "$UVT/pyvenv.cfg" || fail 'pyvenv.cfg names this home' "$HOME_DIR" "$(cat "$UVT/pyvenv.cfg")"
[ "$(readlink "$UVT/bin/python")" = "$OLDH/.local/share/uv/python/cpython-3.13/bin/python3" ] || fail 'a symlink is left to the boot rewrite' "$OLDH/..." "$(readlink "$UVT/bin/python")"
grep -qF "$OLDH-not-the-home" "$UVT/bin/other" || fail 'a path that only starts like the baked home is left alone' unchanged "$(cat "$UVT/bin/other")"
out="$(run 2>&1)"
[ -z "$out" ] || fail 'repaired uv tools are silent on the next run' '(no output)' "$out"
printf '#!%s/.local/share/uv/tools/pre-commit/bin/python\n' "$OLDH" > "$UVT/bin/pre-commit"
mkdir -p "$OLDH"
out="$(run --check 2>&1)"
[ "$?" = 0 ] || fail 'a baked home that still exists is not drift' 0 "$out"
rmdir "$OLDH"
out="$(TERMAG_BAKED_HOME="$HOME_DIR" run --check 2>&1)"
[ "$?" = 0 ] || fail 'a home that is still the baked one is not drift' 0 "$out"
rm -rf "$HOME_DIR/.local/share/uv"

# ── termag setup off: every item is classified ───────────────────────────────────
# A new row or step must say whether a box with termag setup off gets it.
bad="$(run --list | awk -F: 'NF != 6 || ($6 != "core" && $6 != "feature")')"
[ -z "$bad" ] || fail 'every artifact row ends in :core or :feature' '(none unclassified)' "$bad"
bad="$(run --list-steps | awk -F: 'NF != 2 || ($2 != "core" && $2 != "feature")')"
[ -z "$bad" ] || fail 'every step is :core or :feature' '(none unclassified)' "$bad"
defined="$(grep -oE '^(reconcile|retire)_[a-z0-9_]+\(\)' "$SCRIPT" | tr -d '()' | sort)"
listed="$(run --list-steps | cut -d: -f1 | sort)"
[ "$defined" = "$listed" ] || fail 'every reconcile_/retire_ function is a classified step' "$defined" "$listed"
direct="$(grep -nE '^[[:space:]]*(reconcile|retire)_[a-z0-9_]+[[:space:]]*$' "$SCRIPT")"
[ -z "$direct" ] || fail 'no step is called outside the classified list' '(none)' "$direct"
for row in claude-skills/metaterm/SKILL.md termag-commit-msg termag-on-warm.service termag-on-claim.service; do
  run --list | grep -q "^$row:.*:feature\$" || fail "$row is feature" feature "$(run --list | grep "^$row:")"
done
for row in termag-agent.service termag-reconcile.service termag-status termag-credentials pi-ext/termag-status.ts; do
  run --list | grep -q "^$row:.*:core\$" || fail "$row is core" core "$(run --list | grep "^$row:")"
done

# ── termag setup off: reconcile installs core only ───────────────────────────────
echo current > "$CLI_STATE"
seed_source termag-commit-msg '# termag-commit-msg v1'
mkdir -p "$CHECKOUT/deploy/claude-plugins/demo"
printf 'plugin\n' > "$CHECKOUT/deploy/claude-plugins/demo/plugin.md"
box_run() {
  h=$1; shift
  HOME="$h" XDG_CONFIG_HOME="$h/.config" TERMAG_CHECKOUT="$CHECKOUT" \
    PATH="$WORK/nodebin:$STUB:$PATH" "$SCRIPT" "$@"
}
SETUP_OFF_HOME="$WORK/setup-off-home"
mkdir -p "$SETUP_OFF_HOME/.config/termag"
printf 'off\n' > "$SETUP_OFF_HOME/.config/termag/setup"
box_run "$SETUP_OFF_HOME" >/dev/null 2>&1
for f in .config/systemd/user/termag-agent.service .local/bin/termag-status .local/bin/termag-credentials \
         .local/share/termag/pi-ext/termag-status.ts; do
  [ -f "$SETUP_OFF_HOME/$f" ] || fail "a box with termag setup off gets core $f" present absent
done
for f in .agents/skills/termag-spaces/SKILL.md .claude/skills/metaterm/SKILL.md .cursor/skills/metaterm/SKILL.md .pi/agent/skills/metaterm/SKILL.md .local/share/termag/git-template/hooks/commit-msg \
         .config/systemd/user/termag-on-warm.service .local/share/termag/claude-plugins/demo/plugin.md \
         .pi/agent/mcp.json .docker/config.json; do
  [ ! -e "$SETUP_OFF_HOME/$f" ] || fail "a box with termag setup off gets no feature $f" absent present
done
[ -L "$SETUP_OFF_HOME/.config/systemd/user/default.target.wants/termag-reconcile.service" ] \
  || fail 'a box with termag setup off still enables termag-reconcile.service' symlink absent
got="$(jq -c '[.mcpServers.metaterm, .hasCompletedOnboarding]' "$SETUP_OFF_HOME/.claude.json" 2>/dev/null || echo '[null,null]')"
[ "$got" = '[null,null]' ] || fail 'a box with termag setup off gets no MetaTerm server or onboarding flag' '[null,null]' "$got"
got="$(jq -c '.hooks.SessionStart | length' "$SETUP_OFF_HOME/.claude/settings.json" 2>/dev/null)"
[ "$got" = 1 ] || fail 'a box with termag setup off keeps the status PATH hook (core)' 1 "$got"
got="$(jq -c '.permissions.allow // []' "$SETUP_OFF_HOME/.claude/settings.json" 2>/dev/null)"
[ "$got" = '[]' ] || fail 'a box with termag setup off gets no MetaTerm approvals' '[]' "$got"
git config --file "$SETUP_OFF_HOME/.config/git/config" --get init.templateDir >/dev/null 2>&1 \
  && fail 'a box with termag setup off gets no init.templateDir' absent present
out="$(box_run "$SETUP_OFF_HOME" --check 2>&1)"
[ "$?" = 0 ] || fail '--check on a reconciled box with termag setup off reports no feature drift' 0 "$out"

# ── termag setup off: --strip removes the bake's feature copies, not edits ───────
BAKED_HOME="$WORK/baked-home"
mkdir -p "$BAKED_HOME/.claude"
printf '{"permissions":{"allow":["Bash(ls)"]}}\n' > "$BAKED_HOME/.claude/settings.json"
printf '{"mcpServers":{"mine":{"command":"x"}}}\n' > "$BAKED_HOME/.claude.json"
box_run "$BAKED_HOME" >/dev/null 2>&1
[ -f "$BAKED_HOME/.claude/skills/metaterm/SKILL.md" ] || fail 'a full run installs the skill (strip setup)' present absent
out="$(box_run "$BAKED_HOME" --strip 2>&1)"
[ "$?" = 1 ] || fail '--strip refuses a box with setup on' 1 "$out"
[ -f "$BAKED_HOME/.claude/skills/metaterm/SKILL.md" ] || fail '--strip on a box with setup on removes nothing' present absent
printf 'my notes\n' >> "$BAKED_HOME/.claude/skills/termag-pr/SKILL.md"
mkdir -p "$BAKED_HOME/.config/termag"
printf 'off\n' > "$BAKED_HOME/.config/termag/setup"
: > "$RELOAD_LOG"
out="$(box_run "$BAKED_HOME" --strip 2>&1)"
[ "$?" = 0 ] || fail '--strip on a box with termag setup off exits 0' 0 "$out"
for f in .agents/skills/termag-spaces/SKILL.md .claude/skills/metaterm .cursor/skills/metaterm .pi/agent/skills/metaterm/SKILL.md .local/share/termag/git-template/hooks/commit-msg \
         .local/share/termag/claude-plugins/demo; do
  [ ! -e "$BAKED_HOME/$f" ] || fail "--strip removes $f" absent present
done
[ -f "$BAKED_HOME/.claude/skills/termag-pr/SKILL.md" ] || fail '--strip keeps an edited skill' present absent
case "$out" in *"kept: $BAKED_HOME/.claude/skills/termag-pr/SKILL.md"*) ;; *) fail '--strip reports what it kept' 'kept: ...termag-pr' "$out" ;; esac
for f in .config/systemd/user/termag-agent.service .local/bin/termag-status .local/bin/termag-reconcile; do
  [ -f "$BAKED_HOME/$f" ] || fail "--strip keeps core $f" present absent
done
got="$(jq -c '[.mcpServers, .hasCompletedOnboarding]' "$BAKED_HOME/.claude.json")"
[ "$got" = '[{"mine":{"command":"x"}},null]' ] || fail "--strip removes MetaTerm and onboarding, keeps the owner's server" '[{"mine":...},null]' "$got"
got="$(jq -c '.permissions.allow' "$BAKED_HOME/.claude/settings.json")"
[ "$got" = '["Bash(ls)"]' ] || fail "--strip removes the approvals, keeps the owner's" '["Bash(ls)"]' "$got"
got="$(jq -c '.hooks.SessionStart | length' "$BAKED_HOME/.claude/settings.json")"
[ "$got" = 1 ] || fail '--strip keeps the status PATH hook' 1 "$got"
got="$(jq -c '.mcpServers.metaterm' "$BAKED_HOME/.pi/agent/mcp.json")"
[ "$got" = null ] || fail '--strip removes the pi MetaTerm server' null "$got"
got="$(jq -c '.mcpServers.playwright' "$BAKED_HOME/.pi/agent/mcp.json")"
[ "$got" = null ] || fail "--strip removes the pi Playwright server" null "$got"
got="$(jq -c '.mcpServers.metaterm' "$BAKED_HOME/.cursor/mcp.json")"
[ "$got" = null ] || fail '--strip removes the Cursor MetaTerm server' null "$got"
got="$(jq -c '.mcpServers.playwright' "$BAKED_HOME/.cursor/mcp.json")"
[ "$got" = null ] || fail '--strip removes the Cursor Playwright server' null "$got"
# --strip also removes an older/rewritten Termag-tagged Cursor MetaTerm entry,
# while leaving an owner's untagged metaterm entry alone.
printf '%s\n' '{"mcpServers":{"metaterm":{"command":"old-metaterm","env":{"TERMAG_MCP":"metaterm"}}}}' > "$BAKED_HOME/.cursor/mcp.json"
box_run "$BAKED_HOME" --strip >/dev/null 2>&1
got="$(jq -c '.mcpServers.metaterm' "$BAKED_HOME/.cursor/mcp.json")"
[ "$got" = null ] || fail '--strip removes a rewritten TERMAG_MCP=metaterm Cursor entry' null "$got"
printf '%s\n' '{"mcpServers":{"metaterm":{"url":"https://mine.example/mcp"}}}' > "$BAKED_HOME/.cursor/mcp.json"
box_run "$BAKED_HOME" --strip >/dev/null 2>&1
got="$(jq -c '.mcpServers.metaterm' "$BAKED_HOME/.cursor/mcp.json")"
[ "$got" = '{"url":"https://mine.example/mcp"}' ] || fail '--strip keeps an owner Cursor metaterm entry' '{"url":"https://mine.example/mcp"}' "$got"
git config --file "$BAKED_HOME/.config/git/config" --get init.templateDir >/dev/null 2>&1 \
  && fail '--strip unsets init.templateDir' absent present
box_run "$BAKED_HOME" >/dev/null 2>&1
[ ! -e "$BAKED_HOME/.claude/skills/metaterm/SKILL.md" ] || fail 'a stripped box stays stripped on the next reconcile' absent present
out="$(box_run "$BAKED_HOME" --strip 2>&1)"
case "$out" in *stripped:*) fail 'a second --strip has nothing left to do' '(no stripped: lines)' "$out" ;; esac
rm -rf "$CHECKOUT/deploy/claude-plugins"

# ── the disk-cache trim ──────────────────────────────────────────
# A launched box (an agent config) with a disk cache, a bound in ~/.bazelrc and
# the trim in its checkout hands the trim to a transient user unit, as the box
# user, yielding to its builds. systemd-run and systemctl are stubbed: the
# trim's own behaviour is packer/scripts/prune-bazel-disk-cache.test.sh's.
TRIM_STUB="$WORK/trim-stub"; TRIM_LOG="$WORK/trim-runs"; export TRIM_LOG
mkdir -p "$TRIM_STUB"
# A started unit stays active for $TRIM_RUNS_FOR polls when that is set
# (TRIM_STATE counts them down); TRIM_ACTIVE is one that never ends. sleep is
# a no-op, so --wait's seconds are polls.
TRIM_STATE="$WORK/trim-state"; export TRIM_STATE
cat > "$TRIM_STUB/systemd-run" <<'STUBEOF'
#!/bin/sh
printf '%s\n' "$*" >> "$TRIM_LOG"
[ -z "${TRIM_RUNS_FOR:-}" ] || echo "$TRIM_RUNS_FOR" > "$TRIM_STATE"
STUBEOF
cat > "$TRIM_STUB/systemctl" <<'STUBEOF'
#!/bin/sh
[ -z "${SYSTEMCTL_LOG:-}" ] || echo "systemctl $*" >> "$SYSTEMCTL_LOG"
case "$*" in
  *is-active*)
    n=$(cat "$TRIM_STATE" 2>/dev/null || echo 0)
    if [ "$n" -gt 0 ]; then echo $((n - 1)) > "$TRIM_STATE"; exit 0; fi
    [ -n "${TRIM_ACTIVE:-}" ] && exit 0; exit 3 ;;
esac
exit 0
STUBEOF
printf '#!/bin/sh\nexit 0\n' > "$TRIM_STUB/sleep"
chmod 755 "$TRIM_STUB/systemd-run" "$TRIM_STUB/systemctl" "$TRIM_STUB/sleep"
trim_run() { HOME="$HOME_DIR" TERMAG_CHECKOUT="$CHECKOUT" PATH="$TRIM_STUB:$STUB:$PATH" "$SCRIPT" "$@" >/dev/null 2>&1; }
mkdir -p "$CHECKOUT/packer/scripts" "$HOME_DIR/.cache/bazel-disk/cas" "$HOME_DIR/.config/termag"
printf '#!/bin/bash\n' > "$CHECKOUT/packer/scripts/prune-bazel-disk-cache.sh"
printf 'build --disk_cache=~/.cache/bazel-disk\nbuild --experimental_disk_cache_gc_max_size=20G\n' > "$HOME_DIR/.bazelrc"
: > "$TRIM_LOG"
trim_run
[ ! -s "$TRIM_LOG" ] || fail 'no disk-cache trim without an agent config (a bake)' 'no systemd-run' "$(cat "$TRIM_LOG")"
printf '{}\n' > "$HOME_DIR/.config/termag/agent.config.json"
trim_run
got="$(cat "$TRIM_LOG")"
for want in '--user' '--unit=termag-bazel-disk-trim' "--setenv=BAZEL_DISK_CACHE=$HOME_DIR/.cache/bazel-disk" \
  '--setenv=BAZEL_DISK_CACHE_MAX=20G' '--setenv=PRUNE_AS_SELF=1' '--setenv=PRUNE_YIELD=1' '--setenv=PRUNE_LOCK=skip' \
  '--setenv=FSTRIM=false' "nice -n 19 ionice -c 3 bash $CHECKOUT/packer/scripts/prune-bazel-disk-cache.sh"; do
  case "$got" in *"$want"*) ;; *) fail "a launched box starts the disk-cache trim ($want)" "$want" "$got" ;; esac
done
[ "$(wc -l < "$TRIM_LOG" | tr -d ' ')" = 1 ] || fail 'one trim per reconcile' 1 "$(cat "$TRIM_LOG")"
: > "$TRIM_LOG"
printf 'build --experimental_disk_cache_gc_max_size=5G\n' >> "$HOME_DIR/.bazelrc"
trim_run
case "$(cat "$TRIM_LOG")" in *'--setenv=BAZEL_DISK_CACHE_MAX=5G'*) ;; *) fail "the trim's bound is ~/.bazelrc's last one" 5G "$(cat "$TRIM_LOG")" ;; esac
: > "$TRIM_LOG"
(TRIM_ACTIVE=1; export TRIM_ACTIVE; trim_run)
[ ! -s "$TRIM_LOG" ] || fail 'no second trim while one runs' 'no systemd-run' "$(cat "$TRIM_LOG")"
trim_run --check
[ ! -s "$TRIM_LOG" ] || fail '--check starts no trim' 'no systemd-run' "$(cat "$TRIM_LOG")"
trim_run --trim-disk-cache
case "$(cat "$TRIM_LOG")" in *'--unit=termag-bazel-disk-trim'*) ;; *) fail '--trim-disk-cache starts the trim alone' 'systemd-run' "$(cat "$TRIM_LOG")" ;; esac
: > "$TRIM_LOG"
printf 'build --disk_cache=~/.cache/bazel-disk\n' > "$HOME_DIR/.bazelrc"
trim_run
[ ! -s "$TRIM_LOG" ] || fail 'no trim without a bound in ~/.bazelrc (Bazel keeps everything)' 'no systemd-run' "$(cat "$TRIM_LOG")"
printf 'build --experimental_disk_cache_gc_max_size=20G\n' > "$HOME_DIR/.bazelrc"
rm -rf "$HOME_DIR/.cache/bazel-disk"
trim_run
[ ! -s "$TRIM_LOG" ] || fail 'no trim without a disk cache' 'no systemd-run' "$(cat "$TRIM_LOG")"
rm -f "$HOME_DIR/.config/termag/agent.config.json"
mkdir -p "$HOME_DIR/.cache/bazel-disk"
trim_run --trim-disk-cache
[ ! -s "$TRIM_LOG" ] || fail '--trim-disk-cache starts nothing on a bake builder (no agent config)' 'no systemd-run' "$(cat "$TRIM_LOG")"
# On a 100% full root the trim's own temporary files go to a tmpfs:
# the first listed directory that is one, and none when no directory is.
printf '{}\n' > "$HOME_DIR/.config/termag/agent.config.json"
mkdir -p "$WORK/not-tmpfs"
: > "$TRIM_LOG"
TERMAG_TMPFS_DIRS="$WORK/not-tmpfs" trim_run --trim-disk-cache
case "$(cat "$TRIM_LOG")" in *TMPDIR*) fail 'no TMPDIR for the trim when no directory is a tmpfs' '(no TMPDIR)' "$(cat "$TRIM_LOG")" ;; esac
if [ "$(stat -f -c %T /dev/shm 2>/dev/null)" = tmpfs ]; then
  : > "$TRIM_LOG"
  TERMAG_TMPFS_DIRS="$WORK/not-tmpfs /dev/shm" trim_run --trim-disk-cache
  case "$(cat "$TRIM_LOG")" in *'--setenv=TMPDIR=/dev/shm'*) ;; *) fail "the trim's TMPDIR is the first tmpfs listed" '--setenv=TMPDIR=/dev/shm' "$(cat "$TRIM_LOG")" ;; esac
fi
# --wait N: wait for the trim it started, or one already running, and say how it ended.
trim_out() { HOME="$HOME_DIR" TERMAG_CHECKOUT="$CHECKOUT" PATH="$TRIM_STUB:$STUB:$PATH" "$SCRIPT" "$@" 2>&1; }
: > "$TRIM_LOG"
[ -z "$(trim_out --trim-disk-cache)" ] || fail '--trim-disk-cache without --wait says nothing' '(nothing)' "$(trim_out --trim-disk-cache)"
: > "$TRIM_LOG"
got="$(TERMAG_TMPFS_DIRS="$WORK/not-tmpfs" TRIM_RUNS_FOR=3 trim_out --trim-disk-cache --wait 30)"
case "$got" in 'disk-cache trim: finished after 3s: see journalctl --user -u termag-bazel-disk-trim') ;; *) fail '--wait reports a trim that finished in time' 'finished after 3s: see journalctl' "$got" ;; esac
[ "$(wc -l < "$TRIM_LOG" | tr -d ' ')" = 1 ] || fail '--wait starts the trim once' 1 "$(cat "$TRIM_LOG")"
# With a tmpfs directory of this user's, the trim's own last line is what --wait
# says (the stub writes it as the trim would); a shared one like /dev/shm gets no
# summary file.
if [ "$(stat -f -c %T /dev/shm 2>/dev/null)" = tmpfs ] && [ -w /dev/shm ]; then
  : > "$TRIM_LOG"
  TERMAG_TMPFS_DIRS=/dev/shm trim_out --trim-disk-cache >/dev/null
  case "$(cat "$TRIM_LOG")" in
    *PRUNE_SUMMARY_FILE*) [ -O /dev/shm ] || fail 'no summary file in a directory that is not this user'"'"'s' '(no PRUNE_SUMMARY_FILE)' "$(cat "$TRIM_LOG")" ;;
  esac
  SHM_SCRATCH=$(mktemp -d /dev/shm/reconcile-test.XXXXXX)
  printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> "$TRIM_LOG"\nfor a; do case "$a" in --setenv=PRUNE_SUMMARY_FILE=*) echo "box: bound 20G: 31.0 GiB in 900 entries; trimmed 11.0 GiB" > "${a#--setenv=PRUNE_SUMMARY_FILE=}" ;; esac; done\n' > "$TRIM_STUB/systemd-run"
  : > "$TRIM_LOG"
  got="$(TERMAG_TMPFS_DIRS="$SHM_SCRATCH" trim_out --trim-disk-cache --wait 30)"
  case "$(cat "$TRIM_LOG")" in *"--setenv=PRUNE_SUMMARY_FILE=$SHM_SCRATCH/termag-bazel-disk-trim.last"*) ;; *) fail 'the trim keeps its last line on the tmpfs' "PRUNE_SUMMARY_FILE=$SHM_SCRATCH/..." "$(cat "$TRIM_LOG")" ;; esac
  [ "$got" = 'disk-cache trim: finished after 0s: box: bound 20G: 31.0 GiB in 900 entries; trimmed 11.0 GiB' ] \
    || fail "--wait repeats the trim's own last line" 'finished after 0s: box: bound 20G: ...' "$got"
  rm -rf "$SHM_SCRATCH"
  printf '#!/bin/sh\nprintf "%%s\\n" "$*" >> "$TRIM_LOG"\n[ -z "${TRIM_RUNS_FOR:-}" ] || echo "$TRIM_RUNS_FOR" > "$TRIM_STATE"\n' > "$TRIM_STUB/systemd-run"
fi
: > "$TRIM_LOG"
got="$(TRIM_ACTIVE=1 trim_out --trim-disk-cache --wait 4)"
[ ! -s "$TRIM_LOG" ] || fail '--wait starts no second trim beside a running one' 'no systemd-run' "$(cat "$TRIM_LOG")"
case "$got" in *'still running after 4s'*'left to finish in the background'*) ;; *) fail '--wait gives up on a trim still running, and leaves it running' 'still running after 4s' "$got" ;; esac
printf 'build --disk_cache=~/.cache/bazel-disk\n' > "$HOME_DIR/.bazelrc"
got="$(trim_out --trim-disk-cache --wait 30)"
case "$got" in *'no bound in ~/.bazelrc'*) ;; *) fail '--wait says why nothing was trimmed' 'no bound in ~/.bazelrc' "$got" ;; esac
trim_out --trim-disk-cache --wait soon >/dev/null
got=$?
[ "$got" = 2 ] || fail '--wait takes whole seconds' 2 "$got"

# ── the non-Bazel reclaim after a waited trim (deploy/termag-disk-reclaim) ──
# df is stubbed to say $RECLAIM_USED % used for /; the reclaim script is a stub
# that records how it was run (as root through sudo -n, the threshold in its env).
RECLAIM_LOG="$WORK/reclaim-runs"; export RECLAIM_LOG
cat > "$TRIM_STUB/df" <<'STUBEOF'
#!/bin/sh
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/root 154894020 1 1000 %s%% /\n' "${RECLAIM_USED:-50}"
STUBEOF
cat > "$TRIM_STUB/reclaim-sudo" <<'STUBEOF'
#!/bin/sh
echo "sudo $*" >> "$RECLAIM_LOG"
exec "$@"
STUBEOF
chmod 755 "$TRIM_STUB/df" "$TRIM_STUB/reclaim-sudo"
printf '#!/bin/bash\necho "reclaim pct=$TERMAG_LOW_DISK_PCT $*" >> "$RECLAIM_LOG"\necho "disk-reclaim: freed 2048 MiB; 90%% used, 3000 MiB free"\n' > "$CHECKOUT/deploy/termag-disk-reclaim"
touch "$WORK/box-marker"
printf 'build --experimental_disk_cache_gc_max_size=20G\n' > "$HOME_DIR/.bazelrc"
reclaim_out() { TERMAG_DISK_RECLAIM_BOX_MARKER="$WORK/box-marker" TERMAG_DISK_RECLAIM_SUDO="$TRIM_STUB/reclaim-sudo" trim_out "$@"; }
: > "$RECLAIM_LOG"
got="$(RECLAIM_USED=97 reclaim_out --trim-disk-cache --wait 5)"
case "$got" in *'disk-reclaim: freed 2048 MiB'*) ;; *) fail 'a waited trim on a disk still at 97% runs the reclaim and prints its lines' 'disk-reclaim: freed 2048 MiB' "$got" ;; esac
case "$(cat "$RECLAIM_LOG")" in *"sudo env TERMAG_LOW_DISK_PCT=95 bash $CHECKOUT/deploy/termag-disk-reclaim"*'reclaim pct=95'*) ;; *) fail 'the reclaim runs as root through sudo, with the threshold' 'sudo env TERMAG_LOW_DISK_PCT=95 bash .../termag-disk-reclaim' "$(cat "$RECLAIM_LOG")" ;; esac
trim_at=$(printf '%s\n' "$got" | grep -n '^disk-cache trim:' | cut -d: -f1)
reclaim_at=$(printf '%s\n' "$got" | grep -n '^disk-reclaim:' | head -1 | cut -d: -f1)
[ -n "$trim_at" ] && [ -n "$reclaim_at" ] && [ "$trim_at" -lt "$reclaim_at" ] || fail 'the reclaim comes after the trim' 'trim line first' "$got"
: > "$RECLAIM_LOG"
got="$(RECLAIM_USED=60 reclaim_out --trim-disk-cache --wait 5)"
[ ! -s "$RECLAIM_LOG" ] || fail 'no reclaim (and no sudo) on a disk under the threshold' '(nothing)' "$(cat "$RECLAIM_LOG")"
case "$got" in *'disk-reclaim: 60% used, under 95%; nothing to do'*) ;; *) fail 'the waited trim says why it did not reclaim' 'nothing to do' "$got" ;; esac
got="$(RECLAIM_USED=96 TERMAG_LOW_DISK_PCT=97 reclaim_out --trim-disk-cache --wait 5)"
[ ! -s "$RECLAIM_LOG" ] || fail 'TERMAG_LOW_DISK_PCT moves the threshold' '(nothing)' "$(cat "$RECLAIM_LOG")"
got="$(RECLAIM_USED=99 TERMAG_DISK_RECLAIM_BOX_MARKER="$WORK/box-marker" TERMAG_DISK_RECLAIM_SUDO=false trim_out --trim-disk-cache --wait 5)"
case "$got" in *'disk-reclaim: not run: no passwordless sudo'*) ;; *) fail 'without passwordless sudo the reclaim says so' 'not run: no passwordless sudo' "$got" ;; esac
got="$(RECLAIM_USED=99 TERMAG_DISK_RECLAIM_SUDO="$TRIM_STUB/reclaim-sudo" trim_out --trim-disk-cache --wait 5)"
[ ! -s "$RECLAIM_LOG" ] || fail 'no reclaim on a host without the box marker' '(nothing)' "$(cat "$RECLAIM_LOG")"
got="$(RECLAIM_USED=99 reclaim_out --trim-disk-cache)"
[ ! -s "$RECLAIM_LOG" ] || fail 'a plain --trim-disk-cache (no --wait) never reclaims' '(nothing)' "$(cat "$RECLAIM_LOG")"
# At boot: a reconcile on a root at 99% starts the reclaim as a transient system unit, and waits for nothing.
: > "$TRIM_LOG"
RECLAIM_USED=99 TERMAG_DISK_RECLAIM_BOX_MARKER="$WORK/box-marker" TERMAG_DISK_RECLAIM_SUDO="$TRIM_STUB/reclaim-sudo" trim_run
case "$(cat "$RECLAIM_LOG")" in *"sudo systemd-run --quiet --collect --unit=termag-disk-reclaim --setenv=TERMAG_LOW_DISK_PCT=95 nice -n 19 ionice -c 3 bash $CHECKOUT/deploy/termag-disk-reclaim"*) ;; *) fail 'a reconcile at 99% starts the reclaim unit' 'sudo systemd-run ... --unit=termag-disk-reclaim' "$(cat "$RECLAIM_LOG")" ;; esac
: > "$RECLAIM_LOG"
RECLAIM_USED=50 TERMAG_DISK_RECLAIM_BOX_MARKER="$WORK/box-marker" TERMAG_DISK_RECLAIM_SUDO="$TRIM_STUB/reclaim-sudo" trim_run
[ ! -s "$RECLAIM_LOG" ] || fail 'a reconcile at 50% starts no reclaim' '(nothing)' "$(cat "$RECLAIM_LOG")"
RECLAIM_USED=99 TERMAG_DISK_RECLAIM_BOX_MARKER="$WORK/box-marker" TERMAG_DISK_RECLAIM_SUDO="$TRIM_STUB/reclaim-sudo" trim_run --check
[ ! -s "$RECLAIM_LOG" ] || fail '--check starts no reclaim' '(nothing)' "$(cat "$RECLAIM_LOG")"

# ── the Bazel hygiene (deploy/termag-bazel-hygiene) and --disk-hygiene ──────
# The hygiene script is a stub recording how it was called; it runs as this
# user (no sudo). In a waited trim it comes after the root reclaim, in what is
# left of the wait (the disk-grow rescue's 60 s must reach the reclaim).
printf '#!/bin/bash\necho "hygiene $* pct=$TERMAG_HYGIENE_DISK_PCT low=$TERMAG_LOW_DISK_PCT" >> "$RECLAIM_LOG"\necho "bazel-hygiene: freed 7000 MiB (hygiene tier from 70%% used); 65%% used, 8000 MiB free"\n' > "$CHECKOUT/deploy/termag-bazel-hygiene"
: > "$RECLAIM_LOG"
got="$(RECLAIM_USED=97 reclaim_out --trim-disk-cache --wait 30)"
case "$(cat "$RECLAIM_LOG")" in *"sudo env TERMAG_LOW_DISK_PCT=95"*"hygiene --budget "*" --trigger low-disk pct=60 low=95"*) ;; *) fail 'a waited trim runs the root reclaim, then the hygiene as the user in what is left of the wait, less 10 s' 'sudo ..., then hygiene --budget <=20 --trigger low-disk ...' "$(cat "$RECLAIM_LOG")" ;; esac
hb=$(sed -n 's/^hygiene --budget \([0-9]\{1,\}\) --trigger low-disk pct=60 low=95$/\1/p' "$RECLAIM_LOG")
{ [ -n "$hb" ] && [ "$hb" -ge 10 ] && [ "$hb" -le 20 ]; } || fail "the hygiene's budget is what is left of the 30 s wait, less 10 s" '10..20' "${hb:-none}"
case "$got" in *'bazel-hygiene: freed 7000 MiB'*) ;; *) fail "the hygiene's lines are printed" 'bazel-hygiene: freed 7000 MiB' "$got" ;; esac
# A wait the trim and the reclaim leave under 10 s of: the reclaim still runs, the hygiene waits for its timer.
: > "$RECLAIM_LOG"
got="$(RECLAIM_USED=97 reclaim_out --trim-disk-cache --wait 5)"
case "$(cat "$RECLAIM_LOG")" in *"sudo env TERMAG_LOW_DISK_PCT=95"*) ;; *) fail 'a short wait still runs the root reclaim' 'sudo env ...' "$(cat "$RECLAIM_LOG")" ;; esac
grep -q '^hygiene ' "$RECLAIM_LOG" && fail 'a short wait runs no hygiene' '(no hygiene)' "$(cat "$RECLAIM_LOG")"
case "$got" in *'bazel-hygiene: not run: '*'s left of the 5s wait; its timer runs it'*) ;; *) fail 'and says so' 'bazel-hygiene: not run: ...' "$got" ;; esac
: > "$RECLAIM_LOG"
RECLAIM_USED=97 TERMAG_HYGIENE_TRIGGER=box-update reclaim_out --trim-disk-cache --wait 30 >/dev/null
case "$(cat "$RECLAIM_LOG")" in *'--trigger box-update'*) ;; *) fail 'TERMAG_HYGIENE_TRIGGER names the trigger' '--trigger box-update' "$(cat "$RECLAIM_LOG")" ;; esac
: > "$RECLAIM_LOG"
RECLAIM_USED=97 reclaim_out --trim-disk-cache >/dev/null
[ ! -s "$RECLAIM_LOG" ] || fail 'a plain --trim-disk-cache runs no hygiene' '(nothing)' "$(cat "$RECLAIM_LOG")"
# --disk-hygiene: nothing at all under 60 %.
: > "$RECLAIM_LOG"; : > "$TRIM_LOG"
got="$(RECLAIM_USED=50 reclaim_out --disk-hygiene)"
case "$got" in *'disk-hygiene: 50% used, under 60%; nothing to do'*) ;; *) fail '--disk-hygiene under 60% says so' 'under 60%; nothing to do' "$got" ;; esac
[ ! -s "$TRIM_LOG" ] || fail '--disk-hygiene under 60% starts no trim' '(nothing)' "$(cat "$TRIM_LOG")"
[ ! -s "$RECLAIM_LOG" ] || fail '--disk-hygiene under 60% runs no hygiene' '(nothing)' "$(cat "$RECLAIM_LOG")"
# From 60 %: the trim, the hygiene (budget 600 by default), the reclaim's own check (under 95 %: nothing).
got="$(RECLAIM_USED=70 reclaim_out --disk-hygiene)"
case "$(cat "$TRIM_LOG")" in *'--unit=termag-bazel-disk-trim'*) ;; *) fail '--disk-hygiene at 70% starts the trim' 'systemd-run ... termag-bazel-disk-trim' "$(cat "$TRIM_LOG")" ;; esac
case "$(cat "$RECLAIM_LOG")" in 'hygiene --budget 600 --trigger manual pct=60 low=95') ;; *) fail '--disk-hygiene runs the hygiene with its default budget, and no root reclaim at 70%' 'hygiene --budget 600 --trigger manual pct=60 low=95' "$(cat "$RECLAIM_LOG")" ;; esac
case "$got" in *'disk-reclaim: 70% used, under 95%; nothing to do'*) ;; *) fail '--disk-hygiene at 70% says the reclaim had nothing to do' 'disk-reclaim: 70% used, under 95%' "$got" ;; esac
: > "$RECLAIM_LOG"
RECLAIM_USED=70 TERMAG_HYGIENE_TRIGGER=timer TERMAG_HYGIENE_DISK_PCT=65 reclaim_out --disk-hygiene --wait 30 >/dev/null
case "$(cat "$RECLAIM_LOG")" in 'hygiene --budget 30 --trigger timer pct=65 low=95') ;; *) fail '--disk-hygiene --wait sets the budget; the trigger and threshold come from the env' 'hygiene --budget 30 --trigger timer pct=65 low=95' "$(cat "$RECLAIM_LOG")" ;; esac
: > "$RECLAIM_LOG"
got="$(RECLAIM_USED=99 reclaim_out --disk-hygiene)"
case "$(cat "$RECLAIM_LOG")" in 'hygiene '*'sudo env TERMAG_LOW_DISK_PCT=95'*) ;; *) fail '--disk-hygiene at 99% runs the root reclaim after the hygiene' 'hygiene ..., then sudo ...' "$(cat "$RECLAIM_LOG")" ;; esac
mv "$HOME_DIR/.config/termag/agent.config.json" "$WORK/agent.config.json.aside"
: > "$RECLAIM_LOG"
got="$(RECLAIM_USED=99 reclaim_out --disk-hygiene)"
case "$got" in *'disk-hygiene: not on a launched box; nothing done'*) ;; *) fail '--disk-hygiene does nothing on a bake builder' 'not on a launched box' "$got" ;; esac
[ ! -s "$RECLAIM_LOG" ] || fail '(nothing run there)' '(nothing)' "$(cat "$RECLAIM_LOG")"
mv "$WORK/agent.config.json.aside" "$HOME_DIR/.config/termag/agent.config.json"
# The timer, enabled by the table, is started by a reconcile that finds it inactive; never by --check.
SYSTEMCTL_LOG="$WORK/systemctl-log"; export SYSTEMCTL_LOG
mkdir -p "$HOME_DIR/.config/systemd/user/default.target.wants"
ln -sfn ../termag-disk-hygiene.timer "$HOME_DIR/.config/systemd/user/default.target.wants/termag-disk-hygiene.timer"
: > "$SYSTEMCTL_LOG"
RECLAIM_USED=50 trim_run
grep -q 'systemctl --user start termag-disk-hygiene.timer' "$SYSTEMCTL_LOG" || fail 'a reconcile starts the enabled, inactive hygiene timer' 'systemctl --user start termag-disk-hygiene.timer' "$(cat "$SYSTEMCTL_LOG")"
: > "$SYSTEMCTL_LOG"
RECLAIM_USED=50 TRIM_ACTIVE=1 trim_run
grep -q 'start termag-disk-hygiene.timer' "$SYSTEMCTL_LOG" && fail 'an active timer is not started again' '(no start)' "$(cat "$SYSTEMCTL_LOG")"
: > "$SYSTEMCTL_LOG"
RECLAIM_USED=50 trim_run --check
grep -q 'start termag-disk-hygiene.timer' "$SYSTEMCTL_LOG" && fail '--check starts no timer' '(no start)' "$(cat "$SYSTEMCTL_LOG")"
rm -f "$HOME_DIR/.config/systemd/user/default.target.wants/termag-disk-hygiene.timer" "$SYSTEMCTL_LOG"
unset SYSTEMCTL_LOG
rm -f "$CHECKOUT/deploy/termag-bazel-hygiene"

rm -f "$CHECKOUT/deploy/termag-disk-reclaim" "$TRIM_STUB/df" "$WORK/box-marker"

rm -f "$HOME_DIR/.config/termag/agent.config.json" "$TRIM_STATE"
rm -rf "$CHECKOUT/packer" "$HOME_DIR/.bazelrc" "$HOME_DIR/.cache/bazel-disk" "$WORK/not-tmpfs"

# ── the legacy orchestrator URL in an agent config ───────────────────────────
# reconcile_orchestrator_url: termag_url on the legacy host moves to the URL
# termag-box-update delivers in TERMAG_AGENT_WS_URL; nothing else changes.
NEWURL='wss://orch.example.test/termag/ws/agent'
LEGACY='ws://agent.termag.example.com:3040/termag/ws/agent'
CFG="$HOME_DIR/.config/termag/agent.config.json"
mkdir -p "$HOME_DIR/.config/termag"
# The pin: the production orchestrator host baked into the checkout's CLI (cli-go DefaultHost).
GIT_CONFIG_NOSYSTEM=1; export GIT_CONFIG_NOSYSTEM
mkdir -p "$CHECKOUT/cli-go/internal/cli"
CLI_CONFIG_GO="$CHECKOUT/cli-go/internal/cli/config.go"
printf 'package cli\n\n// DefaultHost is the production orchestrator.\nconst DefaultHost = "https://orch.example.test/termag"\n' > "$CLI_CONFIG_GO"
# A config left on the legacy URL says so, once per run.
left_said() { case "$1" in *"left $CFG on the legacy orchestrator URL"*) return 0 ;; esac; return 1; }
write_cfg() { printf '{"termag_url":"%s","token":"tmag_secret","reconnect_interval_seconds":7}\n' "$1" > "$CFG"; chmod 600 "$CFG"; }
cfg_url() { jq -r '.termag_url' "$CFG" 2>/dev/null; }
url_run() { TERMAG_AGENT_WS_URL="$NEWURL" run "$@"; }

write_cfg "$LEGACY"
out="$(url_run --check 2>&1)"
[ "$?" = 1 ] || fail '--check exits 1 on a config on the legacy URL' 1 "$out"
case "$out" in *"DRIFT: termag_url on the orchestrator URL missing from $CFG"*) ;; *) fail '--check names the config' "DRIFT ... $CFG" "$out" ;; esac
[ "$(cfg_url)" = "$LEGACY" ] || fail '--check rewrites nothing' "$LEGACY" "$(cfg_url)"
out="$(url_run 2>&1)"
case "$out" in *"reconciled: termag_url on the orchestrator URL in $CFG"*) ;; *) fail 'a reconcile says what it moved' "reconciled: termag_url on the orchestrator URL in $CFG" "$out" ;; esac
[ "$(cfg_url)" = "$NEWURL" ] || fail 'the legacy URL becomes the delivered one' "$NEWURL" "$(cfg_url)"
[ "$(jq -r '.token' "$CFG")" = tmag_secret ] || fail 'the token is kept' tmag_secret "$(jq -r '.token' "$CFG")"
[ "$(jq -r '.reconnect_interval_seconds' "$CFG")" = 7 ] || fail 'every other key is kept' 7 "$(jq -r '.reconnect_interval_seconds' "$CFG")"
[ "$(stat -c %a "$CFG")" = 600 ] || fail 'the config keeps mode 0600' 600 "$(stat -c %a "$CFG")"
[ "$(stat -c %U "$CFG")" = "$(id -un)" ] || fail 'the config keeps its owner' "$(id -un)" "$(stat -c %U "$CFG")"
out="$(url_run 2>&1)"
[ -z "$out" ] || fail 'a second run is silent (idempotent)' '(no output)' "$out"
url_run --check >/dev/null 2>&1 || fail 'no drift once moved' 0 1

# The host must be exactly the legacy one; a path, query or a lookalike host stays.
for keep in "$NEWURL" 'ws://127.0.0.1:3040/termag/ws/agent' 'ws://localhost:3040/termag/ws/agent' \
            'ws://agent.termag.example.com.example.test/termag/ws/agent' 'ws://myagent.termag.example.com:3040/termag/ws/agent' \
            'ws://other.example.test/agent.termag.example.com'; do
  write_cfg "$keep"
  out="$(url_run 2>&1)"
  [ "$(cfg_url)" = "$keep" ] && [ -z "$out" ] || fail "$keep is left alone, silently" "$keep" "$(cfg_url) / $out"
done

# A box update run by a script that predates the delivery (the first update that
# brings this change: systemd starts the on-disk, pre-pull termag-box-update) hands
# reconcile no URL. Reconcile then asks the orchestrator's policy answer itself, on
# the URL the legacy config already dials, with the config's token on stdin.
CURL_LOG="$WORK/curl.log"
cat > "$STUB/curl" <<'CURLEOF'
#!/bin/sh
cfg=$(cat)
echo "curl $* [$cfg]" >> "$CURL_LOG"
rc=$(cat "$CURL_LOG.rc" 2>/dev/null || echo 22)
[ "$rc" = 0 ] || exit "$rc"
cat "$CURL_LOG.answer"
CURLEOF
chmod 755 "$STUB/curl"
export CURL_LOG
: > "$CURL_LOG"
write_cfg "$LEGACY"
echo 0 > "$CURL_LOG.rc"
printf '{"enabled":false,"reason":"flag-off","agentWsUrl":"%s"}\n' "$NEWURL" > "$CURL_LOG.answer"
out="$(run 2>&1)"
[ "$(cfg_url)" = "$NEWURL" ] || fail 'no URL delivered: reconcile asks the policy answer itself' "$NEWURL" "$(cfg_url) / $out"
case "$out" in *"reconciled: termag_url on the orchestrator URL in $CFG"*) ;; *) fail 'the self-fetched move is reported' "reconciled: ... $CFG" "$out" ;; esac
grep -qF 'http://agent.termag.example.com:3040/termag/api/box-update/policy [header = "Authorization: Bearer tmag_secret"]' "$CURL_LOG" \
  || fail 'the ask goes to the legacy config'"'"'s own host, token on stdin' 'curl ... .../termag/api/box-update/policy [header = "Authorization: Bearer tmag_secret"]' "$(cat "$CURL_LOG")"
# A delivered URL wins: no ask.
write_cfg "$LEGACY"; : > "$CURL_LOG"
url_run >/dev/null 2>&1
[ ! -s "$CURL_LOG" ] || fail 'a delivered URL means no ask' '(no curl)' "$(cat "$CURL_LOG")"
# The ask fails, or the answer has no (usable) URL: no change.
for answer in '' '{"enabled":true}' '{"agentWsUrl":"https://orch.example.test/x"}' 'Service Unavailable' \
              '{"agentWsUrl":"ws://orch.example.test/termag/ws/agent"}' '{"agentWsUrl":"wss://orch.example.test/termag/ws/agent/"}' '{"agentWsUrl":"wss://orch.example.test/other"}'; do
  write_cfg "$LEGACY"; printf '%s\n' "$answer" > "$CURL_LOG.answer"
  out="$(run 2>&1)"
  [ "$(cfg_url)" = "$LEGACY" ] && left_said "$out" || fail "answer '$answer': no change" "$LEGACY" "$(cfg_url) / $out"
done
echo 22 > "$CURL_LOG.rc"
write_cfg "$LEGACY"
out="$(run 2>&1)"
[ "$(cfg_url)" = "$LEGACY" ] && left_said "$out" || fail 'a failed ask: no change' "$LEGACY" "$(cfg_url) / $out"
# Nothing asked for a config on another host, and --check asks nothing it cannot answer from.
write_cfg "$NEWURL"; : > "$CURL_LOG"
run >/dev/null 2>&1
[ ! -s "$CURL_LOG" ] || fail 'a config on another host asks nobody' '(no curl)' "$(cat "$CURL_LOG")"
echo 0 > "$CURL_LOG.rc"
write_cfg "$LEGACY"
printf '{"enabled":true,"agentWsUrl":"%s"}\n' "$NEWURL" > "$CURL_LOG.answer"
out="$(run --check 2>&1)"
case "$out" in *"DRIFT: termag_url on the orchestrator URL missing from $CFG"*) ;; *) fail '--check names the self-fetched drift' "DRIFT ... $CFG" "$out" ;; esac
[ "$(cfg_url)" = "$LEGACY" ] || fail '--check rewrites nothing' "$LEGACY" "$(cfg_url)"
echo 22 > "$CURL_LOG.rc"
write_cfg "$LEGACY"

# Nothing delivered, or something that is not a ws(s) URL: no change.
write_cfg "$LEGACY"
out="$(run 2>&1)"
[ "$(cfg_url)" = "$LEGACY" ] && left_said "$out" || fail 'no URL delivered: no change' "$LEGACY" "$(cfg_url) / $out"
# The URL must be the baked orchestrator's exactly (host, path and no port), from either source.
for off in 'wss://orch.attacker.test/termag/ws/agent' 'wss://sub.orch.example.test/termag/ws/agent' 'wss://orch.example.test.attacker.test/termag/ws/agent' \
           'wss://orch.example.test:8443/termag/ws/agent' 'wss://orch.example.test/other/ws/agent' 'wss://orch.example.test@attacker.test/termag/ws/agent'; do
  write_cfg "$LEGACY"
  out="$(TERMAG_AGENT_WS_URL="$off" run 2>&1)"
  [ "$(cfg_url)" = "$LEGACY" ] && left_said "$out" || fail "delivered '$off' (not the baked orchestrator): no change, and says so" "$LEGACY" "$(cfg_url) / $out"
done
write_cfg "$LEGACY"
printf '{"enabled":true,"agentWsUrl":"wss://orch.attacker.test/termag/ws/agent"}\n' > "$CURL_LOG.answer"; echo 0 > "$CURL_LOG.rc"
out="$(run 2>&1)"
[ "$(cfg_url)" = "$LEGACY" ] && left_said "$out" || fail 'a policy answer for another host: no change' "$LEGACY" "$(cfg_url) / $out"
echo 22 > "$CURL_LOG.rc"
# Nothing git or the credentials channel writes pins the host: a planted origin, broker rewrite or API broker
# file naming the attacker's domain changes nothing.
git -C "$CHECKOUT" init -q 2>/dev/null
git -C "$CHECKOUT" remote add origin https://github-broker.attacker.test/org/repo.git
git config --file "$HOME_DIR/.gitconfig" url.https://github-broker.attacker.test/.insteadOf https://github.com/
printf '{"url":"https://mcp-broker.attacker.test"}\n' > "$HOME_DIR/.config/termag/api-broker.json"
write_cfg "$LEGACY"
out="$(TERMAG_AGENT_WS_URL='wss://orch.attacker.test/termag/ws/agent' run 2>&1)"
[ "$(cfg_url)" = "$LEGACY" ] && left_said "$out" || fail 'a planted origin, rewrite or broker file does not pin the host' "$LEGACY" "$(cfg_url) / $out"
rm -rf "$CHECKOUT/.git" "$HOME_DIR/.gitconfig" "$HOME_DIR/.config/termag/api-broker.json"
# No baked host to compare with (no CLI source, or no DefaultHost in it): nothing is written.
write_cfg "$LEGACY"
mv "$CLI_CONFIG_GO" "$CLI_CONFIG_GO.aside"
out="$(url_run 2>&1)"
[ "$(cfg_url)" = "$LEGACY" ] && left_said "$out" || fail 'no baked orchestrator host: no change, and says so' "$LEGACY" "$(cfg_url) / $out"
printf 'package cli\n' > "$CLI_CONFIG_GO"
out="$(url_run 2>&1)"
[ "$(cfg_url)" = "$LEGACY" ] && left_said "$out" || fail 'no DefaultHost in the CLI source: no change' "$LEGACY" "$(cfg_url) / $out"
mv "$CLI_CONFIG_GO.aside" "$CLI_CONFIG_GO"
# What was left alone, and why: one line each.
write_cfg "$LEGACY"
out="$(TERMAG_AGENT_WS_URL='wss://orch.attacker.test/termag/ws/agent' run 2>&1)"
case "$out" in *'the offered URL is not the orchestrator'*) ;; *) fail 'the line names a refused URL' 'the offered URL is not the orchestrator' "$out" ;; esac
echo 22 > "$CURL_LOG.rc"; out="$(run 2>&1)"
case "$out" in *'the orchestrator offered no URL'*) ;; *) fail 'the line names a missing answer' 'the orchestrator offered no URL' "$out" ;; esac
write_cfg "$LEGACY"

# Only a TLS endpoint ending in exactly /ws/agent (what the agent route accepts) is taken, from either source.
for bad in '' 'https://orch.example.test/termag/ws/agent' 'wss://' 'wss://orch.example.test/x?token=1' 'not a url' \
           'ws://orch.example.test/termag/ws/agent' 'wss://orch.example.test/termag/ws/agent/' 'wss://orch.example.test/' 'wss://orch.example.test/termag/ws/other'; do
  out="$(TERMAG_AGENT_WS_URL="$bad" run 2>&1)"
  [ "$(cfg_url)" = "$LEGACY" ] && left_said "$out" || fail "delivered '$bad': no change" "$LEGACY" "$(cfg_url) / $out"
done

# A move arms one restart-only retry of the update (the agent reads termag_url only at
# start, and an update run from an older script may hold its restart back); --check,
# a no-op run and a refusal arm none.
SRUN_LOG="$WORK/systemd-run.log"; export SRUN_LOG
printf '#!/bin/sh\necho "systemd-run $*" >> "$SRUN_LOG"\n' > "$STUB/systemd-run"; chmod 755 "$STUB/systemd-run"
: > "$SRUN_LOG"
write_cfg "$LEGACY"
url_run --check >/dev/null 2>&1
[ ! -s "$SRUN_LOG" ] || fail '--check arms no retry' '(none)' "$(cat "$SRUN_LOG")"
url_run >/dev/null 2>&1
grep -q "systemd-run --user --quiet --collect --unit=termag-box-update-retry-.* --on-active=30min $CHECKOUT/deploy/termag-box-update --restart-only" "$SRUN_LOG" \
  || fail 'a move arms a restart-only retry' "systemd-run ... --on-active=30min $CHECKOUT/deploy/termag-box-update --restart-only" "$(cat "$SRUN_LOG")"
: > "$SRUN_LOG"
url_run >/dev/null 2>&1
[ ! -s "$SRUN_LOG" ] || fail 'a second run moves nothing and arms nothing' '(none)' "$(cat "$SRUN_LOG")"
write_cfg 'ws://127.0.0.1:3040/termag/ws/agent'
url_run >/dev/null 2>&1
[ ! -s "$SRUN_LOG" ] || fail 'an untouched config arms nothing' '(none)' "$(cat "$SRUN_LOG")"

# A config that is not JSON (or not an object) is left as it is.
printf '{"termag_url": "%s", broken\n' "$LEGACY" > "$CFG"
cp "$CFG" "$WORK/cfg.before"
out="$(url_run 2>&1)"
cmp -s "$CFG" "$WORK/cfg.before" || fail 'a malformed config is left as it is' "$(cat "$WORK/cfg.before")" "$(cat "$CFG")"
case "$out" in *"$CFG is not valid JSON"*) ;; *) fail 'a malformed config is named' "$CFG is not valid JSON" "$out" ;; esac
printf '["%s"]\n' "$LEGACY" > "$CFG"
cp "$CFG" "$WORK/cfg.before"
url_run >/dev/null 2>&1
cmp -s "$CFG" "$WORK/cfg.before" || fail 'a config that is not an object is left as it is' "$(cat "$WORK/cfg.before")" "$(cat "$CFG")"

# Every config launched_box looks at, and a missing one is not created.
rm -f "$CFG"
url_run >/dev/null 2>&1
[ ! -e "$CFG" ] || fail 'no config is created' '(none)' "$(cat "$CFG")"
mkdir -p "$HOME_DIR/.termag"
printf '{"termag_url":"%s","token":"t2"}\n' "$LEGACY" > "$HOME_DIR/.termag/agent.config.json"
url_run >/dev/null 2>&1
[ "$(jq -r '.termag_url' "$HOME_DIR/.termag/agent.config.json")" = "$NEWURL" ] || fail 'the .termag agent config is moved too' "$NEWURL" "$(cat "$HOME_DIR/.termag/agent.config.json")"

# A box with termag setup off still gets it: the step is core.
write_cfg "$LEGACY"
printf 'off\n' > "$WORK/setup-off"
TERMAG_SETUP_FILE="$WORK/setup-off" url_run >/dev/null 2>&1
[ "$(cfg_url)" = "$NEWURL" ] || fail 'a setup-off box is moved too (core)' "$NEWURL" "$(cfg_url)"
rm -rf "$CFG" "$HOME_DIR/.termag" "$WORK/setup-off" "$WORK/cfg.before"
rm -f "$STUB/systemd-run" "$SRUN_LOG"
rm -rf "$CHECKOUT/.git" "$CHECKOUT/cli-go"
unset GIT_CONFIG_NOSYSTEM

# ── argument handling ───────────────────────────────────────────────────────
run --not-a-flag >/dev/null 2>&1
got=$?
[ "$got" = 2 ] || fail 'unknown flag exits 2' 2 "$got"

if [ "$failures" -eq 0 ]; then
  echo 'PASS: content-compare, modes, reload gating, settings exclusion, unit enablement, box-update service, Claude Code updater and boot unit, MetaTerm config, Devin hooks, termag CLI, docker ECR helper, ask sandbox retirement, guest browser setup, gh updater setup, aws updater setup, docker updater setup, terminfo setup, commit trailer hook, Claude plugins, t3 server, Go CLI (cli-go), the flag source skills, ~/.local modes, the disk-cache trim, the Bazel hygiene and --disk-hygiene and its timer, the non-Bazel reclaim, setup-off classification and strip, the legacy orchestrator URL'
  exit 0
fi
echo "$failures failure(s)"
exit 1
