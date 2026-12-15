#!/bin/sh
# Static checks on the agent-send skill that termag-reconcile installs for
# Claude Code and pi: the two copies agree and are in the reconcile table, the description says when to
# use it and when agent-ask fits instead, the body has the address, the file-on-stdin rule, --no-reply
# for an FYI and how to read and answer a <termag-message>, every flag it shows is one `termag send`
# takes, and no example puts a message on the command line.
#
# Run: sh deploy/agent-send-skill.test.sh
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
CLAUDE="$here/claude-skills/agent-send/SKILL.md"
PI="$here/pi-skills/agent-send/SKILL.md"
SEND_TS="$here/../cli/src/send.ts"
failed=0
fail() { printf 'FAIL: %s\n  want: %s\n  got:  %s\n' "$1" "$2" "$3"; failed=1; }

[ -f "$CLAUDE" ] || fail 'the Claude Code copy exists' "$CLAUDE" '(missing)'
[ -f "$PI" ] || fail 'the pi copy exists' "$PI" '(missing)'
cmp -s "$CLAUDE" "$PI" || fail 'the Claude Code and pi copies are identical' 'no diff' "$(diff "$CLAUDE" "$PI" | head -5)"

# Codex loads account skills from ~/.agents/skills, which termag-reconcile fills from claude-skills/.
grep -q '^  for skill in agent-ask agent-send ' "$here/termag-reconcile" || fail 'termag-reconcile installs the skill for Codex' 'agent-send in the ~/.agents/skills list' '(missing)'

# shellcheck disable=SC2016  # $HOME is literal in the reconcile table
for row in 'claude-skills/agent-send/SKILL.md:$HOME/.claude/skills/agent-send/SKILL.md:644:file:noenable:feature' \
  'pi-skills/agent-send/SKILL.md:$HOME/.pi/agent/skills/agent-send/SKILL.md:644:file:noenable:feature'; do
  grep -qF "$row" "$here/termag-reconcile" || fail 'termag-reconcile installs the skill' "$row" '(not in the table)'
done

name="$(sed -n '2,/^---$/p' "$CLAUDE" | sed -n 's/^name: //p')"
[ "$name" = agent-send ] || fail 'the skill is named agent-send' agent-send "$name"
description="$(sed -n '2,/^---$/p' "$CLAUDE" | sed -n 's/^description: //p')"
case "$description" in *': '*) fail 'the description holds no ": " (strict YAML, unquoted)' 'no ": "' "$description" ;; esac
body="$(sed '1,/^---$/d' "$CLAUDE" | tr '\n' ' ' | tr -s ' ')"

for needle in '`termag send`' "owner's termag chat sessions" 'any of their boxes' 'tell, message, ping, update or hand something' \
  'your address' '`<termag-message>` element' '--no-reply for an FYI' 'use `termag ask` instead'; do
  case "$description" in *"$needle"*) ;; *) fail "the description says: $needle" "$needle" "$description" ;; esac
done
len="$(printf '%s' "$description" | wc -c | tr -d ' ')"
[ "$len" -le 1024 ] || fail 'the description fits the 1024-character skill limit' '<= 1024' "$len"

for needle in 'as their own prompt' 'termag send --address' 'Every message you send carries it already' \
  'Pick a directory of your own' 'mktemp -d' 'with your file-writing tool' 'termag send <target> - < <dir>/message.md' \
  '**`--no-reply` for an FYI**' "don't wait, poll or sleep for it" 'Never put the message itself on the command line' \
  'reply="expected"' 'reply="none"' "don't reply" 'termag send ws:<their session> --re <id> - < <dir>/reply.md' \
  'read it as `<`' 'check with your owner first' 'Never send an acknowledgement' '`--reply-to <one of' 'Send or ask?' \
  'else `termag ask --help`' 'From a terminal pane' "its session can't receive" "so don't hand it out"; do
  case "$body" in *"$needle"*) ;; *) fail "the body says: $needle" "$needle" '(missing)' ;; esac
done

# Every --flag the skill shows is one termag send takes (cli/src/send.ts's options), or a --find/--address mode.
flags="$(grep -o -- '--[a-z][a-z-]*' "$CLAUDE" | sort -u)"
for f in $flags; do
  opt="${f#--}"
  # The CLI's global options (cli/src/args.ts GLOBAL_OPTIONS) go with any command.
  case "$opt" in help|json|host|yes|version) continue ;; esac
  grep -q "^ *'\{0,1\}$opt'\{0,1\}: { type:" "$SEND_TS" || fail "termag send takes $f" "$opt in SEND_COMMANDS.send.options" '(not an option)'
done

# No example puts a message's text on the command line: a sh line runs termag send with - < file, or names
# no text at all (--address). The element's own <reply-with>, which the orchestrator writes, is the only
# quoted reply, and it is shown as what arrives, not run.
# Fences may be indented (inside a list): match their markers with any leading spaces.
fenced="$(sed -n '/^ *```sh$/,/^ *```$/p' "$CLAUDE")"
sends="$(printf '%s\n' "$fenced" | grep -c 'termag send' || true)"
[ "$sends" -ge 2 ] || fail 'the sh examples are found (indented fences too)' '>= 2 termag send lines' "$sends"
inline="$(printf '%s\n' "$fenced" | grep 'termag send' | grep -v -- ' - < ' | grep -v -- '--address' || true)"
[ -z "$inline" ] || fail 'every sh example sends from a file on stdin' "termag send … - < <dir>/…" "$inline"

# The same text is pi's, and pi has no agent-ask skill: the description names the command, not that skill.
case "$description" in *agent-ask*) fail 'the description names termag ask, not the agent-ask skill pi lacks' 'termag ask' "$description" ;; esac

[ "$failed" = 0 ] && echo 'agent-send skill: ok'
exit "$failed"
