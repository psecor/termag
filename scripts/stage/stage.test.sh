#!/usr/bin/env bash
# stage.sh restart against an existing stack whose mirror config predates
# state_dir, with systemctl, curl and the PostgreSQL client stubbed.
# Run: bash scripts/stage/stage.test.sh
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
stage=$here/stage.sh
fails=0
check() { if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }

# make_stack <dir> [root]: a HOME with a staging root (default ~/.termag-stage),
# a stub checkout, stub binaries, and production chat p1--w1 and staging chat
# s1--w1 in ~/.termag, each with a stored image. Postgres runs while $t/pg-up exists.
make_stack() {
  local t=$1 root=${2:-$1/home/.termag-stage}
  mkdir -p "$t/home/.termag/chats/turns" "$t/home/.termag/chat-images/s1--w1" "$t/home/.termag/chat-images/p1--w1" \
    "$root/tmp" "$root/bin" "$root/state" "$t/stub" "$t/pg" \
    "$t/repo/backend/node_modules" "$t/repo/frontend/node_modules" "$t/repo/agent/node_modules" "$t/repo/deploy"
  : >"$t/repo/deploy/termag-status"
  cp "$here/../../agent/state-dir.js" "$t/repo/agent/state-dir.js"
  printf '%s\n' "$root" >"$root/.termag-stage"
  printf '%s\n' "$root" >"$t/root-path"
  cat >"$root/stage.env" <<EOT
REPO=$t/repo
BRANCH=termag-stage
PORT=3070
RELAY_PORT=3071
FRONTEND_PORT=5190
PG_PORT=55470
EMAIL=stage@termag.local
BOX_NAME=box
BASE=origin/main
PG_BIN=$t/pg
PG_LIB=
NODE=$(command -v node)
EOT
  printf '%s\n' '{"termag_url":"ws://127.0.0.1:3071/termag/ws/agent","token":"tok-1","credentials":false}' >"$root/agent.config.json"
  printf '%s\n' '{"id":"b1","name":"box"}' >"$root/box.json"
  printf '{"sessionId":"prod"}\n' >"$t/home/.termag/chats/p1--w1.json"
  printf '{"sessionId":"stage"}\n' >"$t/home/.termag/chats/s1--w1.json"
  printf '[]\n' >"$t/home/.termag/chats/s1--w1.sends.json"
  printf 'png\n' >"$t/home/.termag/chat-images/s1--w1/aaaa.png"
  printf 'pdf\n' >"$t/home/.termag/chat-images/s1--w1/bbbb.pdf"
  printf 'png\n' >"$t/home/.termag/chat-images/p1--w1/cccc.png"
  : >"$t/pg-up"
  # systemctl: Postgres is active while pg-up exists; record the mirror config
  # as it stood when the agent restarted.
  cat >"$t/stub/systemctl" <<EOT
#!/bin/sh
echo "\$*" >>"$t/systemctl.log"
case "\$*" in
  *"is-active --quiet termag-stage-postgres.service"*) [ -f "$t/pg-up" ] || exit 3 ;;
  *"start termag-stage-postgres.service"*) : >"$t/pg-up" ;;
  *"restart termag-stage-agent.service"*) cp "$root/agent.config.json" "$t/config-at-restart.json" ;;
esac
EOT
  cat >"$t/stub/curl" <<'EOT'
#!/bin/sh
case "$*" in
  *"%{http_code}"*) printf 302 ;;
  *"/api/instances"*) printf '[{"id":"b1","status":"ready"}]' ;;
esac
EOT
  cat >"$t/pg/psql" <<EOT
#!/bin/sh
[ -f "$t/pg-up" ] && [ ! -f "$t/psql-fails" ] || { echo 'psql: connection refused' >&2; exit 2; }
printf 's1--w1\n'
EOT
  printf '#!/bin/sh\n[ -f "%s/pg-up" ]\n' "$t" >"$t/pg/pg_isready"
  # mv: fails for an attachment while $t/mv-fails exists.
  cat >"$t/stub/mv" <<EOT
#!/bin/sh
for a in "\$@"; do case \$a in */chat-images/*) [ ! -f "$t/mv-fails" ] || exit 1 ;; esac; done
exec $(command -v mv) "\$@"
EOT
  chmod +x "$t/stub/systemctl" "$t/stub/curl" "$t/stub/mv" "$t/pg/psql" "$t/pg/pg_isready"
}

run_stage() {  # run_stage <dir> <args...>; returns stage.sh's status
  local t=$1; shift
  HOME=$t/home STAGE_ROOT=$(cat "$t/root-path") PATH=$t/stub:$PATH bash "$stage" "$@" >"$t/out.log" 2>&1
}

t=$(mktemp -d)
make_stack "$t"
s=$t/home/.termag-stage/state
run_stage "$t" restart agent
check "restart agent: the config gets state_dir before the mirror restarts" \
  "[ \"\$(jq -r .state_dir '$t/config-at-restart.json')\" = '$s' ]"
check "restart agent: credentials stays false and the token is kept" \
  "[ \"\$(jq -r '[.credentials, .token] | join(\" \")' '$t/home/.termag-stage/agent.config.json')\" = 'false tok-1' ]"
check "restart agent: staging's own chat files are copied" \
  "[ -f '$s/chats/s1--w1.json' ] && [ -f '$s/chats/s1--w1.sends.json' ]"
check "restart agent: staging's stored images and PDFs are copied" \
  "[ -f '$s/chat-images/s1--w1/aaaa.png' ] && [ -f '$s/chat-images/s1--w1/bbbb.pdf' ]"
check "restart agent: production's chat and images are not copied" \
  "[ ! -e '$s/chats/p1--w1.json' ] && [ ! -e '$s/chat-images/p1--w1' ]"
check "restart agent: nothing in ~/.termag is removed" \
  "[ -f '$t/home/.termag/chats/p1--w1.json' ] && [ -f '$t/home/.termag/chats/s1--w1.json' ] && [ -f '$t/home/.termag/chat-images/s1--w1/aaaa.png' ]"
check "restart agent: no carry is left pending" "[ ! -e '$s/chats-carry-pending' ]"
printf '{"sessionId":"newer"}\n' >"$s/chats/s1--w1.json"
run_stage "$t" restart agent
check "a second restart leaves the config and the copied chats alone" \
  "! grep -q 'mirror config' '$t/out.log' && grep -q newer '$s/chats/s1--w1.json'"
rm -rf "$t"

t=$(mktemp -d)
make_stack "$t"
s=$t/home/.termag-stage/state
rm "$t/pg-up"
run_stage "$t" restart agent
check "restart agent with Postgres stopped: Postgres starts before the carry" \
  "grep -q 'start termag-stage-postgres.service' '$t/systemctl.log' && [ -f '$s/chats/s1--w1.json' ]"
rm -rf "$t"

t=$(mktemp -d)
make_stack "$t"
s=$t/home/.termag-stage/state
: >"$t/psql-fails"
run_stage "$t" restart agent
check "a failed workstream lookup copies nothing and leaves the carry pending" \
  "[ \"\$(jq -r .state_dir '$t/config-at-restart.json')\" = '$s' ] && [ ! -e '$s/chats/s1--w1.json' ] && [ -f '$s/chats-carry-pending' ]"
rm "$t/psql-fails"
run_stage "$t" restart agent
check "the next restart retries the carry" \
  "[ -f '$s/chats/s1--w1.json' ] && [ -f '$s/chat-images/s1--w1/aaaa.png' ] && [ ! -e '$s/chats-carry-pending' ]"
rm -rf "$t"

t=$(mktemp -d)
make_stack "$t"
s=$t/home/.termag-stage/state
: >"$t/psql-fails"
run_stage "$t" restart agent
# The mirror starts a new session for s1--w1 before the retry.
mkdir -p "$s/chats"
printf '{"sessionId":"new-session"}\n' >"$s/chats/s1--w1.json"
rm "$t/psql-fails"
run_stage "$t" restart agent
check "a retry leaves a chat the mirror already started whole: no old queue, no old images, the new session kept" \
  "grep -q new-session '$s/chats/s1--w1.json' && [ ! -e '$s/chats/s1--w1.sends.json' ] && [ ! -e '$s/chat-images/s1--w1' ] && [ ! -e '$s/chats-carry-pending' ]"
rm -rf "$t"

t=$(mktemp -d)
make_stack "$t"
s=$t/home/.termag-stage/state
printf '{"at":"old"}\n' >"$t/home/.termag/chats/s1--w1.bypass-off.json"
: >"$t/psql-fails"
run_stage "$t" restart agent
# Before the retry, the mirror records only a preference for s1--w1 (No prompts turned off).
mkdir -p "$s/chats"
printf '{"at":"mirror"}\n' >"$s/chats/s1--w1.bypass-off.json"
rm "$t/psql-fails"
run_stage "$t" restart agent
check "a retry still carries a chat for which the mirror wrote only a preference, and keeps that preference" \
  "grep -q stage '$s/chats/s1--w1.json' && [ -f '$s/chats/s1--w1.sends.json' ] && [ -f '$s/chat-images/s1--w1/aaaa.png' ] && grep -q mirror '$s/chats/s1--w1.bypass-off.json' && [ ! -e '$s/chats-carry-pending' ]"
rm -rf "$t"

for begun in pdf-usage attachment; do
  t=$(mktemp -d)
  make_stack "$t"
  s=$t/home/.termag-stage/state
  : >"$t/psql-fails"
  run_stage "$t" restart agent
  # Before the retry, a live send in the mirror has begun s1--w1: a sidecar, or a stored attachment.
  mkdir -p "$s/chats" "$s/chat-images/s1--w1"
  if [ "$begun" = pdf-usage ]; then printf '{}\n' >"$s/chats/s1--w1.pdf-usage.json"; else printf 'new\n' >"$s/chat-images/s1--w1/dddd.png"; fi
  rm "$t/psql-fails"
  run_stage "$t" restart agent
  check "a retry leaves a chat a live send has begun ($begun) alone: no old session, queue or attachments" \
    "[ ! -e '$s/chats/s1--w1.json' ] && [ ! -e '$s/chats/s1--w1.sends.json' ] && [ ! -e '$s/chat-images/s1--w1/aaaa.png' ] && [ ! -e '$s/chats-carry-pending' ]"
  rm -rf "$t"
done

t=$(mktemp -d)
make_stack "$t"
s=$t/home/.termag-stage/state
: >"$t/mv-fails"
run_stage "$t" restart agent
check "a move that fails partway takes back what moved and leaves the carry pending" \
  "[ ! -e '$s/chats/s1--w1.json' ] && [ ! -e '$s/chats/s1--w1.sends.json' ] && [ -z \"\$(ls -A '$s/chat-images/s1--w1' 2>/dev/null)\" ] && [ ! -e '$s/carry.tmp' ] && [ -f '$s/chats-carry-pending' ]"
rm "$t/mv-fails"
run_stage "$t" restart agent
check "the next restart carries that chat whole" \
  "[ -f '$s/chats/s1--w1.json' ] && [ -f '$s/chats/s1--w1.sends.json' ] && [ -f '$s/chat-images/s1--w1/aaaa.png' ] && [ -f '$s/chat-images/s1--w1/bbbb.pdf' ] && [ ! -e '$s/chats-carry-pending' ]"
rm -rf "$t"

t=$(mktemp -d)
make_stack "$t"
s=$t/home/.termag-stage/state
chmod 000 "$t/home/.termag/chat-images/s1--w1/bbbb.pdf"
run_stage "$t" restart agent
check "an attachment that fails to copy carries none of its chat and leaves the carry pending" \
  "[ ! -e '$s/chats/s1--w1.json' ] && [ ! -e '$s/chats/s1--w1.sends.json' ] && [ ! -e '$s/chat-images/s1--w1' ] && [ ! -e '$s/carry.tmp' ] && [ -f '$s/chats-carry-pending' ] && grep -q 'a copy failed' '$t/out.log'"
chmod 600 "$t/home/.termag/chat-images/s1--w1/bbbb.pdf"
run_stage "$t" restart agent
check "the next restart carries the whole chat with both attachments" \
  "[ -f '$s/chats/s1--w1.sends.json' ] && [ -f '$s/chat-images/s1--w1/aaaa.png' ] && [ -f '$s/chat-images/s1--w1/bbbb.pdf' ] && [ ! -e '$s/chats-carry-pending' ]"
rm -rf "$t"

t=$(mktemp -d)
make_stack "$t"
rm "$t/repo/agent/state-dir.js"
rc=0; run_stage "$t" restart agent || rc=$?
check "a sync back to a checkout from before state_dir still restarts the mirror, with its config untouched" \
  "[ $rc -eq 0 ] && [ -f '$t/config-at-restart.json' ] && [ \"\$(jq -r '.state_dir // \"none\"' '$t/home/.termag-stage/agent.config.json')\" = none ] && grep -q 'predates state_dir' '$t/out.log'"
rm -rf "$t"

t=$(mktemp -d)
make_stack "$t"
s=$t/home/.termag-stage/state
printf 'ok 2026-12-01T12:00:00Z snapshot\n' >"$s/refresh.ok"
run_stage "$t" restart agent
check "after a production snapshot: state_dir is set, no chat is copied, and the log says why" \
  "[ \"\$(jq -r .state_dir '$t/home/.termag-stage/agent.config.json')\" = '$s' ] && [ ! -e '$s/chats' ] && grep -q 'production snapshot' '$t/out.log'"
rm -rf "$t"

t=$(mktemp -d)
make_stack "$t" "$t/outside-home"
rc=0; run_stage "$t" restart agent || rc=$?
check "a staging root outside the home: restart refuses, leaves the config alone and restarts no mirror" \
  "[ $rc -ne 0 ] && grep -q 'must be inside' '$t/out.log' && [ \"\$(jq -r '.state_dir // \"none\"' '$t/outside-home/agent.config.json')\" = none ] && [ ! -e '$t/config-at-restart.json' ]"
rm -rf "$t"

t=$(mktemp -d)
make_stack "$t"
chmod 500 "$t/home/.termag-stage/tmp"
rc=0; run_stage "$t" restart agent || rc=$?
check "a mirror config that can't be rewritten stops the restart before the mirror restarts" \
  "[ $rc -ne 0 ] && grep -q 'could not write' '$t/out.log' && [ ! -e '$t/config-at-restart.json' ]"
chmod 700 "$t/home/.termag-stage/tmp"
rm -rf "$t"

t=$(mktemp -d)
make_stack "$t"
printf 'not json\n' >"$t/home/.termag-stage/agent.config.json"
rc=0; run_stage "$t" restart agent || rc=$?
check "a mirror config that can't be read stops the restart before the mirror restarts" \
  "[ $rc -ne 0 ] && grep -q 'could not read' '$t/out.log' && [ ! -e '$t/config-at-restart.json' ]"
rm -rf "$t"

t=$(mktemp -d)
make_stack "$t"
run_stage "$t" restart backend
check "restart backend leaves the mirror config alone" \
  "[ \"\$(jq -r '.state_dir // \"none\"' '$t/home/.termag-stage/agent.config.json')\" = none ]"
rm -rf "$t"

[ "$fails" -eq 0 ] && echo PASS || { echo "$fails failed"; exit 1; }
