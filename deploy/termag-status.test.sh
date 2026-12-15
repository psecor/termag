#!/bin/sh
# Tests endpoint resolution in deploy/termag-status.
#
# --print-endpoint, --print-mirrors, --print-auth, --print-payload and
# --classify are exercised: they are pure, so the tests need no network and no
# server. The session tests start a private tmux server, and are skipped where
# tmux is not installed.
#
# Run: sh deploy/termag-status.test.sh
set -u

SCRIPT="$(cd "$(dirname "$0")" && pwd)/termag-status"
# Run from a Devin pane, the guard below would silence every source-less case.
unset DEVIN_PROJECT_DIR
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

failures=0
fail() {
  echo "FAIL: $1"
  echo "      want: $2"
  echo "      got:  $3"
  failures=$((failures + 1))
}

# Resolve with a given agent.config.json body ("" = no config file at all).
resolve() {
  cfg="$WORK/agent.config.json"
  if [ -z "$1" ]; then
    rm -f "$cfg"
    TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" HOME="$WORK/empty-home" \
      "$SCRIPT" --print-endpoint
  else
    printf '%s' "$1" > "$cfg"
    TERMAG_AGENT_CONFIG="$cfg" "$SCRIPT" --print-endpoint
  fi
}

check() {
  desc="$1"; body="$2"; want="$3"
  got="$(resolve "$body")"
  [ "$got" = "$want" ] || fail "$desc" "$want" "$got"
}

# ws:// -> http://, and /ws/agent -> /api/status
check 'remote ws' \
  '{"termag_url":"ws://ip-10-0-0-1.ec2.internal:3040/termag/ws/agent","token":"x"}' \
  'http://ip-10-0-0-1.ec2.internal:3040/termag/api/status'

# wss:// -> https:// (reverse-proxied deployment)
check 'remote wss' \
  '{"termag_url":"wss://termag.example.com/termag/ws/agent","token":"x"}' \
  'https://termag.example.com/termag/api/status'

# co-located server: the same derivation, not a special case
check 'co-located localhost' \
  '{"termag_url":"ws://localhost:3040/termag/ws/agent","token":"x"}' \
  'http://localhost:3040/termag/api/status'

# a query string on the URL must not leak into the endpoint (it can carry a token)
check 'query stripped' \
  '{"termag_url":"ws://localhost:3040/termag/ws/agent?token=secret","token":"x"}' \
  'http://localhost:3040/termag/api/status'

# a non-default BASE_PATH still resolves relative to the ws path
check 'custom base path' \
  '{"termag_url":"wss://example.com/some/base/ws/agent","token":"x"}' \
  'https://example.com/some/base/api/status'

# missing termag_url -> agent.js's fallback, not an empty or malformed URL
check 'config without termag_url' \
  '{"token":"x"}' \
  'http://127.0.0.1:3040/termag/api/status'

# unreadable/absent config -> same fallback
got="$(resolve '')"
want='http://127.0.0.1:3040/termag/api/status'
[ "$got" = "$want" ] || fail 'no config at all' "$want" "$got"

# malformed JSON must not produce a garbage endpoint
check 'malformed json' \
  'not json at all' \
  'http://127.0.0.1:3040/termag/api/status'


# ── auth ────────────────────────────────────────────────────────────────────
# Remote status writes require the agent token: the server trusts same-host
# callers (isLocalPeer) but a box reaches :3040 over the private VPC, where
# requireAuthOrAgentToken applies. Without the token a provisioned box 401s and,
# because the hooks discard output, fails silently.

auth_of() {
  cfg="$WORK/auth.json"
  printf '%s' "$1" > "$cfg"
  TERMAG_AGENT_CONFIG="$cfg" HOME="$WORK/empty-home" "$SCRIPT" --print-auth
}

got="$(auth_of '{"termag_url":"ws://h:3040/termag/ws/agent","token":"tmag_abc"}')"
[ "$got" = "token: present" ] || fail 'token present' 'token: present' "$got"

got="$(auth_of '{"termag_url":"ws://h:3040/termag/ws/agent"}')"
[ "$got" = "token: absent" ] || fail 'token absent when config has none' 'token: absent' "$got"

got="$(auth_of 'not json')"
[ "$got" = "token: absent" ] || fail 'token absent on malformed config' 'token: absent' "$got"

# --print-auth must never print the token itself.
out="$(auth_of '{"termag_url":"ws://h/termag/ws/agent","token":"tmag_SECRET"}')"
case "$out" in
  *tmag_SECRET*) fail '--print-auth leaks the token' 'presence only' "$out" ;;
esac

# The token must reach curl via `-K -` (config on stdin), never as a -H
# argument: process command lines are world-readable and this token can write
# status for any of the owner's sessions. agent.js takes the same care.
grep -q 'curl -sf -m 5 -K -' "$SCRIPT" \
  || fail 'token not passed via curl -K' 'curl -sf -m 5 -K -' 'not found'
if grep -E "\-H ['\"]?Authorization" "$SCRIPT" >/dev/null 2>&1; then
  fail 'Authorization passed on the command line' 'no -H Authorization' 'found one'
fi

# ── payloads (--print-payload: pure, POSTs nothing) ─────────────────────────
# TERMAG_STATUS_SESSION stands in for `tmux display-message -p '#S'`.
payload() {
  TERMAG_STATUS_SESSION=ada-x-agent TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" \
    HOME="$WORK/empty-home" "$SCRIPT" "$@" --print-payload
}

# The Claude hooks' payload must stay byte-identical: no `source` key, because
# the server attributes a source-less status to Claude.
got="$(payload working)"
want='{"session":"ada-x-agent","status":"working"}'
[ "$got" = "$want" ] || fail 'plain working payload unchanged' "$want" "$got"

got="$(payload idle --source pi-ext:pi)"
want='{"session":"ada-x-agent","status":"idle","source":"pi-ext:pi"}'
[ "$got" = "$want" ] || fail '--source is added when given' "$want" "$got"

got="$(payload waiting --source pi-ext:pi --reason user_input --notify --message 'Continue?' --rate-limited 'pi: HTTP 502')"
want='{"session":"ada-x-agent","status":"waiting","source":"pi-ext:pi","waitingReason":"user_input","message":"Continue?","notify":true,"rateLimited":"pi: HTTP 502"}'
[ "$got" = "$want" ] || fail 'waiting with reason/notify/message/rateLimited' "$want" "$got"

long="$(printf 'x%.0s' $(seq 1 250))"
got="$(payload waiting --message "$long" | jq -r '.message | length')"
[ "$got" = 200 ] || fail '--message is trimmed to 200 chars' 200 "$got"

got="$(payload meta --source pi-ext:pi --context-tokens 1234)"
want='{"session":"ada-x-agent","source":"pi-ext:pi","contextTokens":1234}'
[ "$got" = "$want" ] || fail 'meta contextTokens (no status key)' "$want" "$got"

got="$(payload meta --rate-limited null)"
want='{"session":"ada-x-agent","rateLimited":null}'
[ "$got" = "$want" ] || fail 'meta --rate-limited null clears' "$want" "$got"

got="$(payload meta --context-tokens notanumber)"
want=''
[ "$got" = "$want" ] || fail 'non-numeric --context-tokens is dropped (nothing to send)' "$want" "$got"

got="$(payload meta)"
[ -z "$got" ] || fail 'meta with nothing to send prints nothing' '' "$got"

got="$(payload working --bogus-flag yes --source s)"
want='{"session":"ada-x-agent","status":"working","source":"s"}'
[ "$got" = "$want" ] || fail 'unknown options are ignored' "$want" "$got"


# --- --classify: PostToolUse payload → milestone --------------------------------
# Pure (no tmux, no network): what `post-tool` would additionally POST.
classify() { printf '%s' "$1" | HOME="$WORK/empty-home" "$SCRIPT" --classify; }

got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr create --title x --body y"},"tool_response":"Creating pull request...\nhttps://github.com/org/repo/pull/171\n"}')"
[ "$got" = "pr_created https://github.com/org/repo/pull/171" ] || fail 'classify gh pr create with url' 'pr_created <url>' "$got"

# gh's real merge output (gh 2.x, "%s %s pull request %s#%d (%s)" on stderr):
# no URL, so the URL is built from owner/repo#N. Object responses carry it in
# .stderr; string responses have stdout and stderr together.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"cd repo && gh pr merge 171 --squash"},"tool_response":{"stdout":"","stderr":"✓ Squashed and merged pull request org/repo#171 (feat: lanes)\n✓ Deleted local branch feat/lanes"}}')"
[ "$got" = "pr_merged https://github.com/org/repo/pull/171" ] || fail 'classify gh pr merge from its real stderr line' 'pr_merged <url>' "$got"

got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 12 --rebase --repo o/r"},"tool_response":"✓ Rebased and merged pull request o/r#12 (fix: x)"}')"
[ "$got" = "pr_merged https://github.com/o/r/pull/12" ] || fail 'classify a rebase merge' 'pr_merged <url>' "$got"

got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 13 --merge"},"tool_response":"✓ Merged pull request o/r#13 (Merge the thing)"}')"
[ "$got" = "pr_merged https://github.com/o/r/pull/13" ] || fail 'classify a merge commit' 'pr_merged <url>' "$got"

# Not merges: auto-merge only queues it, and an already-merged PR was not merged by this call.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 14 --auto --squash"},"tool_response":"✓ Pull request o/r#14 will be automatically merged via squash when all requirements are met"}')"
[ -z "$got" ] || fail 'gh pr merge --auto is not a milestone' '' "$got"

got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 15 --squash"},"tool_response":"! Pull request o/r#15 was already merged"}')"
[ -z "$got" ] || fail 'an already-merged PR is not a milestone' '' "$got"

got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 16 --squash"},"tool_response":"X Pull request o/r#16 is not mergeable: the merge commit cannot be cleanly created."}')"
[ -z "$got" ] || fail 'a failed merge is not a milestone' '' "$got"

# No URL in the output = the command did not succeed (gh prints the PR URL on
# success); a failed `gh pr create` must not announce a PR that doesn't exist.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr create -f"},"tool_response":"error: no commits between main and feat/x"}')"
[ -z "$got" ] || fail 'failed gh pr create (no url) is not a milestone' '' "$got"

got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr view 171"},"tool_response":"https://github.com/org/repo/pull/171"}')"
[ -z "$got" ] || fail 'gh pr view is not a milestone' '' "$got"

got="$(classify '{"tool_name":"Bash","tool_input":{"command":"echo \"run gh pr create later\""},"tool_response":"run gh pr create later"}')"
[ -z "$got" ] || fail 'gh pr create inside a string is not a milestone' '' "$got"

got="$(classify '{"tool_name":"Edit","tool_input":{"file_path":"x"},"tool_response":"ok"}')"
[ -z "$got" ] || fail 'non-Bash tools are ignored' '' "$got"

# The termag-pr skill opens PRs through termag-pr-create, which runs gh pr create itself.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"termag-pr-create /tmp/termag-pr/title.txt /tmp/termag-pr/body.md --draft"},"tool_response":{"stdout":"https://github.com/org/repo/pull/172\n","stderr":""}}')"
[ "$got" = "pr_created https://github.com/org/repo/pull/172" ] || fail 'classify termag-pr-create' 'pr_created <url>' "$got"

got="$(classify '{"tool_name":"Bash","tool_input":{"command":"cd repo && ~/.local/bin/termag-pr-create t.txt b.md"},"tool_response":"https://github.com/org/repo/pull/173\n"}')"
[ "$got" = "pr_created https://github.com/org/repo/pull/173" ] || fail 'classify termag-pr-create by path' 'pr_created <url>' "$got"

got="$(classify '{"tool_name":"Bash","tool_input":{"command":"cat deploy/termag-pr-create"},"tool_response":"https://github.com/org/repo/pull/174"}')"
[ -z "$got" ] || fail 'reading termag-pr-create is not a milestone' '' "$got"

# `gh pr create --dry-run` prints the proposed body, not a created PR; a body
# that names an existing PR's URL must not become this session's new PR.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr create --dry-run --title x --body-file -"},"tool_response":{"stdout":"Would have created a Pull Request with:\ntitle:\tx\nbase:\tmain\nbody:\nCloses https://github.com/org/repo/pull/170\n","stderr":""}}')"
[ -z "$got" ] || fail 'a gh pr create dry-run preview is not a milestone' '' "$got"

got="$(classify '{"tool_name":"Bash","tool_input":{"command":"termag-pr-create t.txt b.md --dry-run"},"tool_response":"title:\tx\nbody:\thttps://github.com/org/repo/pull/169\n"}')"
[ -z "$got" ] || fail 'a termag-pr-create dry-run preview is not a milestone' '' "$got"

# --dry-run=false is a real create, so the exclusion reads the value, not the name.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr create --dry-run=false --title x --body y"},"tool_response":"https://github.com/org/repo/pull/175\n"}')"
[ "$got" = "pr_created https://github.com/org/repo/pull/175" ] || fail 'a gh pr create with --dry-run=false is a milestone' 'pr_created <url>' "$got"

# --- --edit-of: PostToolUse payload → the edited directory -------------------
# Pure apart from git: the top two directories of a written file's path in its
# checkout, never the file or the rest of the path.
edit_of() { printf '%s' "$1" | HOME="$WORK/empty-home" "$SCRIPT" --edit-of; }
ER="$WORK/edit-repo"; git init -q "$ER"; mkdir -p "$ER/verifiers/billing/deep"; ln -s "$ER" "$WORK/edit-link"
SID=818686a7-4ce0-440a-ae11-522472afeecd
got="$(edit_of "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$ER/verifiers/billing/deep/secret-name.py\"},\"session_id\":\"$SID\"}")"
[ "$got" = "Write verifiers/billing $SID" ] || fail 'a write names the top two directories and the session' "Write verifiers/billing $SID" "$got"
got="$(edit_of "{\"tool_name\":\"Edit\",\"tool_input\":{\"file_path\":\"$ER/README.md\"}}")"
[ "$got" = 'Edit . -' ] || fail 'a file at the checkout top is ., and no session is -' 'Edit . -' "$got"
got="$(edit_of "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$WORK/edit-link/verifiers/new/also-new/f.go\"},\"session_id\":\"$SID\"}")"
[ "$got" = "Write verifiers/new $SID" ] || fail 'a symlinked checkout and directories still to be made' "Write verifiers/new $SID" "$got"
got="$(edit_of "{\"tool_name\":\"MultiEdit\",\"tool_input\":{\"file_path\":\"verifiers/x.py\"},\"cwd\":\"$ER\"}")"
[ "$got" = 'MultiEdit verifiers -' ] || fail 'a relative path is read from the hook cwd' 'MultiEdit verifiers -' "$got"
got="$(edit_of "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"verifiers/x.py\"},\"cwd\":\"\",\"workspace_roots\":[\"$ER\"]}")"
[ "$got" = 'Write verifiers -' ] || fail 'a relative path falls back to workspace_roots[0] when cwd is empty (Cursor)' 'Write verifiers -' "$got"
for bad in "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$WORK/not-a-repo.txt\"}}" \
           "{\"tool_name\":\"Write\",\"tool_input\":{\"file_path\":\"$ER/a b/c.txt\"}}" \
           '{"tool_name":"Bash","tool_input":{"command":"echo hi > x"}}' \
           '{"tool_name":"Read","tool_input":{"file_path":"/etc/hosts"}}'; do
  got="$(edit_of "$bad")"
  [ -z "$got" ] || fail "no edit for $bad" '' "$got"
done
got="$(printf '%s' "{\"tool_name\":\"Edit\",\"tool_input\":{\"file_path\":\"$ER/verifiers/x.py\"}}" | TERMAG_STATUS_SESSION=ada-x-agent TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" HOME="$WORK/empty-home" "$SCRIPT" post-tool --print-payload)"
[ "$(printf '%s\n' "$got" | sed -n 1p)" = '{"session":"ada-x-agent","status":"working"}' ] || fail 'the edit never rides on the status payload' 'working only' "$got"
[ "$(printf '%s\n' "$got" | sed -n 2p)" = '{"session":"ada-x-agent","tool":"Edit","dir":"verifiers"}' ] || fail '--print-payload prints the edit payload after the status' '{"session":"ada-x-agent","tool":"Edit","dir":"verifiers"}' "$got"

# --- --mcp-of: PostToolUse(Failure) payload → the MCP server and tool ---------
# Only the two names, the outcome and the session id: never the input or result.
mcp_of() { printf '%s' "$1" | HOME="$WORK/empty-home" "$SCRIPT" "--mcp-of${2:+-failure}"; }
got="$(mcp_of "{\"tool_name\":\"mcp__example-mcp__search-logs\",\"tool_input\":{\"query\":\"secret\"},\"tool_response\":{\"content\":[]},\"session_id\":\"$SID\"}")"
[ "$got" = "example-mcp search-logs ok $SID" ] || fail 'an MCP call names its server, tool and session' "example-mcp search-logs ok $SID" "$got"
got="$(mcp_of '{"tool_name":"mcp__metaterm__list_sessions","tool_response":{"isError":true,"content":[]}}')"
[ "$got" = 'metaterm list_sessions error -' ] || fail 'a result MCP marked isError is an error' 'metaterm list_sessions error -' "$got"
got="$(mcp_of '{"tool_name":"mcp__plugin_x_srv__do.it","error":"boom"}' error)"
[ "$got" = 'plugin_x_srv do.it error -' ] || fail 'PostToolUseFailure is an error, the server is up to the first __' 'plugin_x_srv do.it error -' "$got"
for bad in '{"tool_name":"Bash","tool_input":{"command":"ls"}}' '{"tool_name":"mcp__only"}' '{"tool_name":"mcp____x"}' \
           '{"tool_name":"mcp__a b__c"}' '{"tool_name":"mcp__a__c d"}'; do
  got="$(mcp_of "$bad")"
  [ -z "$got" ] || fail "no MCP call for $bad" '' "$got"
done
for mode in post-tool post-tool-failure; do
  got="$(printf '%s' "{\"tool_name\":\"mcp__slack__slack_read_channel\",\"tool_input\":{\"channel\":\"C1\"},\"tool_response\":\"hello\",\"session_id\":\"$SID\"}" | TERMAG_STATUS_SESSION=ada-x-agent TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" HOME="$WORK/empty-home" "$SCRIPT" "$mode" --print-payload)"
  outcome=ok; [ "$mode" = post-tool ] || outcome=error
  [ "$(printf '%s\n' "$got" | sed -n 1p)" = '{"session":"ada-x-agent","status":"working"}' ] || fail "$mode: the MCP call never rides on the status payload" 'working only' "$got"
  want="{\"session\":\"ada-x-agent\",\"server\":\"slack\",\"tool\":\"slack_read_channel\",\"outcome\":\"$outcome\",\"claudeSession\":\"$SID\"}"
  [ "$(printf '%s\n' "$got" | sed -n 2p)" = "$want" ] || fail "$mode: --print-payload prints the MCP payload after the status" "$want" "$got"
done
jq -e '.hooks.PostToolUseFailure[0].matcher == "mcp__.*" and (.hooks.PostToolUseFailure[0].hooks[0].command | test("termag-status.* post-tool-failure"))' "$(dirname "$SCRIPT")/claude-settings.json" >/dev/null \
  || fail 'PostToolUseFailure pipes mcp__ calls into post-tool-failure' 'the hook' "$(jq -c '.hooks.PostToolUseFailure' "$(dirname "$SCRIPT")/claude-settings.json")"

# A heredoc BODY that documents the command (and even prints a PR URL) is not a
# milestone: grep's ^ is line-anchored, so the body is stripped before matching.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"cat > NOTES.md <<'"'"'EOF'"'"'\nTo ship:\ngh pr create --fill\nsee https://github.com/o/r/pull/9\nEOF\ncat NOTES.md"},"tool_response":"To ship:\ngh pr create --fill\nsee https://github.com/o/r/pull/9\n"}')"
[ -z "$got" ] || fail 'gh pr create inside a heredoc body is not a milestone' '' "$got"

# ...but a real create that FEEDS a heredoc (the << line itself) still counts.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr create --title t --body-file - <<'"'"'EOF'"'"'\nSummary\nEOF"},"tool_response":"https://github.com/o/r/pull/10\n"}')"
[ "$got" = "pr_created https://github.com/o/r/pull/10" ] || fail 'gh pr create with a heredoc body is a milestone' 'pr_created <url>' "$got"

# <<- with an indented terminator, followed by a real command.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"cat <<-DOC\n\tgh pr create\n\tDOC\ngh pr merge 11 --squash"},"tool_response":"✓ Squashed and merged pull request o/r#11 (t)"}')"
[ "$got" = "pr_merged https://github.com/o/r/pull/11" ] || fail 'command after an indented <<- heredoc still classifies' 'pr_merged <url>' "$got"

# <<< is a here-string: it reads no body, so the merge after it still runs.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"cat <<<\"x\"\ngh pr merge 12 --squash"},"tool_response":"✓ Squashed and merged pull request o/r#12 (t)"}')"
[ "$got" = "pr_merged https://github.com/o/r/pull/12" ] || fail 'a here-string is not a heredoc' 'pr_merged <url>' "$got"

# A hyphenated delimiter is the whole word; its terminator closes the body and
# the real merge after it still classifies.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"cat > /tmp/merge.txt <<'"'"'PR-BODY'"'"'\nsquash summary\nPR-BODY\ngh pr checks 13 && gh pr merge 13 --squash --body-file /tmp/merge.txt"},"tool_response":"✓ Squashed and merged pull request o/r#13 (t)"}')"
[ "$got" = "pr_merged https://github.com/o/r/pull/13" ] || fail 'a hyphenated heredoc delimiter still closes' 'pr_merged <url>' "$got"

# An opener with no terminator feeds every following line to the command
# instead of running it, so a merge spelled out there never ran.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"cat > /tmp/n.md <<'"'"'EOF'"'"'\ngh pr merge 14 --squash"},"tool_response":"✓ Squashed and merged pull request o/r#14 (t)"}')"
[ -z "$got" ] || fail 'an unterminated heredoc body is not a milestone' '' "$got"

# A plain << needs the word alone: an indented look-alike stays body text, so a
# merge written inside the body is still documentation.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"cat > /tmp/body.md <<'"'"'PR-BODY'"'"'\n    PR-BODY\ngh pr merge 15 --squash\nPR-BODY"},"tool_response":"✓ Squashed and merged pull request o/r#15 (t)"}')"
[ -z "$got" ] || fail 'an indented look-alike does not end the heredoc body' '' "$got"

# A << inside an ordinary quoted argument is text, not a heredoc opener: the
# real create on the next line must still classify.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"git commit -m \"Document <<EOF syntax\"\ngh pr create --fill"},"tool_response":"https://github.com/o/r/pull/16\n"}')"
[ "$got" = "pr_created https://github.com/o/r/pull/16" ] || fail 'a double-quoted << is not a heredoc opener' 'pr_created <url>' "$got"

# ...and the same inside single quotes.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"git commit -m '"'"'Document <<EOF syntax'"'"'\ngh pr create --fill"},"tool_response":"https://github.com/o/r/pull/17\n"}')"
[ "$got" = "pr_created https://github.com/o/r/pull/17" ] || fail 'a single-quoted << is not a heredoc opener' 'pr_created <url>' "$got"

# A backslash-escaped < is a literal, not the operator. Both brackets are
# escaped so the fixture is a real command, not a stdin redirection from EOF.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"echo \\<\\<EOF\ngh pr create --fill"},"tool_response":"https://github.com/o/r/pull/18\n"}')"
[ "$got" = "pr_created https://github.com/o/r/pull/18" ] || fail 'an escaped << is not a heredoc opener' 'pr_created <url>' "$got"

# A word-start # begins a shell comment: the <<EOF inside it never opens a
# heredoc, so the real create on the next line still classifies.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"echo hi # note about <<EOF\ngh pr create --fill"},"tool_response":"https://github.com/o/r/pull/22\n"}')"
[ "$got" = "pr_created https://github.com/o/r/pull/22" ] || fail 'a # comment hides a look-alike opener' 'pr_created <url>' "$got"

# A # inside a word is literal text, so the real heredoc after it still strips.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"echo a#b <<'"'"'EOF'"'"'\ngh pr merge 23 --squash\nEOF"},"tool_response":"✓ Squashed and merged pull request o/r#23 (t)"}')"
[ -z "$got" ] || fail 'a # inside a word does not hide the opener' '' "$got"

# An escaped space belongs to the filename word, so the # right after it is not
# a comment: the real heredoc later on the line still strips its body, and the
# example create inside it is not mistaken for a milestone.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"cat foo\\ #bar <<'"'"'EOF'"'"'\nTo open:\ngh pr create --fill\nhttps://github.com/o/r/pull/24\nEOF"},"tool_response":"To open:\ngh pr create --fill\nhttps://github.com/o/r/pull/24\n"}')"
[ -z "$got" ] || fail 'an escaped space before # still strips the heredoc body' '' "$got"

# Quotes span newlines: the closing quote on the opener line is a close, not a
# new open, so the real heredoc after it still strips its body. A preview
# inside that body then cannot suppress the real create after it.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"git commit -m \"Add a CLI example\nwith a dry-run note\" <<'"'"'EOF'"'"'\ngh pr create --dry-run\nEOF\ngh pr create --fill"},"tool_response":"https://github.com/o/r/pull/25\n"}')"
[ "$got" = "pr_created https://github.com/o/r/pull/25" ] || fail 'a heredoc after a multiline quote still strips its body' 'pr_created <url>' "$got"

# Command substitution runs a nested shell even inside double quotes, so the
# heredoc there is real: its body (a preview example) is stripped and the real
# create after it still classifies.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"echo \"$(cat <<'"'"'EOF'"'"'\ngh pr create --dry-run\nEOF\n)\"\ngh pr create --fill"},"tool_response":"https://github.com/o/r/pull/27\n"}')"
[ "$got" = "pr_created https://github.com/o/r/pull/27" ] || fail 'a heredoc inside "$( ... )" is found' 'pr_created <url>' "$got"

# Backticks are a nested shell regardless of the surrounding quote.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"echo \"`cat <<'"'"'EOF'"'"'\ngh pr create --dry-run\nEOF\n`\"\ngh pr create --fill"},"tool_response":"https://github.com/o/r/pull/28\n"}')"
[ "$got" = "pr_created https://github.com/o/r/pull/28" ] || fail 'a heredoc inside double-quoted backticks is found' 'pr_created <url>' "$got"

# Both span newlines: the substitution opening on one line must still be open
# on the line that closes it, or the closing quote would hide the real heredoc
# after it and its dry-run example would suppress the real create.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"echo \"$(cat\n)\"\ncat > f <<'"'"'EOF'"'"'\ngh pr create --dry-run\nEOF\ngh pr create --fill"},"tool_response":"https://github.com/o/r/pull/29\n"}')"
[ "$got" = "pr_created https://github.com/o/r/pull/29" ] || fail 'a multiline "$( ... )" still strips a later heredoc' 'pr_created <url>' "$got"

# The same with a multiline backtick substitution.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"echo \"`cat\n`\"\ncat > f <<'"'"'EOF'"'"'\ngh pr create --dry-run\nEOF\ngh pr create --fill"},"tool_response":"https://github.com/o/r/pull/30\n"}')"
[ "$got" = "pr_created https://github.com/o/r/pull/30" ] || fail 'a multiline backtick substitution still strips a later heredoc' 'pr_created <url>' "$got"

# `1<<8` and `n << 2` inside arithmetic expansions are shifts, not openers, so
# the merge after them still classifies.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"echo $((1<<8))\ngh pr merge 19 --squash"},"tool_response":"✓ Squashed and merged pull request o/r#19 (t)"}')"
[ "$got" = "pr_merged https://github.com/o/r/pull/19" ] || fail 'a shift in $(( )) is not a heredoc opener' 'pr_merged <url>' "$got"
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"((n << 2))\ngh pr merge 20 --squash"},"tool_response":"✓ Squashed and merged pull request o/r#20 (t)"}')"
[ "$got" = "pr_merged https://github.com/o/r/pull/20" ] || fail 'a shift in (( )) is not a heredoc opener' 'pr_merged <url>' "$got"

# Arithmetic spans newlines too: the `))` on the second line is arithmetic, not
# the close of the enclosing `$( ... )`, so the double quote stays suspended and
# the heredoc opener after it is still found. Its body is documentation.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"echo \"$(cat $(( 1 +\n2 )) <<'"'"'EOF'"'"'\ngh pr merge 31 --squash\nEOF\n)\""},"tool_response":"✓ Squashed and merged pull request o/r#31 (t)"}')"
[ -z "$got" ] || fail 'a heredoc after multiline arithmetic is stripped' '' "$got"

# ...and the real merge after that same shape still classifies.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"echo \"$(cat $(( 1 +\n2 )) <<'"'"'EOF'"'"'\ngh pr create --dry-run\nEOF\n)\"\ngh pr merge 32 --squash"},"tool_response":"✓ Squashed and merged pull request o/r#32 (t)"}')"
[ "$got" = "pr_merged https://github.com/o/r/pull/32" ] || fail 'a real merge after multiline arithmetic still classifies' 'pr_merged <url>' "$got"

# A heredoc body that ends inside `$( ... )` leaves the substitution and its
# quote open: the second heredoc after the closer is still stripped.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"echo \"$(cat <<'"'"'EOF'"'"'\nexample\nEOF\n)\" <<'"'"'EOF2'"'"'\ngh pr merge 33 --squash\nEOF2"},"tool_response":"✓ Squashed and merged pull request o/r#33 (t)"}')"
[ -z "$got" ] || fail 'a second heredoc after a substitution still strips its body' '' "$got"

# Regression: a real heredoc body is still body text, not a command.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"cat > f <<'"'"'EOF'"'"'\ngh pr merge 21 --squash\nEOF"},"tool_response":"✓ Squashed and merged pull request o/r#21 (t)"}')"
[ -z "$got" ] || fail 'a merge inside a real heredoc body is not a milestone' '' "$got"

# A merged PR's title can carry another PR's URL (backports, reverts): the
# ref on gh's merge line wins over it.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr merge 5 --squash"},"tool_response":{"stdout":"","stderr":"✓ Squashed and merged pull request o/r#5 (backports https://github.com/o/r/pull/4)"}}')"
[ "$got" = "pr_merged https://github.com/o/r/pull/5" ] || fail 'merge line ref beats a URL in the title' 'pr_merged .../pull/5' "$got"

# A create that fails because the branch already has a PR prints that PR's
# URL on stderr and exits non-zero: not a PR anybody just opened.
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr create --fill"},"tool_response":{"stdout":"","stderr":"a pull request for branch \"feat/x\" into branch \"main\" already exists:\nhttps://github.com/o/r/pull/8\n"}}')"
[ -z "$got" ] || fail 'a create refused for an existing PR is no milestone' '(nothing)' "$got"
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr create --fill"},"tool_response":{"stdout":"https://github.com/o/r/pull/9\n","stderr":"Creating pull request for feat/y into main in o/r\n"}}')"
[ "$got" = "pr_created https://github.com/o/r/pull/9" ] || fail 'create reads its URL from stdout' 'pr_created .../pull/9' "$got"

# Devin's exec: {success, output, error}, stdout+stderr in .output closed by
# "Exit code: N"; success is true even when the command failed.
got="$(classify '{"tool_name":"exec","tool_input":{"command":"gh pr create --fill"},"tool_response":{"success":true,"output":"Output from command in shell f6:\nhttps://github.com/o/r/pull/21\n\n\nExit code: 0","error":null}}')"
[ "$got" = "pr_created https://github.com/o/r/pull/21" ] || fail 'classify a Devin exec gh pr create' 'pr_created <url>' "$got"
got="$(classify '{"tool_name":"exec","tool_input":{"command":"gh pr create --fill"},"tool_response":{"success":true,"output":"a pull request for branch \"feat/x\" into branch \"main\" already exists:\nhttps://github.com/o/r/pull/8\n\nExit code: 1","error":null}}')"
[ -z "$got" ] || fail 'a failed Devin exec create is no milestone' '' "$got"
got="$(classify '{"tool_name":"exec","tool_input":{"command":"gh pr merge 22 --squash"},"tool_response":{"success":true,"output":"✓ Squashed and merged pull request o/r#22 (t)\n\nExit code: 0","error":null}}')"
[ "$got" = "pr_merged https://github.com/o/r/pull/22" ] || fail 'classify a Devin exec gh pr merge' 'pr_merged <url>' "$got"
got="$(classify '{"tool_name":"exec","tool_input":{"command":"gh pr create --fill"},"tool_response":{"success":true,"output":"https://github.com/o/r/pull/23","error":null}}')"
[ -z "$got" ] || fail 'a Devin exec without an exit code is no milestone' '' "$got"

# Cursor's Shell: .tool_output is a JSON-encoded string (or object) holding
# {output, exitCode}; non-zero exitCode is never a milestone.
got="$(classify '{"tool_name":"Shell","tool_input":{"command":"gh pr create --fill"},"tool_output":"{\"output\":\"https://github.com/o/r/pull/41\\n\",\"exitCode\":0}"}')"
[ "$got" = "pr_created https://github.com/o/r/pull/41" ] || fail 'classify a Cursor Shell gh pr create' 'pr_created <url>' "$got"
got="$(classify '{"tool_name":"Shell","tool_input":{"command":"termag-pr-create /tmp/t /tmp/b"},"tool_output":"{\"output\":\"https://github.com/o/r/pull/42\\n\",\"exitCode\":0}"}')"
[ "$got" = "pr_created https://github.com/o/r/pull/42" ] || fail 'classify a Cursor Shell termag-pr-create' 'pr_created <url>' "$got"
got="$(classify '{"tool_name":"Shell","tool_input":{"command":"gh pr create --fill"},"tool_output":"{\"output\":\"already exists: https://github.com/o/r/pull/43\\n\",\"exitCode\":1}"}')"
[ -z "$got" ] || fail 'a failed Cursor Shell create is no milestone' '' "$got"
got="$(classify '{"tool_name":"Shell","tool_input":{"command":"gh pr merge 44 --squash"},"tool_output":"{\"output\":\"✓ Squashed and merged pull request o/r#44 (t)\\n\",\"exitCode\":0}"}')"
[ "$got" = "pr_merged https://github.com/o/r/pull/44" ] || fail 'classify a Cursor Shell gh pr merge' 'pr_merged <url>' "$got"
got="$(classify '{"tool_name":"Shell","tool_input":{"command":"gh pr create --fill"},"tool_output":{"stdout":"https://github.com/o/r/pull/45\n","exitCode":0}}')"
[ "$got" = "pr_created https://github.com/o/r/pull/45" ] || fail 'classify a Cursor Shell object tool_output' 'pr_created <url>' "$got"
got="$(classify '{"tool_name":"Shell","tool_input":{"command":"gh pr create --fill"},"tool_output":"{\"output\":\"https://github.com/o/r/pull/46\\n\"}"}')"
[ -z "$got" ] || fail 'a Cursor Shell without exitCode is no milestone' '' "$got"

got="$(classify 'not json')"
[ -z "$got" ] || fail 'malformed payload is ignored' '' "$got"

# The classification must never echo the command text (only kind + url leave the box).
got="$(classify '{"tool_name":"Bash","tool_input":{"command":"gh pr create --body SECRETBODY"},"tool_response":"https://github.com/o/r/pull/1"}')"
case "$got" in *SECRETBODY*) fail 'classify leaks command text' 'kind + url only' "$got" ;; esac


# --- mirrors -----------------------------------------------------------------
# One agent config per line in the mirrors file; each resolves like the
# primary; the primary's own endpoint and duplicates are dropped; comments,
# blanks and unreadable paths are ignored; no file means no mirrors.
mdir="$WORK/mirrors"; mkdir -p "$mdir"
printf '%s' '{"termag_url":"ws://prod.internal:3040/termag/ws/agent","token":"p"}' >"$mdir/primary.json"
printf '%s' '{"termag_url":"ws://127.0.0.1:3071/termag/ws/agent","token":"s"}'    >"$mdir/stage.json"
printf '%s' '{"termag_url":"wss://other.example.com/termag/ws/agent","token":"o"}' >"$mdir/other.json"
printf '%s' '{"termag_url":"ws://prod.internal:3040/termag/ws/agent","token":"p2"}' >"$mdir/same-as-primary.json"
mirrors() { TERMAG_AGENT_CONFIG="$mdir/primary.json" TERMAG_STATUS_MIRRORS="$1" HOME="$mdir" "$SCRIPT" --print-mirrors; }

cat >"$mdir/list" <<LIST
# staging stack
$mdir/stage.json
$mdir/same-as-primary.json

$mdir/other.json   # comment after the path
$mdir/stage.json
$mdir/missing.json
LIST
got="$(mirrors "$mdir/list")"
want="$(printf '%s\n%s' 'http://127.0.0.1:3071/termag/api/status' 'https://other.example.com/termag/api/status')"
[ "$got" = "$want" ] || fail 'mirrors: resolved, deduped, primary dropped, junk ignored' "$want" "$got"

got="$(mirrors "$mdir/does-not-exist")"
[ -z "$got" ] || fail 'mirrors: no file means none' '' "$got"

# shellcheck disable=SC2088  # the literal "~/" is the input under test
printf '~/stage.json\n' >"$mdir/tilde-list"
got="$(mirrors "$mdir/tilde-list")"
want='http://127.0.0.1:3071/termag/api/status'
[ "$got" = "$want" ] || fail 'mirrors: ~/ expands to HOME' "$want" "$got"

# the default path is ~/.config/termag/status-mirrors
mkdir -p "$mdir/.config/termag"; printf '%s\n' "$mdir/other.json" >"$mdir/.config/termag/status-mirrors"
got="$(TERMAG_AGENT_CONFIG="$mdir/primary.json" HOME="$mdir" "$SCRIPT" --print-mirrors)"
want='https://other.example.com/termag/api/status'
[ "$got" = "$want" ] || fail 'mirrors: default file under ~/.config/termag' "$want" "$got"

# --print-endpoint is unaffected by mirrors
got="$(TERMAG_AGENT_CONFIG="$mdir/primary.json" HOME="$mdir" "$SCRIPT" --print-endpoint)"
want='http://prod.internal:3040/termag/api/status'
[ "$got" = "$want" ] || fail 'mirrors: primary endpoint unchanged' "$want" "$got"

# ── prompt-submit: working, plus the title once inside a cloud session ─────
# (--print-payload: pure; the title line is printed after the status payload.)
RUNDIR="$WORK/runner-state"; mkdir -p "$RUNDIR"
prompt_payload() {  # extra env, then the hook JSON on stdin
  TERMAG_STATUS_SESSION=termag-claude-runner-s2-ord_d1-r TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" HOME="$WORK/empty-home" \
    env "$@" "$SCRIPT" prompt-submit --print-payload
}
got="$(printf '{"prompt":"Fix the auth bug\\nin login.ts"}' | prompt_payload TERMAG_CLAUDE_RUNNER_ORDER=ord.1 TERMAG_CLAUDE_RUNNER_DIR="$RUNDIR" CLAUDE_CODE_REMOTE_SESSION_ID=cse_01A)"
want='{"session":"termag-claude-runner-s2-ord_d1-r","status":"working"}
{"event":"title","orderId":"ord.1","title":"Fix the auth bug"}'
[ "$got" = "$want" ] || fail 'prompt-submit in a cloud session: working plus the first line as the title' "$want" "$got"
got="$(printf '{"prompt":"Fix the auth bug"}' | prompt_payload)"
want='{"session":"termag-claude-runner-s2-ord_d1-r","status":"working"}'
[ "$got" = "$want" ] || fail 'prompt-submit outside a cloud session: working only' "$want" "$got"
# The marker is claimed before anything is posted (or printed), so a second
# prompt whose hook overlaps the first finds it taken.
[ -e "$RUNDIR/ord.1.titled" ] || fail 'prompt-submit: the once-marker is claimed before posting' 'marker present' 'absent'
got="$(printf '{"prompt":"Second prompt"}' | prompt_payload TERMAG_CLAUDE_RUNNER_ORDER=ord.1 TERMAG_CLAUDE_RUNNER_DIR="$RUNDIR" CLAUDE_CODE_REMOTE_SESSION_ID=cse_01A)"
[ "$got" = "$want" ] || fail 'prompt-submit once titled: working only' "$want" "$got"
got="$(printf '{"prompt":"  \\n\\n"}' | prompt_payload TERMAG_CLAUDE_RUNNER_ORDER=ord.2 TERMAG_CLAUDE_RUNNER_DIR="$RUNDIR" CLAUDE_CODE_REMOTE_SESSION_ID=cse_01A)"
[ "$got" = "$want" ] || fail 'prompt-submit with an empty prompt: no title' "$want" "$got"
[ ! -e "$RUNDIR/ord.2.titled" ] || fail 'prompt-submit: an empty prompt does not spend the claim' 'no marker' 'marker present'
: > "$RUNDIR/ord.3.titled"
got="$(printf '{"prompt":"Hello"}' | prompt_payload TERMAG_CLAUDE_RUNNER_ORDER=ord.3 TERMAG_CLAUDE_RUNNER_DIR="$RUNDIR" CLAUDE_CODE_REMOTE_SESSION_ID=cse_01A)"
[ "$got" = "$want" ] || fail 'prompt-submit with a pre-existing marker: working only' "$want" "$got"

# ── usage: the cloud session's token summary ──
# Two JSONL lines share a requestId and message.id (Claude Code writes one per
# content block): counted once. A line without usage, a user line and a
# truncated line are skipped. The model is the one most responses came from.
TR="$WORK/transcripts"; mkdir -p "$TR"
cat > "$TR/a.jsonl" <<'EOS'
{"type":"user","uuid":"u1","timestamp":"2026-10-09T10:00:00Z","message":{"role":"user","content":"hi"}}
{"type":"assistant","uuid":"a1","requestId":"req_1","timestamp":"2026-10-09T10:00:05Z","message":{"id":"msg_1","model":"claude-opus-5-5","usage":{"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":1000,"cache_creation_input_tokens":50}}}
{"type":"assistant","uuid":"a2","requestId":"req_1","timestamp":"2026-10-09T10:00:05Z","message":{"id":"msg_1","model":"claude-opus-5-5","usage":{"input_tokens":100,"output_tokens":20,"cache_read_input_tokens":1000,"cache_creation_input_tokens":50}}}
{"type":"assistant","uuid":"a3","requestId":"req_2","timestamp":"2026-10-09T10:01:00Z","message":{"id":"msg_2","model":"claude-haiku-5-5","usage":{"input_tokens":7,"output_tokens":3}}}
{"type":"assistant","uuid":"a4","timestamp":"2026-10-09T10:02:00Z","message":{"id":"msg_3","model":"claude-opus-5-5","usage":{"input_tokens":1,"output_tokens":1}}}
{"truncated
EOS
printf '{"type":"assistant","uuid":"b1","requestId":"req_9","timestamp":"2026-10-09T11:00:00Z","message":{"id":"msg_9","model":"claude-opus-5-5","usage":{"input_tokens":10,"output_tokens":10,"cache_read_input_tokens":5,"cache_creation_input_tokens":0}}}\n' > "$TR/b.jsonl"
usage_payload() {  # extra env, then the script args
  TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" HOME="$WORK/empty-home" env "$@" --print-payload
}
got="$(usage_payload TERMAG_CLAUDE_RUNNER_ORDER=ord.7 "$SCRIPT" usage --transcript "$TR/a.jsonl" --transcript "$TR/b.jsonl")"
want_prefix='{"event":"usage","orderId":"ord.7","input":118,"output":34,"cacheRead":1005,"cacheCreate":50,"calls":4,"model":"claude-opus-5-5","at":"'
case "$got" in "$want_prefix"*) ;; *) fail 'usage: sums the transcripts once per response, model by majority' "$want_prefix..." "$got" ;; esac
got="$(printf '{"transcript_path":"%s"}' "$TR/b.jsonl" | usage_payload TERMAG_CLAUDE_RUNNER_ORDER=ord.7 "$SCRIPT" usage)"
case "$got" in '{"event":"usage","orderId":"ord.7","input":10,"output":10,"cacheRead":5,"cacheCreate":0,"calls":1,"model":"claude-opus-5-5","at":"'*) ;; *) fail 'usage: reads the transcript the hook payload names' 'input 10 ...' "$got" ;; esac
got="$(usage_payload "$SCRIPT" usage --transcript "$TR/a.jsonl")"
[ -z "$got" ] || fail 'usage: nothing without an order' '' "$got"
got="$(usage_payload TERMAG_CLAUDE_RUNNER_ORDER=ord.7 "$SCRIPT" usage --transcript "$TR/missing.jsonl")"
[ -z "$got" ] || fail 'usage: nothing without a readable transcript' '' "$got"
printf '{"type":"user","uuid":"u1","message":{"role":"user","content":"hi"}}\n' > "$TR/empty.jsonl"
got="$(usage_payload TERMAG_CLAUDE_RUNNER_ORDER=ord.7 "$SCRIPT" usage --transcript "$TR/empty.jsonl")"
[ -z "$got" ] || fail 'usage: nothing when no response carries usage' '' "$got"

# ── stop: idle, plus the usage inside a cloud session ──────────────────────
stop_payload() {
  TERMAG_STATUS_SESSION=termag-claude-runner-s2-ord_d1-r TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" HOME="$WORK/empty-home" \
    env "$@" "$SCRIPT" stop --print-payload
}
got="$(printf '{"transcript_path":"%s","hook_event_name":"Stop"}' "$TR/b.jsonl" | stop_payload TERMAG_CLAUDE_RUNNER_ORDER=ord.8 CLAUDE_CODE_REMOTE_SESSION_ID=cse_01A)"
case "$got" in '{"session":"termag-claude-runner-s2-ord_d1-r","status":"idle"}
{"event":"usage","orderId":"ord.8","input":10,'*) ;; *) fail 'stop in a cloud session: idle, then the usage from the named transcript' 'idle + usage' "$got" ;; esac
got="$(printf '{"transcript_path":"%s"}' "$TR/b.jsonl" | stop_payload)"
[ "$got" = '{"session":"termag-claude-runner-s2-ord_d1-r","status":"idle"}' ] || fail 'stop outside a cloud session: idle only' 'idle' "$got"

# ── session-start: ~/.local/bin for Claude Code's Bash tool ────────────────
# Claude sources $CLAUDE_ENV_FILE before every Bash command, after its PATH
# snapshot, so this is the one place a PATH change reaches that shell.
SS_HOME="$WORK/ss-home"; mkdir -p "$SS_HOME/.local/bin"
printf '#!/bin/sh\necho termag-cli\n' > "$SS_HOME/.local/bin/termag"; chmod 755 "$SS_HOME/.local/bin/termag"
ENVF="$WORK/claude-env.sh"; : > "$ENVF"
env -u TMUX HOME="$SS_HOME" CLAUDE_ENV_FILE="$ENVF" "$SCRIPT" session-start </dev/null
got=$?
[ "$got" = 0 ] || fail 'session-start exits 0 outside tmux' 0 "$got"
env -u TMUX HOME="$SS_HOME" CLAUDE_ENV_FILE="$ENVF" "$SCRIPT" session-start </dev/null
got="$(grep -c 'local/bin' "$ENVF")"
[ "$got" = 1 ] || fail 'session-start writes the PATH line once' 1 "$got"
for sh in sh bash; do
  got="$(HOME="$SS_HOME" PATH=/usr/bin:/bin "$sh" -c ". '$ENVF'; . '$ENVF'; termag; printf '%s' \"\$PATH\" | tr : '\n' | grep -c local/bin")"
  [ "$got" = "termag-cli
1" ] || fail "$sh: the env file puts ~/.local/bin on PATH once" 'termag-cli + 1' "$got"
done
if command -v zsh >/dev/null 2>&1; then
  got="$(HOME="$SS_HOME" PATH=/usr/bin:/bin zsh -f -c ". '$ENVF'; termag")"
  [ "$got" = termag-cli ] || fail 'zsh: the env file puts ~/.local/bin on PATH' termag-cli "$got"
fi
got="$(HOME="$WORK/empty-home" PATH=/usr/bin:/bin sh -c ". '$ENVF'; echo \"\$PATH\"")"
[ "$got" = /usr/bin:/bin ] || fail 'no ~/.local/bin leaves PATH alone' /usr/bin:/bin "$got"
env -u CLAUDE_ENV_FILE -u TMUX HOME="$SS_HOME" "$SCRIPT" session-start </dev/null
got=$?
[ "$got" = 0 ] || fail 'session-start without CLAUDE_ENV_FILE exits 0' 0 "$got"

# ── session-start: idle once Claude is past its startup questions ──────────
# SessionStart fires only after the trust dialog and any first-run question are
# answered, with Claude at its prompt: a fresh pane reports idle instead of no
# status. Marked, so the server applies it only to a session with no status.
ss_payload() {  # hook JSON; extra env as further args
  json=$1; shift
  printf '%s' "$json" | env "$@" HOME="$SS_HOME" TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" \
    "$SCRIPT" session-start --print-payload
}
SS_WANT='{"session":"alice-web-agent","status":"idle","event":"session-start"}'
for src in startup resume clear; do
  got="$(ss_payload "{\"hook_event_name\":\"SessionStart\",\"source\":\"$src\"}" TERMAG_STATUS_SESSION=alice-web-agent)"
  [ "$got" = "$SS_WANT" ] || fail "session-start ($src) posts a marked idle" "$SS_WANT" "$got"
done
got="$(ss_payload '{"hook_event_name":"SessionStart","source":"compact"}' TERMAG_STATUS_SESSION=alice-web-agent)"
[ -z "$got" ] || fail 'session-start after a compact posts nothing (it can come mid-turn)' '' "$got"
got="$(ss_payload '' TERMAG_STATUS_SESSION=alice-web-agent)"
[ -z "$got" ] || fail 'session-start with no hook JSON posts nothing' '' "$got"
got="$(ss_payload '{"source":"startup"}' -u TMUX -u TERMAG_STATUS_SESSION)"
[ -z "$got" ] || fail 'session-start outside tmux posts nothing' '' "$got"
got="$(ss_payload '{"source":"startup"}' TERMAG_STATUS_SESSION=alice-web-agent DEVIN_PROJECT_DIR=/tmp/p)"
[ -z "$got" ] || fail "session-start under Devin posts nothing (Devin imports Claude's hooks)" '' "$got"
got="$(ss_payload '{"source":"startup","session_id":"thread-1"}' -u TMUX -u TERMAG_STATUS_SESSION TERMAG_T3=1 CLAUDE_PROJECT_DIR=/tmp/p)"
[ -z "$got" ] || fail "session-start in the t3 server posts nothing (a desktop thread's start says nothing about the project's tmux agent pane)" '' "$got"
: > "$ENVF"
got="$(ss_payload '{"source":"startup"}' TERMAG_STATUS_SESSION=alice-web-agent CLAUDE_ENV_FILE="$ENVF")"
[ "$got" = "$SS_WANT" ] || fail 'session-start posts idle and still writes the PATH line' "$SS_WANT" "$got"
got="$(grep -c 'local/bin' "$ENVF")"
[ "$got" = 1 ] || fail 'session-start that posts still writes the PATH line' 1 "$got"
# The hook runs in the foreground of Claude's start: the POST goes to the
# background, so an unreachable server never holds Claude up (curl's -m 5).
printf '{"termag_url":"ws://10.255.255.1:3040/termag/ws/agent","token":"x"}' > "$WORK/blackhole.json"
t0=$(date +%s)
printf '{"source":"startup"}' | env TERMAG_STATUS_SESSION=alice-web-agent TERMAG_AGENT_CONFIG="$WORK/blackhole.json" \
  HOME="$SS_HOME" CLAUDE_ENV_FILE="$ENVF" "$SCRIPT" session-start >/dev/null 2>&1
got=$(( $(date +%s) - t0 ))
[ "$got" -le 1 ] || fail 'session-start returns at once, the POST in the background' '<= 1s' "${got}s"

# ── Devin: the imported Claude hooks are silenced, its own hooks carry a source ──
devin_payload() {  # mode + args; the hook JSON on stdin
  DEVIN_PROJECT_DIR=/tmp/p TERMAG_STATUS_SESSION=ada-x-review TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" \
    HOME="$WORK/empty-home" "$SCRIPT" "$@" --print-payload
}
for mode in working idle stop post-tool prompt-submit notification; do
  got="$(printf '{}' | devin_payload "$mode")"
  [ -z "$got" ] || fail "under Devin a source-less $mode posts nothing" '' "$got"
done
got="$(printf '{}' | devin_payload working --source devin-hooks)"
[ "$got" = '{"session":"ada-x-review","status":"working","source":"devin-hooks"}' ] || fail 'under Devin a sourced working posts' 'working + source' "$got"
got="$(printf '{"tool_name":"read","tool_input":{"file_path":"x"}}' | devin_payload post-tool --source devin-hooks)"
[ "$got" = '{"session":"ada-x-review","status":"working","source":"devin-hooks"}' ] || fail 'post-tool carries --source' 'working + source' "$got"
got="$(printf '{"prompt":"hi"}' | devin_payload prompt-submit --source devin-hooks)"
[ "$got" = '{"session":"ada-x-review","status":"working","source":"devin-hooks"}' ] || fail 'prompt-submit carries --source' 'working + source' "$got"
got="$(printf '{"hook_event_name":"Stop"}' | devin_payload stop --source devin-hooks)"
[ "$got" = '{"session":"ada-x-review","status":"idle","source":"devin-hooks"}' ] || fail 'stop carries --source' 'idle + source' "$got"
got="$(printf '%s' '{"tool_name":"exec","tool_input":{"command":"curl -H \"Authorization: SECRET\" x"}}' | devin_payload permission-request --source devin-hooks)"
[ "$got" = '{"session":"ada-x-review","status":"waiting","source":"devin-hooks","waitingReason":"approval","message":"Needs your permission to use exec","notify":true}' ] \
  || fail 'permission-request: waiting for approval, naming the tool' 'waiting/approval/notify' "$got"
case "$got" in *SECRET*) fail 'permission-request leaks the tool input' 'tool name only' "$got" ;; esac
got="$(printf '{"hook_event_name":"SessionEnd","reason":"prompt_input_exit"}' | devin_payload session-end --source devin-hooks)"
[ "$got" = '{"session":"ada-x-review","status":"not_running","source":"devin-hooks"}' ] || fail 'session-end on exit: not_running' 'not_running' "$got"
for reason in clear resume; do
  got="$(printf '{"hook_event_name":"SessionEnd","reason":"%s"}' "$reason" | devin_payload session-end --source devin-hooks)"
  [ "$got" = '{"session":"ada-x-review","status":"idle","source":"devin-hooks"}' ] || fail "session-end on $reason: still running, idle" 'idle' "$got"
done
# Outside Devin nothing changes: Claude's source-less payload is still sent.
got="$(printf '{}' | TERMAG_STATUS_SESSION=ada-x-agent TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" HOME="$WORK/empty-home" "$SCRIPT" post-tool --print-payload)"
[ "$got" = '{"session":"ada-x-agent","status":"working"}' ] || fail 'post-tool without Devin: the Claude payload' 'working, no source' "$got"

# deploy/devin-hooks.json: every event posts with the devin-hooks source, in
# the background, through the installed termag-status.
HOOKS="$(dirname "$SCRIPT")/devin-hooks.json"
got="$(jq -r '[.hooks[][] .hooks[] .command] | map(select((test("termag-status\\\" [a-z_-]+ --source devin-hooks >/dev/null 2>&1 &$")) | not)) | length' "$HOOKS")"
[ "$got" = 0 ] || fail 'every devin-hooks.json command posts with --source devin-hooks, backgrounded' 0 "$got"
got="$(jq -r '.hooks | keys | join(",")' "$HOOKS")"
[ "$got" = 'PermissionRequest,PostToolUse,PreToolUse,SessionEnd,Stop,UserPromptSubmit' ] || fail 'devin-hooks.json events' 'six events' "$got"

# ── Cursor: the imported Claude hooks are silenced by cursor_version, its own carry a source ──
cursor_payload() {  # mode + args; the hook JSON on stdin
  TERMAG_STATUS_SESSION=ada-x-agent TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" \
    HOME="$WORK/empty-home" "$SCRIPT" "$@" --print-payload
}
for mode in pre-tool post-tool post-tool-failure prompt-submit stop notification session-end; do
  got="$(printf '{"cursor_version":"2026.11.22-e9042b2","hook_event_name":"postToolUse"}' | cursor_payload "$mode")"
  [ -z "$got" ] || fail "under Cursor a source-less $mode posts nothing" '' "$got"
done
got="$(printf '{"cursor_version":"2026.11.22-e9042b2","hook_event_name":"beforeSubmitPrompt"}' | cursor_payload prompt-submit --source cursor-hooks)"
[ "$got" = '{"session":"ada-x-agent","status":"working","source":"cursor-hooks"}' ] || fail 'Cursor prompt-submit carries --source cursor-hooks' 'working + source' "$got"
got="$(printf '{"cursor_version":"2026.11.22-e9042b2","hook_event_name":"preToolUse","tool_name":"Shell"}' | cursor_payload pre-tool --source cursor-hooks)"
[ "$got" = '{"session":"ada-x-agent","status":"working","source":"cursor-hooks"}' ] || fail 'Cursor pre-tool carries --source cursor-hooks' 'working + source' "$got"
got="$(printf '{"cursor_version":"2026.11.22-e9042b2","hook_event_name":"postToolUse","tool_name":"Read"}' | cursor_payload post-tool --source cursor-hooks)"
[ "$got" = '{"session":"ada-x-agent","status":"working","source":"cursor-hooks"}' ] || fail 'Cursor post-tool carries --source cursor-hooks' 'working + source' "$got"
got="$(printf '{"cursor_version":"2026.11.22-e9042b2","hook_event_name":"postToolUseFailure","tool_name":"Shell"}' | cursor_payload post-tool-failure --source cursor-hooks)"
[ "$got" = '{"session":"ada-x-agent","status":"working","source":"cursor-hooks"}' ] || fail 'Cursor post-tool-failure carries --source cursor-hooks' 'working + source' "$got"
got="$(printf '{"cursor_version":"2026.11.22-e9042b2","hook_event_name":"stop"}' | cursor_payload stop --source cursor-hooks)"
[ "$got" = '{"session":"ada-x-agent","status":"idle","source":"cursor-hooks"}' ] || fail 'Cursor stop carries --source cursor-hooks' 'idle + source' "$got"
got="$(printf '{"cursor_version":"2026.11.22-e9042b2","hook_event_name":"sessionEnd","reason":"completed"}' | cursor_payload session-end --source cursor-hooks)"
[ "$got" = '{"session":"ada-x-agent","status":"not_running","source":"cursor-hooks"}' ] || fail 'Cursor session-end on completed: not_running' 'not_running + source' "$got"
for reason in clear resume; do
  got="$(printf '{"cursor_version":"2026.11.22-e9042b2","hook_event_name":"sessionEnd","reason":"%s"}' "$reason" | cursor_payload session-end --source cursor-hooks)"
  [ "$got" = '{"session":"ada-x-agent","status":"idle","source":"cursor-hooks"}' ] || fail "Cursor session-end on $reason: idle" 'idle + source' "$got"
done

# deploy/cursor-hooks.json: every status event posts with --source cursor-hooks
# in the background and prints {}, and sessionStart loads space memory plus
# posts idle so cold-wake handoffs see the pane as ready.
CHOOKS="$(dirname "$SCRIPT")/cursor-hooks.json"
got="$(jq -r '[.hooks | to_entries[] | select(.key != "sessionStart") | .value[].command] | map(select((test("termag-status\\\" [a-z_-]+ --source cursor-hooks >/dev/null 2>&1 &$")) | not)) | length' "$CHOOKS")"
[ "$got" = 0 ] || fail 'every cursor-hooks.json status command posts with --source cursor-hooks, backgrounded' 0 "$got"
got="$(jq -r '.hooks.sessionStart[0].command' "$CHOOKS")"
case "$got" in *'space memory context --hook sessionStart'*) : ;; *) fail 'cursor-hooks.json sessionStart calls space memory context' 'space memory context --hook sessionStart' "$got" ;; esac
got="$(jq -r '.hooks.sessionStart[1].command' "$CHOOKS")"
case "$got" in *'termag-status" idle --source cursor-hooks </dev/null >/dev/null 2>&1 &'*) : ;; *) fail 'cursor-hooks.json sessionStart posts idle' 'termag-status idle --source cursor-hooks' "$got" ;; esac
got="$(jq -r '.hooks | keys | join(",")' "$CHOOKS")"
[ "$got" = 'beforeSubmitPrompt,postToolUse,postToolUseFailure,preToolUse,sessionEnd,sessionStart,stop' ] || fail 'cursor-hooks.json events' 'seven events' "$got"

# ── which session: tmux panes, the t3 server, no tmux at all ─────────────────
# A private tmux server under $WORK stands in for a box's: a project with a
# workstream, its ctrl pane, a session started in the home directory, and the
# t3 server's own `termag-t3` (agent/t3-bridge.js). TMUX_TMPDIR keeps even the
# "default" server inside $WORK. Skipped without tmux.
if command -v tmux >/dev/null 2>&1; then
  # Its own TMUX_TMPDIR: the next section starts another server while this
  # one may still be going away.
  TT="$WORK/tmux-t3"; mkdir -p "$TT"
  H="$WORK/t3home"; P="$H/termag/projects/x"
  mkdir -p "$P/src/deep" "$P/.worktrees/feat/lib" "$P/.worktrees/gone" "$H/scratch" "$H/elsewhere"
  ln -s "$P" "$H/x-link"
  # The default server's socket under TMUX_TMPDIR, so the no-$TMUX cases reach it too.
  mkdir -p "$TT/tmux-$(id -u)"; chmod 700 "$TT/tmux-$(id -u)"
  SOCK="$TT/tmux-$(id -u)/default"
  tm() { TMUX_TMPDIR="$TT" tmux -S "$SOCK" "$@"; }
  tm new-session -d -s ada-x-agent -c "$P" 'sleep 600'
  tm new-session -d -s ada-x-ctrl -c "$P" 'sleep 600'
  tm new-session -d -s ada-x-feat-agent -c "$P/.worktrees/feat" 'sleep 600'
  tm new-session -d -s ada-home-agent -c "$H" 'sleep 600'
  tm new-session -d -s termag-t3 -c "$H" 'sleep 600'
  SPID=$(tm display-message -p -t '=termag-t3' '#{pid}')
  T3PANE=$(tm list-panes -t '=termag-t3' -F '#{pane_id}')
  XPANE=$(tm list-panes -t '=ada-x-agent' -F '#{pane_id}')
  # As a hook runs: env, cwd and stdin from Claude Code; never posts (--print-payload).
  hook() {  # hook <dir> <TERMAG_T3> <TMUX_PANE> <mode> [stdin]
    (cd "$1" && printf '%s' "${5:-}" | env -u TERMAG_STATUS_SESSION -u CLAUDE_PROJECT_DIR HOME="$H" TMUX_TMPDIR="$TT" \
      TMUX="$SOCK,$SPID,0" TMUX_PANE="$3" ${2:+TERMAG_T3=$2} TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" \
      "$SCRIPT" "$4" --print-payload)
  }
  t3hook() {  # t3hook <CLAUDE_PROJECT_DIR> <mode> [stdin]: inside the t3 server
    (cd "$H" && printf '%s' "${3:-}" | env -u TERMAG_STATUS_SESSION HOME="$H" TMUX_TMPDIR="$TT" \
      TMUX="$SOCK,$SPID,0" TMUX_PANE="$T3PANE" TERMAG_T3=1 CLAUDE_PROJECT_DIR="$1" \
      TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" "$SCRIPT" "$2" --print-payload)
  }

  got="$(hook "$P" '' "$XPANE" working)"
  want='{"session":"ada-x-agent","status":"working"}'
  [ "$got" = "$want" ] || fail 'a project pane: its own session, payload unchanged' "$want" "$got"

  got="$(t3hook "$P" working | jq -r .session)"
  [ "$got" = ada-x-agent ] || fail 'a desktop thread in the checkout: the project agent session' ada-x-agent "$got"
  got="$(t3hook "$P/src/deep" working | jq -r .session)"
  [ "$got" = ada-x-agent ] || fail 'a thread in a subdirectory of the checkout' ada-x-agent "$got"
  got="$(t3hook "$H/x-link" working | jq -r .session)"
  [ "$got" = ada-x-agent ] || fail 'a thread in a symlink to the checkout' ada-x-agent "$got"
  got="$(t3hook "$P/.worktrees/feat/lib" working | jq -r .session)"
  [ "$got" = ada-x-feat-agent ] || fail "a thread in a workstream's worktree: that workstream's session" ada-x-feat-agent "$got"
  got="$(t3hook "$P/.worktrees/gone" working | jq -r .session)"
  [ "$got" = termag-t3 ] || fail 'a worktree with no session of its own is not filed under main' termag-t3 "$got"
  got="$(t3hook "$H/scratch" working | jq -r .session)"
  [ "$got" = termag-t3 ] || fail 'a thread outside every checkout: the t3 server session (a home-dir session never claims it)' termag-t3 "$got"
  # A renamed workstream: the worktree moved and the session renamed, its
  # session_path left behind; the pane's process moved with the directory.
  mkdir -p "$P/.worktrees/before"
  tm new-session -d -s ada-x-before-agent -c "$P/.worktrees/before" 'sleep 600'
  mv "$P/.worktrees/before" "$P/.worktrees/after"
  tm rename-session -t '=ada-x-before-agent' ada-x-after-agent
  got="$(t3hook "$P/.worktrees/after" working | jq -r .session)"
  [ "$got" = ada-x-after-agent ] || fail 'a renamed workstream (stale session_path): where its pane is now' ada-x-after-agent "$got"
  got="$(t3hook "$WORK/no-such-dir" working | jq -r .session)"
  [ "$got" = termag-t3 ] || fail 'a directory that is not there: the t3 server session' termag-t3 "$got"

  got="$(t3hook "$P" working)"
  want='{"session":"ada-x-agent","status":"working","source":"t3:claude"}'
  [ "$got" = "$want" ] || fail 'a desktop post carries source t3:claude (PreToolUse: no stdin, no thread)' "$want" "$got"
  got="$(t3hook "$P" prompt-submit '{"session_id":"8f1c2d3e-0000-4000-8000-000000000001","prompt":"hi"}')"
  want='{"session":"ada-x-agent","status":"working","source":"t3:claude","threadId":"8f1c2d3e-0000-4000-8000-000000000001"}'
  [ "$got" = "$want" ] || fail "UserPromptSubmit names the thread by the hook's session_id" "$want" "$got"
  got="$(t3hook "$P" stop '{"session_id":"8f1c2d3e-0000-4000-8000-000000000001","stop_hook_active":false}')"
  want='{"session":"ada-x-agent","status":"idle","source":"t3:claude","threadId":"8f1c2d3e-0000-4000-8000-000000000001"}'
  [ "$got" = "$want" ] || fail 'Stop names the thread too' "$want" "$got"
  got="$(t3hook "$P" stop '{"session_id":"no spaces or $hell allowed"}' | jq -c 'has("threadId")')"
  [ "$got" = false ] || fail 'an odd session_id is left out' false "$got"
  got="$(t3hook "$P" pre-tool '{"session_id":"8f1c2d3e-0000-4000-8000-000000000001","tool_name":"Bash","tool_input":{"command":"ls"}}')"
  want='{"session":"ada-x-agent","status":"working","source":"t3:claude","threadId":"8f1c2d3e-0000-4000-8000-000000000001","hook":"pre-tool"}'
  [ "$got" = "$want" ] || fail 'PreToolUse (pre-tool) names the thread too, and says it does' "$want" "$got"
  got="$(t3hook "$P" pre-tool '{"session_id":"no spaces or $hell allowed"}' | jq -c '[has("threadId"), has("hook")]')"
  [ "$got" = '[false,false]' ] || fail 'pre-tool with an odd session_id names nothing, and claims nothing' '[false,false]' "$got"
  got="$(hook "$P" '' "$XPANE" pre-tool '{"session_id":"8f1c2d3e-0000-4000-8000-000000000001"}')"
  want='{"session":"ada-x-agent","status":"working"}'
  [ "$got" = "$want" ] || fail "pre-tool in a project pane: the plain working post the old line sent" "$want" "$got"

  # A t3 server an older agent started has no TERMAG_T3: its own pane says so.
  got="$(hook "$P" '' "$T3PANE" working)"
  want='{"session":"ada-x-agent","status":"working","source":"t3:claude"}'
  [ "$got" = "$want" ] || fail 'inside the termag-t3 pane without TERMAG_T3' "$want" "$got"

  # session-start: a desktop thread's start is filed under the project's agent
  # session, whose tmux pane may be a shell or Claude's trust question, so it
  # posts nothing there, found by TERMAG_T3 or by the t3 pane alone. The
  # project's own pane still reports itself.
  got="$(t3hook "$P" session-start '{"source":"startup","session_id":"8f1c2d3e-0000-4000-8000-000000000001"}')"
  [ -z "$got" ] || fail 'session-start from a desktop thread in the checkout posts nothing (not onto the project agent session)' '' "$got"
  got="$(hook "$P" '' "$T3PANE" session-start '{"source":"startup"}')"
  [ -z "$got" ] || fail 'session-start inside the termag-t3 pane without TERMAG_T3 posts nothing' '' "$got"
  got="$(hook "$P" '' "$XPANE" session-start '{"source":"startup"}')"
  want='{"session":"ada-x-agent","status":"idle","event":"session-start"}'
  [ "$got" = "$want" ] || fail "session-start in the project's own agent pane: the marked idle" "$want" "$got"

  # No $TMUX and not the t3 server: no context, nothing posted, even though
  # display-message would name the default server's newest session.
  got="$(cd "$P" && env -u TMUX -u TMUX_PANE -u TERMAG_T3 -u TERMAG_STATUS_SESSION HOME="$H" TMUX_TMPDIR="$TT" \
    TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" "$SCRIPT" working --print-payload)"
  [ -z "$got" ] || fail 'no $TMUX: posts nothing (an ask run, the briefing)' '' "$got"
  # ...while the t3 path still finds the checkout's session on the default server.
  got="$(cd "$P" && env -u TMUX -u TMUX_PANE -u TERMAG_STATUS_SESSION -u CLAUDE_PROJECT_DIR HOME="$H" TMUX_TMPDIR="$TT" \
    TERMAG_T3=1 TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" "$SCRIPT" working --print-payload | jq -r .session)"
  [ "$got" = ada-x-agent ] || fail 'a t3 terminal (no $TMUX): the working directory, on the default server' ada-x-agent "$got"

  tm kill-server 2>/dev/null
else
  echo "skip: tmux not installed (session tests)"
fi

# ── which session: only inside tmux ─────────────────────────────────────────
# A private tmux server under $WORK stands in for a box's. TMUX_TMPDIR keeps
# even its default socket there, so a hook run without $TMUX reaches it, as
# one run by termag-subagent-run or termag-briefing would. Skipped without tmux.
if command -v tmux >/dev/null 2>&1; then
  TT="$WORK/tmux"
  mkdir -p "$TT/tmux-$(id -u)"; chmod 700 "$TT/tmux-$(id -u)"
  SOCK="$TT/tmux-$(id -u)/default"
  tm() { TMUX_TMPDIR="$TT" tmux -S "$SOCK" "$@"; }
  tm new-session -d -s ada-x-agent 'sleep 600'
  tm new-session -d -s ada-y-agent 'sleep 600'
  SPID=$(tm display-message -p -t '=ada-x-agent' '#{pid}')
  XPANE=$(tm list-panes -t '=ada-x-agent' -F '#{pane_id}')

  got="$(env -u TERMAG_STATUS_SESSION HOME="$WORK/empty-home" TMUX_TMPDIR="$TT" TMUX="$SOCK,$SPID,0" TMUX_PANE="$XPANE" \
    TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" "$SCRIPT" working --print-payload)"
  want='{"session":"ada-x-agent","status":"working"}'
  [ "$got" = "$want" ] || fail 'inside a tmux pane: the session of that pane' "$want" "$got"

  # Without $TMUX, display-message still names a session of the default server...
  got="$(env -u TMUX -u TMUX_PANE TMUX_TMPDIR="$TT" tmux display-message -p '#S' 2>/dev/null)"
  [ -n "$got" ] || fail 'precondition: display-message answers without $TMUX' '(a session name)' "$got"
  # ...but it is not this hook's, so nothing is posted.
  got="$(env -u TMUX -u TMUX_PANE -u TERMAG_STATUS_SESSION HOME="$WORK/empty-home" TMUX_TMPDIR="$TT" \
    TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" "$SCRIPT" working --print-payload)"
  [ -z "$got" ] || fail 'outside tmux: posts nothing' '' "$got"
  got="$(printf '{"hook_event_name":"Stop"}' | env -u TMUX -u TMUX_PANE -u TERMAG_STATUS_SESSION HOME="$WORK/empty-home" \
    TMUX_TMPDIR="$TT" TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" "$SCRIPT" stop --print-payload)"
  [ -z "$got" ] || fail 'outside tmux: a Stop hook posts nothing' '' "$got"
  # TERMAG_STATUS_SESSION still names the session outside tmux.
  got="$(env -u TMUX -u TMUX_PANE TERMAG_STATUS_SESSION=ada-z-agent HOME="$WORK/empty-home" TMUX_TMPDIR="$TT" \
    TERMAG_AGENT_CONFIG="$WORK/does-not-exist.json" "$SCRIPT" working --print-payload)"
  want='{"session":"ada-z-agent","status":"working"}'
  [ "$got" = "$want" ] || fail 'outside tmux, TERMAG_STATUS_SESSION still names the session' "$want" "$got"

  tm kill-server 2>/dev/null
else
  echo "skip: tmux not installed (session tests)"
fi

# A stand-in box of the e2e stack (TERMAG_E2E_ROOT, or a $TMUX socket under a
# directory holding .termag-e2e) posts only to the origins in its
# status-origins, and says so on stderr and in logs/status-refused.log.
stack="$WORK/e2e-stack"
mkdir -p "$stack/logs" "$stack/boxes/b/tmux"
: > "$stack/.termag-e2e"
printf '%s' '{"termag_url":"ws://127.0.0.1:9/termag/ws/agent","token":"real"}' > "$WORK/e2e-real.json"
e2e_post() { TERMAG_AGENT_CONFIG="$WORK/e2e-real.json" TERMAG_STATUS_SESSION=s TERMAG_STATUS_MIRRORS="$WORK/none" "$@" "$SCRIPT" working 2>&1; }
want="termag-status: refusing to post to http://127.0.0.1:9: this hook runs on a stand-in box of the e2e stack at $stack, which posts only to nothing (no status-origins)"
got="$(e2e_post env TERMAG_E2E_ROOT="$stack")"
[ "$got" = "$want" ] || fail 'e2e stack (TERMAG_E2E_ROOT), no status-origins: refused' "$want" "$got"
got="$(e2e_post env -u TERMAG_E2E_ROOT TMUX="$stack/boxes/b/tmux/sock,1,0")"
[ "$got" = "$want" ] || fail 'e2e stack ($TMUX under its root): refused' "$want" "$got"
[ "$(grep -c 'refusing to post' "$stack/logs/status-refused.log" 2>/dev/null)" = 2 ] \
  || fail 'e2e refusals are logged in the stack' 2 "$(grep -c 'refusing to post' "$stack/logs/status-refused.log" 2>/dev/null)"
# usage mode posts on its own path, before the status modes; it is guarded too.
e2e_usage() { TERMAG_AGENT_CONFIG="$WORK/e2e-real.json" TERMAG_CLAUDE_RUNNER_ORDER=ord.7 "$@" "$SCRIPT" usage --transcript "$TR/b.jsonl" 2>&1; }
got="$(e2e_usage env TERMAG_E2E_ROOT="$stack")"
[ "$got" = "$want" ] || fail 'e2e stack, usage mode: refused' "$want" "$got"
printf 'http://127.0.0.1:9\n' > "$stack/status-origins"
got="$(e2e_post env TERMAG_E2E_ROOT="$stack")"
[ -z "$got" ] || fail 'e2e stack, origin listed in status-origins: posted' '' "$got"
got="$(e2e_usage env TERMAG_E2E_ROOT="$stack")"
[ -z "$got" ] || fail 'e2e stack, usage mode, origin listed in status-origins: posted' '' "$got"
# The guard refuses everything on a stack without status-origins, so it needs
# a scripts/e2e/up.sh that writes one (#751); without it every stand-in box's
# status post would be refused.
grep -q '>"$ROOT/status-origins"' "$(dirname "$SCRIPT")/../scripts/e2e/up.sh" \
  || fail 'scripts/e2e/up.sh writes status-origins (the guard depends on #751)' '>"$ROOT/status-origins" in up.sh' '(missing)'
got="$(e2e_post env -u TERMAG_E2E_ROOT TMUX="$WORK/elsewhere/sock,1,0")"
[ -z "$got" ] || fail 'a $TMUX socket outside any stack: posted' '' "$got"
# Only a marker that is the user's own file counts (/tmp is world-writable):
# not a symlink, even to a file of theirs, and not another user's file.
# The stray root lists no origins, so a marker taken for a stack would refuse.
# Making a file the test user doesn't own needs root, so that case runs only
# as root.
stray="$WORK/stray"
mkdir -p "$stray/tmux"
ln -s "$stack/.termag-e2e" "$stray/.termag-e2e"
got="$(e2e_post env -u TERMAG_E2E_ROOT TMUX="$stray/tmux/sock,1,0")"
[ -z "$got" ] || fail 'e2e marker that is a symlink: not a stack, posted' '' "$got"
if [ "$(id -u)" = 0 ]; then
  rm "$stray/.termag-e2e"
  : > "$stray/.termag-e2e"
  chown 65534 "$stray/.termag-e2e"
  got="$(e2e_post env -u TERMAG_E2E_ROOT TMUX="$stray/tmux/sock,1,0")"
  [ -z "$got" ] || fail "another user's e2e marker: not a stack, posted" '' "$got"
else
  echo "skip: another user's e2e marker (needs root to make a file the test user doesn't own)"
fi

# ── t3-guard: a desktop thread's prompt on a session termag web drives ─────
SID=11111111-2222-4333-8444-555555555555
GUARD_CHATS="$WORK/guard-chats"
mkdir -p "$GUARD_CHATS"
printf '{"sessionId":"%s","cwd":"/w/p1"}' "$SID" > "$GUARD_CHATS/p1--w1.json"
printf '{"sessionId":"22222222-2222-4333-8444-555555555555","t3":{"threadId":"t1","at":1}}' > "$GUARD_CHATS/p2--w2.json"
# A queue file names a session too, but is no chat's state.
printf '{"sessionId":"33333333-2222-4333-8444-555555555555"}' > "$GUARD_CHATS/p3--w3.queue.json"
guard() {  # guard <session_id> [env...]: the exit code, then stderr
  sid=$1; shift
  err=$(printf '{"session_id":"%s","prompt":"hi"}' "$sid" | env -u TMUX -u TERMAG_T3 TERMAG_CHATS_DIR="$GUARD_CHATS" "$@" "$SCRIPT" t3-guard 2>&1 >/dev/null)
  echo "$? $err"
}
got=$(guard "$SID" TERMAG_T3=1)
case $got in "2 termag web has this session"*) ;; *) fail 't3-guard: a thread on a session termag web drives is refused' '2 termag web has this session…' "$got" ;; esac
got=$(guard 22222222-2222-4333-8444-555555555555 TERMAG_T3=1)
[ "$got" = '0 ' ] || fail 't3-guard: the session the thread holds goes through' '0 ' "$got"
got=$(guard 44444444-2222-4333-8444-555555555555 TERMAG_T3=1)
[ "$got" = '0 ' ] || fail 't3-guard: a session no chat names (a desktop-only thread, a fork) goes through' '0 ' "$got"
got=$(guard 33333333-2222-4333-8444-555555555555 TERMAG_T3=1)
[ "$got" = '0 ' ] || fail 't3-guard: only a chat state file counts' '0 ' "$got"
got=$(guard "$SID")
[ "$got" = '0 ' ] || fail 't3-guard: outside the t3 server, a prompt is never refused' '0 ' "$got"
got=$(guard 'x;rm' TERMAG_T3=1)
[ "$got" = '0 ' ] || fail 't3-guard: a session id it cannot read goes through' '0 ' "$got"

# The installed hook line: the guard's 2 refuses the prompt, nothing else does.
HOOK_CMD=$(jq -r '.hooks.UserPromptSubmit[0].hooks[0].command' "$(dirname "$SCRIPT")/claude-settings.json")
hook_home() {  # hook_home <guard exit or "none">: a HOME whose termag-status stub exits so for t3-guard
  h="$WORK/hook-home-$1"
  mkdir -p "$h/.local/bin"
  if [ "$1" != none ]; then
    printf '#!/bin/sh\ncat >/dev/null\n[ "$1" = t3-guard ] && exit %s\nexit 0\n' "$1" > "$h/.local/bin/termag-status"
    chmod +x "$h/.local/bin/termag-status"
  fi
  echo "$h"
}
for want in '2:2' '0:0' '1:0' 'none:0'; do
  stub=${want%%:*} code=${want##*:}
  printf '{"session_id":"%s"}' "$SID" | HOME="$(hook_home "$stub")" TERMAG_SPACE_MEMORY_MANAGED=1 sh -c "$HOOK_CMD" >/dev/null 2>&1
  got=$?
  [ "$got" = "$code" ] || fail "UserPromptSubmit hook line with a guard that exits $stub" "$code" "$got"
done

if [ "$failures" -eq 0 ]; then
  echo "PASS: endpoint resolution + auth handling + payloads + milestone classification"
  exit 0
fi
echo "$failures failure(s)"
exit 1
