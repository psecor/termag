#!/bin/sh
# Static checks on the termag-verify skill that termag-reconcile installs for
# Claude Code and pi: the two copies agree and are in the reconcile table, the
# description says it runs only when asked, the body covers each step (the
# depth table, starting the app, cases, main only when it proves something,
# the evidence), the paths it names exist, and PR workflow references are
# scoped to Termag repository demos.
#
# Run: sh deploy/termag-verify-skill.test.sh
# shellcheck disable=SC2016  # backticks are Markdown here
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
CLAUDE="$here/claude-skills/termag-verify/SKILL.md"
PI="$here/pi-skills/termag-verify/SKILL.md"
AGENTS="$here/../agent/initial-AGENTS.md"
failed=0
fail() { printf 'FAIL: %s\n  want: %s\n  got:  %s\n' "$1" "$2" "$3"; failed=1; }

[ -f "$CLAUDE" ] || fail 'the Claude Code copy exists' "$CLAUDE" '(missing)'
[ -f "$PI" ] || fail 'the pi copy exists' "$PI" '(missing)'
cmp -s "$CLAUDE" "$PI" || fail 'the Claude Code and pi copies are identical' 'no diff' "$(diff "$CLAUDE" "$PI" | head -5)"

for row in 'claude-skills/termag-verify/SKILL.md:$HOME/.claude/skills/termag-verify/SKILL.md:644:file:noenable:feature' \
  'pi-skills/termag-verify/SKILL.md:$HOME/.pi/agent/skills/termag-verify/SKILL.md:644:file:noenable:feature'; do
  grep -qxF "$row" "$here/termag-reconcile" || fail 'termag-reconcile installs the skill' "$row" '(not in the table)'
done

name="$(sed -n '2,/^---$/p' "$CLAUDE" | sed -n 's/^name: //p')"
[ "$name" = termag-verify ] || fail 'the skill is named termag-verify' termag-verify "$name"
description="$(sed -n '2,/^---$/p' "$CLAUDE" | sed -n 's/^description: //p')"
body="$(sed '1,/^---$/d' "$CLAUDE" | tr '\n' ' ' | tr -s ' ')"

for needle in 'Playwright' 'Use only when someone asks' 'verify, test, demo or record' 'before/after screenshots or video'; do
  case "$description" in *"$needle"*) ;; *) fail "the description says: $needle" "$needle" "$description" ;; esac
done

for needle in 'lightest proof' 'Only localhost' '| The change | The proof | Run `main`? |' 'Run the existing tests that cover the change first' \
  'start nothing' '`termag-env up`' '`bash scripts/e2e/up.sh`' \
  'about 10 minutes' '`mcp__playwright__browser_*`' '`browser_snapshot`' 'Three cases at most' \
  'fail on `main` and pass on the branch' '`git worktree add <dir>/main origin/main`' \
  "/opt/playwright/node_modules/playwright/index.mjs" '`## Verification`' '| Case | main | branch |' \
  '`termag pr attach`' '`termag space put`' 'Never commit screenshots or videos' \
  'what plausible bug would this catch' 'not from reading the new code' 'already fail on `main`' \
  '`BLOCKED: <command> -> <error>`'; do
  case "$body" in *"$needle"*) ;; *) fail "the body says: $needle" "$needle" '(missing)' ;; esac
done

# The termag paths it sends an agent to are real.
for rel in scripts/demo-kit/demo-kit.mjs scripts/e2e/up.sh scripts/e2e/down.sh deploy/termag-env; do
  [ -e "$here/../$rel" ] || fail "the skill's $rel exists" "$rel" '(missing)'
done

# Generic project guidance never invokes the skill by default. The PR skills
# may refer to its checkout rules only in the Termag repository video bullet.
! grep -qF 'termag-verify' "$AGENTS" || fail 'generic guidance keeps verify opt-in' '(no mention)' "$AGENTS"
for f in "$here/claude-skills/termag-pr/SKILL.md" "$here/pi-skills/termag-pr/SKILL.md"; do
  awk '
    /^- / { termag_demo = /^- For Termag repository video,/ }
    /termag-verify/ { if (!termag_demo) exit 1; found = 1 }
    END { if (!found) exit 1 }
  ' "$f" || fail 'PR skill scopes its verify reference to Termag repository video' 'Termag video bullet only' "$f"
done

[ "$failed" = 0 ] && echo 'PASS: termag-verify skill'
exit "$failed"
