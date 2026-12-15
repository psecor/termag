#!/usr/bin/env bash
# deploy/termag-disk-reclaim, without root (a temp root and stubs for df,
# journalctl, systemctl and docker):
# - under the threshold it does nothing and says so; --force runs anyway;
# - at the threshold: the journal is vacuumed, the 1G cap is written 0644 and
#   journald restarted once (not again when the cap is in place);
# - Docker: build cache and dangling images are pruned with until=168h and
#   never --all; a stopped container's big log is truncated, a small one and a
#   running container's are not (nor one that started after `docker ps` listed
#   it), and a log path outside Docker's directory or
#   a link is never touched; no `system prune`, `container prune`, `volume
#   prune`; without a Docker daemon the step is skipped;
# - a caller that closes its end of the pipe does not stop it halfway;
# - the run is held to TERMAG_RECLAIM_BUDGET: a step with nothing left of it is
#   skipped and the run says it stopped at its budget, the total line still last;
# - the last line says what was freed and the use after it, by df.
set -u
RECLAIM="$(cd "$(dirname "$0")" && pwd)/termag-disk-reclaim"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
fails=0
fail() { printf 'FAIL: %s\n  want: %s\n  got:  %s\n' "$1" "$2" "$3"; fails=$((fails + 1)); }
has()   { case "$2" in *"$3"*) ;; *) fail "$1" "$3" "$2" ;; esac; }
lacks() { case "$2" in *"$3"*) fail "$1" "(not) $3" "$2" ;; esac; }

R="$WORK/root" STUB="$WORK/stub" STATE="$WORK/state" LOG="$WORK/log"
mkdir -p "$R" "$STUB" "$STATE"
export STATE LOG

# df: $STATE/free MiB free and $STATE/used % used. Each stub that frees space
# adds MiB to free and takes points off used, as the real thing would.
cat > "$STUB/df" <<'EOF'
#!/bin/sh
printf 'Filesystem 1M-blocks Used Available Capacity Mounted on\n/dev/root 150000 1 %s %s%% /\n' "$(cat "$STATE/free")" "$(cat "$STATE/used")"
EOF
cat > "$STUB/frees" <<'EOF'
#!/bin/sh
echo $(( $(cat "$STATE/free") + $1 )) > "$STATE/free"
echo $(( $(cat "$STATE/used") - $2 )) > "$STATE/used"
EOF
cat > "$STUB/journalctl" <<'EOF'
#!/bin/sh
echo "journalctl $*" >> "$LOG"
case "$*" in *--vacuum-size=*) frees 1000 1 ;; esac
EOF
cat > "$STUB/systemctl" <<'EOF'
#!/bin/sh
echo "systemctl $*" >> "$LOG"
EOF
# docker: info fails with $STATE/no-docker; ps lists three containers that are
# not running (one with a big log, one small, one whose LogPath is elsewhere,
# a link, and eee, which started between ps and inspect) and inspect answers
# their state and log path. A running container's log is there too,
# but ps (filtered to exited, created, dead) never lists it.
cat > "$STUB/docker" <<'EOF'
#!/bin/sh
echo "docker $*" >> "$LOG"
case "$1" in
  info) [ ! -e "$STATE/no-docker" ] ;;
  builder) [ ! -e "$STATE/slow-builder" ] || sleep 30; frees 3000 2 ;;
  image) frees 500 0 ;;
  ps) printf 'aaa\nbbb\nccc\nddd\neee\n' ;;
  inspect)
    for id; do :; done
    case "$*" in *'{{.State.Status}} {{.LogPath}}'*) ;; *) exit 1 ;; esac
    case "$id" in
      aaa) echo exited /var/lib/docker/containers/aaa/aaa-json.log ;;
      bbb) echo exited /var/lib/docker/containers/bbb/bbb-json.log ;;
      ccc) echo dead /home/someone/notes-json.log ;;
      ddd) echo created /var/lib/docker/containers/ddd/ddd-json.log ;;
      eee) echo running /var/lib/docker/containers/eee/eee-json.log ;;
    esac ;;
esac
EOF
chmod 755 "$STUB"/*

reset() {
  echo 1000 > "$STATE/free"; echo 97 > "$STATE/used"; : > "$LOG"; rm -f "$STATE/no-docker"
  rm -rf "$R"; mkdir -p "$R/var/lib/docker/containers/aaa" "$R/var/lib/docker/containers/bbb" "$R/var/lib/docker/containers/ddd" "$R/var/lib/docker/containers/eee" "$R/home/someone" "$R/running"
  head -c $((2 * 1048576)) /dev/zero > "$R/var/lib/docker/containers/aaa/aaa-json.log"   # over the 1 MiB test floor
  head -c 1024 /dev/zero > "$R/var/lib/docker/containers/bbb/bbb-json.log"               # under it
  head -c $((2 * 1048576)) /dev/zero > "$R/var/lib/docker/containers/eee/eee-json.log"   # big, but started since ps
  head -c $((2 * 1048576)) /dev/zero > "$R/home/someone/notes-json.log"                  # outside Docker's directory
  head -c $((2 * 1048576)) /dev/zero > "$R/running/target"
  ln -s "$R/running/target" "$R/var/lib/docker/containers/ddd/ddd-json.log"             # a link
}
run() { PATH="$STUB:$PATH" TERMAG_RECLAIM_ROOT="$R" TERMAG_RECLAIM_LOG_MIB=1 bash "$RECLAIM" "$@" 2>&1; }
size() { stat -c %s "$1"; }
cap="$R/etc/systemd/journald.conf.d/60-termag-cap.conf"

# Under the threshold: nothing.
reset
echo 80 > "$STATE/used"
out=$(run)
has 'under the threshold it says so' "$out" 'disk-reclaim: 80% used, under 95%; nothing to do'
[ ! -s "$LOG" ] || fail 'and runs nothing' '(no calls)' "$(cat "$LOG")"
[ ! -e "$cap" ] || fail 'and writes no cap' absent present
out=$(TERMAG_LOW_DISK_PCT=70 run)
has 'TERMAG_LOW_DISK_PCT moves the threshold' "$out" 'disk-reclaim: freed'
reset
echo 80 > "$STATE/used"
out=$(run --used-pct 85)
has '--used-pct too' "$out" '80% used, under 85%'

# At 97 %: everything.
reset
out=$(run); rc=$?
[ "$rc" = 0 ] || fail 'exits 0' 0 "$rc"
calls=$(cat "$LOG")
has 'the journal is vacuumed to 1G' "$calls" 'journalctl --vacuum-size=1G'
grep -qx 'SystemMaxUse=1G' "$cap" 2>/dev/null || fail 'the cap drop-in says SystemMaxUse=1G' 'SystemMaxUse=1G' "$(cat "$cap" 2>&1)"
grep -qx '\[Journal\]' "$cap" 2>/dev/null || fail 'under [Journal]' '[Journal]' "$(cat "$cap" 2>&1)"
[ "$(stat -c %a "$cap" 2>/dev/null)" = 644 ] || fail 'the drop-in is 0644' 644 "$(stat -c %a "$cap" 2>&1)"
has 'journald is restarted so the cap applies' "$calls" 'systemctl restart systemd-journald'
has 'it says so' "$out" 'disk-reclaim: journald: capped at 1G'
has 'and what the vacuum freed' "$out" 'disk-reclaim: journald: freed 1000 MiB'
has 'build cache unused for a week is pruned' "$calls" 'docker builder prune --force --filter until=168h'
has 'dangling images older than a week are pruned' "$calls" 'docker image prune --force --filter until=168h'
lacks 'never --all' "$calls" '--all'
lacks 'never -a' "$calls" ' -a '
lacks 'never system prune' "$calls" 'system prune'
lacks 'never container prune' "$calls" 'container prune'
lacks 'never volume prune' "$calls" 'volume prune'
has 'only containers that are not running' "$calls" 'docker ps -aq --no-trunc --filter status=exited --filter status=created --filter status=dead'
[ "$(size "$R/var/lib/docker/containers/aaa/aaa-json.log")" = 0 ] || fail "a stopped container's big log is truncated" 0 "$(size "$R/var/lib/docker/containers/aaa/aaa-json.log")"
[ "$(size "$R/var/lib/docker/containers/bbb/bbb-json.log")" = 1024 ] || fail 'a small one is left' 1024 "$(size "$R/var/lib/docker/containers/bbb/bbb-json.log")"
[ "$(size "$R/home/someone/notes-json.log")" = $((2 * 1048576)) ] || fail "a log path outside Docker's directory is never touched" 2097152 "$(size "$R/home/someone/notes-json.log")"
[ "$(size "$R/running/target")" = $((2 * 1048576)) ] || fail 'a link is never followed' 2097152 "$(size "$R/running/target")"
[ "$(size "$R/var/lib/docker/containers/eee/eee-json.log")" = $((2 * 1048576)) ] || fail "a container that started after ps listed it keeps its log" 2097152 "$(size "$R/var/lib/docker/containers/eee/eee-json.log")"
has 'it counts the truncated logs' "$out" 'disk-reclaim: docker: truncated 1 stopped container log(s) over 1 MiB'
has 'the build cache line' "$out" 'disk-reclaim: docker build cache: freed 3000 MiB'
has 'the last line: freed, use and free after' "$out" 'disk-reclaim: freed 4500 MiB; 94% used, 5500 MiB free'
[ "$(printf '%s\n' "$out" | tail -1)" = 'disk-reclaim: freed 4500 MiB; 94% used, 5500 MiB free' ] || fail 'that line is last' 'freed 4500 MiB ...' "$(printf '%s\n' "$out" | tail -1)"

# Again with the cap in place: vacuumed, but journald is not restarted.
: > "$LOG"
echo 97 > "$STATE/used"
out=$(run)
lacks 'no restart when the cap is already in place' "$(cat "$LOG")" 'systemctl restart'
lacks 'and no cap line' "$out" 'capped at'
has 'still vacuumed' "$(cat "$LOG")" 'journalctl --vacuum-size=1G'

# No Docker daemon: skipped, the journal still done.
reset
touch "$STATE/no-docker"
out=$(run)
has 'without Docker the step is skipped' "$out" 'disk-reclaim: docker: not installed or not running; skipped'
lacks 'and nothing is pruned' "$(cat "$LOG")" 'prune'
has 'the journal is still vacuumed' "$(cat "$LOG")" 'journalctl --vacuum-size=1G'

# A caller that closes the pipe at once (the agent's rescue timing out): the
# script still runs every step instead of dying of SIGPIPE at its first line.
reset
run | true
[ -f "$cap" ] || fail 'a closed pipe does not stop the journald step' present absent
grep -q 'docker builder prune' "$LOG" || fail 'nor the Docker steps' 'docker builder prune' "$(cat "$LOG")"
[ "$(size "$R/var/lib/docker/containers/aaa/aaa-json.log")" = 0 ] || fail 'nor the last one' 0 "$(size "$R/var/lib/docker/containers/aaa/aaa-json.log")"

# No budget left: no Docker step, a line that says so, and the total still last.
reset
out=$(TERMAG_RECLAIM_BUDGET=0 run)
lacks 'a spent budget runs no Docker step' "$(cat "$LOG")" 'docker builder prune'
lacks 'nor the vacuum' "$(cat "$LOG")" 'journalctl --vacuum-size'
lacks 'nor the journald restart' "$(cat "$LOG")" 'systemctl restart'
[ ! -e "$cap" ] || fail 'nor writes the cap, which the next run writes and restarts for' absent present
lacks 'and does not call Docker missing' "$out" 'not installed or not running'
has 'it says it stopped at its budget' "$out" 'disk-reclaim: stopped at its 0s budget'
case "$(printf '%s\n' "$out" | tail -1)" in 'disk-reclaim: freed '*) ;; *) fail 'the total line is still last' 'disk-reclaim: freed ...' "$(printf '%s\n' "$out" | tail -1)" ;; esac
# A step's own bound is cut to what is left: a slow builder prune under a 2 s budget is stopped at 2 s.
reset
echo slow > "$STATE/slow-builder"
start=$(date +%s)
out=$(TERMAG_RECLAIM_BUDGET=2 run)
took=$(( $(date +%s) - start ))
[ "$took" -le 6 ] || fail 'a step is cut to what is left of the budget' '<= 6s' "${took}s"
has 'and the run says it stopped' "$out" 'disk-reclaim: stopped at its 2s budget'
rm -f "$STATE/slow-builder"

# --force under the threshold.
reset
echo 50 > "$STATE/used"
out=$(run --force)
has '--force reclaims under the threshold' "$out" 'disk-reclaim: freed'

run --nope >/dev/null 2>&1
rc=$?
[ "$rc" = 2 ] || fail 'an unknown flag exits 2' 2 "$rc"

if [ "$fails" -eq 0 ]; then
  echo 'PASS: termag-disk-reclaim: threshold, journald cap and vacuum, Docker build cache, dangling images and stopped-container logs, and what it never touches'
  exit 0
fi
echo "$fails failure(s)"
exit 1
