#!/bin/sh
# Tests cli/install.sh against a copy of cli/ in a temp checkout, with a clean
# HOME and a PATH that holds only the system tools and the Node under test. The
# copy's path has a space and a quote in it, which the launcher must survive.
#
# Needs network the first time (npm ci of cli/'s dev dependencies).
#
# Run: sh cli/install.test.sh
set -u

SRC="$(cd "$(dirname "$0")" && pwd)"
NODE="$(command -v node)" || NODE="$(command -v bun)" || { echo "FAIL: neither node nor bun is on PATH"; exit 1; }
RUNTIME="$(basename "$NODE")"
WORK="$(mktemp -d)"
trap 'chmod -R u+w "$WORK" 2>/dev/null; rm -rf "$WORK"' EXIT

failures=0
fail() {
  echo "FAIL: $1"
  echo "      want: $2"
  echo "      got:  $3"
  failures=$((failures + 1))
}

CHECKOUT="$WORK/it's a checkout"
HOME_DIR="$WORK/home"
NODE_DIR="$WORK/node-bin"
mkdir -p "$CHECKOUT/cli" "$HOME_DIR" "$NODE_DIR"
(cd "$SRC" && tar cf - --exclude=node_modules --exclude=dist --exclude=.dist-build .) | (cd "$CHECKOUT/cli" && tar xf -)
# The runtime under test (Node or Bun), alone in its directory so PATH can
# include or omit it, symlinked under its own name so install.sh's runtime
# resolution finds it the way a real machine would.
ln -s "$NODE" "$NODE_DIR/$RUNTIME"
if [ "$RUNTIME" = node ]; then
  NPM="$(command -v npm)" || { echo "FAIL: npm is not on PATH"; exit 1; }
  ln -s "$NPM" "$NODE_DIR/npm"
fi

SYS_PATH=/usr/bin:/bin
LOCAL_BIN="$HOME_DIR/.local/bin"
install_cli() { env -i HOME="$HOME_DIR" PATH="$P" sh "$CHECKOUT/cli/install.sh" "$@"; }
termag() { env -i HOME="$HOME_DIR" PATH="$P" "$LOCAL_BIN/termag" "$@"; }

# ── first install ───────────────────────────────────────────────────────────
P="$NODE_DIR:$LOCAL_BIN:$SYS_PATH"
out="$(install_cli 2>&1)"
got=$?
[ "$got" = 0 ] || fail 'first install exits 0' 0 "$got: $out"
[ -x "$LOCAL_BIN/termag" ] || fail 'writes ~/.local/bin/termag when it is on PATH' 'executable' 'absent'
[ -f "$CHECKOUT/cli/dist/main.js" ] || fail 'builds dist/' 'dist/main.js' 'absent'
case "$out" in
  *'termag 0.1.0+unknown from'*) : ;;
  *) fail 'reports the installed version' 'termag 0.1.0+unknown from ...' "$out" ;;
esac
case "$out" in
  *'not on PATH'*) fail 'no PATH hint when the directory is on PATH' '(no hint)' "$out" ;;
esac
got="$(termag --version 2>&1)"
[ "$got" = 'termag 0.1.0+unknown' ] || fail 'the launcher runs the CLI' 'termag 0.1.0+unknown' "$got"

# ── a reader that goes away (`| head -1`) is not a crash ────────────────────
# stdout is a FIFO whose only reader closed before the CLI started, so its
# first write fails with EPIPE on every run. (A `| true` could exit after the
# write and pass without testing anything.) fd 4 opens the FIFO read-write, so
# fd 5's open for writing finds a reader and doesn't block; then fd 4 closes.
mkfifo "$WORK/closed-reader"
exec 4<>"$WORK/closed-reader" 5>"$WORK/closed-reader" 4<&-
termag --help >&5 2>"$WORK/epipe.err"
got=$?
exec 5>&-
[ "$got" = 0 ] || fail 'a closed stdout keeps the exit code' 0 "$got"
[ -s "$WORK/epipe.err" ] && fail 'a closed stdout prints nothing on stderr' '(nothing)' "$(head -3 "$WORK/epipe.err")"

# ── it pins the Node it was built with ──────────────────────────────────────
P="$LOCAL_BIN:$SYS_PATH"
got="$(termag --version 2>&1)"
[ "$got" = 'termag 0.1.0+unknown' ] || fail 'runs with no node on PATH' 'termag 0.1.0+unknown' "$got"

# ── the build is one bundle, with `ws` only behind import() ─────────────────
[ -e "$CHECKOUT/cli/dist/commands.js" ] && fail 'bundles src/ into dist/main.js' 'no dist/commands.js' 'present'
found=0
for f in "$CHECKOUT/cli/dist"/forwarder-*.js; do [ -f "$f" ] && found=1; done
[ "$found" = 1 ] || fail 'forwarder.ts stays its own file' 'dist/forwarder-*.js' "$(ls "$CHECKOUT/cli/dist")"
grep -q 'from "ws"' "$CHECKOUT/cli/dist/main.js" && fail 'main.js does not load ws' 'no import of ws' 'imports ws'
mv "$CHECKOUT/cli/node_modules/ws" "$WORK/ws"
got="$(termag --version 2>&1)"
[ "$got" = 'termag 0.1.0+unknown' ] || fail 'runs without ws in node_modules' 'termag 0.1.0+unknown' "$got"
mv "$WORK/ws" "$CHECKOUT/cli/node_modules/ws"

# ── a re-run with nothing changed does nothing ──────────────────────────────
P="$NODE_DIR:$LOCAL_BIN:$SYS_PATH"
touch "$CHECKOUT/cli/dist/.sentinel"
before="$(cat "$LOCAL_BIN/termag")"
out="$(install_cli --quiet 2>&1)"
got=$?
[ "$got" = 0 ] || fail 'quiet re-run exits 0' 0 "$got"
[ -z "$out" ] || fail 'quiet re-run is silent' '(no output)' "$out"
[ -f "$CHECKOUT/cli/dist/.sentinel" ] || fail 'a re-run does not rebuild' 'dist kept' 'dist replaced'
[ "$(cat "$LOCAL_BIN/termag")" = "$before" ] || fail 'a re-run keeps the launcher' "$before" "$(cat "$LOCAL_BIN/termag")"
out="$(install_cli --check 2>&1)"
got=$?
[ "$got" = 0 ] || fail '--check exits 0 when current' 0 "$got: $out"
[ -z "$out" ] || fail '--check is silent when current' '(no output)' "$out"

# ── a source change (what `git pull` brings) is rebuilt ─────────────────────
printf "export const VERSION = '0.1.1';\n" > "$CHECKOUT/cli/src/version.ts"
out="$(install_cli --check 2>&1)"
got=$?
[ "$got" = 1 ] || fail '--check exits 1 on stale sources' 1 "$got"
case "$out" in
  *STALE*dist*) : ;;
  *) fail '--check names the stale build' 'STALE ... dist' "$out" ;;
esac
[ "$(termag --version)" = 'termag 0.1.0+unknown' ] || fail '--check changes nothing' 'termag 0.1.0+unknown' "$(termag --version)"
install_cli --quiet >/dev/null 2>&1
got="$(termag --version 2>&1)"
[ "$got" = 'termag 0.1.1' ] || fail 'a re-run picks up changed sources' 'termag 0.1.1' "$got"
[ -f "$CHECKOUT/cli/dist/.sentinel" ] && fail 'a rebuild replaces dist/' 'fresh dist' 'old dist'
# A test-only change is not a reason to rebuild.
touch "$CHECKOUT/cli/dist/.sentinel"
printf '\n' >> "$CHECKOUT/cli/src/cli.test.ts"
install_cli --quiet >/dev/null 2>&1
[ -f "$CHECKOUT/cli/dist/.sentinel" ] || fail 'a test-only change does not rebuild' 'dist kept' 'dist replaced'

# ── a failed build leaves the previous one working ──────────────────────────
cp "$CHECKOUT/cli/src/version.ts" "$WORK/version.ts"
printf 'export const VERSION: number = "broken";\n' > "$CHECKOUT/cli/src/version.ts"
out="$(install_cli 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'a failed build exits 1' 1 "$got"
case "$out" in
  *'previous build'*) : ;;
  *) fail 'a failed build says the old one is kept' 'previous build ... unchanged' "$out" ;;
esac
[ "$(termag --version 2>&1)" = 'termag 0.1.1' ] || fail 'the previous build still runs' 'termag 0.1.1' "$(termag --version 2>&1)"
[ -e "$CHECKOUT/cli/.dist-build" ] && fail 'no scratch build left behind' 'absent' 'present'
cp "$WORK/version.ts" "$CHECKOUT/cli/src/version.ts"

# ── a read-only checkout keeps its build and still links ────────────────────
printf "export const VERSION = '0.1.2';\n" > "$CHECKOUT/cli/src/version.ts"
rm -f "$LOCAL_BIN/termag"
chmod a-w "$CHECKOUT/cli"
out="$(install_cli --quiet 2>&1)"
got=$?
chmod u+w "$CHECKOUT/cli"
[ "$got" = 1 ] || fail 'a stale read-only checkout exits 1' 1 "$got"
case "$out" in
  *'not writable'*) : ;;
  *) fail 'says the checkout is read-only' 'not writable' "$out" ;;
esac
[ "$(termag --version 2>&1)" = 'termag 0.1.1' ] || fail 'links the existing build' 'termag 0.1.1' "$(termag --version 2>&1)"
install_cli --quiet >/dev/null 2>&1

# ── PATH hint, and --bin-dir ────────────────────────────────────────────────
P="$NODE_DIR:$SYS_PATH"
out="$(install_cli 2>&1)"
case "$out" in
  *"$LOCAL_BIN is not on PATH"*'export PATH='*) : ;;
  *) fail 'hints at PATH when ~/.local/bin is not on it' "$LOCAL_BIN is not on PATH ... export PATH=" "$out" ;;
esac
out="$(install_cli --bin-dir "$WORK/my bin" 2>&1)"
got=$?
[ "$got" = 0 ] || fail '--bin-dir exits 0' 0 "$got: $out"
got="$(env -i HOME="$HOME_DIR" PATH="$SYS_PATH" "$WORK/my bin/termag" --version 2>&1)"
[ "$got" = 'termag 0.1.2' ] || fail '--bin-dir writes a working launcher' 'termag 0.1.2' "$got"
grep -q "TERMAG_CLI_BIN='$WORK/my bin/termag'" "$WORK/my bin/termag" \
  || fail 'the launcher records where it is' "TERMAG_CLI_BIN='$WORK/my bin/termag'" "$(cat "$WORK/my bin/termag")"

# ── a `termag` this script did not write is left alone without --force ──────
P="$NODE_DIR:$LOCAL_BIN:$SYS_PATH"
printf '#!/bin/sh\necho mine\n' > "$LOCAL_BIN/termag"
out="$(install_cli 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'a foreign termag exits 1' 1 "$got"
case "$out" in
  *'not written by this installer'*'--force'*) : ;;
  *) fail 'explains the foreign termag' 'not written by this installer ... --force' "$out" ;;
esac
[ "$(termag)" = mine ] || fail 'leaves the foreign termag' mine "$(termag)"
install_cli --check >/dev/null 2>&1
[ $? = 1 ] || fail '--check exits 1 on a foreign termag' 1 0
install_cli --force --quiet >/dev/null 2>&1
[ "$(termag --version 2>&1)" = 'termag 0.1.2' ] || fail '--force replaces it' 'termag 0.1.2' "$(termag --version 2>&1)"

# ── the pinned Node gone: falls back to node on PATH ────────────────────────
# The launcher's fallback is `node` by name, so this is a Node-runtime test.
if [ "$RUNTIME" = node ]; then
  mkdir -p "$WORK/node-pinned"
  ln -s "$NODE" "$WORK/node-pinned/node"
  install_cli --quiet --node "$WORK/node-pinned/node" >/dev/null 2>&1
  rm -f "$WORK/node-pinned/node"
  got="$(termag --version 2>&1)"
  [ "$got" = 'termag 0.1.2' ] || fail 'falls back to node on PATH' 'termag 0.1.2' "$got"
  install_cli --quiet >/dev/null 2>&1
fi

# ── Node older than 20 is refused ───────────────────────────────────────────
mkdir -p "$WORK/old-node"
printf '#!/bin/sh\necho 18.19.0\n' > "$WORK/old-node/node"
chmod 755 "$WORK/old-node/node"
out="$(env -i HOME="$HOME_DIR" PATH="$WORK/old-node:$SYS_PATH" sh "$CHECKOUT/cli/install.sh" 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'Node 18 exits 1' 1 "$got"
case "$out" in
  *'Node.js 20 or newer is required'*'v18.19.0'*) : ;;
  *) fail 'names the Node it found' 'Node.js 20 or newer ... v18.19.0' "$out" ;;
esac
out="$(env -i HOME="$HOME_DIR" PATH="$SYS_PATH" sh "$CHECKOUT/cli/install.sh" 2>&1)"
[ $? = 1 ] || fail 'no runtime at all exits 1' 1 0
case "$out" in
  *'not on PATH'*) : ;;
  *) fail 'says no runtime is on PATH' 'not on PATH' "$out" ;;
esac

# ── Bun: the fallback runtime ────────────────────────────────────────────────
BUN="$(command -v bun 2>/dev/null || true)"

# An old Bun is refused exactly like an old Node (it reports a Node version).
mkdir -p "$WORK/old-bun"
printf '#!/bin/sh\n[ "$1" = "-p" ] && echo 18.19.0 || exit 1\n' > "$WORK/old-bun/bun"
chmod 755 "$WORK/old-bun/bun"
out="$(env -i HOME="$HOME_DIR" PATH="$SYS_PATH" sh "$CHECKOUT/cli/install.sh" --node "$WORK/old-bun/bun" 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'an old Bun exits 1' 1 "$got"
case "$out" in
  *'Node.js 20 or newer is required'*'v18.19.0'*) : ;;
  *) fail 'names the floor for an old Bun' 'Node.js 20 or newer ... v18.19.0' "$out" ;;
esac

# With node and a (broken) bun both on PATH, node is preferred.
if [ "$RUNTIME" = node ] && [ -n "$BUN" ]; then
  mkdir -p "$WORK/fake-bun"
  printf '#!/bin/sh\nexit 1\n' > "$WORK/fake-bun/bun"
  chmod 755 "$WORK/fake-bun/bun"
  P="$WORK/fake-bun:$NODE_DIR:$LOCAL_BIN:$SYS_PATH"
  out="$(install_cli 2>&1)"
  got=$?
  [ "$got" = 0 ] || fail 'node wins over bun on PATH' 0 "$got: $out"
  case "$out" in
    *"at $NODE_DIR/node"*) : ;;
    *) fail 'the success line names the node it used' "at $NODE_DIR/node" "$out" ;;
  esac
  P="$NODE_DIR:$LOCAL_BIN:$SYS_PATH"
fi

# A bun-only PATH installs end to end: resolution, build, launcher.
if [ -n "$BUN" ]; then
  BUN_DIR="$WORK/bun-bin"
  mkdir -p "$BUN_DIR"
  ln -s "$BUN" "$BUN_DIR/bun"
  P="$BUN_DIR:$LOCAL_BIN:$SYS_PATH"
  out="$(install_cli 2>&1)"
  got=$?
  [ "$got" = 0 ] || fail 'a bun-only PATH installs' 0 "$got: $out"
  case "$(cat "$LOCAL_BIN/termag")" in
    *"$BUN_DIR"*) : ;;
    *) fail 'the launcher pins bun' "$BUN_DIR/bun" "$(cat "$LOCAL_BIN/termag")" ;;
  esac
  [ "$(termag --version 2>&1)" = 'termag 0.1.2' ] || fail 'the launcher runs bun' 'termag 0.1.2' "$(termag --version 2>&1)"
  # The pinned bun gone: a Bun launcher falls back to `bun` on PATH, not `node`.
  mkdir -p "$WORK/bun-pinned"
  ln -s "$BUN" "$WORK/bun-pinned/bun"
  install_cli --quiet --node "$WORK/bun-pinned/bun" >/dev/null 2>&1
  rm -f "$WORK/bun-pinned/bun"
  [ "$(termag --version 2>&1)" = 'termag 0.1.2' ] || fail 'a gone bun pin falls back to bun on PATH' 'termag 0.1.2' "$(termag --version 2>&1)"
  install_cli --quiet >/dev/null 2>&1
  # A changed lockfile and sources reinstall deps and rebuild through bun,
  # and bun's own lockfile is scratch: never left in the checkout. The stale
  # bun.lock planted here is what an older bun left behind; it must not fail
  # the frozen reinstall (the installer removes it first).
  printf '\n' >> "$CHECKOUT/cli/package-lock.json"
  printf "export const VERSION = '0.1.4';\n" > "$CHECKOUT/cli/src/version.ts"
  printf '{"lockfileVersion":0}\n' > "$CHECKOUT/cli/bun.lock"
  printf 'not a lockfile' > "$CHECKOUT/cli/bun.lockb"
  out="$(install_cli --quiet 2>&1)"
  got=$?
  [ "$got" = 0 ] || fail 'a lock change with a stale bun.lock reinstalls under bun' 0 "$got: $out"
  [ -e "$CHECKOUT/cli/bun.lock" ] && fail 'bun.lock is never left behind' 'absent' 'present'
  [ -e "$CHECKOUT/cli/bun.lockb" ] && fail 'bun.lockb is never left behind' 'absent' 'present'
  [ "$(termag --version 2>&1)" = 'termag 0.1.4' ] || fail 'the rebuild runs under bun' 'termag 0.1.4' "$(termag --version 2>&1)"
  # A bunx pin is refused: bunx does not take Node-style flags, so the
  # probes would die confusingly. The error points at bun itself.
  ln -sf "$BUN" "$BUN_DIR/bunx"
  out="$(env -i HOME="$HOME_DIR" PATH="$SYS_PATH" sh "$CHECKOUT/cli/install.sh" --node "$BUN_DIR/bunx" 2>&1)"
  got=$?
  [ "$got" = 1 ] || fail 'a bunx pin exits 1' 1 "$got"
  case "$out" in
    *'pin bun itself'*) : ;;
    *) fail 'refuses bunx, pointing at bun' 'pin bun itself, not bunx' "$out" ;;
  esac
else
  echo 'note: bun is not on PATH; skipping the real-bun install cases'
fi

# A failed bun install keeps the previous build working. The fake delegates
# everything to the real bun (so probes and stamps behave) except `install`,
# which fails deterministically without touching the network.
if [ -n "$BUN" ]; then
  mkdir -p "$WORK/fail-bun"
  printf '#!/bin/sh\n[ "$1" = install ] && exit 1\nexec "%s" "$@"\n' "$BUN" > "$WORK/fail-bun/bun"
  chmod 755 "$WORK/fail-bun/bun"
  P="$NODE_DIR:$LOCAL_BIN:$SYS_PATH"
  prev="$(termag --version 2>&1)"
  printf "export const VERSION = '9.9.9';\n" > "$CHECKOUT/cli/src/version.ts"
  rm -f "$CHECKOUT/cli/node_modules/.install-lock"
  out="$(env -i HOME="$HOME_DIR" PATH="$SYS_PATH" sh "$CHECKOUT/cli/install.sh" --node "$WORK/fail-bun/bun" 2>&1)"
  got=$?
  [ "$got" = 1 ] || fail 'a failed bun install exits 1' 1 "$got"
  case "$out" in
    *'bun install failed'*) : ;;
    *) fail 'names the failed bun install' 'bun install failed' "$out" ;;
  esac
  [ "$(termag --version 2>&1)" = "$prev" ] || fail 'the previous build survives a failed bun install' "$prev" "$(termag --version 2>&1)"
  [ -e "$CHECKOUT/cli/.dist-build" ] && fail 'no scratch build left behind' 'absent' 'present'
fi

# ── termag update --no-pull reinstalls through the same launcher ────────────
printf "export const VERSION = '0.1.3';\n" > "$CHECKOUT/cli/src/version.ts"
out="$(termag update --no-pull --json 2>/dev/null)"
got=$?
[ "$got" = 0 ] || fail 'termag update exits 0' 0 "$got"
case "$out" in
  *'"updated":true'*'"pulled":false'*) : ;;
  *) fail 'termag update --json reports' '{"updated":true,...,"pulled":false}' "$out" ;;
esac
[ "$(termag --version 2>&1)" = 'termag 0.1.3' ] || fail 'termag update rebuilds' 'termag 0.1.3' "$(termag --version 2>&1)"

# ── termag update pulls the clone's own branch, and warns off main ──────────
# The checkout becomes a clone of a bare remote; a second clone pushes to it.
g() { git -c user.name=test -c user.email=test@example.com -c init.defaultBranch=main "$@"; }
printf 'node_modules/\ndist/\n.dist-build/\n' > "$CHECKOUT/.gitignore"
cp "$SRC/src/version.ts" "$CHECKOUT/cli/src/version.ts"
g -C "$CHECKOUT" init -q
g -C "$CHECKOUT" add -A
g -C "$CHECKOUT" commit -qm base

# ── a build in a git checkout takes its version from git (buildVersion.mjs) ──
# One commit has touched cli/, so the version is 0.1.1+<its sha>.
sha="$(g -C "$CHECKOUT" log -1 --format=%h --abbrev=8)"
install_cli --quiet >/dev/null 2>&1
got="$(termag --version 2>&1)"
[ "$got" = "termag 0.1.1+$sha" ] || fail 'a git checkout builds its version from git' "termag 0.1.1+$sha" "$got"
printf '\n' >> "$CHECKOUT/cli/src/errors.ts"
install_cli --quiet >/dev/null 2>&1
got="$(termag --version 2>&1)"
[ "$got" = "termag 0.1.1+$sha.dirty" ] || fail 'uncommitted changes in cli/ mark it dirty' "termag 0.1.1+$sha.dirty" "$got"
g -C "$CHECKOUT" checkout -q -- cli/src/errors.ts
install_cli --quiet >/dev/null 2>&1
got="$(termag --version 2>&1)"
[ "$got" = "termag 0.1.1+$sha" ] || fail 'reverting the change rebuilds it clean' "termag 0.1.1+$sha" "$got"

mkdir -p "$WORK/example-org"
g init -q --bare "$WORK/example-org/termag.git"
g -C "$CHECKOUT" remote add origin "$WORK/example-org/termag.git"
g -C "$CHECKOUT" push -q -u origin main
g -C "$CHECKOUT" checkout -qb feature
g -C "$CHECKOUT" push -q -u origin feature
g clone -q "$WORK/example-org/termag.git" "$WORK/other"
push_version() {
  g -C "$WORK/other" checkout -q "$1"
  g -C "$WORK/other" pull -q --ff-only
  printf "export const VERSION = '%s';\n" "$2" > "$WORK/other/cli/src/version.ts"
  g -C "$WORK/other" commit -qam "v$2"
  g -C "$WORK/other" push -q origin "$1"
}

push_version feature 0.2.0
# The launcher records the physical path (macOS: /var is /private/var).
CHECKOUT_P="$(cd "$CHECKOUT" && pwd -P)"
err="$(termag update 2>&1 >/dev/null)"
got=$?
[ "$got" = 0 ] || fail 'termag update on a branch exits 0' 0 "$got: $err"
case "$err" in
  *"warning: $CHECKOUT_P is on branch \`feature\`, not \`main\`; pulling \`feature\`"*) : ;;
  *) fail 'warns that the clone is not on main, naming the branch' "warning: ... on branch \`feature\`, not \`main\`" "$err" ;;
esac
[ "$(printf '%s\n' "$err" | grep -c 'warning:')" = 1 ] || fail 'warns once' 1 "$(printf '%s\n' "$err" | grep -c 'warning:')"
[ "$(termag --version 2>&1)" = 'termag 0.2.0' ] || fail 'pulls and rebuilds the branch' 'termag 0.2.0' "$(termag --version 2>&1)"
got="$(git -C "$CHECKOUT" symbolic-ref --short HEAD)"
[ "$got" = feature ] || fail 'never switches branches' feature "$got"

g -C "$CHECKOUT" checkout -q main
push_version main 0.3.0
err="$(termag update 2>&1 >/dev/null)"
got=$?
[ "$got" = 0 ] || fail 'termag update on main exits 0' 0 "$got: $err"
case "$err" in
  *warning:*) fail 'no warning on main' '(no warning)' "$err" ;;
esac
[ "$(termag --version 2>&1)" = 'termag 0.3.0' ] || fail 'pulls and rebuilds main' 'termag 0.3.0' "$(termag --version 2>&1)"

g -C "$CHECKOUT" checkout -q --detach
out="$(termag update 2>&1)"
got=$?
[ "$got" = 1 ] || fail 'a detached HEAD exits 1' 1 "$got"
case "$out" in
  *'detached HEAD'*) : ;;
  *) fail 'says it will not pull a detached HEAD' 'detached HEAD' "$out" ;;
esac
g -C "$CHECKOUT" checkout -q main

# ── --cli-go: a box's launcher runs the verified Go build while opted in ────
# The "Go build" is a script that says it ran, and with what.
GO_DIR="$HOME_DIR/.local/share/termag/cli-go"
GO_MARKER_FILE="$HOME_DIR/.config/termag/cli-go.enabled"
grep -q '^# termag-cli-go:' "$LOCAL_BIN/termag" || fail 'the plain launcher carries the Go block' '# termag-cli-go: ...' "$(cat "$LOCAL_BIN/termag")"
plain="$(cat "$LOCAL_BIN/termag")"
install_cli --cli-go --quiet >/dev/null 2>&1 || fail 'install --cli-go exits 0' 0 "$?"
grep -q '^# termag-cli-go:' "$LOCAL_BIN/termag" || fail 'install --cli-go writes the Go block' '# termag-cli-go: ...' "$(cat "$LOCAL_BIN/termag")"
grep -q '^# termag-cli-launcher' "$LOCAL_BIN/termag" || fail 'the launcher marker stays' '# termag-cli-launcher ...' "$(head -2 "$LOCAL_BIN/termag")"
grep -qF "go_dir='$GO_DIR'" "$LOCAL_BIN/termag" || fail 'the block names $HOME/.local/share/termag/cli-go' "go_dir='$GO_DIR'" "$(grep go_dir= "$LOCAL_BIN/termag")"
# Node, unchanged, until the box opts in and a binary is verified.
got="$(termag --version 2>&1)"
case "$got" in 'termag 0.'*) : ;; *) fail 'no marker, no binary: Node' 'termag 0.x' "$got" ;; esac
mkdir -p "$GO_DIR" "$(dirname "$GO_MARKER_FILE")"
printf '#!/bin/sh\necho "go: $* launcher=$TERMAG_CLI_GO_LAUNCHER node=$TERMAG_CLI_NODE"\n' > "$GO_DIR/termag"
chmod 755 "$GO_DIR/termag"
touch -t 202601010000 "$GO_DIR/termag"
echo "sha 0.1.9+abc key" > "$GO_DIR/verified"
got="$(termag --version 2>&1)"
case "$got" in 'termag 0.'*) : ;; *) fail 'a verified binary but no opt-in: Node' 'termag 0.x' "$got" ;; esac
: > "$GO_MARKER_FILE"
got="$(termag whoami --json 2>&1)"
case "$got" in "go: whoami --json launcher=1 node=/"*) : ;; *) fail 'opted in and verified: Go, told it is behind the launcher, with the pinned Node' "go: whoami --json launcher=1 node=<the pinned node>" "$got" ;; esac
touch "$GO_DIR/termag"
touch -t 202601010000 "$GO_DIR/verified"
got="$(termag --version 2>&1)"
case "$got" in 'termag 0.'*) : ;; *) fail 'a binary newer than verified: Node' 'termag 0.x' "$got" ;; esac
touch "$GO_DIR/verified"
rm -f "$GO_DIR/verified"
got="$(termag --version 2>&1)"
case "$got" in 'termag 0.'*) : ;; *) fail 'no verified stamp: Node' 'termag 0.x' "$got" ;; esac
echo "sha 0.1.9+abc key" > "$GO_DIR/verified"
touch -t 202601010000 "$GO_DIR/termag"
chmod 644 "$GO_DIR/termag"
got="$(termag --version 2>&1)"
case "$got" in 'termag 0.'*) : ;; *) fail 'a binary that is not executable: Node' 'termag 0.x' "$got" ;; esac
rm -f "$GO_DIR/termag"
got="$(termag --version 2>&1)"
case "$got" in 'termag 0.'*) : ;; *) fail 'a missing binary: Node' 'termag 0.x' "$got" ;; esac
# A re-run without --cli-go (termag update's) keeps the block: --check finds nothing to change.
install_cli --check >/dev/null 2>&1 || fail 'a launcher with the block is current without --cli-go' 0 "$?"
# A re-run (termag update's, after its pull) runs the Go installer for the checkout, opted in
# only, and never in --check (Devin, #1905): ported commands must not stay on the old binary.
mkdir -p "$CHECKOUT/deploy"
# A box: its agent config holds its own tmag_ token (cli/dist/cliGoLaptop.js answers `box`).
BOX_CONFIG="$HOME_DIR/.config/termag/agent.config.json"
printf '{"server_url":"wss://app.termag.example.com/termag/ws/agent","token":"tmag_box"}\n' > "$BOX_CONFIG"
printf '#!/bin/sh\necho "$* checkout=$TERMAG_CHECKOUT" >> "%s"\n' "$WORK/go-install-calls" > "$CHECKOUT/deploy/termag-cli-go-install"
install_cli --quiet >/dev/null 2>&1
[ "$(cat "$WORK/go-install-calls" 2>/dev/null)" = "--quiet checkout=$CHECKOUT_P" ] || fail 'opted in: a re-run installs the Go build for the checkout' "--quiet checkout=$CHECKOUT_P" "$(cat "$WORK/go-install-calls" 2>&1)"
rm -f "$WORK/go-install-calls"
# A box whose orchestrator offered the fallback (termag-credentials' cli-go.fallback): --ancestor-ok.
: > "$HOME_DIR/.config/termag/cli-go.fallback"
install_cli --quiet >/dev/null 2>&1
[ "$(cat "$WORK/go-install-calls" 2>/dev/null)" = "--ancestor-ok --quiet checkout=$CHECKOUT_P" ] || fail 'a box offered the fallback: the Go install takes --ancestor-ok' "--ancestor-ok --quiet checkout=$CHECKOUT_P" "$(cat "$WORK/go-install-calls" 2>&1)"
rm -f "$WORK/go-install-calls" "$HOME_DIR/.config/termag/cli-go.fallback"
# Not --quiet (`termag update`): the Go installer isn't either, so it says what the Go build is
# even when nothing changed; and the last line says the Go CLI runs, with its own version.
printf '#!/bin/sh\necho "termag 0.1.7+0ld0ld00"\n' > "$GO_DIR/termag"; chmod 755 "$GO_DIR/termag"
touch -t 202601010000 "$GO_DIR/termag"; echo "sha 0.1.7+0ld0ld00 key" > "$GO_DIR/verified"
out="$(install_cli 2>&1)"
[ "$(cat "$WORK/go-install-calls" 2>/dev/null)" = " checkout=$CHECKOUT_P" ] || fail 'not --quiet: the Go installer runs without --quiet (no arguments)' "checkout=$CHECKOUT_P" "$(cat "$WORK/go-install-calls" 2>&1)"
case "$out" in *"termag install: termag 0.1.7+0ld0ld00 (the Go CLI, at $GO_DIR/termag) from "*) : ;; *) fail 'the last line names the Go CLI and its own version' 'termag install: termag 0.1.7+0ld0ld00 (the Go CLI, at ...)' "$out" ;; esac
rm -f "$GO_DIR/termag" "$GO_DIR/verified" "$WORK/go-install-calls"
out="$(install_cli 2>&1)"
case "$out" in *"(the Go CLI"*) fail 'Node running: the last line does not name the Go CLI' '(Node v...)' "$out" ;; *"(Node v"*|*"(Bun v"*) : ;; *) fail 'Node running: the last line names the runtime' '(Node v... or Bun v...)' "$out" ;; esac
rm -f "$WORK/go-install-calls"
env -i HOME="$HOME_DIR" PATH="$P" TERMAG_CLI_GO_SKIP_INSTALL=1 sh "$CHECKOUT/cli/install.sh" --quiet >/dev/null 2>&1
[ -e "$WORK/go-install-calls" ] && fail 'TERMAG_CLI_GO_SKIP_INSTALL=1 (termag-reconcile) leaves the Go install to its own step' '(no call)' "$(cat "$WORK/go-install-calls")"
install_cli --check >/dev/null 2>&1
[ -e "$WORK/go-install-calls" ] && fail '--check never runs the Go installer' '(no call)' "$(cat "$WORK/go-install-calls")"
printf '#!/bin/sh\nexit 3\n' > "$CHECKOUT/deploy/termag-cli-go-install"
out="$(install_cli --quiet 2>&1)"; rc=$?
[ "$rc" = 0 ] || fail 'a failed Go install does not fail the update' 0 "$rc: $out"
case "$out" in *'the Go build did not install, so termag runs Node'*) : ;; *) fail 'and says Node runs' 'the Go build did not install ...' "$out" ;; esac
rm -f "$GO_MARKER_FILE"
printf '#!/bin/sh\necho "$*" >> "%s"\n' "$WORK/go-install-calls" > "$CHECKOUT/deploy/termag-cli-go-install"
install_cli --quiet >/dev/null 2>&1
[ -e "$WORK/go-install-calls" ] && fail 'opted out: a re-run never runs the Go installer' '(no call)' "$(cat "$WORK/go-install-calls")"
: > "$GO_MARKER_FILE"
# ── go_only: while the Go build is verified, the Node build is not maintained ──
# A verified binary and the marker make the launcher's Go test pass; a clean, not-shallow tree
# with its cli work on main's history keeps the installer's own rule (a dirty checkout means Node
# runs the local edits; a branch's Go build is never verified, so its Node must be maintained).
printf '#!/bin/sh\necho "go: $*"\n' > "$GO_DIR/termag"; chmod 755 "$GO_DIR/termag"; touch -t 202601010000 "$GO_DIR/termag"
echo "sha 0.1.9+abc key" > "$GO_DIR/verified"
# A fork whose URL has termag for its basename is not the repo the installer takes a build from:
# the skip matches example-org/termag only, and the fork's main — the checkout's main without its
# last cli commit — must never stand in for it, whatever order the remotes list in.
mkdir -p "$WORK/forks"
g init -q --bare "$WORK/forks/termag.git"
g -C "$CHECKOUT" remote add forks "$WORK/forks/termag.git"
# The fork tests are no-ops if the remote didn't take (a failed add would leave origin only).
g -C "$CHECKOUT" remote | grep -qx forks || fail 'a fork remote is set up' 'forks in `git remote`' "$(g -C "$CHECKOUT" remote)"
g -C "$CHECKOUT" push -q forks "main~1:refs/heads/main"
rm -f "$CHECKOUT/cli/dist/.install-stamp" # the fallback's build goes stale
out="$(install_cli 2>&1)"
case "$out" in
  *'the Go build runs the commands; the Node fallback build stays as it is'*) : ;;
  *) fail 'go_only: skips the stale Node build, saying so' 'the Node fallback build stays as it is' "$out" ;;
esac
case "$out" in
  *'building'*) fail 'go_only: does not build' '(no build)' "$out" ;;
esac
install_cli --check >/dev/null 2>&1 || fail 'go_only: --check is clean while the fallback build is stale' 0 "$?"
# A dirty cli/ lifts the skip: a contributor's local edits are never shadowed by a stale binary.
printf '\n' >> "$CHECKOUT/cli/src/args.ts"
out="$(install_cli 2>&1)"
case "$out" in
  *'building'*) : ;;
  *) fail 'a dirty cli/ rebuilds Node even with Go verified' 'building ...' "$out" ;;
esac
g -C "$CHECKOUT" checkout -q -- cli/src/args.ts
# A branch's cli work is not on main's history: the installer refuses every build for the
# checkout, the launcher falls back to Node, and Node's build is maintained — no skip.
g -C "$CHECKOUT" checkout -q -b topic
printf '\n' >> "$CHECKOUT/cli/src/args.ts"
g -C "$CHECKOUT" commit -qam "topic touch"
rm -f "$CHECKOUT/cli/dist/.install-stamp"
out="$(install_cli 2>&1)"
case "$out" in
  *'building'*) : ;;
  *) fail 'a branch checkout rebuilds Node even with Go verified' 'building ...' "$out" ;;
esac
g -C "$CHECKOUT" checkout -q main
g -C "$CHECKOUT" branch -q -D topic
g -C "$CHECKOUT" remote remove forks
rm -rf "$CHECKOUT/deploy" "$WORK/go-install-calls" "$BOX_CONFIG"
# A home renamed after the launcher was written (cloud-init at a claim): the paths follow $HOME.
HOME2="$WORK/home2"
mkdir -p "$HOME2"
env -i HOME="$HOME2" PATH="$P" sh "$CHECKOUT/cli/install.sh" --bin-dir "$LOCAL_BIN" --quiet >/dev/null 2>&1 || fail 'a re-run under another $HOME exits 0' 0 "$?"
grep -qF "go_dir='$HOME2/.local/share/termag/cli-go'" "$LOCAL_BIN/termag" || fail 'the block follows $HOME, not the old text' "go_dir='$HOME2/...'" "$(grep go_dir= "$LOCAL_BIN/termag")"
grep -qF "'$HOME2/.config/termag/cli-go.enabled'" "$LOCAL_BIN/termag" || fail 'the opt-in marker follows $HOME' "$HOME2/.config/termag/cli-go.enabled" "$(grep enabled "$LOCAL_BIN/termag")"
# Back to the plain launcher for what follows (it carries the block now, as every path writes it).
rm -f "$GO_MARKER_FILE"
printf '%s\n' "$plain" > "$LOCAL_BIN/termag"
install_cli --check >/dev/null 2>&1 || fail 'the plain launcher is byte-identical to one written without --cli-go' 0 "$?"

# ── a laptop: the Go block follows the orchestrator's answer (cli/dist/cliGoLaptop.js) ──
# The helper is replaced by one that prints what $WORK/laptop-answer says (its own tests are
# cli/src/cliGoLaptop.test.ts). A laptop has no agent config, and passes no --cli-go.
mkdir -p "$CHECKOUT/deploy"
printf '#!/bin/sh\necho "$*" >> "%s"\n' "$WORK/go-install-calls" > "$CHECKOUT/deploy/termag-cli-go-install"
REAL_HELPER="$WORK/cliGoLaptop.js.real"
cp "$CHECKOUT/cli/dist/cliGoLaptop.js" "$REAL_HELPER"
printf 'import { readFileSync } from "node:fs";\nprocess.stdout.write(readFileSync(%s, "utf8"));\n' "\"$WORK/laptop-answer\"" > "$CHECKOUT/cli/dist/cliGoLaptop.js"
laptop() { printf '%s\n' "$1" > "$WORK/laptop-answer"; install_cli --quiet 2>&1; }
out="$(laptop off)"; rc=$?
[ "$rc" = 0 ] || fail 'a laptop that is off installs' 0 "$rc: $out"
node_only="$(cat "$LOCAL_BIN/termag")"
printf '%s\n' "$node_only" | grep -q '^# termag-cli-go:' && fail 'off: the Go block goes' '(none)' "$node_only"
# --check never runs the helper, so it cannot know the off: the launcher an off re-run writes
# again is not drift (an install cannot clear it while the opt-out holds).
install_cli --check >/dev/null 2>&1 || fail 'an opted-out laptop: --check finds no drift' 0 "$?"
# ...but the exemption clears only the launcher's drift: a stale build still exits 1.
printf '# a source change the installed build predates\n' >> "$CHECKOUT/cli/src/update.ts"
install_cli --check >/dev/null 2>&1; rc=$?
[ "$rc" -eq 1 ] || fail 'an opted-out laptop with a stale build: --check exits 1' 1 "$rc"
g -C "$CHECKOUT" checkout -q -- cli/src/update.ts
out="$(laptop on)"
grep -q '^# termag-cli-go:' "$LOCAL_BIN/termag" || fail 'on: the launcher gets the Go block' '# termag-cli-go: ...' "$(cat "$LOCAL_BIN/termag")"
[ "$(sed -n 2p "$LOCAL_BIN/termag" | cut -c1-21)" = '# termag-cli-launcher' ] || fail 'the marker line stays second (webapp, dev)' '# termag-cli-launcher' "$(sed -n 2p "$LOCAL_BIN/termag")"
grep -q "^TERMAG_CLI_CHECKOUT='" "$LOCAL_BIN/termag" || fail 'TERMAG_CLI_CHECKOUT stays (webapp, dev sed it)' "TERMAG_CLI_CHECKOUT='...'" "$(cat "$LOCAL_BIN/termag")"
with_block="$(cat "$LOCAL_BIN/termag")"
out="$(laptop unknown)"
[ "$(cat "$LOCAL_BIN/termag")" = "$with_block" ] || fail 'unknown keeps the block' "$with_block" "$(cat "$LOCAL_BIN/termag")"
[ -e "$WORK/go-install-calls" ] && fail 'a laptop never runs the box'\''s Go install after the launcher' '(no call)' "$(cat "$WORK/go-install-calls")"
out="$(laptop off)"
[ "$(cat "$LOCAL_BIN/termag")" = "$node_only" ] || fail 'off again: the block goes, and the launcher is the Node one' "$node_only" "$(cat "$LOCAL_BIN/termag")"
out="$(laptop unknown)"
[ "$(cat "$LOCAL_BIN/termag")" = "$with_block" ] || fail 'unknown brings the default block back' "$with_block" "$(cat "$LOCAL_BIN/termag")"
# A helper that crashes or prints something else changes nothing but the default block, and
# never fails the install (set -eu).
printf 'process.exit(3);\n' > "$CHECKOUT/cli/dist/cliGoLaptop.js"
out="$(install_cli --quiet 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cat "$LOCAL_BIN/termag")" = "$plain" ] || fail 'a helper that crashes: the install goes on, the default block stays' "0, plain" "$rc: $out"
printf 'process.stdout.write("on; rm -rf /\\n");\n' > "$CHECKOUT/cli/dist/cliGoLaptop.js"
out="$(install_cli --quiet 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cat "$LOCAL_BIN/termag")" = "$plain" ] || fail 'an answer that is not one word is ignored' "0, plain" "$rc: $out"
# An opted-in laptop (the block, the marker) whose helper crashes or answers garbage: the block
# stays, and the Go install runs only --offline, never the box's gh fetch.
mkdir -p "$HOME_DIR/.config/termag"; : > "$HOME_DIR/.config/termag/cli-go.enabled"
printf 'process.stdout.write("on\\n");\n' > "$CHECKOUT/cli/dist/cliGoLaptop.js"; install_cli --quiet >/dev/null 2>&1
with_block="$(cat "$LOCAL_BIN/termag")"; rm -f "$WORK/go-install-calls"
for helper in 'process.exit(3);' 'process.stdout.write("garbage\\n");'; do
  printf '%s\n' "$helper" > "$CHECKOUT/cli/dist/cliGoLaptop.js"
  out="$(install_cli --quiet 2>&1)"; rc=$?
  [ "$rc" = 0 ] && [ "$(cat "$LOCAL_BIN/termag")" = "$with_block" ] || fail "a failed helper ($helper) on an opted-in laptop keeps the block" "0, the block" "$rc: $out"
  [ "$(cat "$WORK/go-install-calls" 2>/dev/null)" = '--offline --ancestor-ok --quiet' ] || fail "a failed helper ($helper): the Go install is --offline only, keeping a main build" '--offline --ancestor-ok --quiet' "$(cat "$WORK/go-install-calls" 2>&1)"
  rm -f "$WORK/go-install-calls"
done
rm -f "$HOME_DIR/.config/termag/cli-go.enabled"; printf '%s\n' "$plain" > "$LOCAL_BIN/termag"
# --cli-go (termag-reconcile) and --check never ask.
printf 'import { writeFileSync } from "node:fs";\nwriteFileSync(%s, "asked");\nprocess.stdout.write("off\\n");\n' "\"$WORK/helper-ran\"" > "$CHECKOUT/cli/dist/cliGoLaptop.js"
install_cli --check >/dev/null 2>&1
install_cli --cli-go --quiet >/dev/null 2>&1
[ -e "$WORK/helper-ran" ] && fail '--check and --cli-go never run the laptop helper' '(not run)' asked
# The real helper, signed out (this HOME has no credentials.json): unknown, quickly, offline.
cp "$REAL_HELPER" "$CHECKOUT/cli/dist/cliGoLaptop.js"
printf '%s\n' "$plain" > "$LOCAL_BIN/termag"
out="$(install_cli --quiet 2>&1)"; rc=$?
[ "$rc" = 0 ] && [ "$(cat "$LOCAL_BIN/termag")" = "$plain" ] || fail 'the real helper, signed out: the launcher, with its default block, unchanged' "0, plain" "$rc: $out"
rm -rf "$CHECKOUT/deploy" "$WORK/go-install-calls" "$WORK/helper-ran"

# ── argument handling ───────────────────────────────────────────────────────
install_cli --nope >/dev/null 2>&1
rc=$?
[ "$rc" = 2 ] || fail 'an unknown argument exits 2' 2 "$rc"

if [ "$failures" -eq 0 ]; then
  echo 'PASS: install, pinned Node, closed stdout, one bundle, git version, no-op re-run, rebuild on change, failed build, read-only checkout, PATH hint, --bin-dir, foreign termag, Node floor, Bun (fallback, pin fallback, floor, lock reinstall, failed install), termag update (main, other branch, detached), --cli-go (the default block, opt-in, verified, fallbacks, kept, refreshed on update, follows $HOME, a box offered the fallback), laptop (off drops the block, on, unknown, a broken helper, a failed helper is --offline, never with --cli-go or --check)'
  exit 0
fi
echo "$failures failure(s)"
exit 1
