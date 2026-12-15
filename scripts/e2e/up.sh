#!/usr/bin/env bash
# Start the local end-to-end stack: a private Postgres, the backend (schema
# synced with the production db:push step), the Vite frontend, and N stand-in
# boxes. Each box is agent/agent.js with its own temp HOME and tmux server,
# registered through the real "external box" API. All state lives under one
# `mktemp -d` root; scripts/e2e/down.sh removes it. Guide: docs/e2e-stack.md.
#
# Env: E2E_BOXES (2), E2E_PORT (3040; the box network takes E2E_PORT+1),
#      E2E_FRONTEND_PORT (5174),
#      E2E_PG_PORT (55432), E2E_EMAIL (e2e@termag.local), E2E_PG_BIN (else an
#      installed server, else PGDG's unpacked into the e2e cache; E2E_PG_MAJOR), and the
#      opt-in fakes listed in scripts/e2e/fakes/fakes.sh. E2E_WATCH=1 restarts
#      the backend on source changes (tsx watch).
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../.." && pwd)
# shellcheck source-path=SCRIPTDIR
. "$here/lib.sh"

BOXES=${E2E_BOXES:-2}
PORT=${E2E_PORT:-3040}
BOX_NET_PORT=$((PORT + 1))
FRONTEND_PORT=${E2E_FRONTEND_PORT:-5174}
PG_PORT=${E2E_PG_PORT:-55432}
EMAIL=${E2E_EMAIL:-e2e@termag.local}
USER_NAME=$(id -un)
# shellcheck source-path=SCRIPTDIR
. "$here/fakes/fakes.sh"

case $BOXES in ''|*[!0-9]*|0) die "E2E_BOXES must be a positive integer, got '$BOXES'" ;; esac

if existing=$(e2e_root); then
  die "a stack is already up at $existing; run 'make e2e-down' first"
fi
rm -f "$E2E_POINTER"

for c in node npm tmux jq curl git; do
  command -v "$c" >/dev/null 2>&1 || die "missing '$c' (see .cursor/install.sh for the package list)"
done
command -v setsid >/dev/null 2>&1 || command -v perl >/dev/null 2>&1 || die "missing 'setsid' (or perl, which stands in for it)"
PG_BIN=$(pg_bindir) PG_LIB=''
if [ ! -x "$PG_BIN/initdb" ] && [ -z "${E2E_PG_BIN:-}" ]; then
  # No server installed (a box that never ran .cursor/install.sh): unpack
  # PGDG's, the major of the psql that is here (16 if none), once per box.
  # `|| true`: with no psql the pipeline fails, and errexit would exit here
  # silently instead of falling back to 16.
  pg_major=${E2E_PG_MAJOR:-$({ psql --version 2>/dev/null || true; } | sed -n 's/^psql (PostgreSQL) \([0-9]*\).*/\1/p')}
  pg_major=${pg_major:-16}
  if [ -x "$(pg_cache_dir "$pg_major")/root/usr/lib/postgresql/$pg_major/bin/initdb" ]; then
    log "no PostgreSQL server installed; using PGDG's PostgreSQL $pg_major unpacked under $(pg_cache_dir "$pg_major")"
  else
    log "no PostgreSQL server installed; unpacking PGDG's PostgreSQL $pg_major under $(pg_cache_dir "$pg_major") (signature-checked; nothing is installed)"
  fi
  pg_got=$(pg_fetch "$pg_major") || die "could not unpack PostgreSQL $pg_major from PGDG (above); install postgresql or set E2E_PG_BIN"
  PG_BIN=$(sed -n 1p <<<"$pg_got") PG_LIB=$(sed -n 2p <<<"$pg_got")
fi
[ -x "$PG_BIN/initdb" ] || die "no PostgreSQL server binaries found; install postgresql or set E2E_PG_BIN"
# Inside a stand-in box (a box running termag's own environment file, whose
# run is this stack), `tmux` is that box's wrapper, which
# would start this stack's servers with the outer box's environment; box.sh
# hands its boxes the real binary as E2E_REAL_TMUX.
REAL_TMUX=${E2E_REAL_TMUX:-$(command -v tmux)}
if [ "$(id -u)" = 0 ]; then
  log "warning: running as root, which ignores directory modes: a tmux started outside a box's bin/tmux CAN start that box's server here."
  log "warning: only the isolation check (make e2e-status) and termag-status's own e2e guard stand between such a server and your real orchestrator (docs/e2e-stack.md, \"Isolation\")."
fi

port_in_use() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
for p in "$PORT" "$BOX_NET_PORT" "$FRONTEND_PORT" "$PG_PORT"; do
  if port_in_use "$p"; then die "port $p is in use; set E2E_PORT (which also takes the next port) / E2E_FRONTEND_PORT / E2E_PG_PORT"; fi
done
fakes_check

for d in backend frontend agent; do
  # Also when the lockfile is newer than the last install (npm's own .package-lock.json): a new dependency.
  if [ "$repo/$d/package-lock.json" -nt "$repo/$d/node_modules/.package-lock.json" ]; then
    log "installing $d dependencies"
    npm --prefix "$repo/$d" ci --no-audit --no-fund
  fi
done
ROOT=$(mktemp -d "${TMPDIR:-/tmp}/termag-e2e.XXXXXX")
mkdir -p "$ROOT"/{logs,pids,cmds,tmp,boxes,pg,orchestrator-home}
printf '%s\n' "$ROOT" > "$ROOT/.termag-e2e"
# Box PATHs are built from these, not from yours (docs/e2e-stack.md, "Isolation").
link_box_tools "$ROOT/bin"
fakes_box_chromium
printf '%s\n' "$ROOT" > "$E2E_POINTER"

on_exit() {
  local code=$?
  [ "$code" -eq 0 ] && return
  log "startup failed; last lines of each log:"
  for f in "$ROOT"/logs/*.log; do
    [ -f "$f" ] && { echo "--- $f"; tail -n 20 "$f"; }
  done
  if [ -z "${E2E_KEEP_ON_FAILURE:-}" ]; then
    log "tearing down (set E2E_KEEP_ON_FAILURE=1 to keep $ROOT)"
    bash "$here/down.sh" || true
  fi
}
trap on_exit EXIT

# Children start from an empty environment so nothing from the caller's shell
# (AWS, Slack, box-provisioning config) reaches the stack.
base_env=(
  "HOME=$ROOT/orchestrator-home" "USER=$USER_NAME" "LOGNAME=$USER_NAME"
  "PATH=$PATH" "LANG=${LANG:-C.UTF-8}" "TMPDIR=$ROOT/tmp" "TERMAG_E2E_ROOT=$ROOT"
)

wait_http() {
  local url=$1 name=$2 i
  for i in $(seq 1 120); do
    curl -sf -o /dev/null "$url" && return 0
    kill -0 "$(cat "$ROOT/pids/$name.pid")" 2>/dev/null || die "$name exited during startup (logs/$name.log)"
    sleep 0.5
  done
  die "$name did not answer $url within 60s"
}

cat >"$ROOT/stack.env" <<EOF
REPO=$repo
PG_BIN=$PG_BIN
PG_LIB=$PG_LIB
PORT=$PORT
BOX_NET_PORT=$BOX_NET_PORT
FRONTEND_PORT=$FRONTEND_PORT
PG_PORT=$PG_PORT
BOXES=$BOXES
EOF
fakes_record

log "generating the Prisma client"
(cd "$repo/backend" && env -i "${base_env[@]}" CHECKPOINT_DISABLE=1 node_modules/.bin/prisma generate) >"$ROOT/logs/prisma-generate.log" 2>&1 \
  || die "prisma generate failed (logs/prisma-generate.log)"

log "starting postgres on 127.0.0.1:$PG_PORT"
env -i "${base_env[@]}" ${PG_LIB:+"LD_LIBRARY_PATH=$PG_LIB"} "$PG_BIN/initdb" -D "$ROOT/pg/data" -U termag --auth=trust -E UTF8 >"$ROOT/logs/initdb.log"
env -i "${base_env[@]}" ${PG_LIB:+"LD_LIBRARY_PATH=$PG_LIB"} "$PG_BIN/pg_ctl" -D "$ROOT/pg/data" -l "$ROOT/logs/postgres.log" -w \
  -o "-p $PG_PORT -k $ROOT/pg -c listen_addresses=127.0.0.1" start >/dev/null
env -i "${base_env[@]}" ${PG_LIB:+"LD_LIBRARY_PATH=$PG_LIB"} "$PG_BIN/createdb" -h 127.0.0.1 -p "$PG_PORT" -U termag termag

umask 077
cat >"$ROOT/backend.env" <<EOF
NODE_ENV=development
PORT=$PORT
BIND_HOST=127.0.0.1
BASE_PATH=/termag
FRONTEND_URL=http://localhost:$FRONTEND_PORT
DATABASE_URL=postgresql://termag@127.0.0.1:$PG_PORT/termag
SESSION_SECRET=$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("hex"))')
AUTH_MODE=local
ALLOWED_USERS=$EMAIL:$USER_NAME
LOCAL_SESSIONS_ENABLED=false
AGENT_WS_URL=ws://127.0.0.1:$PORT/termag/ws/agent
TMUX_POLLER_USAGE_FILE=$ROOT/tmux-poller-usage.json
CHECKPOINT_DISABLE=1
# The orgs PR reads and checkouts are limited to (empty by default): the
# fixtures' repositories live in these two.
GITHUB_REPO_ORGS=example-org,example-team
EOF
# E2E_OPERATON=1: the engine `make operaton-up` runs (docs/e2e-stack.md).
if [ "${E2E_OPERATON:-}" = 1 ]; then
  operaton_env="${OPERATON_LOCAL_ENV:-$HOME/.cache/termag-operaton/env}"
  [ -s "$operaton_env" ] || die "E2E_OPERATON=1: run \`make operaton-up\` first (no $operaton_env)"
  grep -E '^OPERATON_(URL|REST_PASSWORD)=' "$operaton_env" >>"$ROOT/backend.env"
fi
umask 022
fakes_before_backend
backend_env=("${base_env[@]}" "DOTENV_CONFIG_PATH=$ROOT/backend.env")

log "syncing the schema (npm run db:push equivalent)"
(cd "$repo/backend" && env -i "${backend_env[@]}" "${dbpush_extra[@]}" node_modules/.bin/tsx src/scripts/dbPush.ts) >"$ROOT/logs/db-push.log" 2>&1 \
  || die "schema sync failed (logs/db-push.log)"
fakes_after_schema

# E2E_WATCH=1: the backend restarts by itself when its source changes (tsx
# watch), for working on it with the stack up. A restart drops the stack's
# sockets (boxes and browsers reconnect) and, without KMS, re-keys CLI access
# tokens, which clients refresh with their device token.
backend_cmd=(node_modules/.bin/tsx src/index.ts)
[ "${E2E_WATCH:-}" = 1 ] && backend_cmd=(node_modules/.bin/tsx watch --clear-screen=false src/index.ts)
log "starting the backend on 127.0.0.1:$PORT$([ "${E2E_WATCH:-}" = 1 ] && echo ', restarting on source changes')"
start_daemon backend "$repo/backend" env -i "${backend_env[@]}" "${backend_extra[@]}" "${backend_cmd[@]}"
wait_http "http://127.0.0.1:$PORT/termag/health" backend
fakes_after_backend

# Boxes reach the stack through box-network.mjs, so the backend sees them
# from another address, as it sees real boxes (docs/e2e-stack.md).
read -r box_scheme box_host box_upstream <<<"$box_front_door"
log "starting the box network on 127.0.0.1:$BOX_NET_PORT (boxes appear as 127.0.0.2)"
start_daemon box-network "$here" env -i "${base_env[@]}" node box-network.mjs "$BOX_NET_PORT" "$box_upstream"
for _ in $(seq 1 40); do port_in_use "$BOX_NET_PORT" && break; sleep 0.25; done
port_in_use "$BOX_NET_PORT" || die "the box network did not listen on $BOX_NET_PORT (logs/box-network.log)"
agent_ws_url="$box_scheme://$box_host:$BOX_NET_PORT/termag/ws/agent"
# The only origins a stand-in box's termag-status may post to: the box
# network, the backend, and with E2E_TLS the TLS front (docs/e2e-stack.md,
# "Isolation").
{
  printf '%s://%s:%s\n' "${box_scheme/ws/http}" "$box_host" "$BOX_NET_PORT"
  printf 'http://127.0.0.1:%s\n' "$PORT"
  [ -z "$FAKE_TLS" ] || printf 'https://localhost:%s\n' "$TLS_PORT"
} >"$ROOT/status-origins"

log "starting the frontend on localhost:$FRONTEND_PORT"
start_daemon frontend "$repo/frontend" env -i "${base_env[@]}" \
  "E2E_BACKEND_URL=http://127.0.0.1:$PORT" "E2E_VITE_CACHE_DIR=$ROOT/vite-cache" \
  node_modules/.bin/vite --config vite.e2e.config.ts --port "$FRONTEND_PORT" --strictPort
wait_http "http://localhost:$FRONTEND_PORT/termag/" frontend

# Everything box.sh needs to start a box later, including one the EC2 launch
# fake starts after up.sh has exited.
{
  declare -p ROOT REAL_TMUX EMAIL agent_ws_url base_env box_extra
  declare -p FAKE_CODEX_GENUI FAKE_CLAUDE CLAUDE_SIGNED_IN FAKE_GITHUB GITHUB_PORT TMUX_FAULTS CLAUDE_BIN CLAUDE_KEYCHAINS
  declare -p T3 REAL_GITHUB PANE_CLONE GITHUB_BROKER ASK_RUNNER POOL_BROKER_CA
} >"$ROOT/box.env"

api_env=("${base_env[@]}" "E2E_API_URL=http://127.0.0.1:$PORT/termag" "E2E_AGENT_WS_URL=$agent_ws_url"
  "E2E_EC2_BOXES=$EC2_BOXES" "E2E_EC2_LAUNCH=$EC2_LAUNCH" "E2E_DOTFILES_REPO=$DOTFILES_REPO")
env -i "${api_env[@]}" node "$here/seed.mjs" boxes "$ROOT" "$BOXES"

# With E2E_EC2_LAUNCH the ec2 boxes are started by the launch fake instead.
first_box=1
[ -z "$EC2_LAUNCH" ] || first_box=$((EC2_BOXES + 1))
# A C-style loop: BSD seq (macOS) counts down when the range is empty.
for ((i = first_box; i <= BOXES; i++)); do
  bash "$here/box.sh" "$ROOT" "box-$i"
done
fakes_after_boxes
if isolation=$(e2e_tmux_isolation "$ROOT") && [ -n "$isolation" ]; then
  die "a tmux server under $ROOT does not have a box's environment (docs/e2e-stack.md, \"Isolation\"):
$isolation"
fi

env -i "${api_env[@]}" node "$here/seed.mjs" project "$ROOT"
env -i "${api_env[@]}" node "$here/seed.mjs" bug-reports "$ROOT"

trap - EXIT
cat <<EOF

[e2e] stack is up
  UI        http://localhost:$FRONTEND_PORT/termag/   (click "Sign in": signs in as $EMAIL)
  backend   http://127.0.0.1:$PORT/termag
  postgres  postgresql://termag@127.0.0.1:$PG_PORT/termag
  boxes     $BOXES under $ROOT/boxes (logs/box-N.log), reaching the stack from 127.0.0.2 via 127.0.0.1:$BOX_NET_PORT
  root      $ROOT
EOF
fakes_summary
echo "  status    make e2e-status        teardown  make e2e-down"
