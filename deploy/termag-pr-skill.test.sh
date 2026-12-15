#!/bin/sh
# Static checks on the termag-pr skill's rules: the Claude Code and pi copies
# agree; "Earlier PRs" (the run ledger) says which line goes where,
# in the Linux kernel's Fixes: form, so a later fix links back to the PR it
# fixes (the run ledger's parser reads exactly these two forms); and a
# description rewrite goes through `termag-pr-body --pr`, which changes only
# the marked part and keeps what others added around it (a bot's overview
# note, preview links).
#
# Run: sh deploy/termag-pr-skill.test.sh
# shellcheck disable=SC2016  # backticks are Markdown here
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
CLAUDE="$here/claude-skills/termag-pr/SKILL.md"
PI="$here/pi-skills/termag-pr/SKILL.md"
failed=0
fail() { printf 'FAIL: %s\n  want: %s\n  got:  %s\n' "$1" "$2" "$3"; failed=1; }

cmp -s "$CLAUDE" "$PI" || fail 'the Claude Code and pi copies are identical' 'no diff' "$(diff "$CLAUDE" "$PI" | head -5)"

grep -qxF '## Earlier PRs: `Fixes:` and `Follow-up to`' "$CLAUDE" || fail 'the skill has the Earlier PRs section' 'the heading' '(missing)'
# The section sits before "## Also", where an agent writing the body reads it.
earlier="$(grep -n '^## Earlier PRs' "$CLAUDE" | cut -d: -f1)"
also="$(grep -n '^## Also$' "$CLAUDE" | cut -d: -f1)"
[ -n "$earlier" ] && [ -n "$also" ] && [ "$earlier" -lt "$also" ] || fail 'Earlier PRs comes before Also' "before line $also" "line $earlier"

body="$(tr '\n' ' ' < "$CLAUDE" | tr -s ' ')"
for needle in 'Fixes: #2291 ("fix(chat): a turn'"'"'s cost counts once")' 'Follow-up to #2290 ("feat(chat): the Agents panel")' \
  'at the end of `## Summary`' 'Linux kernel' '`owner/repo#N`' 'Name only a PR you checked' 'leave the line out rather than guess' \
  'Not for the PRs of your own stack' 'End the commit message with the same lines' '`gh pr view <N> --repo <owner/repo>'; do
  case "$body" in *"$needle"*) ;; *) fail "the skill says: $needle" "$needle" '(missing)' ;; esac
done

# A description rewrite reads the PR's current description (--pr) and keeps
# what anyone else added around the markers; a fresh body over an existing PR
# is what the rule exists to stop.
for needle in '`termag-pr-body --pr <n> <dir>/body.md > <dir>/marked.md && gh pr edit <n> --body-file <dir>/marked.md`' \
  "a review bot's overview note (Bugbot's summary block)" 'branch and commit preview links' 'storybook preview links' \
  'never write a whole new description over a PR that has one' \
  'fetch it (`gh pr view <n> --json body --jq .body`)'; do
  case "$body" in *"$needle"*) ;; *) fail "the skill says: $needle" "$needle" '(missing)' ;; esac
done

[ "$failed" -eq 0 ] && echo 'termag-pr-skill: ok'
exit "$failed"
