#!/bin/sh
# Static checks on the skill pointers in the AGENTS.md termag seeds into new projects
# (agent/initial-AGENTS.md). Claude Code, Codex, Cursor and pi all read that file, and each finds
# termag's skills in its own directory, so the seed names a skill by `<skills>/<name>/SKILL.md` and
# lists the directories once, under "## Termag skills". The checks: every directory it lists is one
# termag-reconcile installs skills into; no pointer is spelled with one agent's directory; every
# skill it points at is installed for Claude Code and for Codex; `termag ask` is not described as
# Claude-only; and the seed leaves most of Codex's 32 KiB AGENTS.md budget to the project.
#
# Run: sh deploy/initial-agents-skills.test.sh
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
SEED="$here/../agent/initial-AGENTS.md"
failed=0
fail() { printf 'FAIL: %s\n  want: %s\n  got:  %s\n' "$1" "$2" "$3"; failed=1; }

table="$("$here/termag-reconcile" --list 2>/dev/null)"
section="$(sed -n '/^## Termag skills$/,/^## /p' "$SEED" | sed '1d;$d' | tr '\n' ' ')"
[ -n "$section" ] || fail 'the seed has a "## Termag skills" section' 'the section' '(missing)'

# shellcheck disable=SC2088  # the literal "~/" the seed spells out
for pair in 'Claude Code:.claude/skills' 'Codex:.agents/skills' 'Cursor:.cursor/skills' 'pi:.pi/agent/skills'; do
  agent="${pair%%:*}"; dir="${pair#*:}"
  case "$section" in *"\`~/$dir\` for $agent"*) ;; *)
    fail "the seed names $agent's skills directory" "\`~/$dir\` for $agent" "$section" ;; esac
  printf '%s\n' "$table" | grep -qF ":$HOME/$dir/" || fail "termag-reconcile installs skills into ~/$dir" "a row under $HOME/$dir/" '(none)'
done

# No pointer spelled with one agent's directory: a Codex pane would read ~/.claude/skills/<name>, which may not be there.
got="$(grep -nE '(~/\.claude/skills|~/\.agents/skills|~/\.cursor/skills|~/\.pi/agent/skills)/[a-z]' "$SEED" || true)"
[ -z "$got" ] || fail 'no skill pointer names one agent'"'"'s directory' '<skills>/<name>/SKILL.md' "$got"

names="$(grep -oE '<skills>/[a-z0-9-]+/SKILL\.md' "$SEED" | sed 's|<skills>/||; s|/SKILL\.md||' | sort -u)"
[ -n "$names" ] || fail 'the seed points at skills' 'some <skills>/<name>/SKILL.md' '(none)'
for name in $names; do
  [ -f "$here/claude-skills/$name/SKILL.md" ] || fail "the seed's $name skill exists" "deploy/claude-skills/$name/SKILL.md" '(missing)'
  for dir in .claude/skills .agents/skills; do
    printf '%s\n' "$table" | grep -qF "claude-skills/$name/SKILL.md:$HOME/$dir/$name/SKILL.md:" \
      || fail "termag-reconcile installs $name into ~/$dir" "claude-skills/$name/SKILL.md:$HOME/$dir/$name/SKILL.md" '(not in the table)'
  done
done

got="$(grep -n 'Claude Code turn' "$SEED" || true)"
[ -z "$got" ] || fail 'the seed does not call termag ask a Claude Code turn' 'a headless agent turn' "$got"
delegating="$(sed -n '/^## Delegating work$/,/^## /p' "$SEED" | tr '\n' ' ')"
case "$delegating" in *'`--model`'*'`codex:<model>`'*) ;; *)
  fail 'the seed says --model picks the ask'"'"'s agent' '`--model` … `codex:<model>`' "$delegating" ;; esac
# Without --model a new thread takes the asker's default (possibly Fireworks or Vercel) or the asking chat's model.
case "$delegating" in *"thread's model"*"termag's default for your asks"*"asking chat's model"*) ;; *)
  fail 'the seed says what an ask runs on without --model' "thread's model … termag's default for your asks … asking chat's model" "$delegating" ;; esac

# A skill an agent has no copy of (pi has no agent-ask) falls back to a command's --help, and termag-overlap is
# its own command, not a termag subcommand: each pointer's section names the --help that covers it.
for pair in 'termag-overlap:Overlapping work:`termag-overlap --help`' 'termag-spaces:Sharing files:`termag space --help`' \
  'agent-ask:Delegating work:`termag ask --help`'; do
  name="${pair%%:*}"; rest="${pair#*:}"; heading="${rest%%:*}"; help="${rest#*:}"
  body="$(sed -n "/^## $heading\$/,/^## /p" "$SEED" | tr '\n' ' ')"
  case "$body" in *"<skills>/$name/SKILL.md"*"$help"*) ;; *)
    fail "\"$heading\" names $name's fallback" "<skills>/$name/SKILL.md … $help" "$body" ;; esac
done
for name in $names; do
  case "$name" in termag-overlap|termag-spaces|agent-ask) ;; *)
    fail "the --help check above covers $name" 'a row for it' '(none)' ;; esac
done

# Codex reads at most project_doc_max_bytes (32 KiB) of AGENTS.md (backend/src/docsLists.test.ts); the seed is the
# project's starting point, so it keeps three quarters of that for the project's own text.
bytes="$(wc -c < "$SEED" | tr -d ' ')"
[ "$bytes" -le 8192 ] || fail 'the seed leaves Codex room for the project (at most 8 KiB)' '<= 8192' "$bytes"

[ "$failed" = 0 ] && echo 'initial-agents-skills: ok'
exit "$failed"
