#!/usr/bin/env bash
# deploy/termag-bazel-hygiene against a fake output user root, baked root,
# repository contents cache, /proc and df:
# - under 60 % used it does nothing; from 60 % the hygiene tier, from 95 % the
#   reclaim tier, with their windows (14 d / 24 h for bases, 14 d / 3 d for
#   the contents cache);
# - never a base used in the last 24 h, one with a live server, or one whose
#   lock is held; always an orphan (workspace gone) and a <base>.rm.* leftover;
#   a link to the claimed baked base takes the base with it; an unclaimed
#   baked base goes after its window; gomodcache, install/ and cache/ stay;
# - nothing at all while a bazel command runs; the contents cache is left
#   while a bazel server is up or its gc_lock is held;
# - the budget stops it; the report is posted with what it freed.
set -u
HYG="$(cd "$(dirname "$0")" && pwd)/termag-bazel-hygiene"
W=$(mktemp -d)
LOCKER=
cleanup() { [ -z "$LOCKER" ] || kill "$LOCKER" 2>/dev/null; chmod -R u+w "$W" 2>/dev/null; rm -rf "$W"; }
trap cleanup EXIT
fails=0
fail() { printf 'FAIL: %s\n  want: %s\n  got:  %s\n' "$1" "$2" "$3"; fails=$((fails + 1)); }
has()   { case "$2" in *"$3"*) ;; *) fail "$1" "$3" "$2" ;; esac; }
lacks() { case "$2" in *"$3"*) fail "$1" "(not) $3" "$2" ;; esac; }
gone()  { [ ! -e "$2" ] && [ ! -L "$2" ] || fail "$1" "gone: $2" present; }
kept()  { [ -e "$2" ] || [ -L "$2" ] || fail "$1" "kept: $2" gone; }

STUB="$W/stub" STATE="$W/state"
mkdir -p "$STUB" "$STATE"
export STATE
cat > "$STUB/df" <<'EOF'
#!/bin/sh
printf 'Filesystem 1M-blocks Used Available Capacity Mounted on\n/dev/root 150000 1 %s %s%% /\n' "$(cat "$STATE/free")" "$(cat "$STATE/used")"
EOF
cat > "$STUB/curl" <<'EOF'
#!/bin/sh
cfg=$(cat)
printf 'curl %s [%s]\n' "$*" "$cfg" >> "$STATE/curl.log"
printf 204
EOF
chmod 755 "$STUB"/*

H="$W/home" UR="$W/ur" BR="$W/baked" PROC="$W/proc"
md5() { printf '%s' "$1" | md5sum | cut -d' ' -f1; }
age() { find "$1" -exec touch -h -d "$2 days ago" {} +; }   # path days
mkbase() {  # mkbase DIR WORKSPACE DAYS
  mkdir -p "$1/execroot" "$1/server"
  printf '%s' "$2" > "$1/DO_NOT_BUILD_HERE"
  : > "$1/command.log"; : > "$1/lock"
  head -c 1048576 /dev/zero > "$1/execroot/blob"
  chmod -R a-w "$1/execroot"
  age "$1" "$3"
}
setup() {
  chmod -R u+w "$W" 2>/dev/null
  rm -rf "$H" "$UR" "$BR" "$PROC" "$W/ws-"*
  mkdir -p "$H/.cache/bazel-repo-contents" "$UR/install/x" "$UR/cache/repos" "$BR/gomodcache/cache" "$PROC" "$W/ws-a" "$W/ws-b" "$W/ws-e" "$W/ws-g" "$W/ws-h"
  printf 'common --repo_contents_cache=~/.cache/bazel-repo-contents\n' > "$H/.bazelrc"
  A="$UR/$(md5 a)"; mkbase "$A" "$W/ws-a" 20            # idle 20 d, workspace there
  B="$UR/$(md5 b)"; mkbase "$B" "$W/ws-b" 2             # idle 2 d
  C="$UR/$(md5 c)"; mkbase "$C" "$W/ws-c-gone" 3        # orphan, 3 d
  D="$UR/$(md5 d)"; mkbase "$D" "$W/ws-d-gone" 0        # orphan, but used today
  E="$UR/$(md5 e)"; mkbase "$E" "$W/ws-e" 20; echo $$ > "$E/server/server.pid.txt"; age "$E" 20   # live server
  F="$UR/$(md5 f).rm.123"; mkbase "$F" "$W/whatever" 0  # an earlier delete's leftover
  G="$UR/$(md5 g)"; mkbase "$BR/webapp" "$W/ws-g" 20; ln -s "$BR/webapp" "$G"; echo "$W/ws-g" > "$BR/webapp.claimed-by"
  HB="$UR/$(md5 h)"; mkbase "$HB" "$W/ws-h" 20          # its lock will be held
  mkbase "$BR/other" /home/termag/src/webapp 20       # the image's, never claimed
  touch -d '20 days ago' "$BR/gomodcache/cache" "$BR/gomodcache"
  R="$H/.cache/bazel-repo-contents"
  mkdir -p "$R/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/11111111-1111-4111-8111-111111111111/x" "$R/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/22222222-2222-4222-8222-222222222222/x" "$R/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/33333333-3333-4333-8333-333333333333/x"; : > "$R/gc_lock"
  for u in aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/11111111-1111-4111-8111-111111111111 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/22222222-2222-4222-8222-222222222222 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/33333333-3333-4333-8333-333333333333; do head -c 65536 /dev/zero > "$R/$u/x/f"; : > "$R/$u.recorded_inputs"; done
  touch -d '20 days ago' "$R/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/11111111-1111-4111-8111-111111111111.recorded_inputs"; touch -d '5 days ago' "$R/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/22222222-2222-4222-8222-222222222222.recorded_inputs"; touch -d '1 days ago' "$R/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/33333333-3333-4333-8333-333333333333.recorded_inputs"
  echo 1000 > "$STATE/free"; : > "$STATE/curl.log"
}
proc_add() {  # proc_add PID COMM ARGV0
  mkdir -p "$PROC/$1"; printf '%s\n' "$2" > "$PROC/$1/comm"; printf '%s\0x\0' "$3" > "$PROC/$1/cmdline"
}
run() {
  HOME="$H" USER=me PATH="$STUB:$PATH" TERMAG_BAZEL_OUTPUT_USER_ROOT="$UR" TERMAG_BAKED_OUTPUT_ROOT="$BR" \
    TERMAG_HYGIENE_PROC="$PROC" TERMAG_BAZEL_SYSTEM_RC="$W/no-system-rc" TERMAG_AGENT_CONFIG="${CFG:-$W/no-config}" bash "$HYG" "$@" 2>&1
}

# Under 60 %: nothing.
setup; echo 59 > "$STATE/used"
out=$(run)
has 'under 60% it says so' "$out" 'bazel-hygiene: 59% used, under 60%; nothing to do'
kept 'and removes nothing' "$A"
out=$(TERMAG_HYGIENE_DISK_PCT=50 run)
has 'TERMAG_HYGIENE_DISK_PCT moves the threshold' "$out" 'hygiene tier from 59% used'

# The hygiene tier at 70 %.
setup; echo 70 > "$STATE/used"
out=$(run --trigger timer)
gone 'hygiene: a base idle 20 days goes' "$A"
kept 'hygiene: a base idle 2 days stays' "$B"
gone 'an orphan (workspace gone) goes' "$C"
kept 'an orphan used today stays (24 h guard)' "$D"
kept 'a base with a live server stays' "$E"
has 'and says why' "$out" "left $E: a bazel server is live in it"
gone "an earlier delete's leftover goes" "$F"
gone 'the link to the claimed baked base goes' "$G"
gone 'and the baked base with it' "$BR/webapp"
gone 'the unclaimed baked base, 20 days old, goes' "$BR/other"
kept 'gomodcache stays' "$BR/gomodcache/cache"
kept 'install/ stays' "$UR/install/x"
kept 'cache/ stays' "$UR/cache/repos"
gone 'a contents entry unused 20 days goes' "$R/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/11111111-1111-4111-8111-111111111111"
gone 'with its .recorded_inputs' "$R/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/11111111-1111-4111-8111-111111111111.recorded_inputs"
kept 'one unused 5 days stays in the hygiene tier' "$R/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/22222222-2222-4222-8222-222222222222"
kept 'one used yesterday stays' "$R/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/33333333-3333-4333-8333-333333333333"
kept 'the gc_lock stays' "$R/gc_lock"
has 'it counts the entries' "$out" 'removed 1 repository contents cache entries unused for 14 days or more'
has 'the last line names the tier' "$out" '(hygiene tier from 70% used)'
has 'no agent config, no report' "$out" 'report: not posted: no agent config'
for left in "$UR"/*.rm.* "$BR"/*.rm.*; do [ ! -e "$left" ] || fail 'nothing is left moved aside' '(no .rm.)' "$left"; done

# The reclaim tier at 96 %.
setup; echo 96 > "$STATE/used"
out=$(run)
gone 'reclaim: a base idle 2 days goes' "$B"
kept 'reclaim: still not one used today' "$D"
kept 'reclaim: still not one with a live server' "$E"
gone 'reclaim: a contents entry unused 5 days goes' "$R/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/22222222-2222-4222-8222-222222222222"
kept 'reclaim: one used yesterday stays' "$R/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/33333333-3333-4333-8333-333333333333"
has 'the last line names the tier' "$out" '(reclaim tier from 96% used)'

# A held lock: the base stays.
setup; echo 70 > "$STATE/used"
flock -x "$HB/lock" sleep 30 & LOCKER=$!
sleep 0.3
out=$(run)
kept 'a base whose lock is held stays' "$HB"
has 'and says so' "$out" "left $HB: its lock is held"
kill "$LOCKER" 2>/dev/null; wait "$LOCKER" 2>/dev/null; LOCKER=

# A bazel command running: nothing at all.
setup; echo 96 > "$STATE/used"
proc_add 4242 bazel bazel
out=$(run)
kept 'a running bazel command stops everything (bases)' "$A"
kept '(contents cache)' "$R/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/11111111-1111-4111-8111-111111111111"
has 'and it says so' "$out" 'a bazel command is running (pid 4242)'

# A bazel server up: bases are judged one by one, the contents cache is left.
setup; echo 70 > "$STATE/used"
proc_add 4343 java 'bazel(webapp)'
out=$(run)
gone 'an idle server elsewhere does not keep an old base' "$A"
kept 'but the contents cache is left' "$R/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/11111111-1111-4111-8111-111111111111"
has 'and it says why' "$out" 'left the repository contents cache: a bazel server is up'

# Its gc_lock held: the contents cache is left.
setup; echo 70 > "$STATE/used"
flock -x "$R/gc_lock" sleep 30 & LOCKER=$!
sleep 0.3
out=$(run)
kept 'a held gc_lock keeps the contents cache' "$R/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/11111111-1111-4111-8111-111111111111"
has 'and it says so' "$out" 'its gc_lock is held'
kill "$LOCKER" 2>/dev/null; wait "$LOCKER" 2>/dev/null; LOCKER=

# No repo contents cache in ~/.bazelrc: none touched.
setup; echo 70 > "$STATE/used"; : > "$H/.bazelrc"
run >/dev/null
kept 'no --repo_contents_cache, nothing pruned there' "$R/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/11111111-1111-4111-8111-111111111111"

# A spent budget: nothing new is started.
setup; echo 70 > "$STATE/used"
out=$(run --budget 0)
kept 'budget 0 removes nothing' "$A"
has 'and says so' "$out" 'budget of 0s spent'

# The report: posted with the agent token on stdin, and what was done.
setup; echo 70 > "$STATE/used"
printf '{"token":"tok","termag_url":"wss://orch.example/termag/ws/agent?x=1"}\n' > "$W/cfg.json"
touch -d '30 days ago' "$W/cfg.json"   # a box set up a month ago
out=$(CFG="$W/cfg.json" run --trigger timer)
has 'the report is posted' "$out" 'bazel-hygiene: report: posted'
log=$(cat "$STATE/curl.log")
has 'to the disk-hygiene route' "$log" 'https://orch.example/termag/api/box-update/disk-hygiene'
has 'with the token on stdin, not the command line' "$log" '[header = "Authorization: Bearer tok"]'
lacks 'never on the command line' "$(printf '%s' "$log" | sed 's/\[.*//')" 'tok'
has 'naming the tier, the trigger and the use before' "$log" '"event":"disk-hygiene","tier":"hygiene","trigger":"timer","usedPctBefore":70'
has 'and what it removed' "$log" '"outputBasesRemoved":5,"repoEntriesRemoved":1'
setup; echo 59 > "$STATE/used"
out=$(CFG="$W/cfg.json" run)
[ ! -s "$STATE/curl.log" ] || fail 'under the threshold nothing is posted' '(no curl)' "$(cat "$STATE/curl.log")"

# A box set up today from an older image: its unclaimed baked base keeps its
# grace (counted from the setup, the agent config's mtime), the rest goes on.
setup; echo 70 > "$STATE/used"; : > "$STATE/fresh-cfg.json"
out=$(CFG="$STATE/fresh-cfg.json" run)
kept 'a fresh box keeps the unclaimed baked base, however old the image' "$BR/other"
gone 'but an old base of its own still goes' "$A"
: > "$STATE/curl.log"

# An output user root from ~/.bazelrc: its bases get the same rules.
setup; echo 70 > "$STATE/used"
ALT="$W/alt-root"; rm -rf "$ALT"; mkdir -p "$ALT"
printf 'startup --output_user_root=%s\n' "$ALT" >> "$H/.bazelrc"
mkbase "$ALT/$(md5 x)" "$W/ws-a" 20
mkbase "$ALT/$(md5 y)" "$W/ws-b" 2
HOME="$H" USER=me PATH="$STUB:$PATH" TERMAG_BAKED_OUTPUT_ROOT="$BR" TERMAG_HYGIENE_PROC="$PROC" \
  TERMAG_BAZEL_SYSTEM_RC="$W/no-system-rc" TERMAG_AGENT_CONFIG="$W/no-config" bash "$HYG" >/dev/null 2>&1
gone 'a stale base under a --output_user_root goes' "$ALT/$(md5 x)"
kept 'a recent one there stays' "$ALT/$(md5 y)"
chmod -R u+w "$ALT"; rm -rf "$ALT"

# A contents tree left without its .recorded_inputs: it goes after the window.
setup; echo 70 > "$STATE/used"
mkdir -p "$R/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc/44444444-4444-4444-8444-444444444444/x" "$R/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc/55555555-5555-4555-8555-555555555555/x"
touch -d '20 days ago' "$R/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc/44444444-4444-4444-8444-444444444444"
mkdir -p "$R/$(printf 'd%.0s' $(seq 64))/not-a-uuid/x" "$R/_bazel_me/install/x"
touch -d '20 days ago' "$R/$(printf 'd%.0s' $(seq 64))/not-a-uuid" "$R/_bazel_me/install" "$R/_bazel_me"
out=$(run)
kept 'a directory that is not an entry stays' "$R/$(printf 'd%.0s' $(seq 64))/not-a-uuid"
kept 'nor anything outside the hash layout' "$R/_bazel_me/install"
gone 'an old contents tree without its marker goes' "$R/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc/44444444-4444-4444-8444-444444444444"
kept 'a young one stays' "$R/cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc/55555555-5555-4555-8555-555555555555"

# The claimed baked base cannot be moved (its root not writable): the link
# stays too, so the base is not left unlinked with its claim.
setup; echo 70 > "$STATE/used"
chmod a-w "$BR"
out=$(run)
chmod u+w "$BR"
kept 'an unmovable baked base keeps its link' "$G"
kept 'and stays' "$BR/webapp"
has 'and it says why' "$out" "could not move its baked base $BR/webapp aside"

# A claim whose link is gone (an older delete): the base goes after its
# window, with the claim; a fresh claim (one being made) keeps it.
setup; echo 70 > "$STATE/used"
rm -f "$G"; touch -d '20 days ago' "$BR/webapp.claimed-by"
out=$(run)
gone 'a claimed baked base with no link goes' "$BR/webapp"
gone 'with its claim' "$BR/webapp.claimed-by"
setup; echo 70 > "$STATE/used"
rm -f "$G"
out=$(run)
kept 'a claim made just now keeps the base' "$BR/webapp"

run --nope >/dev/null 2>&1
[ $? = 2 ] || fail 'an unknown flag exits 2' 2 other

if [ "$fails" -eq 0 ]; then
  echo 'PASS: termag-bazel-hygiene: thresholds and tiers, output bases (idle, orphan, live server, held lock, leftovers, baked base claimed and not), the repository contents cache (age, server up, gc_lock), yielding, budget, report'
  exit 0
fi
echo "$fails failure(s)"
exit 1
