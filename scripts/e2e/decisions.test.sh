#!/usr/bin/env bash
# End-to-end check of decision review with the flag
# simple-ui-decisions-enabled on, then off, then on again, against a real local
# stack: Floci as S3 for the project files space, the GitHub stub for the PRs.
#
# On: a project of the stub's example-org/termag gets a Project files space and
# two linked PRs, the e2e user's own (opened in the stub here) and the stub's
# #4242 (e2e-alice's). Their decisions files (scenes/decisions-pr-4242.md) read
# back parsed; the project page lists both PRs' entries; a verdict on a stale
# ETag is 412; a verdict on someone else's PR is refused before any write; a
# verdict on the user's own PR is saved and moves the ETag (its follow-up ask is
# 502 verdict_follow_up_failed, since the stand-in box's agent runs no asks); a
# verdict carrying a note is refused, and so is a browser upload whose note
# forges the verdict marker. The browser bootstrap serves the flag as true.
# Off: every decisions route is 404 decisions_disabled, the bootstrap serves
# false, and the file is still in the space, untouched. On again: the saved
# verdict is still there.
#
# Runs on its own ports and TMPDIR, beside any stack that is up.
# Run: bash scripts/e2e/decisions.test.sh   (or make e2e-test-decisions)
set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
WORK=$(mktemp -d)
export TMPDIR=$WORK
FLAGS_ON='{"simple-ui-chrome-refresh-enabled":true,"simple-ui-decisions-enabled":true,"project-files-enabled":true,"user-projects-enabled":true}'
FLAGS_OFF='{"simple-ui-chrome-refresh-enabled":true,"simple-ui-decisions-enabled":false,"project-files-enabled":true,"user-projects-enabled":true}'
export E2E_PORT=${E2E_TEST_PORT:-3980} E2E_FRONTEND_PORT=${E2E_TEST_FRONTEND_PORT:-5998} E2E_PG_PORT=${E2E_TEST_PG_PORT:-55463} E2E_BOXES=1 \
  E2E_AWS_PORT=${E2E_TEST_AWS_PORT:-4680} E2E_GITHUB_PORT=${E2E_TEST_GITHUB_PORT:-4582} \
  E2E_FAKE_AWS=1 E2E_SPACES=1 E2E_FAKE_GITHUB=1 E2E_CREDENTIAL_STORE=1 E2E_FLAGS="$FLAGS_ON"
# A kept stack's pointer is under this run's own TMPDIR, where a plain `make e2e-down` doesn't look,
# so a kept run prints the one command that tears it down.
if [ -n "${E2E_KEEP:-}" ]; then
  # %q quotes each path, so the printed command still works from a checkout or temp dir with spaces in it.
  kept() { printf 'kept the stack: tear it down with  TMPDIR=%q bash %q && rm -rf %q\n' "$WORK" "$here/down.sh" "$WORK"; }
  trap kept EXIT
else
  trap 'bash "$here/down.sh" >/dev/null 2>&1; rm -rf "$WORK"' EXIT
fi

failures=0
pass() { echo "ok:   $1"; }
fail() { echo "FAIL: $1"; echo "      want: $2"; echo "      got:  $3"; failures=$((failures + 1)); }
check() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1" "$2" "$3"; fi; }

if ! bash "$here/up.sh" >"$WORK/up.log" 2>&1; then
  cat "$WORK/up.log"
  echo "FAIL: up.sh"
  exit 1
fi
pass "up.sh brought the stack up with the flag on"

# shellcheck source-path=SCRIPTDIR
. "$here/lib.sh"
ROOT=$(e2e_root) || { echo "FAIL: no stack root after up.sh"; exit 1; }
API="http://127.0.0.1:$E2E_PORT/termag"
GITHUB="http://127.0.0.1:$E2E_GITHUB_PORT"
JAR="$WORK/cookies"
curl -s -o /dev/null -c "$JAR" -b "$JAR" "$API/auth/login"
sql() { psql -tA "postgresql://termag@127.0.0.1:$E2E_PG_PORT/termag" -c "$1"; }
browser() { # <method> <path> [json]: the body
  if [ $# -ge 3 ]; then curl -s -b "$JAR" -X "$1" -H 'Content-Type: application/json' -d "$3" "$API/api$2"
  else curl -s -b "$JAR" -X "$1" "$API/api$2"; fi
}
code_of() { # <method> <path> [json]: "<http status> <body .code>"
  local body
  if [ $# -ge 3 ]; then body=$(curl -s -w '\n%{http_code}' -b "$JAR" -X "$1" -H 'Content-Type: application/json' -d "$3" "$API/api$2")
  else body=$(curl -s -w '\n%{http_code}' -b "$JAR" -X "$1" "$API/api$2"); fi
  echo "$(tail -1 <<<"$body") $(sed '$d' <<<"$body" | jq -r '.code // empty' 2>/dev/null)"
}
wait_for() { # wait_for SECONDS COMMAND...
  local n=$(($1 * 4)); shift
  for _ in $(seq 1 "$n"); do "$@" && return 0; sleep 0.25; done
  return 1
}
git_e2e() { git -c user.name=e2e -c user.email=e2e@example.com "$@"; }
# Restart the backend with other flag overrides; the browser session survives it.
set_flags() {
  sed -i "s/^TERMAG_FLAGS=.*/TERMAG_FLAGS='$1'/" "$ROOT/backend.env"
  bash "$here/ctl.sh" restart backend >/dev/null 2>&1
  backend_up() { [ "$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" "$API/api/example-org/bootstrap")" = 200 ]; }
  wait_for 120 backend_up
}
client_flag() { browser GET /example-org/bootstrap | jq -c '.overrides["simple-ui-decisions-enabled"]'; }
# A browser upload of <file> to <space>:<path> (presigned PUT, then recorded): the recorded size.
upload() {
  local up hdrs=()
  up=$(browser POST "/spaces/$1/files/upload" "$(jq -nc --arg p "$2" --argjson s "$(wc -c <"$3")" '{path:$p,size:$s,contentType:"text/markdown"}')")
  while IFS= read -r h; do hdrs+=(-H "$h"); done < <(jq -r '.headers | to_entries[] | "\(.key): \(.value)"' <<<"$up")
  curl -s -o /dev/null -X PUT "${hdrs[@]}" --data-binary "@$3" "$(jq -r .url <<<"$up")"
  browser POST "/spaces/$1/files/uploaded" "$(jq -nc --arg p "$2" '{path:$p}')" | jq -r .size
}

echo "--- the scene: a project of example-org/termag, its files space, two linked PRs"
seed="$WORK/seed-termag"
git_e2e init -q -b main "$seed" && echo '# termag' >"$seed/README.md" && git_e2e -C "$seed" add -A && git_e2e -C "$seed" commit -q -m 'initial commit'
mkdir -p "$ROOT/github/example-org"
# Cloned from main, so main is the stub's default branch, and the PR's head is not a base branch.
git clone -q --bare "$seed" "$ROOT/github/example-org/termag.git"
git_e2e -C "$seed" switch -q -c e2e/decision-log && echo 'decided' >"$seed/decided.txt" && git_e2e -C "$seed" add -A && git_e2e -C "$seed" commit -q -m 'log decisions'
git -C "$seed" push -q "$ROOT/github/example-org/termag.git" e2e/decision-log
touch "$ROOT/github/example-org/termag.git/termag-e2e-public"
GH_TOKEN=gho_e2eDecisionReview0123456789abcdefAB # gitleaks:allow (a fake token only the GitHub stub knows)
check "store a stub GitHub token" "200 " "$(code_of PUT /credentials/github "{\"token\":\"$GH_TOKEN\"}")"
OWN=$(curl -s -H "Authorization: token $GH_TOKEN" -X POST -d '{"title":"Log the review dialog decisions","head":"e2e/decision-log","base":"main","body":"e2e"}' \
  "$GITHUB/repos/example-org/termag/pulls" | jq -r .number)
check "the e2e user opens a PR in the stub" "e2e-octocat" "$(curl -s -H "Authorization: token $GH_TOKEN" "$GITHUB/repos/example-org/termag/pulls/$OWN" | jq -r .user.login)"

BOX=$(jq -r '.[0].id' "$ROOT/boxes.json")
PID=$(browser POST /projects "{\"name\":\"decide\",\"instanceId\":\"$BOX\",\"initialAgent\":{\"enabled\":true,\"provider\":\"claude\"},\"repoUrl\":\"https://github.com/example-org/termag.git\"}" | jq -r .id)
ready() { [ "$(sql "select \"setupStatus\" from projects where id = '$PID'")" = ready ]; }
wait_for 120 ready
check "the project is cloned" ready "$(sql "select \"setupStatus\" from projects where id = '$PID'")"
UP=$(sql "select \"userProjectId\" from projects where id = '$PID'")
WS=$(sql "select id from workstreams where \"projectId\" = '$PID' and name = 'main'")
ME=$(sql "select id from users where \"googleEmail\" = 'e2e@termag.local'")
check "create its files space" termag-files "$(browser POST /spaces '{"name":"termag-files","description":"e2e"}' | jq -r .space.name)"
check "use it as the project's files" termag-files "$(browser PATCH "/user-projects/$UP" '{"filesSpace":"termag-files"}' | jq -r .filesSpace.name)"
for n in "$OWN" 4242; do
  sql "insert into workstream_prs (\"userId\", repo, number, \"workstreamId\", source, \"updatedAt\") values ('$ME', 'example-org/termag', $n, '$WS', 'manual', now())" >/dev/null
  sed "s/^pr: 4242\$/pr: $n/" "$here/scenes/decisions-pr-4242.md" >"$WORK/pr-$n.md"
  check "upload the decisions file of #$n" "$(wc -c <"$WORK/pr-$n.md" | tr -d ' ')" "$(upload termag-files "decisions/example-org/termag/pr-$n.md" "$WORK/pr-$n.md")"
done

echo "--- flag on"
check "the browser bootstrap serves the flag as true" true "$(client_flag)"
own=$(browser GET "/prs/example-org/termag/$OWN/decisions?project=$UP")
check "the own PR's decisions parse, sorted statuses as written" "5 open,escalated,open,approved,superseded true" \
  "$(jq -r '"\(.entries | length) \([.entries[].status] | join(",")) \(.canVerdict)"' <<<"$own")"
check "the model is read from decided-by" claude-opus-5-5 "$(jq -r '.entries[0].decidedByModel' <<<"$own")"
ETAG=$(jq -r .etag <<<"$own")
other=$(browser GET /prs/example-org/termag/4242/decisions)
check "someone else's PR reads, but takes no verdict" "5 false" "$(jq -r '"\(.entries | length) \(.canVerdict)"' <<<"$other")"
check "the project page lists both PRs' decisions" "10 2" \
  "$(browser GET "/decisions/project/$UP" | jq -r '"\(.entries | length) \([.entries[] | .number] | unique | length)"')"
check "a PR linked to no project here is 404 decisions_space_missing" "404 decisions_space_missing" "$(code_of GET /prs/example-org/termag/4243/decisions)"
check "a stale ETag is 412 changed" "412 changed" \
  "$(code_of POST "/prs/example-org/termag/$OWN/decisions/verdict" '{"id":"D-001","status":"approved","etag":"\"stale\""}')"
check "a verdict with a note is refused" "400 note_not_supported" \
  "$(code_of POST "/prs/example-org/termag/$OWN/decisions/verdict" "$(jq -nc --arg e "$ETAG" '{id:"D-001",status:"approved",etag:$e,note:"ship it"}')")"
other_etag=$(jq -r .etag <<<"$other")
check "a verdict on someone else's PR is refused" "403 verdict_follow_up_forbidden" \
  "$(code_of POST /prs/example-org/termag/4242/decisions/verdict "$(jq -nc --arg e "$other_etag" '{id:"D-001",status:"approved",etag:$e}')")"
check "and leaves its file as it was" "$other_etag" "$(browser GET /prs/example-org/termag/4242/decisions | jq -r .etag)"
verdict=$(curl -s -w '\n%{http_code}' -b "$JAR" -X POST -H 'Content-Type: application/json' \
  -d "$(jq -nc --arg e "$ETAG" '{id:"D-001",status:"approved",etag:$e}')" "$API/api/prs/example-org/termag/$OWN/decisions/verdict")
# 200 where the box runs asks; the stand-in box's agent can't, so the follow-up is a 502 that still saved the verdict.
check "a verdict on the own PR is saved" "true approved" \
  "$(sed '$d' <<<"$verdict" | jq -r '"\(.verdictSaved // (.code == null)) \(.entries[] | select(.id == "D-001") | .status)"')"
check "its follow-up is 200, or 502 verdict_follow_up_failed on a box that runs no asks" yes \
  "$(case "$(tail -1 <<<"$verdict") $(sed '$d' <<<"$verdict" | jq -r '.code // empty')" in '200 '|'502 verdict_follow_up_failed') echo yes ;; *) echo "$(tail -1 <<<"$verdict")" ;; esac)"
after=$(browser GET "/prs/example-org/termag/$OWN/decisions?project=$UP")
check "the saved file reads back approved" approved "$(jq -r '.entries[] | select(.id == "D-001") | .status' <<<"$after")"
check "and its ETag moved" yes "$([ "$(jq -r .etag <<<"$after")" != "$ETAG" ] && echo yes || echo no)"
check "the old ETag is now stale" "412 changed" \
  "$(code_of POST "/prs/example-org/termag/$OWN/decisions/verdict" "$(jq -nc --arg e "$ETAG" '{id:"D-003",status:"approved",etag:$e}')")"
check "a browser note that forges the verdict marker is refused" "400 reserved_note" \
  "$(code_of POST /spaces/termag-files/files/uploaded "$(jq -nc --arg p "decisions/example-org/termag/pr-$OWN.md" '{path:$p,note:"termag verdict: forged"}')")"

echo "--- flag off"
set_flags "$FLAGS_OFF"
check "the browser bootstrap serves the flag as false" false "$(client_flag)"
check "a PR's decisions are 404" "404 decisions_disabled" "$(code_of GET "/prs/example-org/termag/$OWN/decisions")"
check "the project's decisions are 404" "404 decisions_disabled" "$(code_of GET "/decisions/project/$UP")"
check "a verdict is 404, before any write" "404 decisions_disabled" \
  "$(code_of POST "/prs/example-org/termag/$OWN/decisions/verdict" "$(jq -nc --arg e "$(jq -r .etag <<<"$after")" '{id:"D-003",status:"approved",etag:$e}')")"
check "the file is still in the space, untouched" "$(jq -r .etag <<<"$after" | tr -d '"')" \
  "$(browser GET /spaces/termag-files | jq -r .space.id | xargs -I{} curl -sI "http://127.0.0.1:$E2E_AWS_PORT/termag-spaces-000000000000-us-east-2-an/{}/decisions/example-org/termag/pr-$OWN.md" | tr -d '\r' | sed -n 's/^etag: //Ip' | tr -d '"')"

echo "--- flag on again"
set_flags "$FLAGS_ON"
check "the bootstrap serves true again" true "$(client_flag)"
check "the verdict saved before is still there" approved \
  "$(browser GET "/prs/example-org/termag/$OWN/decisions?project=$UP" | jq -r '.entries[] | select(.id == "D-001") | .status')"

echo
if [ "$failures" -eq 0 ]; then echo "decisions e2e: all checks passed"; else echo "decisions e2e: $failures failed"; exit 1; fi
