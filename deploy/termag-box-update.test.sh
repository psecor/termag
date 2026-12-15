#!/bin/sh
# Tests deploy/termag-box-update, the box-side update the orchestrator starts
# over the agent's box-update RPC (or an owner by hand): pull --ff-only,
# termag-reconcile, restart the agent when that is safe.
#
#   * the pull happens only on a clean `main` with an origin; a branch, a dirty
#     tree, a detached HEAD, a diverged main, a missing origin and an unwritable
#     checkout are each refused with a reason, and the opt-out marker stops
#     everything
#   * termag-reconcile runs (--check, apply, --check) whether or not the pull
#     did, since that is what boot does too; nothing else does on a refused
#     checkout: no npm ci, no TUI build, no restart (a developer's branch is
#     left alone, lifecycle scripts included)
#   * the agent restarts only when something it runs changed since it started
#     (a tracked agent/ file or the loaded unit newer than the process), and
#     then only on main, with KillMode=process and no live Claude runner
#     session; a deferred restart happens on the next run, and the agent's
#     tests do not count
#   * agent dependencies are checked against the installed tree (a top-level
#     package missing or off its locked version; dev and absent optional ones
#     skipped), installed in a staging copy and swapped in whole, so a failed
#     install leaves the live tree alone and blocks the restart; a successful
#     one is itself a reason to restart, since the process still has the old
#     ones loaded, and that reason is read from the tree's mtime, so a
#     restart deferred past a live runner is still due on the next run
#   * --check reports and changes nothing (exit 1 when an update would act)
#   * a previously built TUI is rebuilt; one never built is left alone
#   * --when-enabled (what the service unit runs) asks the orchestrator first, with
#     the agent token on curl's stdin, and does nothing unless the answer is a
#     200 saying enabled: no config, a no, an error and an unreadable body are
#     each a no; a run without the flag asks nobody
#   * a nearly full disk (under 2 GiB free) is trimmed first: the waited
#     disk-cache trim runs before the fetch, with the run's temporary files on a
#     tmpfs, so a full root that the trim can free pulls; one it can't still
#     fails the fetch and says so; --check only says what an update would do
#
# git is real (a bare origin and a clone), and so is node (the dependency check
# is a node script); systemctl, tmux, npm, curl, the TUI installer and
# termag-reconcile are stubs that record their calls.
#
# Run: sh deploy/termag-box-update.test.sh
set -u

SCRIPT="$(cd "$(dirname "$0")" && pwd)/termag-box-update"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

failures=0
fail() {
  echo "FAIL: $1"
  echo "      want: $2"
  echo "      got:  $3"
  failures=$((failures + 1))
}
has() {  # has NAME HAYSTACK NEEDLE
  case "$2" in *"$3"*) : ;; *) fail "$1" "$3" "$2" ;; esac
}
lacks() {
  case "$2" in *"$3"*) fail "$1" "(no '$3')" "$2" ;; esac
}

HOME_DIR="$WORK/home"
STUB="$WORK/stub"
UPSTREAM="$WORK/upstream"
ORIGIN="$WORK/origin.git"
CHECKOUT="$WORK/checkout"
STATE="$WORK/state"
mkdir -p "$HOME_DIR/.config/systemd/user" "$STUB" "$STATE"

# A git that sees none of this machine's configuration (a box routes github.com
# through the broker with insteadOf rules; an origin that is a local path must
# stay one).
export GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
export HOME="$HOME_DIR"
# GitHub runners can export NVM_DIR independently of HOME. Never source the
# caller's nvm (which can probe npm) while exercising our isolated stubs.
export NVM_DIR="$HOME_DIR/.nvm"

OLD='2026-01-01 00:00:00 UTC'
# ExecMainStartTimestamp of the stub agent. Files from before it are "old".
AGENT_START='Mon 2026-01-05 10:00:00 UTC'

# ── stubs ───────────────────────────────────────────────────────────────────
LOG="$WORK/calls"; : > "$LOG"
export LOG STATE

cat > "$STUB/systemctl" <<'EOF'
#!/bin/sh
echo "systemctl $*" >> "$LOG"
case "$*" in
  *' is-active '*) a=$(cat "$STATE/active"); echo "$a"; [ "$a" = active ] ;;
  *'-p ExecMainStartTimestamp'*) cat "$STATE/start" ;;
  *'-p KillMode'*) cat "$STATE/killmode" ;;
  *'-p FragmentPath'*) cat "$STATE/fragment" ;;
  *'-p DropInPaths'*) cat "$STATE/dropins" ;;
  *'-p ExecStart'*) cat "$STATE/execstart" ;;
  *' restart '*) exit "$(cat "$STATE/restart-rc" 2>/dev/null || echo 0)" ;;
  *) exit 0 ;;
esac
EOF
cat > "$STUB/tmux" <<'EOF'
#!/bin/sh
echo "tmux $*" >> "$LOG"
[ -s "$STATE/sessions" ] || exit 1
cat "$STATE/sessions"
EOF
# node is the machine's own, through a stub on PATH so the script finds it
# there; npm records its call and, on success, lays out the node_modules the
# lockfile in its working directory describes.
REAL_NODE=$(command -v node || true)
if [ -z "$REAL_NODE" ]; then
  echo 'SKIP: node is required for this test' >&2
  exit 0
fi
printf '#!/bin/sh\nexec %s "$@"\n' "$REAL_NODE" > "$STUB/node"
cat > "$STUB/npm" <<EOF
#!/bin/sh
echo "npm \$* (in \$(pwd))" >> "\$LOG"
[ "\$(cat "\$STATE/npm-rc" 2>/dev/null || echo 0)" = 0 ] || { echo 'npm ERR! boom'; exit 1; }
exec "$REAL_NODE" -e '
  const fs = require("fs"), path = require("path");
  const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
  for (const [key, pkg] of Object.entries(lock.packages)) {
    if (!key.startsWith("node_modules/") || pkg.dev) continue;
    fs.mkdirSync(key, { recursive: true });
    fs.writeFileSync(path.join(key, "package.json"), JSON.stringify({ version: pkg.version }));
  }'
EOF
cat > "$STUB/reconcile" <<'EOF'
#!/bin/sh
echo "reconcile $*" >> "$LOG"
[ -z "${TERMAG_AGENT_WS_URL:-}" ] || echo "url-for-reconcile $* [$TERMAG_AGENT_WS_URL]" >> "$LOG"
case "${1:-} ${2:-}" in
  '--trim-disk-cache --wait')
    # The waited trim of a nearly full disk: it records the TMPDIR it got, and
    # frees what $STATE/trim-frees says (KiB free after it).
    echo "trim-env TMPDIR=${TMPDIR:-unset}" >> "$LOG"
    echo "trim-env TERMAG_LOW_DISK_PCT=${TERMAG_LOW_DISK_PCT:-unset}" >> "$LOG"
    echo "trim-env TERMAG_HYGIENE_TRIGGER=${TERMAG_HYGIENE_TRIGGER:-unset}" >> "$LOG"
    if [ -f "$STATE/trim-frees" ]; then
      cat "$STATE/trim-frees" > "$STATE/df-avail"; rm -f "$STATE/full"
      echo 'disk-cache trim: finished after 3s, down to the 20G bound'
    else
      echo 'disk-cache trim: finished after 1s, down to the 20G bound'
    fi
    # The reclaim the waited trim hands a still-full disk to: $STATE/reclaim
    # says how it goes (frees: to 20 GiB free and 85 % used; no-sudo,
    # no-marker, not-launched: why it did not run).
    case "$(cat "$STATE/reclaim" 2>/dev/null)" in
      frees) echo 20971520 > "$STATE/df-avail"; echo 85 > "$STATE/df-used"; rm -f "$STATE/full"
             echo 'disk-reclaim: journald: freed 3072 MiB'
             echo 'disk-reclaim: freed 15360 MiB; 85% used, 20480 MiB free' ;;
      no-sudo) echo 'disk-reclaim: not run: no passwordless sudo' ;;
      hygiene-frees) echo 20971520 > "$STATE/df-avail"; echo 85 > "$STATE/df-used"; rm -f "$STATE/full"
             echo 'bazel-hygiene: freed 15360 MiB (reclaim tier from 96% used); 85% used, 20480 MiB free'
             echo 'disk-reclaim: 85% used, under 95%; nothing to do' ;;
      no-marker) echo 'disk-reclaim: not run: no box marker' ;;
      not-launched) echo 'disk-reclaim: not run: not on a launched box' ;;
    esac
    exit 0 ;;
esac
case "${1:-}" in
  --check) [ -f "$STATE/check-note" ] && cat "$STATE/check-note" >&2; [ "$(cat "$STATE/drift")" = 0 ] && exit 0; echo 'DRIFT: termag-status differs'; exit 1 ;;
  '') if [ -f "$STATE/url-reconciled" ]; then echo "reconciled: termag_url on the orchestrator URL in $HOME/.config/termag/agent.config.json"; elif [ -f "$STATE/url-left" ]; then echo "termag-reconcile: left $HOME/.config/termag/agent.config.json on the legacy orchestrator URL: the orchestrator offered no URL" >&2; echo 'reconciled: termag-status'; elif [ -f "$STATE/guest-reconciled" ]; then echo 'reconciled: /etc/profile.d/termag-box.sh (the box marker)'; else echo 'reconciled: termag-status'; fi; echo 0 > "$STATE/drift" ;;
esac
EOF
# termag-hooks-update records its call and the env step 2b hands it; its
# --check answers from $STATE/hooks (current|behind|broken), and an apply
# brings it current unless $STATE/hooks-apply-rc says otherwise.
cat > "$STUB/hooks-update" <<'EOF'
#!/bin/sh
echo "hooks-update ${1:-apply} checkout=$TERMAG_CHECKOUT settings=$TERMAG_CLAUDE_SETTINGS" >> "$LOG"
state=$(cat "$STATE/hooks" 2>/dev/null || echo current)
case "${1:-}" in
  --check)
    case "$state" in current) echo 'hooks already current'; exit 0 ;; broken) echo 'not valid JSON' >&2; exit 2 ;; *) echo 'hooks out of date'; exit 1 ;; esac ;;
  '')
    rc=$(cat "$STATE/hooks-apply-rc" 2>/dev/null || echo 0)
    [ "$rc" = 0 ] || { echo 'cannot write settings' >&2; exit "$rc"; }
    echo current > "$STATE/hooks"; echo 'updated settings.json (backup: x.bak)' ;;
esac
EOF
# curl records its arguments and the config it was handed on stdin (-K -), and
# answers with $STATE/policy, or fails with $STATE/policy-rc. A POST (the
# outcome report, which asks for the status code with -w) is answered with
# $STATE/report-code, 204 by default.
cat > "$STUB/curl" <<'EOF'
#!/bin/sh
cfg=$(cat)
echo "curl $* [$cfg]" >> "$LOG"
case " $* " in
  *' -X POST '*) printf '%s' "$(cat "$STATE/report-code" 2>/dev/null || echo 204)"; exit 0 ;;
esac
rc=$(cat "$STATE/policy-rc" 2>/dev/null || echo 0)
[ "$rc" = 0 ] || exit "$rc"
cat "$STATE/policy"
EOF
# df answers for the home with $STATE/df-avail KiB free and $STATE/df-used %
# used: 100 GiB and 1 % unless a test says otherwise, so only the low-disk tests
# take step 0b.
cat > "$STUB/df" <<'EOF'
#!/bin/sh
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/root 154894020 1 %s %s%% /\n' "$(cat "$STATE/df-avail" 2>/dev/null || echo 104857600)" "$(cat "$STATE/df-used" 2>/dev/null || echo 1)"
EOF
cat > "$STUB/systemd-run" <<'SRUN'
#!/bin/sh
echo "systemd-run $*" >> "$LOG"
exit "$(cat "$STATE/systemd-run-rc" 2>/dev/null || echo 0)"
SRUN
chmod 755 "$STUB"/*

reset_state() {
  echo active > "$STATE/active"
  echo process > "$STATE/killmode"
  echo "$AGENT_START" > "$STATE/start"
  echo "$HOME_DIR/.config/systemd/user/termag-agent.service" > "$STATE/fragment"
  : > "$STATE/dropins"
  echo "/bin/bash $CHECKOUT/agent/run-node.sh $CHECKOUT/agent/agent.js" > "$STATE/execstart"
  echo 0 > "$STATE/drift"
  : > "$STATE/sessions"
  rm -f "$STATE/npm-rc" "$STATE/restart-rc" "$STATE/policy-rc" "$STATE/report-code" "$STATE/hooks-apply-rc"
  rm -f "$STATE/df-avail" "$STATE/df-used" "$STATE/trim-frees" "$STATE/full" "$STATE/reclaim"
  echo current > "$STATE/hooks"
  printf '{"enabled":true}\n' > "$STATE/policy"
  rm -f "$STATE/agent-url" "$STATE/systemd-run-rc"
  : > "$LOG"
}

# ── repositories ────────────────────────────────────────────────────────────
git init -q -b main "$UPSTREAM"
mkdir -p "$UPSTREAM/agent" "$UPSTREAM/deploy"
cp "$(dirname "$SCRIPT")/../agent/run-node.sh" "$UPSTREAM/agent/run-node.sh"
printf 'v1\n' > "$UPSTREAM/agent/agent.js"
printf '{"name":"termag-agent"}\n' > "$UPSTREAM/agent/package.json"
# A lockfile of the real shape: two runtime packages, a dev one (never
# installed with --omit=dev) and an optional one (absent on this platform).
lockfile() {  # lockfile WS-VERSION
  printf '{"name":"termag-agent","lockfileVersion":3,"packages":{"":{"dependencies":{"ws":"^8"}},"node_modules/ws":{"version":"%s"},"node_modules/node-pty":{"version":"1.0.0"},"node_modules/typescript":{"version":"5.0.0","dev":true},"node_modules/fsevents":{"version":"2.3.3","optional":true}}}\n' "$1"
}
lockfile 8.16.0 > "$UPSTREAM/agent/package-lock.json"
printf 'test-v1\n' > "$UPSTREAM/agent/agent.test.js"
printf 'status-v1\n' > "$UPSTREAM/deploy/termag-status"
printf 'unit-v1\n' > "$UPSTREAM/deploy/termag-agent.service"
git -C "$UPSTREAM" add -A
git -C "$UPSTREAM" commit -q -m 'v1'
git clone -q --bare "$UPSTREAM" "$ORIGIN"
git -C "$UPSTREAM" remote add origin "$ORIGIN"
git clone -q "$ORIGIN" "$CHECKOUT"
# The installed tree the bake left: both runtime packages at their locked versions.
install_pkg() {  # install_pkg NAME VERSION
  mkdir -p "$CHECKOUT/agent/node_modules/$1"
  printf '{"name":"%s","version":"%s"}\n' "$1" "$2" > "$CHECKOUT/agent/node_modules/$1/package.json"
}
install_pkg ws 8.16.0
install_pkg node-pty 1.0.0
installed_version() { sed -n 's/.*"version":"\([^"]*\)".*/\1/p' "$CHECKOUT/agent/node_modules/$1/package.json" 2>/dev/null; }

# upstream_change PATH CONTENT MESSAGE: a commit on origin's main.
upstream_change() {
  mkdir -p "$(dirname "$UPSTREAM/$1")"
  printf '%s\n' "$2" > "$UPSTREAM/$1"
  git -C "$UPSTREAM" add -A
  git -C "$UPSTREAM" commit -q -m "$3"
  git -C "$UPSTREAM" push -q origin main
}

# Everything the agent could run predates its start, node_modules included.
age_all() {
  find "$CHECKOUT" -path "$CHECKOUT/.git" -prune -o -exec touch -d "$OLD" {} +
  printf 'unit-v1\n' > "$HOME_DIR/.config/systemd/user/termag-agent.service"
  touch -d "$OLD" "$HOME_DIR/.config/systemd/user/termag-agent.service"
}
age_all

head_of() { git -C "$CHECKOUT" rev-parse HEAD; }

# The file the agent writes with the URL it connected with (agent/box-update.js).
TERMAG_AGENT_URL_FILE="$STATE/agent-url"; export TERMAG_AGENT_URL_FILE

run() {
  HOME="$HOME_DIR" TERMAG_CHECKOUT="$CHECKOUT" TERMAG_STATE_DIR="$HOME_DIR/.termag" \
    TERMAG_BOX_UPDATE_MIGRATE_FILE="$STATE/migrate" TERMAG_RECONCILE="$STUB/reconcile" TERMAG_HOOKS_UPDATE="$STUB/hooks-update" PATH="$STUB:$PATH" "$SCRIPT" "$@" 2>&1
}

# ── a current box: nothing to do ────────────────────────────────────────────
reset_state
out="$(run)"
rc=$?
[ "$rc" = 0 ] || fail 'a current box exits 0' 0 "$rc"
has 'says the checkout is current' "$out" 'pull: current at'
has 'reconcile --check runs first' "$(cat "$LOG")" 'reconcile --check'
got="$(grep -c '^reconcile $' "$LOG")"
[ "$got" = 0 ] || fail 'no reconcile apply when --check is clean' 0 "$got"
has 'starts the disk-cache trim on a current box too' "$(cat "$LOG")" 'reconcile --trim-disk-cache'
has 'says nothing the agent runs changed' "$out" 'nothing it runs changed since it started'
lacks 'no restart on a current box' "$(cat "$LOG")" 'restart'
lacks 'no npm on a current box' "$(cat "$LOG")" 'npm'
lacks 'a dev package is not expected in the tree' "$out" 'typescript'
lacks 'an absent optional package is not stale' "$out" 'fsevents'

# ── opt-out marker ──────────────────────────────────────────────────────────
reset_state
mkdir -p "$HOME_DIR/.config/termag"; touch "$HOME_DIR/.config/termag/no-auto-update"
out="$(run)"
has 'the marker opts the box out' "$out" 'opted out'
[ ! -s "$LOG" ] || fail 'nothing runs when opted out' '(no calls)' "$(cat "$LOG")"
rm -f "$HOME_DIR/.config/termag/no-auto-update"

# ── --when-enabled: the orchestrator's say ──────────────────────────────────
# What the service unit runs. Nobody to ask: a no.
reset_state
out="$(run --when-enabled)"
rc=$?
[ "$rc" = 0 ] || fail 'a gated run with no config exits 0' 0 "$rc"
has 'no agent config is a no' "$out" 'not enabled for this box: no agent config; cannot ask the orchestrator; nothing done'
[ ! -s "$LOG" ] || fail 'nothing runs without a yes' '(no calls)' "$(cat "$LOG")"

AGENT_CONFIG="$HOME_DIR/.termag/agent.config.json"
mkdir -p "$HOME_DIR/.termag"
printf '{"termag_url":"wss://orch.example.test/termag/ws/agent?token=x","token":"tmag_test"}\n' > "$AGENT_CONFIG"
POLICY_URL='https://orch.example.test/termag/api/box-update/policy'
REPORT_URL='https://orch.example.test/termag/api/box-update/report'

# The orchestrator says no: one ask, nothing else.
reset_state
printf '{"enabled":false,"reason":"flag-off"}\n' > "$STATE/policy"
out="$(run --when-enabled)"
has 'a no is reported with its reason' "$out" 'not enabled for this box: the orchestrator says no (flag-off); nothing done'
has 'asks the policy endpoint derived from termag_url, token on stdin' "$(cat "$LOG")" "curl -sf -m 20 -K - $POLICY_URL [header = \"Authorization: Bearer tmag_test\"]"
got="$(grep -vc '^curl' "$LOG")"
[ "$got" = 0 ] || fail 'only curl runs on a no' 0 "$(cat "$LOG")"
lacks 'a no posts no report' "$(cat "$LOG")" 'box-update/report'
[ "$(head_of)" = "$(git -C "$ORIGIN" rev-parse main)" ] || fail 'the checkout is untouched on a no' "$(git -C "$ORIGIN" rev-parse main)" "$(head_of)"

# No answer (an unreachable or older orchestrator, a refused token): a no.
reset_state
echo 22 > "$STATE/policy-rc"
out="$(run --when-enabled)"
has 'a failed ask is a no' "$out" "not enabled for this box: could not ask $POLICY_URL (curl exit 22); nothing done"
got="$(grep -vc '^curl' "$LOG")"
[ "$got" = 0 ] || fail 'only curl runs when the ask fails' 0 "$(cat "$LOG")"

# An answer that is not JSON, or JSON without enabled === true: a no.
reset_state
printf 'Service Unavailable\n' > "$STATE/policy"
out="$(run --when-enabled)"
has 'an unreadable answer is a no' "$out" "not enabled for this box: unreadable answer from $POLICY_URL; nothing done"
reset_state
printf '{"enabled":"true"}\n' > "$STATE/policy"
out="$(run --when-enabled)"
has 'a string true is a no' "$out" 'not enabled for this box: the orchestrator says no; nothing done'

# A yes: the run proceeds (the opt-out marker still wins, checked earlier).
reset_state
out="$(run --when-enabled)"
has 'a yes is logged' "$out" 'enabled: the orchestrator says automatic updates are on for this box'
has 'the run goes on after a yes' "$(cat "$LOG")" 'reconcile --check'
has 'the yes was asked for' "$(cat "$LOG")" "curl -sf -m 20 -K - $POLICY_URL"

# --check --when-enabled on a no: nothing to report, exit 0.
reset_state
printf '{"enabled":false,"reason":"flag-off"}\n' > "$STATE/policy"
out="$(run --check --when-enabled)"
rc=$?
[ "$rc" = 0 ] || fail '--check on a no exits 0' 0 "$rc"
lacks '--check posts no report' "$(cat "$LOG")" 'box-update/report'
has '--check on a no says so' "$out" 'not enabled for this box: the orchestrator says no (flag-off); nothing done'

# A run by hand asks nobody.
reset_state
printf '{"enabled":false,"reason":"flag-off"}\n' > "$STATE/policy"
out="$(run)"
lacks 'a hand run does not ask' "$(cat "$LOG")" 'box-update/policy'
has 'a hand run proceeds' "$(cat "$LOG")" 'reconcile --check'
# ...but it reports its outcome like any update: nothing changed, so `current`.
has 'a hand run reports its outcome' "$(cat "$LOG")" "curl -s -m 5 -K - -o /dev/null -w %{http_code} -X POST $REPORT_URL"
has 'a current box reports current' "$(cat "$LOG")" '"outcome":"current"'
has 'the report carries each step' "$(cat "$LOG")" '"pull":"current","reconcile":"clean","deps":"unchanged","agent":"unchanged"'
has 'the report puts the token on stdin' "$(cat "$LOG")" '[header = "Authorization: Bearer tmag_test"]'

# ── a migration-only run (the agent's marker): reconcile on the checkout as it is ──
# The orchestrator's ask for a box already on the image commit must not move that box to main.
reset_state
echo 1 > "$STATE/drift"; touch "$STATE/url-reconciled"
age_all
before=$(head_of)
printf '{"enabled":true,"agentWsUrl":"wss://orch.example.test/termag/ws/agent"}\n' > "$STATE/policy"
upstream_change deploy/termag-status 'status-migrate' 'status for the migration test'
touch "$STATE/migrate"
out="$(run --when-enabled)"
[ "$(head_of)" = "$before" ] || fail 'a migration-only run does not pull' "$before" "$(head_of)"
has 'a migration-only run says it did not pull' "$out" 'pull: skipped: URL migration only'
has 'a migration-only run reconciles with the delivered URL' "$(cat "$LOG")" 'url-for-reconcile  [wss://orch.example.test/termag/ws/agent]'
has 'a migration-only run restarts the agent for the moved termag_url' "$(cat "$LOG")" 'systemctl --user restart termag-agent.service'
[ ! -e "$STATE/migrate" ] || fail 'the marker is consumed' '(gone)' "$(ls "$STATE/migrate")"
lacks 'a migration-only run installs no dependencies' "$(cat "$LOG")" 'npm'
rm -f "$STATE/url-reconciled"
# Without the marker the same box pulls.
reset_state
out="$(run --when-enabled)"
[ "$(head_of)" = "$(git -C "$ORIGIN" rev-parse main)" ] || fail 'without the marker the update pulls' "$(git -C "$ORIGIN" rev-parse main)" "$(head_of)"
# A run that stops before it acts (opted out, or the orchestrator says no) does not use up the marker.
reset_state
touch "$STATE/migrate"
touch "$HOME_DIR/.config/termag/no-auto-update"
out="$(run --when-enabled)"
rm -f "$HOME_DIR/.config/termag/no-auto-update"
[ -e "$STATE/migrate" ] || fail 'an opted-out run leaves the marker' '(present)' '(gone)'
printf '{"enabled":false,"reason":"flag-off"}\n' > "$STATE/policy"
out="$(run --when-enabled)"
[ -e "$STATE/migrate" ] || fail 'a run the orchestrator refuses leaves the marker' '(present)' '(gone)'
rm -f "$STATE/migrate"
# A run by hand (no --when-enabled) is not the start the marker was left for: it pulls, and leaves the marker alone.
reset_state
touch "$STATE/migrate"
upstream_change deploy/termag-status 'status-by-hand' 'status for the by-hand test'
out="$(run)"
[ "$(head_of)" = "$(git -C "$ORIGIN" rev-parse main)" ] || fail 'a run by hand pulls despite a marker' "$(git -C "$ORIGIN" rev-parse main)" "$(head_of)"
[ -e "$STATE/migrate" ] || fail 'a run by hand leaves the marker' '(present)' '(gone)'
rm -f "$STATE/migrate"
# A marker older than the start it was left for is stale: it is removed and the run pulls.
reset_state
touch -d '1 hour ago' "$STATE/migrate"
out="$(run --when-enabled)"
[ "$(head_of)" = "$(git -C "$ORIGIN" rev-parse main)" ] || fail 'a stale marker does not skip the pull' "$(git -C "$ORIGIN" rev-parse main)" "$(head_of)"
[ ! -e "$STATE/migrate" ] || fail 'a stale marker is removed' '(gone)' '(present)'
# --check leaves the marker for the run that acts.
reset_state
touch "$STATE/migrate"
out="$(run --check)"
[ -e "$STATE/migrate" ] || fail '--check leaves the marker' '(present)' '(gone)'
rm -f "$STATE/migrate"

# ── a deploy/-only change: pull + reconcile, no restart ─────────────────────
reset_state
echo 1 > "$STATE/drift"
before=$(head_of)
upstream_change deploy/termag-status 'status-v2' 'status v2'
out="$(run)"
[ "$(head_of)" = "$(git -C "$ORIGIN" rev-parse main)" ] || fail 'fast-forwards to origin/main' "$(git -C "$ORIGIN" rev-parse main)" "$(head_of)"
has 'logs the pull range' "$out" "pull: $(printf '%s' "$before" | cut -c1-12)..$(head_of | cut -c1-12) (1 commits)"
has 'reconcile reports the drift' "$out" 'DRIFT: termag-status'
has 'reconcile applies' "$out" 'reconciled: termag-status'
has 'reconcile is checked again' "$out" 'reconcile: clean'
got="$(grep -v -e '--trim-disk-cache' "$LOG" | grep -c '^reconcile')"
[ "$got" = 3 ] || fail 'reconcile: --check, apply, --check' 3 "$got"
has 'then the disk-cache trim' "$(cat "$LOG")" 'reconcile --trim-disk-cache'
lacks 'a deploy-only change does not restart the agent' "$(cat "$LOG")" 'restart'
has 'says why not' "$out" 'nothing it runs changed'

# ── an agent change: restart, with KillMode=process and no runner ───────────
reset_state
before_restart=$(head_of)
upstream_change agent/agent.js 'v2' 'agent v2'
out="$(run)"
has 'restarts the agent' "$(cat "$LOG")" 'systemctl --user restart termag-agent.service'
has 'names the changed file' "$out" 'restarted termag-agent.service (agent/agent.js changed since it started'
got="$(grep -c 'systemctl --user restart' "$LOG")"
[ "$got" = 1 ] || fail 'one restart' 1 "$got"
has 'an update that restarted reports updated' "$(cat "$LOG")" '"outcome":"updated"'
has 'the report names the pull and the restart' "$(cat "$LOG")" '"pull":"pulled:1","reconcile":"clean","deps":"unchanged","agent":"restarted"'
has 'the report carries the commits' "$(cat "$LOG")" "\"from\":\"$before_restart\",\"to\":\"$(head_of)\""
has 'the report is logged' "$out" 'report: posted (updated)'
reset_state
echo 404 > "$STATE/report-code"
out="$(run)"
has 'an orchestrator without the report route is named, and the run is unchanged' "$out" 'report: not posted: '"$REPORT_URL"' answered 404 (the orchestrator predates the report)'

# ── a reconcile that put the guest setup in place restarts the agent too ────
# (the agent reads its guest environment only at start, and only agent/ changes
# would otherwise restart it)
reset_state
echo 1 > "$STATE/drift"; touch "$STATE/guest-reconciled"
# An earlier test's pulls left the checkout newer than the agent's start; this one
# must find nothing changed, so the reconcile is the only reason left.
age_all
out="$(run)"
has 'a reconcile of the box marker or guest setup restarts the agent' "$(cat "$LOG")" 'systemctl --user restart termag-agent.service'
has 'names the reconciled guest setup as the reason' "$out" 'restarted termag-agent.service (the guest browser setup (reconciled this run; the agent reads its guest environment only at start)'
reset_state
age_all

# ── a reconcile that moved termag_url from the legacy URL restarts the agent ─
# The orchestrator's policy answer carries its box URL; the run hands it to
# termag-reconcile, and the agent (which reads termag_url only at start) is
# restarted by this same, separate unit.
reset_state
printf '{"enabled":true,"agentWsUrl":"wss://orch.example.test/termag/ws/agent"}\n' > "$STATE/policy"
echo 1 > "$STATE/drift"; touch "$STATE/url-reconciled"
age_all
out="$(run --when-enabled)"
has 'the delivered URL reaches reconcile --check' "$(cat "$LOG")" 'url-for-reconcile --check [wss://orch.example.test/termag/ws/agent]'
has 'the delivered URL reaches the reconcile itself' "$(cat "$LOG")" 'url-for-reconcile  [wss://orch.example.test/termag/ws/agent]'
has 'a moved termag_url restarts the agent' "$(cat "$LOG")" 'systemctl --user restart termag-agent.service'
has 'names termag_url as the reason' "$out" 'restarted termag-agent.service (termag_url (reconciled this run; the agent reads it only at start)'
rm -f "$STATE/url-reconciled"
# A reconcile that left a legacy config alone (its one-line notice) moved nothing: an unchanged
# agent is not restarted for it.
reset_state
printf '{"enabled":true,"agentWsUrl":"wss://orch.example.test/termag/ws/agent"}\n' > "$STATE/policy"
echo 1 > "$STATE/drift"; touch "$STATE/url-left"
age_all
out="$(run --when-enabled)"
has 'the notice reaches the log' "$out" 'left '
lacks 'a legacy config left alone does not restart the agent' "$(cat "$LOG")" 'systemctl --user restart termag-agent.service'
rm -f "$STATE/url-left"
# An answer without a URL, a no, and a run by hand deliver nothing, and the
# next run does not inherit an earlier answer's.
reset_state
out="$(run --when-enabled)"
lacks 'an answer without a URL delivers none' "$(cat "$LOG")" 'url-for-reconcile'
reset_state
printf '{"enabled":true,"agentWsUrl":"wss://orch.example.test/termag/ws/agent"}\n' > "$STATE/policy"
out="$(run)"
lacks 'a hand run delivers none' "$(cat "$LOG")" 'url-for-reconcile'
reset_state
age_all

# ── an agent running on another URL than its config restarts, until it has ──
# (agent/box-update.js writes the URL it connected with; the config's
# termag_url is read only at start, so an earlier run's held-back restart
# would otherwise be forgotten once the file was rewritten)
reset_state
age_all
CONFIG_URL='wss://orch.example.test/termag/ws/agent'
out="$(run)"
lacks 'no URL file (an older agent): no restart' "$(cat "$LOG")" 'restart'
printf '%s\n' "$CONFIG_URL" > "$STATE/agent-url"
out="$(run)"
lacks 'the running agent matches the config (query ignored): no restart' "$(cat "$LOG")" 'restart'
has 'and says nothing it runs changed' "$out" 'nothing it runs changed since it started'
# Rewritten config, restart postponed by a live cloud session...
reset_state
age_all
printf '%s\n' 'ws://agent.termag.example.com:3040/termag/ws/agent' > "$STATE/agent-url"
printf '%s\n' 'alice-webapp-agent' 'alice-claude-runner-s3-ord_1-r' > "$STATE/sessions"
out="$(run)"
lacks 'a differing URL postponed by a live runner does not restart' "$(cat "$LOG")" 'systemctl --user restart'
has 'the postponement names termag_url' "$out" 'termag_url (the running agent connected with ws://agent.termag.example.com:3040/termag/ws/agent'
has 'and the live session' "$out" 'deferring the restart while a Claude Code cloud session is live'
has 'a URL restart held back arms a retry' "$(cat "$LOG")" "systemd-run --user --quiet --collect --unit=termag-box-update-retry-"
has 'the retry only asks for the held-back restart, 30 minutes on' "$(cat "$LOG")" " --on-active=30min $CHECKOUT/deploy/termag-box-update --restart-only"
# A retry that cannot be armed does not fail the run.
reset_state
age_all
printf '%s\n' 'ws://agent.termag.example.com:3040/termag/ws/agent' > "$STATE/agent-url"
printf '%s\n' 'alice-webapp-agent' 'alice-claude-runner-s3-ord_1-r' > "$STATE/sessions"
echo 1 > "$STATE/systemd-run-rc"
out="$(run)"; rc=$?
[ "$rc" = 0 ] || fail 'a retry that cannot be armed does not fail the run' 0 "$rc"
# No URL difference: nothing held back for it, no retry.
reset_state
age_all
printf '%s\n' "$CONFIG_URL" > "$STATE/agent-url"
printf '%s\n' 'alice-webapp-agent' 'alice-claude-runner-s3-ord_1-r' > "$STATE/sessions"
out="$(run)"
lacks 'no URL difference: no retry armed' "$(cat "$LOG")" 'systemd-run'
# Back to the held-back case for the next-update check below.
reset_state
age_all
printf '%s\n' 'ws://agent.termag.example.com:3040/termag/ws/agent' > "$STATE/agent-url"
printf '%s\n' 'alice-webapp-agent' 'alice-claude-runner-s3-ord_1-r' > "$STATE/sessions"
out="$(run)"
# The update that itself rewrote termag_url (reconcile moved it; the agent has no URL file,
# or an agent/ file changed too) and is held back arms the retry as well.
reset_state
echo 1 > "$STATE/drift"; touch "$STATE/url-reconciled"
age_all
printf '%s\n' 'alice-webapp-agent' 'alice-claude-runner-s3-ord_1-r' > "$STATE/sessions"
out="$(run)"
has 'a rewrite held back by a live runner arms the retry' "$(cat "$LOG")" 'systemd-run --user --quiet --collect --unit=termag-box-update-retry-'
rm -f "$STATE/url-reconciled"
# --restart-only: no policy ask, no pull, no reconcile; restarts only for a URL difference.
reset_state
age_all
printf '%s\n' 'ws://agent.termag.example.com:3040/termag/ws/agent' > "$STATE/agent-url"
printf '{"enabled":false,"reason":"flag-off"}\n' > "$STATE/policy"
out="$(run --restart-only)"
has '--restart-only restarts an agent on another URL, flag off' "$(cat "$LOG")" 'systemctl --user restart termag-agent.service'
has '--restart-only names the URL' "$out" 'restarted termag-agent.service (termag_url (the running agent connected with ws://agent.termag.example.com:3040/termag/ws/agent'
lacks '--restart-only asks no policy' "$(cat "$LOG")" 'box-update/policy'
got="$(grep -c '^reconcile' "$LOG")"
[ "$got" = 0 ] || fail '--restart-only runs no reconcile' 0 "$(cat "$LOG")"
lacks '--restart-only pulls nothing' "$out" 'pull: current'
reset_state
age_all
printf '%s\n' "$CONFIG_URL" > "$STATE/agent-url"
touch "$CHECKOUT/agent/agent.js"
out="$(run --restart-only)"
lacks '--restart-only with the URL matching restarts nothing, even for a newer agent file' "$(cat "$LOG")" 'systemctl --user restart'
age_all
# An agent that predates the URL file: a config rewritten after the agent started counts as
# a difference (restart-only only), a config older than the agent does not.
reset_state
age_all
rm -f "$STATE/agent-url"
touch -d '2099-01-01 00:00:00 UTC' "$AGENT_CONFIG"
out="$(run --restart-only)"
has '--restart-only: no URL file and a config newer than the agent restarts it' "$(cat "$LOG")" 'systemctl --user restart termag-agent.service'
reset_state
age_all
rm -f "$STATE/agent-url"
touch -d "$OLD" "$AGENT_CONFIG"
out="$(run --restart-only)"
lacks '--restart-only: no URL file and a config older than the agent restarts nothing' "$(cat "$LOG")" 'systemctl --user restart'
# Stale agent dependencies (a failed install) block the retry as they block an update.
reset_state
age_all
printf '%s\n' 'ws://agent.termag.example.com:3040/termag/ws/agent' > "$STATE/agent-url"
WSPKG="$CHECKOUT/agent/node_modules/ws/package.json"; cp "$WSPKG" "$WORK/ws-package.json.bak"
printf '{"name":"ws","version":"0.0.1"}\n' > "$WSPKG"
out="$(run --restart-only)"
lacks '--restart-only with stale agent dependencies does not restart' "$(cat "$LOG")" 'systemctl --user restart'
has '--restart-only names the dependencies' "$out" 'dependencies did not install'
cp "$WORK/ws-package.json.bak" "$WSPKG"
age_all
# A no-op retry posts no report (the update's own report stands); a restart posts one.
reset_state
age_all
printf '%s\n' "$CONFIG_URL" > "$STATE/agent-url"
out="$(run --restart-only)"
lacks 'a --restart-only that does nothing posts no report' "$(cat "$LOG")" 'box-update/report'
reset_state
age_all
printf '%s\n' 'ws://agent.termag.example.com:3040/termag/ws/agent' > "$STATE/agent-url"
out="$(run --restart-only)"
has 'a --restart-only that restarts posts its report' "$(cat "$LOG")" 'box-update/report'
has 'and the report says updated' "$(cat "$LOG")" '"outcome":"updated"'
# An agent without the URL file, held back by a live runner, re-arms the retry too.
reset_state
age_all
rm -f "$STATE/agent-url"
touch -d '2099-01-01 00:00:00 UTC' "$AGENT_CONFIG"
printf '%s\n' 'alice-webapp-agent' 'alice-claude-runner-s3-ord_1-r' > "$STATE/sessions"
out="$(run --restart-only)"
has 'a held-back restart of an agent without the URL file re-arms the retry' "$(cat "$LOG")" 'termag-box-update --restart-only'
touch -d "$OLD" "$AGENT_CONFIG"
# Held back again, it re-arms itself.
reset_state
age_all
printf '%s\n' 'ws://agent.termag.example.com:3040/termag/ws/agent' > "$STATE/agent-url"
printf '%s\n' 'alice-webapp-agent' 'alice-claude-runner-s3-ord_1-r' > "$STATE/sessions"
out="$(run --restart-only)"
has '--restart-only held back by a live runner arms the next retry' "$(cat "$LOG")" 'termag-box-update --restart-only'
reset_state
age_all
printf '%s\n' 'ws://agent.termag.example.com:3040/termag/ws/agent' > "$STATE/agent-url"
printf '%s\n' 'alice-webapp-agent' 'alice-claude-runner-s3-ord_1-r' > "$STATE/sessions"
out="$(run)"
# ...the next update, nothing else changed, restarts it.
: > "$LOG"
printf '%s\n' 'alice-webapp-agent' > "$STATE/sessions"
out="$(run)"
has 'the next update restarts the agent for the URL' "$(cat "$LOG")" 'systemctl --user restart termag-agent.service'
has 'and says why' "$out" 'restarted termag-agent.service (termag_url (the running agent connected with ws://agent.termag.example.com:3040/termag/ws/agent'
# --check reports it as a restart that would happen.
: > "$LOG"
out="$(run --check)"
has '--check reports the URL restart' "$out" 'would restart termag-agent.service (termag_url'
lacks '--check restarts nothing' "$(cat "$LOG")" 'systemctl --user restart'
reset_state
age_all

# ── a clean --check's own output is shown, not dropped ─────────────────────
reset_state
echo 'termag-reconcile: no box marker, and other homes hold termag state; not writing it' > "$STATE/check-note"
out="$(run)"
has 'a clean --check still says what reconcile printed' "$out" 'not writing it'
reset_state

# The restarted agent is "newer" than the change now.
reset_state
date -u -d '+1 hour' '+%a %Y-%m-%d %H:%M:%S UTC' > "$STATE/start"
out="$(run)"
lacks 'no second restart once the agent is newer than the change' "$(cat "$LOG")" 'restart'
touch -d "$OLD" "$CHECKOUT/agent/agent.js"

# ── a test-only agent change does not restart ───────────────────────────────
reset_state
upstream_change agent/agent.test.js 'test-v2' 'agent test v2'
out="$(run)"
lacks 'agent tests do not restart the agent' "$(cat "$LOG")" 'restart'
touch -d "$OLD" "$CHECKOUT/agent/agent.test.js"

# ── the loaded unit changing counts too ─────────────────────────────────────
reset_state
printf 'unit-v2\n' > "$HOME_DIR/.config/systemd/user/termag-agent.service"
out="$(run)"
has 'a newer unit file restarts the agent' "$out" "restarted termag-agent.service ($HOME_DIR/.config/systemd/user/termag-agent.service changed"
touch -d "$OLD" "$HOME_DIR/.config/systemd/user/termag-agent.service"

# ── and so does a drop-in of it (termag-t3-install's TERMAG_T3_COMMAND) ─────
reset_state
dropin_dir="$HOME_DIR/.config/systemd/user/termag-agent.service.d"
mkdir -p "$dropin_dir"
printf '[Service]\nEnvironment=X=1\n' > "$dropin_dir/10-old.conf"
touch -d "$OLD" "$dropin_dir/10-old.conf"
echo "$dropin_dir/10-old.conf" > "$STATE/dropins"
out="$(run)"
lacks 'an old drop-in does not restart the agent' "$(cat "$LOG")" 'restart'
reset_state
printf '[Service]\nEnvironment=TERMAG_T3_COMMAND=/opt/termag-t3/bin/t3\n' > "$dropin_dir/t3.conf"
echo "$dropin_dir/10-old.conf $dropin_dir/t3.conf" > "$STATE/dropins"
out="$(run)"
has 'a newer drop-in restarts the agent' "$out" "restarted termag-agent.service ($dropin_dir/t3.conf changed"
touch -d "$OLD" "$dropin_dir/t3.conf"
reset_state
pkg_dir="$WORK/usr/lib/systemd/user/service.d"
mkdir -p "$pkg_dir"
printf '[Service]\nTimeoutStopFailureMode=abort\n' > "$pkg_dir/10-timeout-abort.conf"
echo "$pkg_dir/10-timeout-abort.conf $dropin_dir/10-old.conf $dropin_dir/t3.conf" > "$STATE/dropins"
out="$(run)"
lacks "a package's drop-in for every service does not restart the agent" "$(cat "$LOG")" 'restart'

# ── KillMode other than process: deferred to the next boot ──────────────────
reset_state
echo control-group > "$STATE/killmode"
upstream_change agent/agent.js 'v3' 'agent v3'
out="$(run)"
lacks 'no restart without KillMode=process' "$(cat "$LOG")" 'restart'
has 'says the restart waits for the next boot' "$out" 'KillMode=control-group, so a restart would kill the tmux server'

# ── a live Claude runner session defers the restart; the next run does it ───
reset_state
printf '%s\n' 'alice-webapp-agent' 'alice-webapp-ctrl' 'alice-claude-runner-s3-ord_1-r' > "$STATE/sessions"
out="$(run)"
lacks 'no restart while a runner session is live' "$(cat "$LOG")" 'restart'
has 'names the live session' "$out" 'deferring the restart while a Claude Code cloud session is live (alice-claude-runner-s3-ord_1-r'
reset_state
printf '%s\n' 'alice-webapp-agent' 'alice-webapp-ctrl' > "$STATE/sessions"
out="$(run)"
has 'the deferred restart happens on the next run, with no new pull' "$out" 'restarted termag-agent.service (agent/agent.js changed'
has 'that run pulled nothing' "$out" 'pull: current at'
touch -d "$OLD" "$CHECKOUT/agent/agent.js"

# ── a simple-UI chat turn is its own tmux session and outlives the restart ──
# (agent/chat-runner.js): it must not defer the restart as a runner does.
reset_state
printf '%s\n' 'alice-webapp-agent' 'alice-chat-mva9ab-x1y2-r' > "$STATE/sessions"
upstream_change agent/agent.js 'v4' 'agent v4'
out="$(run)"
lacks 'a chat turn defers nothing' "$out" 'deferring the restart'
has 'the restart happens with a chat turn live' "$out" 'restarted termag-agent.service (agent/agent.js changed'
touch -d "$OLD" "$CHECKOUT/agent/agent.js"

# ── an agent that is not running is not started ─────────────────────────────
reset_state
echo inactive > "$STATE/active"
upstream_change agent/agent.js 'v4' 'agent v4'
out="$(run)"
lacks 'an inactive agent is not restarted' "$(cat "$LOG")" 'restart'
has 'says the agent is inactive' "$out" 'termag-agent.service is inactive; nothing to restart'
touch -d "$OLD" "$CHECKOUT/agent/agent.js"

# ── stale dependencies: checked against the tree, installed beside it ───────
# The lockfile moves ws on; the tree still has the old one. A failed npm ci
# leaves that tree exactly as it was and blocks the restart; a successful one
# is swapped in whole, and the restart follows.
reset_state
echo 1 > "$STATE/npm-rc"
upstream_change agent/package-lock.json "$(lockfile 8.17.0)" 'deps v2'
out="$(run)"
has 'reports what is stale' "$out" 'ws: 8.16.0 installed, 8.17.0 locked'
has 'npm ci runs in a staging copy, not in agent/' "$(cat "$LOG")" "npm ci --omit=dev --no-audit --no-fund --loglevel=error (in $HOME_DIR/.termag/box-update/agent-deps."
has 'a failed install is reported' "$out" 'npm ci failed'
has 'a failed install makes the run failed, not deferred' "$(cat "$LOG")" '"outcome":"failed"'
has 'and the report says which step' "$(cat "$LOG")" '"deps":"failed","agent":"blocked:deps"'
[ "$(installed_version ws)" = 8.16.0 ] || fail 'a failed install leaves the live tree alone' 8.16.0 "$(installed_version ws)"
[ ! -e "$CHECKOUT/agent/node_modules.prev" ] || fail 'no leftover tree after a failed install' 'absent' 'node_modules.prev'
lacks 'a failed install blocks the restart' "$(cat "$LOG")" 'restart'
has 'and says so' "$out" 'dependencies did not install; not restarting'
reset_state
out="$(run)"
has 'the install is retried next run' "$(cat "$LOG")" 'npm ci'
has 'then reported' "$out" 'deps: agent dependencies installed'
[ "$(installed_version ws)" = 8.17.0 ] || fail 'the new tree is in place' 8.17.0 "$(installed_version ws)"
[ "$(installed_version node-pty)" = 1.0.0 ] || fail 'the rest of the tree came with it' 1.0.0 "$(installed_version node-pty)"
[ ! -e "$CHECKOUT/agent/node_modules.prev" ] || fail 'the previous tree is gone' 'absent' 'node_modules.prev'
[ -z "$(ls -d "$HOME_DIR"/.termag/box-update/agent-deps.* 2>/dev/null)" ] || fail 'the staging directory is removed' 'none' "$(ls -d "$HOME_DIR"/.termag/box-update/agent-deps.*)"
has 'and the restart follows' "$(cat "$LOG")" 'systemctl --user restart'
reset_state
out="$(run)"
lacks 'no npm when the tree matches the lockfile' "$(cat "$LOG")" 'npm'
touch -d "$OLD" "$CHECKOUT/agent/package-lock.json"

# A lockfile pulled by hand before the unit ever ran (the documented catch-up)
# is caught the same way, since nothing is inferred from the pull.
reset_state
upstream_change agent/package-lock.json "$(lockfile 8.18.0)" 'deps v3'
git -C "$CHECKOUT" pull -q --ff-only origin main
touch -d "$OLD" "$CHECKOUT/agent/package-lock.json"
out="$(run)"
has 'a hand-pulled lockfile is installed on the next run' "$(cat "$LOG")" 'npm ci'
[ "$(installed_version ws)" = 8.18.0 ] || fail 'and the tree follows it' 8.18.0 "$(installed_version ws)"
has 'the pull itself had nothing to do' "$out" 'pull: current at'
# Nothing tracked is newer than the agent here, but the process still has the
# old modules loaded: the install is a reason to restart by itself.
has 'a fresh install restarts the agent even with no newer tracked file' "$out" 'restarted termag-agent.service (agent/node_modules changed since it started'
has 'and the restart was issued' "$(cat "$LOG")" 'systemctl --user restart termag-agent.service'

# The same, with the restart deferred past a live runner: the next run finds
# the tree matching the lockfile and still restarts, because the installed
# directory is newer than the process.
reset_state
touch -d "$OLD" "$CHECKOUT/agent/node_modules"
upstream_change agent/package-lock.json "$(lockfile 8.19.0)" 'deps v4'
git -C "$CHECKOUT" pull -q --ff-only origin main
touch -d "$OLD" "$CHECKOUT/agent/package-lock.json"
printf '%s\n' 'alice-claude-runner-s2-ord_9-r' > "$STATE/sessions"
out="$(run)"
has 'deps installed while a runner is live' "$out" 'deps: agent dependencies installed'
has 'but the restart is deferred' "$out" 'deferring the restart while a Claude Code cloud session is live'
lacks 'no restart yet' "$(cat "$LOG")" 'restart'
reset_state
out="$(run)"
lacks 'the next run installs nothing' "$(cat "$LOG")" 'npm'
has 'and still restarts for the installed tree' "$out" 'restarted termag-agent.service (agent/node_modules changed since it started'

# A tree that is missing altogether is stale too.
reset_state
rm -rf "$CHECKOUT/agent/node_modules"
out="$(run)"
has 'a missing tree is reported' "$out" 'ws: missing, 8.19.0 locked'
[ "$(installed_version ws)" = 8.19.0 ] || fail 'and installed' 8.19.0 "$(installed_version ws)"

# ── --check reports and changes nothing ─────────────────────────────────────
reset_state
echo 1 > "$STATE/drift"
before=$(head_of)
upstream_change agent/agent.js 'v5' 'agent v5'
install_pkg ws 8.17.0
out="$(run --check)"
rc=$?
[ "$rc" = 1 ] || fail '--check exits 1 when an update would act' 1 "$rc"
has '--check says it would pull' "$out" 'pull: would fast-forward'
has '--check reports stale dependencies' "$out" 'ws: 8.17.0 installed, 8.19.0 locked'
has '--check would install them' "$out" 'deps: would install them'
has '--check counts the install as a reason to restart' "$out" 'would restart termag-agent.service (agent/node_modules changed since it started'
lacks '--check installs nothing' "$(cat "$LOG")" 'npm'
[ "$(installed_version ws)" = 8.17.0 ] || fail '--check leaves the tree alone' 8.17.0 "$(installed_version ws)"
[ "$(head_of)" = "$before" ] || fail '--check does not pull' "$before" "$(head_of)"
got="$(grep -c '^reconcile' "$LOG")"
[ "$got" = 1 ] || fail '--check runs only reconcile --check (no trim)' 1 "$got"
lacks '--check restarts nothing' "$(cat "$LOG")" 'restart'
out="$(run)"
touch -d "$OLD" "$CHECKOUT/agent/agent.js" "$CHECKOUT/agent/package-lock.json" "$CHECKOUT/agent/node_modules"
out="$(run --check)"
rc=$?
[ "$rc" = 0 ] || fail '--check exits 0 on a current box' 0 "$out"
touch -d "$OLD" "$CHECKOUT/agent/agent.js"

# ── a developer's checkout is left alone ────────────────────────────────────
reset_state
git -C "$CHECKOUT" checkout -q -b feature
upstream_change agent/agent.js 'v6' 'agent v6'
out="$(run)"
has 'a branch refuses the pull' "$out" "pull: skipped: on branch 'feature', not main"
has 'reconcile still runs' "$(cat "$LOG")" 'reconcile --check'
# The developer edits the agent on their branch, lockfile included: newer than
# the running agent, but theirs to install and restart. Nothing from a
# checkout the script would not pull runs here, lifecycle scripts included.
printf 'dev\n' > "$CHECKOUT/agent/agent.js"
lockfile 9.0.0 > "$CHECKOUT/agent/package-lock.json"
git -C "$CHECKOUT" commit -q -am 'dev edit'
reset_state
tree_before=$(installed_version ws)
out="$(run)"
lacks 'a branch never restarts the agent' "$(cat "$LOG")" 'restart'
has 'and says the owner decides' "$out" 'leaving the restart to the owner'
lacks 'a branch never gets npm ci' "$(cat "$LOG")" 'npm'
has 'and says the dependencies are left alone' "$out" "deps: left alone: on branch 'feature'"
[ "$(installed_version ws)" = "$tree_before" ] || fail 'the tree is untouched on a branch' "$tree_before" "$(installed_version ws)"
git -C "$CHECKOUT" checkout -q main
git -C "$CHECKOUT" branch -q -D feature
age_all

reset_state
printf 'local edit\n' >> "$CHECKOUT/deploy/termag-status"
out="$(run)"
has 'a dirty tree refuses the pull' "$out" 'pull: skipped: the working tree has local changes'
git -C "$CHECKOUT" checkout -q -- deploy/termag-status

reset_state
git -C "$CHECKOUT" checkout -q --detach
out="$(run)"
has 'a detached HEAD refuses the pull' "$out" 'pull: skipped: detached HEAD'
git -C "$CHECKOUT" checkout -q main

reset_state
git -C "$CHECKOUT" commit -q --allow-empty -m 'local commit on main'
out="$(run)"
has 'a diverged main is not pulled' "$out" 'main has diverged from origin/main'
git -C "$CHECKOUT" reset -q --hard HEAD~1
age_all
# origin/main moved on (agent v6) while the box was refusing; a plain run catches up.
reset_state
out="$(run)"
has 'catches up once main is clean again' "$out" '(1 commits)'
[ "$(head_of)" = "$(git -C "$ORIGIN" rev-parse main)" ] || fail 'is current afterwards' "$(git -C "$ORIGIN" rev-parse main)" "$(head_of)"
touch -d "$OLD" "$CHECKOUT/agent/agent.js"

reset_state
git -C "$CHECKOUT" remote rename origin upstream
out="$(run)"
has 'no origin refuses the pull' "$out" 'pull: skipped: no origin remote'
git -C "$CHECKOUT" remote rename upstream origin

reset_state
chmod 555 "$CHECKOUT/.git"
out="$(run)"
chmod 755 "$CHECKOUT/.git"
if [ "$(id -u)" != 0 ]; then
  has 'an unwritable checkout refuses the pull' "$out" 'is not writable by'
fi

# ── Claude Code hooks (step 2b) ─────────────────────────────────────────────
SETTINGS="$HOME_DIR/.claude/settings.json"
reset_state
rm -f "$SETTINGS"
out="$(run)"
has 'no settings file: nothing to update' "$out" 'hooks: no '"$SETTINGS"'; nothing to update'
lacks 'and the updater is not asked' "$(cat "$LOG")" 'hooks-update'
has 'and the report says absent' "$(cat "$LOG")" '"hooks":"absent"'

mkdir -p "$HOME_DIR/.claude"; printf '{"hooks":{}}\n' > "$SETTINGS"
reset_state
out="$(run)"
has 'current hooks are checked' "$(cat "$LOG")" "hooks-update --check checkout=$CHECKOUT settings=$SETTINGS"
lacks 'and not applied' "$(cat "$LOG")" 'hooks-update apply'
has 'and say so' "$out" 'hooks: Claude Code hooks are current'
has 'and the report says current' "$(cat "$LOG")" '"hooks":"current"'

reset_state
echo behind > "$STATE/hooks"
out="$(run --check)"
rc=$?
[ "$rc" = 1 ] || fail '--check exits 1 when the hooks are behind' 1 "$rc"
lacks '--check does not apply the hooks' "$(cat "$LOG")" 'hooks-update apply'
has 'and says the hooks are behind (--check posts no report)' "$out" 'hooks: behind the checkout'

reset_state
mv "$STUB/hooks-update" "$STUB/hooks-update.off"
out="$(run)"
has 'no updater installed is reported' "$out" 'hooks: no termag-hooks-update at'
has 'and the report says missing' "$(cat "$LOG")" '"hooks":"missing"'
mv "$STUB/hooks-update.off" "$STUB/hooks-update"

reset_state
echo behind > "$STATE/hooks"
out="$(run)"
has 'behind hooks are applied with the checkout' "$(cat "$LOG")" "hooks-update apply checkout=$CHECKOUT settings=$SETTINGS"
has 'and the updater output is shown' "$out" 'updated settings.json'
has 'and the report says updated' "$(cat "$LOG")" '"hooks":"updated"'
has 'and the outcome stays current (no restart)' "$(cat "$LOG")" '"outcome":"current"'

reset_state
echo behind > "$STATE/hooks"; echo 1 > "$STATE/hooks-apply-rc"
out="$(run)"
has 'a failed apply is reported' "$out" 'hooks: termag-hooks-update exited 1'
has 'and fails the outcome' "$(cat "$LOG")" '"outcome":"failed"'
has 'naming the step' "$(cat "$LOG")" '"hooks":"failed"'

reset_state
echo broken > "$STATE/hooks"
out="$(run)"
has 'a settings file the updater refuses is a failure' "$out" 'hooks: termag-hooks-update --check exited 2'
lacks 'and nothing is applied' "$(cat "$LOG")" 'hooks-update apply'

reset_state
echo behind > "$STATE/hooks"
git -C "$CHECKOUT" checkout -q -b hooks-branch
out="$(run)"
lacks 'a developer checkout never touches the hooks' "$(cat "$LOG")" 'hooks-update'
has 'and the report says skipped' "$(cat "$LOG")" '"hooks":"skipped"'
git -C "$CHECKOUT" checkout -q main
git -C "$CHECKOUT" branch -q -D hooks-branch
rm -f "$SETTINGS"

# A disappeared/broken runtime must never turn an update into an outage, even
# without a lockfile (the dependency check alone is not a startup preflight).
for lock in present absent; do
  reset_state
  age_all
  touch "$CHECKOUT/agent/agent.js"
  if [ "$lock" = absent ]; then
    mv "$CHECKOUT/agent/package-lock.json" "$WORK/saved-lock"
    git -C "$CHECKOUT" update-index --assume-unchanged agent/package-lock.json
  fi
  cp "$STUB/node" "$WORK/saved-node"
  printf '#!/bin/sh\nexit 127\n' > "$STUB/node"
  out="$(run)"
  lacks "no restart with unusable Node and $lock lockfile" "$(cat "$LOG")" 'systemctl --user restart'
  has "reports blocked Node with $lock lockfile" "$(cat "$LOG")" '"agent":"blocked:node"'
  has 'Node failure needs attention now' "$(cat "$LOG")" '"outcome":"failed"'
  lacks 'unusable Node does not trigger npm' "$(cat "$LOG")" 'npm ci'
  : > "$LOG"
  out="$(run --check)"
  lacks '--check does not promise an unsafe restart' "$out" 'would restart'
  lacks '--check with no runtime never restarts' "$(cat "$LOG")" 'systemctl --user restart'
  mv "$WORK/saved-node" "$STUB/node"
  if [ "$lock" = absent ]; then
    mv "$WORK/saved-lock" "$CHECKOUT/agent/package-lock.json"
    git -C "$CHECKOUT" update-index --no-assume-unchanged agent/package-lock.json
  fi
done
reset_state
out="$(run)"
has 'restart resumes after Node is restored' "$(cat "$LOG")" 'systemctl --user restart'
age_all

# A reconciler can install the new file but fail to reload systemd. Checking
# the file on disk would miss the old ExecStart that the restart would use.
reset_state
touch "$CHECKOUT/agent/agent.js"
echo '/bin/bash -c source-nvm-and-exec-node' > "$STATE/execstart"
out="$(run)"
lacks 'old loaded launcher blocks restart' "$(cat "$LOG")" 'systemctl --user restart'
has 'old launcher failure is reported' "$(cat "$LOG")" '"agent":"blocked:launcher"'
has 'old launcher needs attention now' "$(cat "$LOG")" '"outcome":"failed"'
reset_state
out="$(run)"
has 'a successfully reloaded launcher permits the pending restart' "$(cat "$LOG")" 'systemctl --user restart'
reset_state
# systemd's property retains variables for expansion at process start.
echo 'argv[]=/bin/bash -c exec /bin/bash "$HOME/src/termag/agent/run-node.sh" "$HOME/src/termag/agent/agent.js"' > "$STATE/execstart"
out="$(run)"
has 'the shipped launcher with literal HOME is recognized' "$(cat "$LOG")" 'systemctl --user restart'
age_all

# ── a nearly full disk ────────────────────────────────────────────
# A full root fails the fetch ("failed to write object", pull=fetch-failed),
# and the trim step 2 starts came too late to help. Step 0b trims first. git's
# fetch is wrapped here to fail like a full disk while $STATE/full exists; the
# reconcile stub's waited trim removes it when it frees space.
FULL_STUB="$WORK/full-stub"
mkdir -p "$FULL_STUB" "$WORK/not-tmpfs"
REAL_GIT=$(command -v git)
cat > "$FULL_STUB/git" <<GITEOF
#!/bin/sh
case " \$* " in
  *' fetch '*)
    echo 'git fetch' >> "\$LOG"
    if [ -e "\$STATE/full" ]; then
      echo 'error: unable to create temporary file: No space left on device' >&2
      echo 'fatal: failed to write object' >&2
      exit 128
    fi ;;
esac
exec "$REAL_GIT" "\$@"
GITEOF
chmod 755 "$FULL_STUB/git"
run_full() {
  (PATH="$FULL_STUB:$PATH"; TERMAG_TMPFS_DIRS="$WORK/not-tmpfs /dev/shm"; export PATH TERMAG_TMPFS_DIRS; run "$@")
}
shm_is_tmpfs=
[ "$(stat -f -c %T /dev/shm 2>/dev/null)" = tmpfs ] && shm_is_tmpfs=1
first12() { printf '%s' "$1" | cut -c1-12; }

# Plenty of space: no step 0b.
reset_state
out="$(run_full)"
lacks 'no low-disk step with space to spare' "$out" 'disk:'
lacks 'and no waited trim' "$(cat "$LOG")" '--wait'
lacks 'and no disk in the report' "$(cat "$LOG")" '"disk":'

# 0.5 GiB free, which the trim takes to 40: trimmed first, then the pull goes through.
reset_state
echo 524288 > "$STATE/df-avail"
echo 41943040 > "$STATE/trim-frees"
touch "$STATE/full"
upstream_change deploy/termag-status 'status-full-1' 'a change a full box needs'
before_full=$(head_of)
out="$(run_full)"
has 'a nearly full disk is noticed' "$out" 'disk: 0.5 GiB free (1% used), under 2 GiB or at 95%; trimming the Bazel disk cache before the pull'
has 'the trim is waited for' "$(cat "$LOG")" 'reconcile --trim-disk-cache --wait 300'
has 'its outcome is logged' "$out" '  disk-cache trim: finished after 3s'
has 'and the space after it' "$out" 'disk: 40.0 GiB free now'
trim_at=$(grep -n -e '--wait 300' "$LOG" | head -1 | cut -d: -f1)
fetch_at=$(grep -n '^git fetch' "$LOG" | head -1 | cut -d: -f1)
if [ -z "$trim_at" ] || [ -z "$fetch_at" ] || [ "$trim_at" -ge "$fetch_at" ]; then
  fail 'the trim comes before the fetch' 'trim line < fetch line' "trim=$trim_at fetch=$fetch_at"
fi
has 'then the pull goes through' "$out" "pull: $(first12 "$before_full")..$(first12 "$(git -C "$ORIGIN" rev-parse main)")"
[ "$(head_of)" = "$(git -C "$ORIGIN" rev-parse main)" ] || fail 'the full box pulled' "$(git -C "$ORIGIN" rev-parse main)" "$(head_of)"
has 'and the report says pulled' "$(cat "$LOG")" '"pull":"pulled:1"'
has 'and that the trim was enough, with the space before and after' "$(cat "$LOG")" '"disk":"trimmed","diskFreeBeforeMiB":512,"diskFreeAfterMiB":40960,"diskUsedPct":1'
has 'the waited trim is handed the reclaim threshold' "$(cat "$LOG")" 'trim-env TERMAG_LOW_DISK_PCT=95'
if [ -n "$shm_is_tmpfs" ]; then
  has 'the trim got a tmpfs TMPDIR' "$(cat "$LOG")" 'trim-env TMPDIR=/dev/shm'
  has 'and the run says where its temporary files go' "$out" "disk: this run's temporary files go to /dev/shm (tmpfs)"
fi
got="$(grep -c '^reconcile --trim-disk-cache$' "$LOG")"
[ "$got" = 1 ] || fail "step 2's plain trim still follows (a no-op while the waited one runs)" 1 "$got"

# Full of something the trim can't free: the fetch fails as before, and the report says so.
reset_state
echo 524288 > "$STATE/df-avail"
touch "$STATE/full"
upstream_change deploy/termag-status 'status-full-2' 'another change'
out="$(run_full)"
has 'trimmed first here too' "$(cat "$LOG")" 'reconcile --trim-disk-cache --wait 300'
has 'the fetch still fails on a disk the trim could not free' "$out" 'pull: fetch failed'
has 'and the report says fetch-failed' "$(cat "$LOG")" '"outcome":"failed","pull":"fetch-failed"'
has 'and still-low' "$(cat "$LOG")" '"disk":"still-low","diskFreeBeforeMiB":512,"diskFreeAfterMiB":512'

# At 96 % used with 5 GiB free (the boxes the gauge showed): 0b runs on the
# percentage alone, and a reclaim that frees space reports reclaimed.
reset_state
echo 5242880 > "$STATE/df-avail"
echo 96 > "$STATE/df-used"
echo frees > "$STATE/reclaim"
out="$(run_full)"
has 'a disk at 96% takes step 0b though it has 5 GiB free' "$out" 'disk: 5.0 GiB free (96% used), under 2 GiB or at 95%'
has "the reclaim's lines are logged" "$out" '  disk-reclaim: freed 15360 MiB; 85% used, 20480 MiB free'
has 'and the report says reclaimed' "$(cat "$LOG")" '"disk":"reclaimed","diskFreeBeforeMiB":5120,"diskFreeAfterMiB":20480,"diskUsedPct":85'

# Only the Bazel hygiene freed it (stale output bases): reclaimed too, and the
# waited trim is told it runs for a box update.
reset_state
echo 5242880 > "$STATE/df-avail"
echo 96 > "$STATE/df-used"
echo hygiene-frees > "$STATE/reclaim"
out="$(run_full)"
has "the hygiene's lines are logged" "$out" '  bazel-hygiene: freed 15360 MiB (reclaim tier from 96% used)'
has 'a run the hygiene freed reports reclaimed' "$(cat "$LOG")" '"disk":"reclaimed"'
has 'the hygiene is told it runs for a box update' "$(cat "$LOG")" 'trim-env TERMAG_HYGIENE_TRIGGER=box-update'

# No passwordless sudo: nothing reclaimed, and the report says why.
reset_state
echo 524288 > "$STATE/df-avail"
echo 99 > "$STATE/df-used"
echo no-sudo > "$STATE/reclaim"
out="$(run_full)"
has 'a box without sudo reports still-low:no-sudo' "$(cat "$LOG")" '"disk":"still-low:no-sudo"'

# A reclaim skipped for want of the box marker, or off a launched box, says so
# too, so the fleet can tell it from one that ran and freed too little.
for why in no-marker not-launched; do
  reset_state
  echo 524288 > "$STATE/df-avail"
  echo 99 > "$STATE/df-used"
  echo "$why" > "$STATE/reclaim"
  out="$(run_full)"
  has "a skipped reclaim reports still-low:$why" "$(cat "$LOG")" "\"disk\":\"still-low:$why\""
done

# TERMAG_LOW_DISK_PCT moves the percentage gate.
reset_state
echo 5242880 > "$STATE/df-avail"
echo 96 > "$STATE/df-used"
out="$(TERMAG_LOW_DISK_PCT=98 run_full)"
lacks 'at 96% under a 98% gate there is no step 0b' "$out" 'disk:'
lacks 'and no disk in the report' "$(cat "$LOG")" '"disk":'

# The threshold and the wait come from the environment; a value that is not a number is the default.
reset_state
echo 3145728 > "$STATE/df-avail"
out="$(TERMAG_LOW_DISK_GIB=4 TERMAG_LOW_DISK_TRIM_WAIT=20 run_full)"
has 'TERMAG_LOW_DISK_GIB raises the threshold' "$out" 'disk: 3.0 GiB free (1% used), under 4 GiB'
has 'TERMAG_LOW_DISK_TRIM_WAIT sets the wait' "$(cat "$LOG")" 'reconcile --trim-disk-cache --wait 20'
reset_state
echo 3145728 > "$STATE/df-avail"
out="$(TERMAG_LOW_DISK_GIB=lots run_full)"
lacks 'a threshold that is not a number is the 2 GiB default' "$out" 'disk:'

# --check says what an update would do, trims nothing, and counts the trim as
# something to do (exit 1) on a box that is otherwise current (Devin, #2175).
reset_state
run_full >/dev/null
reset_state
echo 524288 > "$STATE/df-avail"
out="$(run_full --check)"
rc=$?
has '--check names the low disk' "$out" 'disk: 0.5 GiB free (1% used); an update would trim the Bazel disk cache before its pull'
lacks '--check starts no trim' "$(cat "$LOG")" '--trim-disk-cache'
[ "$rc" = 1 ] || fail '--check exits 1 when only the low-disk trim is pending' 1 "$rc"
reset_state
out="$(run_full --check)"
rc=$?
[ "$rc" = 0 ] || fail '--check on the same current box with room to spare exits 0' 0 "$rc ($out)"

# ── argument handling ───────────────────────────────────────────────────────
run --nope >/dev/null 2>&1
rc=$?
[ "$rc" = 2 ] || fail 'unknown flag exits 2' 2 "$rc"

if [ "$failures" -eq 0 ]; then
  echo 'PASS: pull guards, reconcile, Claude hooks, agent restart gating, deps, --check, --when-enabled, a nearly full disk'
  exit 0
fi
echo "$failures failure(s)"
exit 1
