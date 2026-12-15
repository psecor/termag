#!/bin/bash
# Tests deploy/termag-pane-shell in real tmux panes, through the zshenv line
# that sources it (packer/scripts/box-lib.sh ZSHENV_PANE_SHELL):
#
#   * a `claude` typed in a workstream's ctrl pane or a terminal tab runs on
#     the backend its agent session stored (TERMAG_PANE_CLAUDE), with `-` for
#     the replay and the person's arguments, and says why when the backend
#     is not set up instead of starting the default one
#   * the agent pane's `claude` stays plain (its launch line defines its own),
#     and `pi` there runs the stored pi launch (TERMAG_PANE_PI)
#   * nothing stored, a session that is not a termag pane, a non-interactive
#     zsh or one outside tmux: the plain command
#
# Needs tmux and zsh; skips without them (box-ami-ci.yml installs both for it
# alone). Run: sh deploy/termag-pane-shell.test.sh
set -u

DIR="$(cd "$(dirname "$0")" && pwd)"
for tool in tmux zsh; do
  command -v "$tool" >/dev/null 2>&1 || { echo "SKIP: no $tool"; exit 0; }
done
LINE="$(sed -n "s/^ZSHENV_PANE_SHELL='\(.*\)'\$/\1/p" "$DIR/../packer/scripts/box-lib.sh")"
WORK="$(mktemp -d)"
SOCK="$WORK/tmux.sock"
# Every client the test's own environment: a new session takes PATH from the
# client that creates it, not from the server.
tm() { env -i PATH="$BIN:/usr/bin:/bin" HOME="$HOME_DIR" TERM=xterm-256color tmux -S "$SOCK" -f /dev/null "$@"; }
trap 'tm kill-server 2>/dev/null; rm -rf "$WORK"' EXIT

failures=0
fail() {
  echo "FAIL: $1"
  echo "  expected: $2"
  echo "  got:      $3"
  failures=$((failures + 1))
}
[ -n "$LINE" ] || { echo 'FAIL: no ZSHENV_PANE_SHELL in box-lib.sh'; exit 1; }

BIN="$WORK/bin"; HOME_DIR="$WORK/home"
mkdir -p "$BIN" "$HOME_DIR/.local/share/termag"
cp "$DIR/termag-pane-shell" "$HOME_DIR/.local/share/termag/pane-shell.zsh"
printf '%s\n' "$LINE" > "$WORK/zshenv-line"
cat > "$BIN/termag-credentials" <<'EOF'
#!/bin/sh
[ -n "${FAIL:-}" ] && { echo 'launch-settings: not set up' >&2; exit 3; }
echo "{${TERMAG_PROJECT:-} $*}"
EOF
cat > "$BIN/claude" <<'EOF'
#!/bin/sh
printf 'claude %s ' "${TERMAG_SESSION_KIND:-}"; printf '[%s]' "$@"; echo
EOF
cat > "$BIN/pi" <<'EOF'
#!/bin/sh
printf 'pi '; printf '[%s]' "$@"; echo
EOF
cat > "$BIN/termag-agent-otel" <<'EOF'
#!/bin/sh
printf 'otel %s %s ' "${TERMAG_SESSION_KIND:-}" "${TERMAG_PROJECT:-}"; printf '[%s]' "$@"; echo
EOF
chmod +x "$BIN"/*
# The stubs print each argument in brackets, so an argument split in two or
# two run together shows.

# One tmux server for the test, with the stubs first on PATH. The workstream "ws" has stored launches on
# its agent session; "bare" has an agent session with none.
tm new-session -d -s u-p-ws-agent -x 120 -y 30 'sleep 600'
tm new-session -d -s u-p-bare-agent 'sleep 600'
tm set-environment -t =u-p-ws-agent TERMAG_PANE_CLAUDE 'TERMAG_PROJECT=p TERMAG_WORKSTREAM=ws termag-credentials launch-settings --backend fireworks --model m1'
tm set-environment -t =u-p-ws-agent TERMAG_PANE_PI 'TERMAG_PROJECT=p termag-agent-otel pi -- termag-pi-fireworks --model m1'

# in_pane NAME WHERE ZSH_FLAGS COMMANDS: run COMMANDS in a zsh started with
# ZSH_FLAGS in a pane (a new session NAME, or a new window of session WHERE),
# after the zshenv line, and print what they printed.
# Its own files each time: it runs in $(…), so a counter would never advance.
in_pane() {
  local script out
  script=$(mktemp "$WORK/run-XXXXXX") out=$(mktemp -u "$WORK/out-XXXXXX")
  { printf '%s\n' "$LINE"; printf '{ %s; } >%s 2>&1; print "rc=$?" >>%s\n' "$4" "$out" "$out"; } > "$script"
  if [ -n "$2" ]; then tm new-window -t "=$2:" "zsh $3 $script"; else tm new-session -d -s "$1" "zsh $3 $script"; fi
  local tries=100
  until grep -q '^rc=' "$out" 2>/dev/null || [ "$tries" = 0 ]; do tries=$((tries - 1)); sleep 0.1; done
  cat "$out" 2>/dev/null
}
expect() { [ "$3" = "$2" ] || fail "$1" "$2" "$3"; }

S='{p launch-settings --backend fireworks --model m1 -}'
expect 'the ctrl pane runs claude on the stored backend, with the person'"'"'s arguments' \
  "claude interactive [--settings][$S][-r][a b]
rc=0" "$(in_pane u-p-ws-ctrl '' '-f -i' "claude -r 'a b'")"
expect 'a terminal tab does too' \
  "claude interactive [--settings][$S][--continue]
rc=0" "$(in_pane u-p-ws-ctrl-3 '' '-f -i' 'claude --continue')"
expect 'a backend not set up says why and starts nothing' \
  'launch-settings: not set up
rc=3' "$(in_pane u-p-ws-ctrl-2 '' '-f -i' 'FAIL=1 claude')"
expect 'the agent pane keeps a plain claude' \
  'claude  [-p][hi]
rc=0' "$(in_pane '' u-p-ws-agent '-f -i' 'claude -p hi')"
expect 'the agent pane has no claude function, so the launch line'"'"'s TERMAG_SESSION_KIND reaches claude and stays out of the shell, even with POSIX_BUILTINS' \
  'command
claude interactive [-p][hi]
after=unset
rc=0' "$(in_pane '' u-p-ws-agent '-f -i' 'setopt posix_builtins; whence -w claude | cut -d" " -f2; TERMAG_SESSION_KIND=interactive claude -p hi; print "after=${TERMAG_SESSION_KIND-unset}"')"
expect 'the agent pane runs pi on the stored backend' \
  'otel interactive p [pi][--][termag-pi-fireworks][--model][m1][--continue]
rc=0' "$(in_pane '' u-p-ws-agent '-f -i' 'pi --continue')"
expect 'the ctrl pane runs pi on the stored backend too' \
  'otel interactive p [pi][--][termag-pi-fireworks][--model][m1][-p][a b]
rc=0' "$(in_pane u-p-ws-ctrl-4 '' '-f -i' "pi -p 'a b'")"
expect 'a workstream with nothing stored runs the plain commands' \
  'claude  [-r][x]
pi [-c]
rc=0' "$(in_pane u-p-bare-ctrl '' '-f -i' 'claude -r x; pi -c')"
expect 'a ctrl pane whose agent session is gone runs the plain command' \
  'claude  [-v]
rc=0' "$(in_pane u-p-gone-ctrl '' '-f -i' 'claude -v')"
expect 'a session that is not a termag pane runs the plain command' \
  'claude  [-v]
rc=0' "$(in_pane scratch '' '-f -i' 'claude -v')"
expect 'a non-interactive zsh reads nothing' \
  'command
rc=0' "$(in_pane u-p-ws-ctrl-5 '' '-f' 'whence -w claude | cut -d" " -f2')"
expect 'an interactive zsh outside tmux reads nothing' \
  'command
rc=0' "$(in_pane u-p-ws-ctrl-6 '' '-f -i' "TMUX= zsh -f -i -c '. $WORK/zshenv-line; whence -w claude | cut -d\" \" -f2'")"

if [ "$failures" -gt 0 ]; then
  echo "$failures failure(s)"
  exit 1
fi
echo 'PASS: ctrl pane and tabs on the stored backend, refusal, plain agent-pane claude, pi, nothing stored, other sessions, non-interactive and outside tmux'
