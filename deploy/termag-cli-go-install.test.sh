#!/usr/bin/env bash
# Tests deploy/termag-cli-go-install against a temp git checkout and a fake `gh` that serves an
# artifact list, the runs behind it, and their zips from files. The "Go binary" is a script
# that prints the version it was built for (TERMAG_CLI_GO_TEST_SCRIPTS=1 lets a script past the
# ELF architecture check); the architecture cases use ELF headers, which are refused unrun, and
# the host's own /bin/true, so none relies on qemu, or on its absence.
#
# Run: sh deploy/termag-cli-go-install.test.sh (box-ami-ci runs each deploy/*.test.sh with sh;
# this one needs bash, so it re-runs itself in it).
[ -n "${BASH_VERSION:-}" ] || exec bash "$0" "$@"
set -u

SCRIPT="$(cd "$(dirname "$0")" && pwd)/termag-cli-go-install"
SRC="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# macOS (CI's laptop-dist job runs this under its /bin/bash 3.2) has shasum, not sha256sum, and no
# flock or timeout: the tests that need those are skipped there, as the installer does without them.
command -v sha256sum >/dev/null 2>&1 || sha256sum() { shasum -a 256 "$@"; }
skipped=

failures=0
fail() {
  echo "FAIL: $1"
  echo "      want: $2"
  echo "      got:  $3"
  failures=$((failures + 1))
}

HOME_DIR="$WORK/home"; CHECKOUT="$WORK/checkout"; FAKE="$WORK/fake"; BIN="$WORK/bin"
DIR="$HOME_DIR/.local/share/termag/cli-go"; MARKER="$HOME_DIR/.config/termag/cli-go.enabled"
mkdir -p "$HOME_DIR" "$CHECKOUT/cli" "$CHECKOUT/cli-go" "$FAKE" "$BIN"
# The installer runs with PATH=$BIN:/usr/bin:/bin; jq lives elsewhere on a Mac (Homebrew).
for t in jq python3; do
  [ -x "/usr/bin/$t" ] || { p=$(command -v "$t") && ln -s "$p" "$BIN/$t"; }
done
g() { git -C "$CHECKOUT" -c user.name=test -c user.email=test@example.com -c init.defaultBranch=main "$@"; }
cp "$SRC/cli-go/version.sh" "$CHECKOUT/cli-go/version.sh"
printf '{\n  "name": "termag",\n  "version": "0.1.0"\n}\n' > "$CHECKOUT/cli/package.json"
g init -q && g add -A && g commit -qm base
want="$(sh "$CHECKOUT/cli-go/version.sh")"; key="$(sh "$CHECKOUT/cli-go/version.sh" --key)"

# gh api [--hostname H] PATH [--jq Q]: files under $FAKE, every call logged.
cat > "$BIN/gh" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$FAKE/gh.log"
[ "$1" = api ] || exit 1; shift
path= jqf=
while [ $# -gt 0 ]; do
  case "$1" in --hostname) shift ;; --jq) jqf=$2; shift ;; *) path=$1 ;; esac
  shift
done
case "$path" in
  */actions/workflows/*/runs\?*) f="$FAKE/wfruns.json" ;;
  */actions/artifacts\?*) n=${path#*name=}; n=${n%%&*}; f="$FAKE/list.json"; [ -f "$FAKE/list-$n.json" ] && f="$FAKE/list-$n.json" ;;
  */actions/runs/*) f="$FAKE/run-${path##*/}.json" ;;
  */actions/artifacts/*/zip) id=${path%/zip}; f="$FAKE/${id##*/}.zip" ;;
esac
[ -f "${f:-/nonexistent}" ] || { echo "HTTP 404: Not Found" >&2; exit 1; }
# A hook run once, as a zip is served: the checkout moving while the install fetches.
case "$path" in */zip) [ -f "$FAKE/on-zip" ] && { sh "$FAKE/on-zip"; rm -f "$FAKE/on-zip"; } ;; esac
# And one run once, as an artifacts list is served: an apply landing during the first lookup.
case "$path" in */actions/artifacts\?*) [ -f "$FAKE/on-list" ] && { sh "$FAKE/on-list"; rm -f "$FAKE/on-list"; } ;; esac
if [ -n "$jqf" ]; then jq -r "$jqf" "$f"; else cat "$f"; fi
EOF
chmod 755 "$BIN/gh"

# An artifact <id> from run <run>, holding a binary that says $3 (default: the checkout's version).
artifact() { # id run [version] [corrupt]
  local d="$WORK/art-$1" v="${3:-$want}"
  rm -rf "$d"; mkdir -p "$d"
  for a in arm64 amd64; do printf '#!/bin/sh\necho "termag %s"\n' "$v" > "$d/termag-linux-$a"; done
  (cd "$d" && sha256sum termag-linux-arm64 termag-linux-amd64 > SHA256SUMS && printf '%s\n' "$v" > VERSION)
  [ "${4:-}" = corrupt ] && printf 'x' >> "$d/termag-linux-arm64"
  (cd "$d" && python3 -I -m zipfile -c "$FAKE/$1.zip" termag-linux-arm64 termag-linux-amd64 SHA256SUMS VERSION)
}
run_json() { # run event branch path [conclusion] [head_sha, default: the checkout's key now]
  printf '{"id":%s,"event":"%s","head_branch":"%s","path":"%s","conclusion":%s,"head_sha":"%s"}\n' "$1" "$2" "$3" "$4" "${5:-\"success\"}" \
    "${6:-$(sh "$CHECKOUT/cli-go/version.sh" --key)}" > "$FAKE/run-$1.json"
}
list_json() { # "id:run:created" ...
  local items=() e
  for e in "$@"; do IFS=: read -r i r c <<<"$e"; items+=("{\"id\":$i,\"expired\":false,\"created_at\":\"$c\",\"workflow_run\":{\"id\":$r,\"head_branch\":\"main\"}}"); done
  local IFS=,; printf '{"artifacts":[%s]}\n' "${items[*]:-}" > "$FAKE/list.json"
}

inst() { env HOME="$HOME_DIR" PATH="$BIN:/usr/bin:/bin" FAKE="$FAKE" TERMAG_CHECKOUT="$CHECKOUT" \
  TERMAG_CLI_GO_GH_HOST_FILE=/nonexistent TERMAG_CLI_GO_UNAME_S="${TERMAG_CLI_GO_UNAME_S:-Linux}" TERMAG_CLI_GO_UNAME_M="${TERMAG_CLI_GO_UNAME_M:-aarch64}" TERMAG_CLI_GO_RETRY_DELAYS="${RETRY_DELAYS:-0 0}" \
  TERMAG_CLI_GO_TEST_SCRIPTS="${TERMAG_CLI_GO_TEST_SCRIPTS:-1}" bash "$SCRIPT" "$@"; }
reset() { rm -rf "${DIR:?}" "${FAKE:?}"/*; }

# ── opted out: nothing, not even a call to gh ───────────────────────────────
reset
out="$(inst 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ -z "$out" ] || fail 'opted out: exit 0, silent' '0, (nothing)' "$rc, $out"
[ -e "$FAKE/gh.log" ] && fail 'opted out: gh is never called' '(no calls)' "$(cat "$FAKE/gh.log")"
[ -e "$DIR" ] && fail 'opted out: nothing written' '(no dir)' "$(ls -a "$DIR")"

mkdir -p "$(dirname "$MARKER")"; : > "$MARKER"

# ── an artifact from a push to main of cli-go-ci.yml: installed ─────────────
reset
artifact 11 101; run_json 101 push main .github/workflows/cli-go-ci.yml; list_json 11:101:2026-11-16T10:00:00Z
out="$(inst --quiet 2>&1)"; rc=$?
[ "$rc" = 0 ] || fail 'installs: exit 0' 0 "$rc: $out"
case "$out" in "cli-go: installed termag $want (arm64)"*) : ;; *) fail 'reports the install' "cli-go: installed termag $want (arm64) ..." "$out" ;; esac
[ "$("$DIR/termag" --version)" = "termag $want" ] || fail 'the binary is in place' "termag $want" "$("$DIR/termag" --version 2>&1)"
[ "$(cut -d' ' -f2-3 "$DIR/verified")" = "$want $key" ] || fail 'verified names the version and key' "$want $key" "$(cat "$DIR/verified")"
[ "$(cut -d' ' -f1 "$DIR/verified")" = "$(sha256sum "$DIR/termag" | cut -d' ' -f1)" ] || fail 'verified holds the digest' digest "$(cat "$DIR/verified")"
[ "$DIR/termag" -nt "$DIR/verified" ] && fail 'verified is not older than the binary' 'verified newer or equal' 'binary newer'
inst --check >/dev/null 2>&1 || fail '--check after an install is clean' 0 "$?"
: > "$FAKE/gh.log"
out="$(inst --quiet 2>&1)"
[ -z "$out" ] && [ ! -s "$FAKE/gh.log" ] || fail 'a current install is silent and offline' '(nothing, no gh)' "$out / $(cat "$FAKE/gh.log")"
ls -d "$DIR"/.incoming.* >/dev/null 2>&1 && fail 'no temp dir is left' '(none)' "$(ls -a "$DIR")"

# ── artifacts that must not be taken ────────────────────────────────────────
for bad in 'pull_request main .github/workflows/cli-go-ci.yml' 'push feature .github/workflows/cli-go-ci.yml' \
           'push main .github/workflows/other.yml' 'push main .github/workflows/cli-go-ci.yml "failure"'; do
  reset
  artifact 21 201; eval "run_json 201 $bad"; list_json 21:201:2026-11-16T10:00:00Z
  out="$(inst 2>&1)"; rc=$?
  [ "$rc" = 0 ] && [ ! -e "$DIR/termag" ] || fail "refuses an artifact from a run that is: $bad" 'exit 0, nothing installed' "$rc, $(ls "$DIR" 2>&1)"
  case "$out" in *'termag runs Node: no termag-cli-go-'*) : ;; *) fail "says Node runs ($bad)" 'termag runs Node: no termag-cli-go-...' "$out" ;; esac
done
# A run of a later main commit under the key's name (a workflow-only push reran box-dist from
# other source) is never taken; the newest one of the key's own commit is (Cursor security, #1905).
reset
artifact 23 203 "$want"; run_json 203 push main .github/workflows/cli-go-ci.yml '"success"' 1111111111111111111111111111111111111111
list_json 23:203:2026-11-16T11:00:00Z
out="$(inst 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ ! -e "$DIR/termag" ] || fail 'refuses a run of another commit, under the key'\''s name' 'exit 0, nothing installed' "$rc, $(ls "$DIR" 2>&1)"
artifact 24 204; run_json 204 push main .github/workflows/cli-go-ci.yml
list_json 23:203:2026-11-16T11:00:00Z 24:204:2026-11-16T10:00:00Z
inst --quiet >/dev/null 2>&1
[ "$(cut -d' ' -f3 "$DIR/verified" 2>/dev/null)" = "$key" ] && grep -q 'artifacts/24/zip' "$FAKE/gh.log" && ! grep -q 'artifacts/23/zip' "$FAKE/gh.log" \
  || fail 'takes the older artifact of the key'\''s own commit, past a newer one of another' 'artifact 24, not 23' "$(grep zip "$FAKE/gh.log")"
# A run still finishing (no conclusion yet) is fine: box-dist ran after the tests.
reset
artifact 22 202; run_json 202 push main .github/workflows/cli-go-ci.yml null; list_json 22:202:2026-11-16T10:00:00Z
inst --quiet >/dev/null 2>&1; [ -x "$DIR/termag" ] || fail 'takes an artifact whose run is still finishing' installed missing
# The newest acceptable artifact wins, past a newer one from a branch.
reset
artifact 31 301; run_json 301 push main .github/workflows/cli-go-ci.yml
artifact 32 302 9.9.9; run_json 302 push feature .github/workflows/cli-go-ci.yml
list_json 31:301:2026-11-16T09:00:00Z 32:302:2026-11-16T11:00:00Z
inst --quiet >/dev/null 2>&1
[ "$("$DIR/termag" --version 2>&1)" = "termag $want" ] || fail 'skips a newer branch artifact for the main one' "termag $want" "$("$DIR/termag" --version 2>&1)"

# ── a bad binary is refused, and what was there is kept ─────────────────────
good_sum="$(cat "$DIR/verified")"
g commit -q --allow-empty -m 'not cli' # the key only moves with cli/ or cli-go/
printf '\n' >> "$CHECKOUT/cli/package.json"; g commit -qam 'cli moves'
want2="$(sh "$CHECKOUT/cli-go/version.sh")"; key2="$(sh "$CHECKOUT/cli-go/version.sh" --key)"
[ "$key2" != "$key" ] || fail 'a cli/ commit moves the key' "not $key" "$key2"
for case in corrupt version noexec; do
  rm -f "$FAKE"/*.zip "$FAKE"/run-* "$FAKE/list.json"
  case $case in
    corrupt) want="$want2" artifact 41 401 "$want2" corrupt ;;
    version) artifact 41 401 0.0.1+deadbeef ;;
    noexec) want="$want2" artifact 41 401 "$want2"; printf '\x7fELF\x02garbage' > "$WORK/art-41/termag-linux-arm64"
            (cd "$WORK/art-41" && sha256sum termag-linux-arm64 termag-linux-amd64 > SHA256SUMS && rm -f "$FAKE/41.zip" && python3 -I -m zipfile -c "$FAKE/41.zip" termag-linux-arm64 termag-linux-amd64 SHA256SUMS) ;;
  esac
  run_json 401 push main .github/workflows/cli-go-ci.yml; list_json 41:401:2026-11-16T12:00:00Z
  out="$(inst --quiet 2>&1)"; rc=$?
  [ "$rc" = 3 ] || fail "a $case binary fails the install (exit 3)" 3 "$rc: $out"
  [ -f "$DIR/termag" ] || fail "a $case binary leaves the old binary" present missing
  # The old binary is for another key: the stamp goes, so the launcher runs Node.
  [ -e "$DIR/verified" ] && fail "a $case binary for a moved checkout leaves Node (no stamp)" 'no verified' "$(cat "$DIR/verified")"
  [ "$case" = corrupt ] && { case "$out" in *'does not match its SHA256SUMS'*) : ;; *) fail 'says the digest is wrong' 'does not match its SHA256SUMS' "$out" ;; esac; }
  # Put the good install back for the next case.
  printf '%s\n' "$good_sum" > "$DIR/verified"
done
want="$want2"; key="$key2"

# ── the checkout moved and has no artifact yet: Node, and --check is clean after ──
reset
artifact 51 501 0.1.1+aaaaaaaa; run_json 501 push main .github/workflows/cli-go-ci.yml; list_json # empty list
mkdir -p "$DIR"; cp "$WORK/art-51/termag-linux-arm64" "$DIR/termag"; chmod 755 "$DIR/termag"
printf '%s 0.1.1+aaaaaaaa %s\n' "$(sha256sum "$DIR/termag" | cut -d' ' -f1)" 0000000000000000000000000000000000000000 > "$DIR/verified"
out="$(inst --check 2>&1)"; rc=$?
[ "$rc" = 1 ] || fail '--check: a stamp for another key is drift' 1 "$rc: $out"
[ "$out" = "DRIFT: $DIR/termag (verified for 0.1.1+aaaaaaaa 00000000; the checkout wants $want ${key:0:8})" ] \
  || fail '--check names the drift: both versions and keys' "DRIFT: ... (verified for 0.1.1+aaaaaaaa 00000000; the checkout wants $want ${key:0:8})" "$out"
[ -e "$FAKE/gh.log" ] && fail '--check is offline' '(no gh)' "$(cat "$FAKE/gh.log")"
out="$(inst --quiet 2>&1)"; rc=$?
[ "$rc" = 0 ] || fail 'no artifact yet: exit 0' 0 "$rc: $out"
[ -e "$DIR/verified" ] && fail 'no artifact for the new key: the stamp goes' 'no verified' "$(cat "$DIR/verified")"
case "$out" in *'termag runs Node: no termag-cli-go-'*) : ;; *) fail 'says why Node runs' 'termag runs Node: ...' "$out" ;; esac
inst --check >/dev/null 2>&1 || fail '--check after falling back to Node is clean' 0 "$?"
rm -rf "$DIR"
inst --check >/dev/null 2>&1 || fail '--check: no binary at all is not drift' 0 "$?"

# ── local edits: Node runs them ─────────────────────────────────────────────
reset
artifact 61 601; run_json 601 push main .github/workflows/cli-go-ci.yml; list_json 61:601:2026-11-16T10:00:00Z
inst --quiet >/dev/null 2>&1; [ -f "$DIR/verified" ] || fail 'installed before the edit' verified missing
printf '\n' >> "$CHECKOUT/cli/package.json"
out="$(inst --quiet 2>&1)"
[ -e "$DIR/verified" ] && fail 'a dirty cli/ removes the stamp' 'no verified' present
case "$out" in *'uncommitted changes'*) : ;; *) fail 'says the edits run in Node' 'uncommitted changes ...' "$out" ;; esac
g checkout -q -- cli/package.json
inst --quiet >/dev/null 2>&1; [ -f "$DIR/verified" ] || fail 'reverting the edit installs again' verified missing

# ── a binary changed after its check is drift; the install puts it right ────
printf 'x' >> "$DIR/termag"; touch -r "$DIR/verified" "$DIR/termag"
inst --check >/dev/null 2>&1; [ "$?" = 1 ] || fail '--check: a binary that no longer matches its stamp is drift' 1 0
inst --quiet >/dev/null 2>&1
[ "$("$DIR/termag" --version 2>&1)" = "termag $want" ] && inst --check >/dev/null 2>&1 || fail 'a changed binary is fetched again' "termag $want" "$("$DIR/termag" --version 2>&1)"

# ── the checkout moves during the fetch: the binary placed is for the new key (Bugbot, #1905) ──
# A `git pull` while an apply's install fetches: the old key's binary must not be placed last.
reset
sha_old="$(git -C "$CHECKOUT" rev-parse HEAD)"; want_old="$want"; key_old="$key"
printf '\n' >> "$CHECKOUT/cli/package.json"; g commit -qam 'cli moves during the fetch'
sha_new="$(git -C "$CHECKOUT" rev-parse HEAD)"
want_new="$(sh "$CHECKOUT/cli-go/version.sh")"; key_new="$(sh "$CHECKOUT/cli-go/version.sh" --key)"
g reset -q --hard "$sha_old"
artifact 71 701 "$want_old"; want="$want_new" artifact 72 702 "$want_new"
run_json 701 push main .github/workflows/cli-go-ci.yml; run_json 702 push main .github/workflows/cli-go-ci.yml '"success"' "$key_new"
list_json 71:701:2026-11-16T10:00:00Z; mv "$FAKE/list.json" "$FAKE/list-termag-cli-go-$key_old.json"
list_json 72:702:2026-11-16T11:00:00Z; mv "$FAKE/list.json" "$FAKE/list-termag-cli-go-$key_new.json"
printf 'git -C "%s" reset -q --hard %s\n' "$CHECKOUT" "$sha_new" > "$FAKE/on-zip"
out="$(inst 2>&1)"; rc=$?
[ "$rc" = 0 ] || fail 'a checkout moved mid-fetch: exit 0' 0 "$rc: $out"
case "$out" in *"checkout moved from ${key_old:0:8} to ${key_new:0:8}"*"installed termag $want_new"*) : ;;
  *) fail 'says the checkout moved and installs for the new key' "checkout moved ... installed termag $want_new" "$out" ;; esac
[ "$("$DIR/termag" --version 2>&1)" = "termag $want_new" ] || fail 'the binary is the new key'\''s' "termag $want_new" "$("$DIR/termag" --version 2>&1)"
[ "$(cut -d' ' -f2-3 "$DIR/verified")" = "$want_new $key_new" ] || fail 'the stamp is the new key'\''s' "$want_new $key_new" "$(cat "$DIR/verified")"
inst --check >/dev/null 2>&1 || fail '--check is clean after a mid-fetch move' 0 "$?"
want="$want_new"; key="$key_new"; rm -f "$FAKE"/list-*.json

# ── one --retry loop at a time (Bugbot, #1905): a repeated apply does not stack them ──
if ! command -v flock >/dev/null 2>&1; then skipped="$skipped one-retry-loop(no flock)"; else
reset; list_json # no artifact: the first loop keeps sleeping between tries
RETRY_DELAYS=3 inst --retry --quiet >/dev/null 2>&1 &
first=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do grep -q 'artifacts?name=' "$FAKE/gh.log" 2>/dev/null && break; sleep 0.2; done
start=$(date +%s)
out="$(inst --retry 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ $(( $(date +%s) - start )) -lt 2 ] || fail 'a second --retry exits at once' 'exit 0, < 2 s' "$rc, $(( $(date +%s) - start )) s: $out"
case "$out" in *'already running'*) : ;; *) fail 'and says one is running' 'an install with --retry is already running ...' "$out" ;; esac
wait "$first"
[ "$(grep -c 'artifacts?name=' "$FAKE/gh.log")" = 2 ] || fail 'only the first loop fetched (1 + 1 delay)' 2 "$(grep -c 'artifacts?name=' "$FAKE/gh.log")"
inst --retry --quiet >/dev/null 2>&1
[ "$(grep -c 'artifacts?name=' "$FAKE/gh.log")" = 5 ] || fail 'once it ends, the next --retry runs' 5 "$(grep -c 'artifacts?name=' "$FAKE/gh.log")"
fi

# ── an install killed during its fetch (a caller's timeout) leaves Node, not the old key's binary ──
# (Devin, #1905): the stale stamp goes before the network is touched.
if ! command -v timeout >/dev/null 2>&1; then skipped="$skipped killed-mid-fetch(no timeout)"; else
reset
artifact 91 901; run_json 901 push main .github/workflows/cli-go-ci.yml; list_json 91:901:2026-11-16T10:00:00Z
mkdir -p "$DIR"; printf '#!/bin/sh\necho "termag 0.1.1+aaaaaaaa"\n' > "$DIR/termag"; chmod 755 "$DIR/termag"
printf '%s 0.1.1+aaaaaaaa %s\n' "$(sha256sum "$DIR/termag" | cut -d' ' -f1)" 0000000000000000000000000000000000000000 > "$DIR/verified"
echo 'sleep 4' > "$FAKE/on-zip" # the download hangs, past the timeout
timeout 2 env HOME="$HOME_DIR" PATH="$BIN:/usr/bin:/bin" FAKE="$FAKE" TERMAG_CHECKOUT="$CHECKOUT" \
  TERMAG_CLI_GO_GH_HOST_FILE=/nonexistent TERMAG_CLI_GO_UNAME_S=Linux TERMAG_CLI_GO_UNAME_M=aarch64 TERMAG_CLI_GO_TEST_SCRIPTS=1 bash "$SCRIPT" --quiet >/dev/null 2>&1; rc=$?
[ "$rc" = 124 ] || fail 'the hung fetch is killed by the timeout' 124 "$rc"
[ -e "$DIR/verified" ] && fail 'killed mid-fetch, the old key'\''s stamp is already gone, so Node runs' 'no verified' "$(cat "$DIR/verified")"
left="$(ls -d "$DIR"/.incoming.* 2>/dev/null)"
[ -z "$left" ] || fail 'killed (TERM) mid-fetch, the install still removes its temp dir' '(none)' "$left"
rm -f "$FAKE/on-zip"
out="$(inst --quiet 2>&1)"
[ "$(cut -d' ' -f3 "$DIR/verified" 2>/dev/null)" = "$key" ] || fail 'the next install puts the new key'\''s binary in place' "$key" "$(cat "$DIR/verified" 2>&1): $out"
fi

# ── what a SIGKILLed install left (no EXIT trap runs) goes at the next install, once it is old ──
# (Devin, #1929): a fresh one may be another install's, running now (a laptop has no flock).
reset
artifact 92 902; run_json 902 push main .github/workflows/cli-go-ci.yml; list_json 92:902:2026-11-16T10:00:00Z
mkdir -p "$DIR/.incoming.old1/a" "$DIR/.incoming.new1"; touch -t 202001010000 "$DIR/.incoming.old1"
inst --quiet >/dev/null 2>&1
[ -e "$DIR/.incoming.old1" ] && fail 'an install removes a temp dir a killed install left' '(gone)' "$(ls -A "$DIR" 2>&1)"
[ -d "$DIR/.incoming.new1" ] || fail 'and keeps a fresh one, which may be a running install'\''s' '.incoming.new1' "$(ls -A "$DIR" 2>&1)"

# ── without flock (a Mac), installs still take turns: a lock directory (Devin, #1930) ──
# Otherwise an older install could publish its binary after a newer one for the moved checkout.
reset
artifact 93 903; run_json 903 push main .github/workflows/cli-go-ci.yml; list_json 93:903:2026-11-16T10:00:00Z
mkdir -p "$DIR/.lock.d"
out="$(TERMAG_CLI_GO_NO_FLOCK=1 TERMAG_CLI_GO_LOCK_WAIT=1 inst 2>&1)"; rc=$?
[ "$rc" = 3 ] && [ ! -e "$DIR/verified" ] || fail 'no flock: a held lock directory keeps a second install out' '3, nothing installed' "$rc: $out"
case "$out" in *'another install still holds'*) : ;; *) fail 'and says why' 'another install still holds' "$out" ;; esac
[ -d "$DIR/.lock.d" ] || fail 'and leaves the other install'\''s lock alone' '.lock.d' "$(ls -A "$DIR")"
touch -t 202001010000 "$DIR/.lock.d"
out="$(TERMAG_CLI_GO_NO_FLOCK=1 TERMAG_CLI_GO_LOCK_WAIT=1 inst --quiet 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cut -d' ' -f3 "$DIR/verified" 2>/dev/null)" = "$key" ] || fail 'no flock: a lock a killed install left (old) is taken over' "0, verified for $key" "$rc: $out"
[ -e "$DIR/.lock.d" ] && fail 'no flock: an install removes its lock directory at exit' '(gone)' "$(ls -A "$DIR")"
# A stale lock another waiter is taking over (its fresh takeover mutex) is left to that waiter.
reset; mkdir -p "$DIR/.lock.d" "$DIR/.lock.d.takeover"; touch -t 202001010000 "$DIR/.lock.d"
out="$(TERMAG_CLI_GO_NO_FLOCK=1 TERMAG_CLI_GO_LOCK_WAIT=1 inst 2>&1)"; rc=$?
[ "$rc" = 3 ] && [ -d "$DIR/.lock.d" ] || fail 'no flock: a stale lock under another waiter'\''s takeover is not removed' '3, .lock.d kept' "$rc: $(ls -A "$DIR")"
rm -rf "$DIR/.lock.d" "$DIR/.lock.d.takeover"
# An install whose lock was taken over meanwhile leaves the new owner's lock at exit.
reset
artifact 95 905; run_json 905 push main .github/workflows/cli-go-ci.yml; list_json 95:905:2026-11-16T10:00:00Z
printf 'rm -f "$FAKE/on-zip"; sleep 3\n' > "$FAKE/on-zip"
TERMAG_CLI_GO_NO_FLOCK=1 inst --quiet >/dev/null 2>&1 &
first=$!
sleep 1; rm -rf "$DIR/.lock.d"; mkdir "$DIR/.lock.d" # another's, just taken (no owner written yet)
wait "$first"
[ -d "$DIR/.lock.d" ] || fail 'no flock: an install never removes a lock that is no longer its own' '.lock.d kept' "$(ls -A "$DIR" 2>&1)"
rm -rf "$DIR/.lock.d"
# A TERM between taking the lock directory and recording it still removes it (Devin, #1985).
if command -v timeout >/dev/null 2>&1; then
  reset; mkdir -p "$DIR"
  timeout 1 env HOME="$HOME_DIR" PATH="$BIN:/usr/bin:/bin" FAKE="$FAKE" TERMAG_CHECKOUT="$CHECKOUT" TERMAG_CLI_GO_GH_HOST_FILE=/nonexistent \
    TERMAG_CLI_GO_UNAME_S=Linux TERMAG_CLI_GO_UNAME_M=aarch64 TERMAG_CLI_GO_TEST_SCRIPTS=1 TERMAG_CLI_GO_NO_FLOCK=1 TERMAG_CLI_GO_TEST_LOCK_PAUSE=2 \
    bash "$SCRIPT" --quiet >/dev/null 2>&1; rc=$?
  [ "$rc" = 124 ] && [ ! -e "$DIR/.lock.d" ] || fail 'no flock: a TERM while the lock is being taken leaves no lock behind' '124, no .lock.d' "$rc: $(ls -A "$DIR" 2>&1)"
fi
# Two at once: the second waits for the first, whose fetch hangs.
reset
artifact 94 904; run_json 904 push main .github/workflows/cli-go-ci.yml; list_json 94:904:2026-11-16T10:00:00Z
# The order is recorded inside the locked work (Devin, #1985): the first install's hanging fetch
# marks its start and end in gh.log, and the second makes no gh call in between (all of its calls
# are under the lock; once it has the lock, the first's binary is current, so it needs none).
printf 'rm -f "$FAKE/on-zip"; echo a-start >> "$FAKE/gh.log"; sleep 3; echo a-end >> "$FAKE/gh.log"\n' > "$FAKE/on-zip" # only the first install's fetch hangs
TERMAG_CLI_GO_NO_FLOCK=1 inst --quiet >/dev/null 2>&1 &
first=$!
sleep 1
out="$(TERMAG_CLI_GO_NO_FLOCK=1 TERMAG_CLI_GO_LOCK_WAIT=20 inst --quiet 2>&1)"; rc=$?
wait "$first"
during="$(sed -n '/^a-start$/,/^a-end$/p' "$FAKE/gh.log" | sed '1d;$d')"
[ "$rc" = 0 ] && [ -z "$during" ] && grep -qx a-end "$FAKE/gh.log" || fail 'no flock: a second install calls gh only once the first is done' 'exit 0, no gh call between a-start and a-end' "$rc: $(cat "$FAKE/gh.log"): $out"
[ "$(cut -d' ' -f3 "$DIR/verified" 2>/dev/null)" = "$key" ] && [ ! -e "$DIR/.lock.d" ] || fail 'and the binary is the checkout'\''s, the lock gone' "$key, no .lock.d" "$(cat "$DIR/verified" 2>&1); $(ls -A "$DIR")"
rm -f "$FAKE/on-zip"

# ── a changed binary whose repair fails: Node, not the changed bytes (Devin, #1905) ──
reset
artifact 81 801; run_json 801 push main .github/workflows/cli-go-ci.yml; list_json 81:801:2026-11-16T10:00:00Z
inst --quiet >/dev/null 2>&1; [ -f "$DIR/verified" ] || fail 'installed before the change' verified missing
printf 'x' >> "$DIR/termag"; touch -r "$DIR/verified" "$DIR/termag"
# --check says what differs: the digest, not the version (which is the same) twice (canary).
out="$(inst --check 2>&1)"; rc=$?
now_sum="$(sha256sum "$DIR/termag" | cut -d' ' -f1)"; v_sum="$(cut -d' ' -f1 "$DIR/verified")"
[ "$rc" = 1 ] && [ "$out" = "DRIFT: $DIR/termag (its sha256 is ${now_sum:0:16}, verified as ${v_sum:0:16})" ] \
  || fail '--check: a changed binary is drift, naming both digests' "1: DRIFT: ... (its sha256 is ${now_sum:0:16}, verified as ${v_sum:0:16})" "$rc: $out"
rm -f "$FAKE/list.json" # the fetch fails: the broker is down
out="$(inst --quiet 2>&1)"; rc=$?
[ "$rc" = 3 ] || fail 'a failed repair exits 3' 3 "$rc: $out"
[ -e "$DIR/verified" ] && fail 'a failed repair of a changed binary drops its stamp, so Node runs' 'no verified' "$(cat "$DIR/verified")"
case "$out" in *'termag runs Node: no verified binary for '*) : ;; *) fail 'and says Node runs, even in --quiet (Bugbot, #1905)' 'termag runs Node: no verified binary for ...' "$out" ;; esac
# A failed --from while the install is current keeps it (covered below); so does a failed fetch.
list_json 81:801:2026-11-16T10:00:00Z; inst --quiet >/dev/null 2>&1
rm -f "$FAKE/list.json"; touch "$DIR/termag" -r "$DIR/verified"
out="$(inst --quiet 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ -f "$DIR/verified" ] || fail 'a current install needs no fetch, and keeps its stamp' 'exit 0, verified' "$rc: $out"

# ── --from, --retry, an unknown architecture, arguments ─────────────────────
reset
printf '#!/bin/sh\necho "termag %s"\n' "$want" > "$WORK/local-termag"
inst --from "$WORK/local-termag" --quiet >/dev/null 2>&1; rc=$?
[ "$rc" = 0 ] && [ -f "$DIR/verified" ] || fail '--from installs a local binary' 'exit 0, verified' "$rc"
[ -e "$FAKE/gh.log" ] && fail '--from does not fetch' '(no gh)' "$(cat "$FAKE/gh.log")"
printf '#!/bin/sh\nexit 1\n' > "$WORK/broken-termag"
before="$(cat "$DIR/verified")"
inst --from "$WORK/broken-termag" --quiet >/dev/null 2>&1; rc=$?
[ "$rc" = 3 ] || fail '--from a binary that does not run is refused, even when current' 3 "$rc"
[ "$(cat "$DIR/verified")" = "$before" ] && [ "$("$DIR/termag" --version)" = "termag $want" ] || fail 'and what was there is kept' "termag $want" "$("$DIR/termag" --version 2>&1)"
reset; list_json
inst --retry --quiet >/dev/null 2>&1
[ "$(grep -c 'artifacts?name=' "$FAKE/gh.log")" = 3 ] || fail '--retry tries again on a missing artifact (1 + 2 delays)' 3 "$(grep -c 'artifacts?name=' "$FAKE/gh.log")"
reset
out="$(TERMAG_CLI_GO_UNAME_M=riscv64 inst 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ ! -e "$FAKE/gh.log" ] || fail 'an unknown architecture: Node, no fetch' '0, no gh' "$rc"
inst --nope >/dev/null 2>&1; rc=$?; [ "$rc" = 2 ] || fail 'an unknown argument exits 2' 2 "$rc"

# ── the binary's ELF architecture, against uname -m (canary, termag bug cmwjmcje41n0p78fr2x5gzggm) ──
# Box images register qemu-user binfmt, so a wrong-arch binary passes `--version`, emulated. The
# header is read before the candidate runs. These ELF files are headers only: refused unrun, they
# would not run anyway, with qemu or without.
byte() { printf "\\$(printf '%03o' "$1")"; }
elf() { # file e_machine [class] : a 64-byte ELF header, little-endian
  { printf '\177ELF'; byte "${3:-2}"; printf '\001\001'; head -c 9 /dev/zero
    printf '\002\000'; byte $(( $2 % 256 )); byte $(( $2 / 256 )); head -c 44 /dev/zero; } > "$1"; chmod 755 "$1"
}
elf "$WORK/amd64.elf" 62; elf "$WORK/arm64.elf" 183; elf "$WORK/riscv.elf" 243; elf "$WORK/arm32.elf" 40 1
macho() { { printf '\317\372\355\376'; byte "$2"; printf '\000\000\001'; head -c 24 /dev/zero; } > "$1"; chmod 755 "$1"; } # file cputype&0xff
macho "$WORK/amd64.macho" 7; macho "$WORK/arm64.macho" 12
reset
inst --from "$WORK/local-termag" --quiet >/dev/null 2>&1; before="$(cat "$DIR/verified")"
for c in "aarch64 amd64.elf amd64" "x86_64 arm64.elf arm64" "aarch64 riscv.elf ELF machine 243" "aarch64 arm32.elf not a 64-bit little-endian ELF" \
  "aarch64 amd64.macho amd64" "x86_64 arm64.macho arm64"; do
  set -- $c; m=$1; f=$2; shift 2; what="$*"
  [ "$m" = x86_64 ] && { TERMAG_CLI_GO_UNAME_M=x86_64 inst --from "$WORK/local-termag" --quiet >/dev/null 2>&1; before="$(cat "$DIR/verified")"; }
  out="$(TERMAG_CLI_GO_UNAME_M=$m inst --from "$WORK/$f" 2>&1)"; rc=$?
  [ "$rc" = 3 ] || fail "--from $f on $m is refused" 3 "$rc: $out"
  case "$out" in *"the binary is $what, not for this box ($m)"*) : ;; *) fail "and says why ($f on $m)" "the binary is $what, not for this box ($m)" "$out" ;; esac
  case "$out" in *installed*) fail "$f on $m is not installed" '(no installed)' "$out" ;; esac
  [ "$(cat "$DIR/verified")" = "$before" ] && cmp -s "$DIR/termag" "$WORK/local-termag" || fail "a refused $f keeps what was there" "$before" "$(cat "$DIR/verified" 2>&1)"
done
# Without the test seam, a script is no binary either.
out="$(TERMAG_CLI_GO_TEST_SCRIPTS=0 inst --from "$WORK/local-termag" 2>&1)"; rc=$?
[ "$rc" = 3 ] && case "$out" in *'the binary is a script, not for this box (aarch64)'*) true ;; *) false ;; esac || fail 'a #! script is refused without the seam' '3: the binary is a script, ...' "$rc: $out"
# A real ELF of the host's own architecture gets past the check, to --version (which /bin/true
# answers with anything but termag's), and is refused by it; with the other architecture's uname it is refused unrun.
case "$(uname -m)" in aarch64|arm64) host=aarch64 other=x86_64 ;; x86_64|amd64) host=x86_64 other=aarch64 ;; *) host= ;; esac
if [ -n "$host" ] && [ -f /bin/true ] && [ "$(od -An -tu1 -N4 /bin/true | tr -s ' ' | sed 's/^ //')" = '127 69 76 70' ]; then
  out="$(TERMAG_CLI_GO_TEST_SCRIPTS=0 TERMAG_CLI_GO_UNAME_M=$host inst --from /bin/true 2>&1)"; rc=$?
  [ "$rc" = 3 ] && case "$out" in *"the binary says '"*", not 'termag $want'"*) true ;; *) false ;; esac || fail "/bin/true on its own arch ($host) passes the ELF check, then fails --version" "3: the binary says '...', not 'termag $want'" "$rc: $out"
  out="$(TERMAG_CLI_GO_TEST_SCRIPTS=0 TERMAG_CLI_GO_UNAME_M=$other inst --from /bin/true 2>&1)"; rc=$?
  [ "$rc" = 3 ] && case "$out" in *', not for this box ('"$other"')'*) true ;; *) false ;; esac || fail "/bin/true as $other is refused before it runs" "3: the binary is ..., not for this box ($other)" "$rc: $out"
fi
# --check: an installed, verified binary for another architecture is drift, both ways; the right
# one is not. And an install repairs it (the fetch places the box's own), where before the stamp
# kept it and nothing ever did.
for c in "aarch64 amd64.elf amd64" "x86_64 arm64.elf arm64"; do
  set -- $c
  reset; mkdir -p "$DIR"; cp "$WORK/$2" "$DIR/termag"
  printf '%s %s %s\n' "$(sha256sum "$DIR/termag" | cut -d' ' -f1)" "$want" "$key" > "$DIR/verified"; touch -r "$DIR/termag" "$DIR/verified"
  out="$(TERMAG_CLI_GO_TEST_SCRIPTS=0 TERMAG_CLI_GO_UNAME_M=$1 inst --check 2>&1)"; rc=$?
  [ "$rc" = 1 ] && [ "$out" = "DRIFT: $DIR/termag (it is $3, not for this box's $1)" ] || fail "--check: a verified $3 binary on $1 is drift" "1: DRIFT: $DIR/termag (it is $3, not for this box's $1)" "$rc: $out"
  [ -e "$FAKE/gh.log" ] && fail '--check is offline' '(no gh)' "$(cat "$FAKE/gh.log")"
done
for c in "aarch64 arm64.elf" "x86_64 amd64.elf" "aarch64 arm64.macho" "x86_64 amd64.macho"; do
  set -- $c
  reset; mkdir -p "$DIR"; cp "$WORK/$2" "$DIR/termag"
  printf '%s %s %s\n' "$(sha256sum "$DIR/termag" | cut -d' ' -f1)" "$want" "$key" > "$DIR/verified"; touch -r "$DIR/termag" "$DIR/verified"
  out="$(TERMAG_CLI_GO_TEST_SCRIPTS=0 TERMAG_CLI_GO_UNAME_M=$1 inst --check 2>&1)"; rc=$?
  [ "$rc" = 0 ] && [ -z "$out" ] || fail "--check: a verified $2 on $1 is current" '0, nothing' "$rc: $out"
done
cp "$WORK/amd64.elf" "$DIR/termag"
printf '%s %s %s\n' "$(sha256sum "$DIR/termag" | cut -d' ' -f1)" "$want" "$key" > "$DIR/verified"; touch -r "$DIR/termag" "$DIR/verified"
artifact 95 905; run_json 905 push main .github/workflows/cli-go-ci.yml; list_json 95:905:2026-11-16T10:00:00Z
out="$(inst 2>&1)"; rc=$?
[ "$rc" = 0 ] && cmp -s "$DIR/termag" "$WORK/art-95/termag-linux-arm64" && [ -f "$DIR/verified" ] \
  || fail 'an install replaces a verified wrong-arch binary with the fetched one' "0, installed" "$rc: $out"

# ── a laptop: --from-zip, --offline, macOS names and arch, quarantine ───────
# A laptop's zip comes through the orchestrator (cli/src/cliGoLaptop.ts), already downloaded.
laptop_zip() { # file os [version] [corrupt]
  local d="$WORK/lz" v="${3:-$want}"
  rm -rf "$d"; mkdir -p "$d"
  for a in arm64 amd64; do printf '#!/bin/sh\necho "termag %s"\n' "$v" > "$d/termag-$2-$a"; done
  (cd "$d" && sha256sum "termag-$2-arm64" "termag-$2-amd64" > SHA256SUMS && printf '%s\n' "$v" > VERSION)
  [ "${4:-}" = corrupt ] && printf 'x' >> "$d/termag-$2-arm64"
  (cd "$d" && python3 -I -m zipfile -c "$1" "termag-$2-arm64" "termag-$2-amd64" SHA256SUMS VERSION)
}
reset; laptop_zip "$WORK/l.zip" darwin
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cut -d' ' -f3 "$DIR/verified" 2>/dev/null)" = "$key" ] || fail '--from-zip on macOS installs termag-darwin-arm64' "0, verified for $key" "$rc: $out"
cmp -s "$DIR/termag" "$WORK/lz/termag-darwin-arm64" || fail 'the darwin arm64 binary is the one placed' termag-darwin-arm64 "$(head -c 60 "$DIR/termag")"
[ -e "$FAKE/gh.log" ] && fail '--from-zip does not fetch' '(no gh)' "$(cat "$FAKE/gh.log")"
reset; laptop_zip "$WORK/l.zip" linux
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" 2>&1)"; rc=$?
[ "$rc" = 3 ] && [ ! -e "$DIR/verified" ] || fail 'a zip without this OS'\''s binary is refused' '3, no verified' "$rc: $out"
reset; laptop_zip "$WORK/l.zip" darwin "" corrupt
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" 2>&1)"; rc=$?
[ "$rc" = 3 ] && [ ! -e "$DIR/verified" ] || fail '--from-zip refuses a binary that does not match SHA256SUMS' '3, no verified' "$rc: $out"
case "$out" in *'does not match its SHA256SUMS'*) : ;; *) fail 'and says why' 'does not match its SHA256SUMS' "$out" ;; esac
reset; laptop_zip "$WORK/l.zip" darwin 0.1.0+deadbeef
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" 2>&1)"; rc=$?
[ "$rc" = 3 ] && [ ! -e "$DIR/verified" ] || fail '--from-zip refuses a zip for another version' '3, no verified' "$rc: $out"
reset; printf 'not a zip' > "$WORK/l.zip"
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" 2>&1)"; rc=$?
[ "$rc" = 3 ] || fail '--from-zip refuses a file that is not a zip' 3 "$rc: $out"
# A zip with no VERSION is refused (it says which checkout it is for).
reset; laptop_zip "$WORK/l.zip" darwin
(cd "$WORK/lz" && rm -f "$WORK/l.zip" && python3 -I -m zipfile -c "$WORK/l.zip" termag-darwin-arm64 termag-darwin-amd64 SHA256SUMS)
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" 2>&1)"; rc=$?
[ "$rc" = 3 ] && [ ! -e "$DIR/verified" ] || fail 'a zip without VERSION is refused' '3, no verified' "$rc: $out"
# A clock behind CI's (the zip's mtimes are in the future): the placed binary is still no newer
# than its stamp, so the launcher runs it.
reset; laptop_zip "$WORK/l.zip" darwin
(cd "$WORK/lz" && touch -t 209901010000 termag-darwin-arm64 termag-darwin-amd64 SHA256SUMS VERSION && rm -f "$WORK/l.zip" \
  && python3 -I -m zipfile -c "$WORK/l.zip" termag-darwin-arm64 termag-darwin-amd64 SHA256SUMS VERSION)
TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" --quiet >/dev/null 2>&1
[ -f "$DIR/verified" ] && ! [ "$DIR/termag" -nt "$DIR/verified" ] || fail 'a binary from a zip dated ahead of this clock is not newer than its stamp' 'termag not -nt verified' "$(ls -l "$DIR" 2>&1)"
# Rosetta: the shell says x86_64, the machine is arm64; the native binary is placed.
reset; laptop_zip "$WORK/l.zip" darwin
RBIN="$WORK/rosetta-bin"; mkdir -p "$RBIN"
printf '#!/bin/sh\ncase "$1" in -m) echo x86_64 ;; -s) echo Darwin ;; *) /bin/uname "$@" ;; esac\n' > "$RBIN/uname"
printf '#!/bin/sh\n[ "$2" = hw.optional.arm64 ] && echo 1\n' > "$RBIN/sysctl"; chmod 755 "$RBIN/uname" "$RBIN/sysctl"
env HOME="$HOME_DIR" PATH="$RBIN:$BIN:/usr/bin:/bin" FAKE="$FAKE" TERMAG_CHECKOUT="$CHECKOUT" TERMAG_CLI_GO_GH_HOST_FILE=/nonexistent \
  TERMAG_CLI_GO_TEST_SCRIPTS=1 bash "$SCRIPT" --from-zip "$WORK/l.zip" --quiet >/dev/null 2>&1
cmp -s "$DIR/termag" "$WORK/lz/termag-darwin-arm64" || fail 'under Rosetta the native arm64 binary is placed' termag-darwin-arm64 "$(head -c 60 "$DIR/termag" 2>&1)"
# A quarantined candidate (an xattr that reports com.apple.quarantine) is refused, never stripped.
reset; laptop_zip "$WORK/l.zip" darwin
printf '#!/bin/sh\n[ "$1" = -p ] && [ "$2" = com.apple.quarantine ] && { echo "0081;00000000;Safari;"; exit 0; }\nexit 1\n' > "$BIN/xattr"; chmod 755 "$BIN/xattr"
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" 2>&1)"; rc=$?
rm -f "$BIN/xattr"
[ "$rc" = 3 ] && [ ! -e "$DIR/verified" ] || fail 'a quarantined binary is refused' '3, no verified' "$rc: $out"
case "$out" in *com.apple.quarantine*) : ;; *) fail 'and says so' com.apple.quarantine "$out" ;; esac
# --offline: current stays; a stamp for another key goes (Node); it never calls gh.
reset; laptop_zip "$WORK/l.zip" darwin
TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" --quiet >/dev/null 2>&1
before="$(cat "$DIR/verified")"
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --offline 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cat "$DIR/verified")" = "$before" ] || fail '--offline keeps a current install' "0, $before" "$rc: $out"
echo change >> "$CHECKOUT/cli/package.json"; g commit -qam 'move the key'
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --offline 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ ! -e "$DIR/verified" ] || fail '--offline drops the stamp when the checkout moved, so Node runs' '0, no verified' "$rc: $out"
case "$out" in *'termag runs Node'*) : ;; *) fail 'and says Node runs' 'termag runs Node' "$out" ;; esac
[ -e "$FAKE/gh.log" ] && fail '--offline never calls gh' '(no gh)' "$(cat "$FAKE/gh.log")"
want="$(sh "$CHECKOUT/cli-go/version.sh")"; key="$(sh "$CHECKOUT/cli-go/version.sh" --key)"
reset; rm -f "$MARKER"; laptop_zip "$WORK/l.zip" darwin
TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" >/dev/null 2>&1
[ -e "$DIR/termag" ] && fail 'opted out, --from-zip places nothing' '(nothing)' "$(ls "$DIR")"
mkdir -p "$(dirname "$MARKER")"; : > "$MARKER"

# ── a laptop's fallback (--ancestor-ok), "latest when behind main": a build of a commit on main's
# history fits a checkout whose key is on it too, older or newer; a branch's key takes only its own ──
# main lives in a bare repo named like GitHub's; another clone pushes to it what this one hasn't fetched.
REMOTE="$WORK/gh/example-org/termag.git"; OTHER="$WORK/other"
git init -q --bare "$REMOTE"; g remote add origin "$REMOTE"
pushmain() { g push -q origin HEAD:refs/heads/main; }
o() { git -C "$OTHER" -c user.name=test -c user.email=test@example.com "$@"; }
pushmain
reset; laptop_zip "$WORK/l.zip" darwin
TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" --quiet >/dev/null 2>&1
k0=$key; w0=$want; before="$(cat "$DIR/verified")"
echo 'a doc' > "$CHECKOUT/README"; g add README; g commit -qm 'no cli change'; nocli=$(g rev-parse HEAD)
echo change2 >> "$CHECKOUT/cli/package.json"; g commit -qam 'move the key again'; pushmain
want="$(sh "$CHECKOUT/cli-go/version.sh")"; key="$(sh "$CHECKOUT/cli-go/version.sh" --key)"
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --offline --ancestor-ok --quiet 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cat "$DIR/verified")" = "$before" ] && [ -z "$out" ] || fail '--offline --ancestor-ok keeps an older main build, quietly' "0, $before" "$rc: $out / $(cat "$DIR/verified" 2>&1)"
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --offline --ancestor-ok 2>&1)"
case "$out" in *"termag $w0 (arm64)"*"stays, built from ${k0:0:8}, 2 commits older than this checkout's ${key:0:8}"*) : ;; *) fail 'not --quiet, it says the older build stays' "termag $w0 ... stays, built from ${k0:0:8}, 2 commits older" "$out" ;; esac
TERMAG_CLI_GO_UNAME_S=Darwin inst --check >/dev/null 2>&1 && fail 'without --ancestor-ok (a box), another commit'\''s build is drift' 1 0
TERMAG_CLI_GO_UNAME_S=Darwin inst --check --ancestor-ok >/dev/null 2>&1 || fail 'with --ancestor-ok, a main build is no drift' 0 1
# --from-zip --key: an older main build's zip, its VERSION checked against git at K.
reset; laptop_zip "$WORK/l.zip" darwin "$w0"
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" --quiet 2>&1)"; rc=$?
[ "$rc" = 3 ] && [ ! -e "$DIR/verified" ] || fail 'another commit'\''s zip without --key is refused' '3, no verified' "$rc: $out"
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" --key "$k0" --ancestor-ok --quiet 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cut -d' ' -f2-3 "$DIR/verified" 2>/dev/null)" = "$w0 $k0" ] || fail '--from-zip --key installs an older main build, stamped with its version and key' "0, $w0 $k0" "$rc: $out / $(cat "$DIR/verified" 2>&1)"
case "$out" in "cli-go: installed termag $w0 (arm64) at $DIR/termag, built from ${k0:0:8}, 2 commits older than this checkout's ${key:0:8}, which has no Go build yet") : ;;
  *) fail 'and says which build, from which commit, how much older' "cli-go: installed termag $w0 (arm64) ..., built from ${k0:0:8}, 2 commits older ..." "$out" ;; esac
[ "$("$DIR/termag" --version)" = "termag $w0" ] || fail 'the older build reports its own version' "termag $w0" "$("$DIR/termag" --version 2>&1)"
TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" --key "$k0" --quiet >/dev/null 2>&1; rc=$?
[ "$rc" = 2 ] || fail '--key needs --ancestor-ok' 2 "$rc"
# Its own build, when it comes, replaces the other's.
laptop_zip "$WORK/l2.zip" darwin
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l2.zip" --ancestor-ok --quiet 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cut -d' ' -f2-3 "$DIR/verified")" = "$want $key" ] || fail 'the key'\''s own build replaces the other'\''s' "0, $want $key" "$rc: $out"
# Behind main: main's newest build, newer than the checkout, from a commit this checkout hasn't
# fetched yet (another clone pushed it): the installer fetches main, then checks it in git.
git clone -q -b main "$REMOTE" "$OTHER"
echo newer >> "$OTHER/cli/package.json"; o commit -qam 'newer, on main'; o push -q origin HEAD:refs/heads/main
kn=$(o rev-parse HEAD); wn=$(sh "$OTHER/cli-go/version.sh")
g cat-file -e "$kn^{commit}" 2>/dev/null && fail 'the setup: the newer commit is not in this checkout yet' absent present
reset; laptop_zip "$WORK/l.zip" darwin "$wn"
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" --key "$kn" --ancestor-ok --quiet 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cut -d' ' -f2-3 "$DIR/verified" 2>/dev/null)" = "$wn $kn" ] || fail 'behind main: --from-zip --key installs main'\''s newer build, fetched and checked in git' "0, $wn $kn" "$rc: $out / $(cat "$DIR/verified" 2>&1)"
case "$out" in "cli-go: installed termag $wn (arm64) at $DIR/termag, built from ${kn:0:8}, 1 commit newer than this checkout's ${key:0:8}, which has no Go build yet; \`git pull\` brings this checkout up to it") : ;;
  *) fail 'and says it is newer than the checkout' "cli-go: installed termag $wn (arm64) ..., built from ${kn:0:8}, 1 commit newer ..." "$out" ;; esac
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --offline --ancestor-ok 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cut -d' ' -f3 "$DIR/verified" 2>/dev/null)" = "$kn" ] || fail '--offline --ancestor-ok keeps the newer main build' "0, $kn" "$rc: $out"
case "$out" in *"stays, built from ${kn:0:8}, 1 commit newer than this checkout's ${key:0:8}"*) : ;; *) fail 'and says it is newer' "... stays, built from ${kn:0:8}, 1 commit newer ..." "$out" ;; esac
# A laptop's --offline keep (cli/install.sh when its helper failed) says `git pull`, not a box
# update: its marker is the helper's (Bugbot, #2167).
printf 'laptop-cli-go-enabled\n' > "$MARKER"
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --offline --ancestor-ok 2>&1)"
case "$out" in *termag-box-update*|*"box update"*) fail 'a laptop keep never sends for a box update' '`git pull`' "$out" ;; *'`git pull` brings this checkout up to it'*) : ;; *) fail 'a laptop keep says `git pull`' '`git pull`' "$out" ;; esac
: > "$MARKER"
# The fetch fits the laptop helper's budget (Bugbot, #2162): a build git already has costs no fetch,
# and a fetch that hangs is cut off at its bound even where timeout(1) bounds nothing (macOS has none).
printf '#!/bin/sh\necho $$ > "%s"\nexec sleep 30\n' "$WORK/hangssh.pid" > "$WORK/hangssh"; chmod +x "$WORK/hangssh"
printf '#!/bin/sh\nshift; exec "$@"\n' > "$BIN/timeout"; chmod +x "$BIN/timeout"
g remote set-url origin "ssh://hang.invalid/example-org/termag.git"
reset; laptop_zip "$WORK/l.zip" darwin "$w0"; t0=$(date +%s)
out="$(GIT_SSH_COMMAND="$WORK/hangssh" TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" --key "$k0" --ancestor-ok --quiet 2>&1)"; rc=$?; t=$(( $(date +%s) - t0 ))
[ "$rc" = 0 ] && [ "$t" -lt 8 ] && [ "$(cut -d' ' -f3 "$DIR/verified" 2>/dev/null)" = "$k0" ] || fail 'a main build git already has installs without a fetch' "0 in <8s, $k0" "$rc in ${t}s: $out"
case "$out" in *'could not fetch'*) fail 'and fetches nothing' 'no fetch' "$out" ;; esac
o commit -qm 'newer still, on main' --allow-empty; echo newer2 >> "$OTHER/cli/package.json"; o commit -qam 'newer still'; o push -q origin HEAD:refs/heads/main
kn2=$(o rev-parse HEAD); reset; laptop_zip "$WORK/l.zip" darwin "$(sh "$OTHER/cli-go/version.sh")"; t0=$(date +%s)
out="$(GIT_SSH_COMMAND="$WORK/hangssh" TERMAG_CLI_GO_FETCH_TIMEOUT=2 TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" --key "$kn2" --ancestor-ok --quiet 2>&1)"; rc=$?; t=$(( $(date +%s) - t0 ))
[ "$rc" = 3 ] && [ "$t" -lt 10 ] && [ ! -e "$DIR/verified" ] || fail 'a fetch that hangs is cut off at its bound, and the unfetched build refused' "3 in <10s, no verified" "$rc in ${t}s: $out"
case "$out" in *'could not fetch main'*) : ;; *) fail 'and says main could not be fetched' 'git could not fetch main ...' "$out" ;; esac
# And git's ssh transport goes with it (Devin, #2162): the bound kills the fetch's process group.
sleep 0.5; [ -s "$WORK/hangssh.pid" ] && ! kill -0 "$(cat "$WORK/hangssh.pid")" 2>/dev/null \
  || { fail 'a fetch cut off at its bound leaves no ssh transport running' 'transport gone' "pid $(cat "$WORK/hangssh.pid" 2>&1) still running"; kill "$(cat "$WORK/hangssh.pid")" 2>/dev/null; }
rm -f "$BIN/timeout"; g remote set-url origin "$REMOTE"
# The shadowing regression: a pushed branch with its own cli/ changes never runs a main build: not
# its branch point's, the one the ancestor walk served it (already there: --offline drops it;
# handed to it: --from-zip --key refuses it), nor main's newer one. Node runs its own tree.
reset; laptop_zip "$WORK/lb.zip" darwin; TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/lb.zip" --quiet >/dev/null 2>&1
kb=$key; [ "$(cut -d' ' -f3 "$DIR/verified" 2>/dev/null)" = "$kb" ] || fail 'the setup: the branch point'\''s own build is installed' "$kb" "$(cat "$DIR/verified" 2>&1)"
g checkout -qb feature; echo feature >> "$CHECKOUT/cli/package.json"; g commit -qam 'a branch'\''s own cli change'; g push -q origin HEAD:refs/heads/feature
key="$(sh "$CHECKOUT/cli-go/version.sh" --key)"
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --offline --ancestor-ok 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ ! -e "$DIR/verified" ] || fail 'a pushed branch with cli/ changes: the main build there goes, so Node runs' '0, no verified' "$rc: $out / $(cat "$DIR/verified" 2>&1)"
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/lb.zip" --key "$kb" --ancestor-ok --quiet 2>&1)"; rc=$?
[ "$rc" = 3 ] && [ ! -e "$DIR/verified" ] || fail 'a pushed branch with cli/ changes refuses its branch point'\''s main build' '3, no verified' "$rc: $out"
out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" --key "$kn" --ancestor-ok --quiet 2>&1)"; rc=$?
[ "$rc" = 3 ] && [ ! -e "$DIR/verified" ] || fail 'a pushed branch with cli/ changes refuses main'\''s newer build' '3, no verified' "$rc: $out"
case "$out" in *"this checkout's ${key:0:8} is not on main's history (a branch, ahead of main, or not pushed), so Node runs its own tree"*) : ;;
  *) fail 'and says Node runs its own tree' "this checkout's ${key:0:8} is not on main's history ..., so Node runs its own tree" "$out" ;; esac
g checkout -q main; key="$(sh "$CHECKOUT/cli-go/version.sh" --key)"
# Refused: a zip whose VERSION is not K's, a K that changes neither cli/ nor cli-go/, a K on a branch,
# a checkout key not pushed, and a checkout with no remote for example-org/termag: each keeps what
# is there.
for bad in forged nocli branch unpushed noremote; do
  reset; laptop_zip "$WORK/l.zip" darwin "$w0"; k=$k0
  case $bad in
    forged) laptop_zip "$WORK/l.zip" darwin "$want" ;;
    nocli) k=$nocli ;;
    branch) k=$(g rev-parse feature) ;;
    unpushed) echo local >> "$CHECKOUT/cli/package.json"; g commit -qam 'not pushed'; key="$(sh "$CHECKOUT/cli-go/version.sh" --key)" ;;
    noremote) g remote rename origin mirror; g remote set-url mirror "$WORK/elsewhere/termag.git" ;;
  esac
  [ "$bad" = branch ] && { g checkout -q feature; laptop_zip "$WORK/l.zip" darwin "$(sh "$CHECKOUT/cli-go/version.sh")"; g checkout -q main; }
  out="$(TERMAG_CLI_GO_UNAME_S=Darwin inst --from-zip "$WORK/l.zip" --key "$k" --ancestor-ok --quiet 2>&1)"; rc=$?
  [ "$rc" = 3 ] && [ ! -e "$DIR/verified" ] || fail "--from-zip --key refuses a $bad build" '3, no verified' "$rc: $out"
  # And says why (Bugbot, #2162: the reason was set in a subshell, and lost).
  case $bad in forged) why='says VERSION' ;; nocli) why='changes neither cli/ nor cli-go/' ;; branch) why="${k:0:8} is not on main's history" ;;
    unpushed) why="this checkout's ${key:0:8} is not on main's history" ;; noremote) why="this checkout has no remote for example-org/termag" ;; esac
  case "$out" in *"$why"*) : ;; *) fail "--from-zip --key says why it refuses a $bad build" "$why" "$out" ;; esac
  case $bad in
    unpushed) g reset -q --hard HEAD~1; key="$(sh "$CHECKOUT/cli-go/version.sh" --key)" ;;
    noremote) g remote set-url mirror "$REMOTE"; g remote rename mirror origin ;;
  esac
done
want="$(sh "$CHECKOUT/cli-go/version.sh")"; key="$(sh "$CHECKOUT/cli-go/version.sh" --key)"

# ── a box's fallback (--ancestor-ok, fetching), "latest when behind main": main's newest build for a
# key on main's history, older or newer than it; none for a branch's key, nor for an unpushed one ──
# History, all on main: A (cli/, built), N1 (deploy only, not a key), D1 D2 D3 D4 (cli/, no build),
# C (cli/, the key and main's tip, no build yet). A0, below A, is built too, and its artifact is newer
# than A's.
cli_commit() { echo "$1" >> "$CHECKOUT/cli/package.json"; g commit -qam "$1"; g rev-parse HEAD; }
box_list() { # sha "id:run:created" ...: the artifacts listed as termag-cli-go-<sha>
  local sha=$1 items=() e i r t; shift
  for e in "$@"; do IFS=: read -r i r t <<<"$e"; items+=("{\"id\":$i,\"expired\":false,\"created_at\":\"$t\",\"workflow_run\":{\"id\":$r,\"head_branch\":\"main\"}}"); done
  local IFS=,; printf '{"artifacts":[%s]}\n' "${items[*]:-}" > "$FAKE/list-termag-cli-go-$sha.json"
}
box_setup() {
  g fetch -q origin; g reset -q --hard origin/main
  reset; printf '{"artifacts":[]}\n' > "$FAKE/list.json"; printf '{"workflow_runs":[]}\n' > "$FAKE/wfruns.json"
  KA0=$(cli_commit a0); va0=$(sh "$CHECKOUT/cli-go/version.sh")
  KA=$(cli_commit a); va=$(sh "$CHECKOUT/cli-go/version.sh")
  echo n1 >> "$CHECKOUT/README"; g add README; g commit -qm n1
  for d in d1 d2 d3 d4; do cli_commit "$d" >/dev/null; done
  KC=$(cli_commit c); want=$(sh "$CHECKOUT/cli-go/version.sh"); key=$KC; pushmain
  artifact 61 601 "$va0"; run_json 601 push main .github/workflows/cli-go-ci.yml '"success"' "$KA0"; box_list "$KA0" 61:601:2026-11-20T12:00:00Z
  artifact 62 602 "$va"; run_json 602 push main .github/workflows/cli-go-ci.yml '"success"' "$KA"
  artifact 63 603 "$va"; run_json 603 push main .github/workflows/cli-go-ci.yml '"success"' "$KA"
  # A's run, and a later run of the same commit (a rerun) with a newer artifact: the newer is taken.
  box_list "$KA" 62:602:2026-11-20T10:00:00Z 63:603:2026-11-20T10:30:00Z
}
box_setup
out="$(inst 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ ! -e "$DIR/verified" ] || fail 'a box without --ancestor-ok (an old agent) stays exact-only' '0, nothing installed' "$rc: $out"
case "$out" in *"termag runs Node: no termag-cli-go-${KC:0:8} from a push to main"*) : ;; *) fail 'and says Node runs, as before' "termag runs Node: no termag-cli-go-${KC:0:8} ..." "$out" ;; esac
: > "$FAKE/gh.log"
out="$(inst --ancestor-ok --quiet 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cut -d' ' -f2-3 "$DIR/verified" 2>/dev/null)" = "$va $KA" ] || fail '--ancestor-ok: at main'\''s tip, a box installs main'\''s newest build (A, not A0, whose artifact is newer)' "0, $va $KA" "$rc: $out / $(cat "$DIR/verified" 2>&1)"
grep -q 'artifacts/63/zip' "$FAKE/gh.log" && ! grep -q 'artifacts/62/zip' "$FAKE/gh.log" || fail 'of one commit'\''s two runs, the newer artifact' 'artifact 63' "$(grep zip "$FAKE/gh.log")"
case "$out" in "cli-go: installed termag $va (arm64) at $DIR/termag, built from ${KA:0:8}, 6 commits older than this checkout's ${KC:0:8}, which has no Go build yet") : ;;
  *) fail 'and says which build, from which commit, how much older' "cli-go: installed termag $va (arm64) ..., built from ${KA:0:8}, 6 commits older ..." "$out" ;; esac
grep -q "termag-cli-go-$(g rev-parse HEAD~5)" "$FAKE/gh.log" && fail 'a commit that changes neither cli/ nor cli-go/ is never asked for' '(no lookup)' "$(grep artifacts "$FAKE/gh.log")"
[ "$("$DIR/termag" --version)" = "termag $va" ] || fail 'the ancestor build runs as its own version' "termag $va" "$("$DIR/termag" --version 2>&1)"
# Again: kept, no download, and it says so; --check names it, and without --ancestor-ok calls it drift.
: > "$FAKE/gh.log"
out="$(inst --ancestor-ok 2>&1)"; rc=$?
[ "$rc" = 0 ] && ! grep -q '/zip' "$FAKE/gh.log" || fail 'main'\''s newest build already there is kept, with no download' '0, no zip' "$rc: $(grep zip "$FAKE/gh.log")"
case "$out" in *"termag $va (arm64) at $DIR/termag stays, built from ${KA:0:8}, 6 commits older than this checkout's ${KC:0:8}"*) : ;; *) fail 'and says it stays, from which commit' "... stays, built from ${KA:0:8}, 6 commits older ..." "$out" ;; esac
out="$(inst --check --ancestor-ok 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$out" = "cli-go: $DIR/termag is termag $va, main's build from ${KA:0:8}, 6 commits older than this checkout's ${KC:0:8}; ${KC:0:8} has no Go build here yet" ] \
  || fail '--check --ancestor-ok: no drift, and it names the build that runs' "0, cli-go: ... is termag $va, main's build from ${KA:0:8}, 6 commits older ..." "$rc: $out"
out="$(inst --check 2>&1)"; rc=$?
case "$rc: $out" in "1: DRIFT: "*"; termag runs that build, from ${KA:0:8}, 6 commits older than this checkout's ${KC:0:8}, until an install puts this checkout's in place)") : ;;
  *) fail '--check without --ancestor-ok: drift, naming what runs' "1: DRIFT: ...; termag runs that build, from ${KA:0:8}, 6 commits older ...)" "$rc: $out" ;; esac
# The key's own build arrives: it replaces the ancestor's.
artifact 64 604; run_json 604 push main .github/workflows/cli-go-ci.yml '"success"' "$KC"; box_list "$KC" 64:604:2026-11-20T13:00:00Z
out="$(inst --ancestor-ok --quiet 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cut -d' ' -f2-3 "$DIR/verified")" = "$want $KC" ] || fail 'the key'\''s own build replaces the ancestor'\''s' "0, $want $KC" "$rc: $out"
case "$out" in "cli-go: installed termag $want (arm64) at $DIR/termag") : ;; *) fail 'and says the plain install' "cli-go: installed termag $want (arm64) at ..." "$out" ;; esac
# An ancestor artifact from a run a box refuses (a PR's) is skipped for the next one down.
box_setup; run_json 603 pull_request main .github/workflows/cli-go-ci.yml '"success"' "$KA"; run_json 602 push feature .github/workflows/cli-go-ci.yml '"success"' "$KA"
inst --ancestor-ok --quiet >/dev/null 2>&1
[ "$(cut -d' ' -f3 "$DIR/verified" 2>/dev/null)" = "$KA0" ] || fail 'an ancestor build from a refused run is skipped for the next one down' "$KA0" "$(cat "$DIR/verified" 2>&1)"
# An ancestor whose zip doesn't download is a failed fetch, not "no build": the reason says so, and
# names no newer build or box update.
box_setup; rm -f "$FAKE"/6[123].zip
printf '{"workflow_runs":[{"head_sha":"%s","path":".github/workflows/cli-go-ci.yml","conclusion":"success"}]}\n' 7777777777777777777777777777777777777777 > "$FAKE/wfruns.json"
out="$(inst --ancestor-ok 2>&1)"; rc=$?
[ "$rc" = 3 ] && [ ! -e "$DIR/verified" ] || fail 'an ancestor build that does not download: the install failed (3), nothing placed' '3, no verified' "$rc: $out"
case "$out" in *"the build of ${KA:0:8} did not fetch; trying the next one down"*) : ;; *) fail 'and says the fetch failed' "the build of ${KA:0:8} did not fetch; ..." "$out" ;; esac
case "$out" in *"no Go build at or below"*|*termag-box-update*) fail 'and does not call it no build, or send for a box update' '(neither)' "$out" ;; esac
# With a main build current, the key's own build that lists but fails to download keeps it (Bugbot, #2167).
box_setup; inst --ancestor-ok --quiet >/dev/null 2>&1; before=$(cat "$DIR/verified" 2>/dev/null)
run_json 909 push main .github/workflows/cli-go-ci.yml '"success"' "$KC"; box_list "$KC" 99:909:2026-11-20T13:00:00Z
out="$(inst --ancestor-ok 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ -n "$before" ] && [ "$(cat "$DIR/verified" 2>/dev/null)" = "$before" ] || fail 'the key'\''s own build failing to download keeps the current main build, exit 0' "0, $before" "$rc: $out / $(cat "$DIR/verified" 2>&1)"
case "$out" in *"stays, built from ${KA:0:8}"*"this checkout's own build did not fetch this time"*) : ;; *) fail 'and says it stays, and why' "... stays, built from ${KA:0:8}, ...: this checkout's own build did not fetch this time" "$out" ;; esac
# With the nearest build already there, nearer ones that list but fail to download (a broker blip)
# leave it in place, current, and the install doesn't fail.
box_setup; inst --ancestor-ok --quiet >/dev/null 2>&1; before=$(cat "$DIR/verified" 2>/dev/null)
n=70; for d in $(g rev-list HEAD -- cli | sed -n 2,4p); do n=$((n + 1)); run_json "$((n * 10))" push main .github/workflows/cli-go-ci.yml '"success"' "$d"; box_list "$d" "$n:$((n * 10)):2026-11-20T11:00:00Z"; done
out="$(inst --ancestor-ok 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cat "$DIR/verified" 2>/dev/null)" = "$before" ] || fail 'nearer builds that fail to download keep the current ancestor build, exit 0' "0, $before" "$rc: $out / $(cat "$DIR/verified" 2>&1)"
case "$out" in *"cli-go: termag $va (arm64) stays, built from ${KA:0:8}, 6 commits older than this checkout's ${KC:0:8}: a newer build did not fetch this time"*) : ;; *) fail 'and says it stays, and why' "cli-go: termag $va (arm64) stays, built from ${KA:0:8}, ...: a newer build did not fetch this time" "$out" ;; esac
# A --retry loop started exact-only follows the fallback once termag-credentials records it (an apply
# with fallback: true while that loop holds the retry lock, so the apply's own loop exits at once).
box_setup; rm -f "$HOME_DIR/.config/termag/cli-go.fallback"
RETRY_DELAYS=2 inst --retry --quiet >/dev/null 2>&1 & loop=$!
sleep 1; mkdir -p "$HOME_DIR/.config/termag"; : > "$HOME_DIR/.config/termag/cli-go.fallback"
wait "$loop"
[ "$(cut -d' ' -f2-3 "$DIR/verified" 2>/dev/null)" = "$va $KA" ] || fail 'a running exact-only --retry takes the ancestor build once cli-go.fallback appears' "$va $KA" "$(cat "$DIR/verified" 2>&1)"
# Devin, #2167: the apply lands during the loop's first lookup, before any retry sleep.
box_setup; rm -f "$HOME_DIR/.config/termag/cli-go.fallback"
printf 'mkdir -p "%s"; : > "%s"\n' "$HOME_DIR/.config/termag" "$HOME_DIR/.config/termag/cli-go.fallback" > "$FAKE/on-list"
RETRY_DELAYS=0 inst --retry --quiet >/dev/null 2>&1
[ "$(cut -d' ' -f2-3 "$DIR/verified" 2>/dev/null)" = "$va $KA" ] || fail 'a --retry loop follows cli-go.fallback written during its first lookup' "$va $KA" "$(cat "$DIR/verified" 2>&1)"
# And the other way: a --retry --ancestor-ok loop goes exact-only once the marker is taken away.
box_setup
RETRY_DELAYS=2 inst --retry --ancestor-ok --quiet >/dev/null 2>&1 & loop=$!
sleep 1; rm -f "$DIR/verified" "$HOME_DIR/.config/termag/cli-go.fallback"
wait "$loop"
[ ! -e "$DIR/verified" ] || fail 'a running --retry --ancestor-ok goes exact-only once cli-go.fallback is removed' 'no verified' "$(cat "$DIR/verified" 2>&1)"
rm -f "$HOME_DIR/.config/termag/cli-go.fallback"
# Behind main: main's newest build, newer than the checkout, from a commit another clone pushed and
# this checkout hasn't fetched; the install fetches main, checks it in git, and says it is newer and
# what brings the checkout up to it. A rerun of an older commit (A's, later than N's) doesn't win.
box_setup
o fetch -q origin; o reset -q --hard origin/main
echo n >> "$OTHER/cli/package.json"; o commit -qam 'newer, on main'; o push -q origin HEAD:refs/heads/main
KN=$(o rev-parse HEAD); vn=$(sh "$OTHER/cli-go/version.sh")
artifact 67 607 "$vn"; run_json 607 push main .github/workflows/cli-go-ci.yml '"success"' "$KN"; box_list "$KN" 67:607:2026-11-20T14:00:00Z
box_list "$KA" 62:602:2026-11-20T10:00:00Z 63:603:2026-11-20T15:30:00Z
out="$(inst --ancestor-ok 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cut -d' ' -f2-3 "$DIR/verified" 2>/dev/null)" = "$vn $KN" ] || fail 'behind main: a box installs main'\''s newest build, newer than the checkout' "0, $vn $KN" "$rc: $out / $(cat "$DIR/verified" 2>&1)"
case "$out" in *"cli-go: installed termag $vn (arm64) at $DIR/termag, built from ${KN:0:8}, 1 commit newer than this checkout's ${KC:0:8}, which has no Go build yet; a box update (termag-box-update) brings this checkout up to it"*) : ;;
  *) fail 'and says it is newer, and what brings the checkout up to it' "... built from ${KN:0:8}, 1 commit newer than this checkout's ${KC:0:8}, ...; a box update (termag-box-update) ..." "$out" ;; esac
out="$(inst --check --ancestor-ok 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$out" = "cli-go: $DIR/termag is termag $vn, main's build from ${KN:0:8}, 1 commit newer than this checkout's ${KC:0:8}; ${KC:0:8} has no Go build here yet; a box update (termag-box-update) brings this checkout up to it" ] \
  || fail '--check --ancestor-ok names the newer build' "0, ... main's build from ${KN:0:8}, 1 commit newer ..." "$rc: $out"
out="$(inst --check 2>&1)"; rc=$?
case "$rc: $out" in "1: DRIFT: "*"; termag runs that build, from ${KN:0:8}, 1 commit newer than this checkout's ${KC:0:8}, until an install puts this checkout's in place)") : ;;
  *) fail '--check without --ancestor-ok: drift, naming the newer build' "1: DRIFT: ...; termag runs that build, from ${KN:0:8}, 1 commit newer ...)" "$rc: $out" ;; esac
: > "$FAKE/gh.log"; out="$(inst --ancestor-ok 2>&1)"; rc=$?
[ "$rc" = 0 ] && ! grep -q '/zip' "$FAKE/gh.log" || fail 'the newer build is kept on the next pass, no download' '0, no zip' "$rc: $out"
# The shadowing regression: a pushed branch with its own cli/ changes takes no main build, not its
# branch point's (C's own, once built) nor main's newest, and the main build there goes: Node runs.
artifact 64 604; run_json 604 push main .github/workflows/cli-go-ci.yml '"success"' "$KC"; box_list "$KC" 64:604:2026-11-20T13:00:00Z
g checkout -qb box-feature; echo f >> "$CHECKOUT/cli/package.json"; g commit -qam 'a branch'\''s own cli change'; g push -q origin HEAD:refs/heads/box-feature
: > "$FAKE/gh.log"; out="$(inst --ancestor-ok 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ ! -e "$DIR/verified" ] && ! grep -q '/zip' "$FAKE/gh.log" || fail 'a pushed branch with cli/ changes: no main build, and the one there goes' '0, no verified, no download' "$rc: $out / $(cat "$DIR/verified" 2>&1)"
case "$out" in *"is not on main's history (a branch, ahead of main, or not pushed), so Node runs this checkout's own tree"*) : ;; *) fail 'and says Node runs its own tree' "... not on main's history ..., so Node runs this checkout's own tree" "$out" ;; esac
g checkout -q main
# Unpushed: a local commit with cli/ changes on main takes no main build either.
echo u >> "$CHECKOUT/cli/package.json"; g commit -qam 'not pushed'
out="$(inst --ancestor-ok 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ ! -e "$DIR/verified" ] || fail 'an unpushed key: no main build' '0, no verified' "$rc: $out"
case "$out" in *"is not on main's history"*"so Node runs this checkout's own tree"*) : ;; *) fail 'and says why' "... not on main's history ..." "$out" ;; esac
g reset -q --hard HEAD~1
key=$(sh "$CHECKOUT/cli-go/version.sh" --key); want=$(sh "$CHECKOUT/cli-go/version.sh")

[ -z "$skipped" ] || echo "skipped:$skipped"
if [ "$failures" -eq 0 ]; then
  echo 'PASS: opted out, install, provenance checks (run of the key commit), newest main artifact, bad binaries kept out, moved checkout, a move mid-fetch, one retry loop, killed mid-fetch, failed repair, local edits, changed binary, --check offline, --from, --retry, architecture, ELF architecture both ways, a lock without flock, laptop (--from-zip, --offline, macOS, Rosetta, quarantine), the laptop fallback, latest when behind main (--ancestor-ok, --key), the box fallback (--ancestor-ok fetching)'
  exit 0
fi
echo "$failures failure(s)"
exit 1
