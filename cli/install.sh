#!/bin/sh
# Install the termag CLI from this checkout: build cli/ and put a `termag`
# launcher on PATH. There is no registry, tap or release; a termag clone is the
# distribution, and `git pull` followed by a re-run (or `termag update`) is the
# update.
#
# Idempotent and content-compared: with the build current and the launcher
# already right it changes nothing, so termag-reconcile can run it on every
# boot. Dependencies reinstall (`npm ci`, or `bun install --frozen-lockfile`
# under Bun) only when package-lock.json changed and the build (tsc's type
# check, then build.mjs's esbuild bundle) only when the sources did; the
# build goes to a scratch directory and replaces dist/ only once it succeeds,
# so a failed rebuild leaves the previous one working.
#
# The launcher is a small sh script rather than a symlink so it can pin the
# Node it was installed with (a version manager may not be on PATH where
# `termag` runs: a systemd unit, an SSH ProxyCommand, a non-login shell) and
# fall back to `node` (or `bun`, for a Bun pin) on PATH if that one is later
# removed.
#
# Usage: cli/install.sh [--bin-dir DIR] [--node PATH] [--cli-go] [--force] [--quiet] [--check]
#   --bin-dir DIR  where the launcher goes. Default: ~/.local/bin if it is on
#                  PATH, else /usr/local/bin if that is on PATH and writable,
#                  else ~/.local/bin with a hint for adding it to PATH.
#   --node PATH    the Node or Bun to build with and pin (default: `node` on
#                  PATH, else `bun` on PATH).
#   --cli-go       a box's launcher: run the prebuilt Go build of the CLI
#                  (cli-go/) instead of Node while the box has opted in
#                  ($HOME/.config/termag/cli-go.enabled) and
#                  deploy/termag-cli-go-install has verified the binary at
#                  $HOME/.local/share/termag/cli-go/termag; Node otherwise.
#                  While it runs, the Node build is not maintained: the
#                  fallback dist stays as it is, and an opt-out or a failed
#                  Go install rebuilds it on the next run.
#                  termag-reconcile passes it, and a launcher that has the
#                  block keeps it on a re-run without (`termag update`).
#                  Without it the launcher is the same: every install path
#                  writes the block now, and the opt-in marker still decides
#                  whether the block runs the Go build.
#                  A laptop needs no option: its person's opt-in
#                  (laptop-cli-go-enabled) decides, asked of the orchestrator
#                  at each install (cli/dist/cliGoLaptop.js); opted out, the
#                  launcher is the Node one, byte for byte.
#                  `touch ~/.config/termag/cli-go.skip` keeps a laptop on Node.
#   --force        replace a `termag` in DIR that this script did not write.
#   --quiet        print only problems (termag-reconcile runs it like this).
#   --check        report what would change and exit 1 if anything would;
#                  change nothing.
#
# Env: TERMAG_BIN_DIR and TERMAG_NODE are the defaults for --bin-dir and --node.
set -eu

MIN_NODE_MAJOR=20
MARKER='# termag-cli-launcher'

CLI_DIR=$(cd "$(dirname "$0")" && pwd -P)
CHECKOUT=$(dirname "$CLI_DIR")

bin_dir=${TERMAG_BIN_DIR:-}
node=${TERMAG_NODE:-}
force=0
cli_go=0
quiet=0
check=0
while [ $# -gt 0 ]; do
  case "$1" in
    --bin-dir) [ $# -ge 2 ] || { echo "install.sh: --bin-dir needs a directory" >&2; exit 2; }; bin_dir=$2; shift ;;
    --bin-dir=*) bin_dir=${1#*=} ;;
    --node) [ $# -ge 2 ] || { echo "install.sh: --node needs a path" >&2; exit 2; }; node=$2; shift ;;
    --node=*) node=${1#*=} ;;
    --cli-go) cli_go=1 ;;
    --force) force=1 ;;
    --quiet) quiet=1 ;;
    --check) check=1 ;;
    -h|--help) sed -n '2,45p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "install.sh: unknown argument: $1 (try --help)" >&2; exit 2 ;;
  esac
  shift
done

say() { [ "$quiet" = 1 ] || printf '%s\n' "$*"; }
die() { printf 'termag install: %s\n' "$*" >&2; exit 1; }

on_path() {
  case ":${PATH:-}:" in *":$1:"*) return 0 ;; esac
  return 1
}

# ── Runtime (Node, or Bun as the fallback) ──────────────────────────────────
if [ -z "$node" ]; then
  node=$(command -v node 2>/dev/null || true)
  [ -n "$node" ] || node=$(command -v bun 2>/dev/null || true)
  [ -n "$node" ] || die "Node.js $MIN_NODE_MAJOR or newer (or Bun) is required; \`node\`/\`bun\` not on PATH (install one, or pass --node)"
fi
case "$node" in
  /*) ;;
  *) node=$(command -v "$node" 2>/dev/null || true); [ -n "$node" ] || die "--node: not found" ;;
esac
[ -x "$node" ] || die "$node is not executable"
# Bun runs the same probes, tsc and esbuild as Node (it reports a Node-compat
# version); only the dependency step differs. bunx takes no Node-style flags.
runtime_name=Node
case "$(basename "$node")" in
  bun) runtime_name=Bun ;;
  bunx) die "pin bun itself, not bunx (bunx does not take Node-style flags); try --node $(dirname "$node")/bun" ;;
esac
node_version=$("$node" -p 'process.versions.node' 2>/dev/null) || die "$node did not run"
node_major=${node_version%%.*}
[ "$node_major" -ge "$MIN_NODE_MAJOR" ] 2>/dev/null \
  || die "Node.js $MIN_NODE_MAJOR or newer is required; $node is v$node_version"
node_bin_dir=$(dirname "$node")

# ── Who runs the commands ───────────────────────────────────────────────────
if [ -z "$bin_dir" ]; then
  if on_path "$HOME/.local/bin"; then
    bin_dir=$HOME/.local/bin
  elif on_path /usr/local/bin && [ -w /usr/local/bin ]; then
    bin_dir=/usr/local/bin
  else
    bin_dir=$HOME/.local/bin
  fi
fi
case "$bin_dir" in /*) ;; *) bin_dir=$(pwd -P)/$bin_dir ;; esac
dest=$bin_dir/termag

# Every install path writes the launcher's Go block now — make install-cli, a bake, termag
# update, not only --cli-go and a launcher that already has it. The block is dormant: it runs
# the Go build only while the opt-in marker (box-cli-go-enabled / laptop-cli-go-enabled, on by
# default) exists and deploy/termag-cli-go-install verified the binary, so a checkout with
# neither keeps running Node, byte for byte the launcher these paths wrote before. An explicit
# opt-out (the laptop helper's off) takes the block away again, below. Its paths come from $HOME
# each time, never from the old text: a box's home is renamed at a claim.
GO_MARKER='# termag-cli-go:'
go_block=1
# go_only: the Go build runs the commands and Node is only the fallback, so the Node build is not
# maintained: the launcher's own test (a block or --cli-go, opted in, a verified binary) holds, the
# fallback's build exists to stay as it is, and the checkout is one the installer can keep a
# verified binary for — clean and with its cli work on main's history, the mirror of the
# installer's own rule (a dirty or shallow checkout means no Go and Node runs the local edits; a
# checkout whose key is not on main's history — a branch, ahead of main, unpushed — is refused
# every build, so the launcher falls back to Node and Node's build must have been maintained: no
# skip). A stale fallback dist, and with it the laptop helper the ask runs, is an accepted state
# while Go runs: a line the binary can't parse goes to the checkout's older Node, as it would with
# no Go build at all (cli-go/README.md, "latest when behind main"), and a fix merged to
# cliGoLaptop.ts reaches an opted-in laptop when the fallback builds again. An opt-out or a failed
# Go install lifts the skip: verified goes, the next run builds Node again. The laptop's ask runs
# after the build: the helper is one of its outputs, so a first install asks with the one it just
# built, and when go_only skips the build, the build (so the helper) exists.
cli_git() { ( unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY; git -C "$CHECKOUT" "$@" ) 2>/dev/null; }
# The remote is the one the Go installer takes main from: example-org/termag, first match wins,
# overridden by TERMAG_CLI_GO_REPO there, so here too.
repo=${TERMAG_CLI_GO_REPO:-example-org/termag}
go_only=0
if { [ "$cli_go" = 1 ] || [ "$go_block" = 1 ]; } && [ -f "$HOME/.config/termag/cli-go.enabled" ] && [ -f "$CLI_DIR/dist/main.js" ]; then
  go_dir_test=$HOME/.local/share/termag/cli-go
  if [ -x "$go_dir_test/termag" ] && [ -f "$go_dir_test/verified" ] && ! [ "$go_dir_test/termag" -nt "$go_dir_test/verified" ]; then
    main_ref=
    for r in $(cli_git remote); do
      u=$(cli_git remote get-url "$r") || continue
      u=${u%/}; u=${u%.git}
      case "$u" in */"$repo"|*:"$repo") main_ref="refs/remotes/$r/main"; break ;; esac
    done
    # The commands here all fail soft: a source copy outside git, or one with no termag remote,
    # gets go_only=0 and the Node build it always had.
    key=$(cli_git log -1 --format=%H -- cli cli-go) || key=
    if [ -n "$main_ref" ] && [ -n "$key" ] \
      && [ -z "$(cli_git status --porcelain -- cli cli-go)" ] \
      && [ "$(cli_git rev-parse --is-shallow-repository)" = "false" ] \
      && cli_git merge-base --is-ancestor "$key" "$main_ref"; then
      go_only=1
    fi
  fi
fi

# ── Build ───────────────────────────────────────────────────────────────────
# What the build depends on, hashed by the Node we already have rather than by
# sha256sum or shasum, whichever this OS ships.
stamp_of() {
  "$node" -e '
    const fs = require("fs"), path = require("path"), crypto = require("crypto");
    const dir = process.argv[1], h = crypto.createHash("sha256");
    const files = ["package.json", "package-lock.json", "tsconfig.json", "tsconfig.build.json", "build.mjs", "buildVersion.mjs"];
    const walk = (rel) => {
      for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
        const r = path.join(rel, e.name);
        if (e.isDirectory()) { if (r !== path.join("src", "test")) walk(r); }
        else if (!e.name.endsWith(".test.ts")) files.push(r);
      }
    };
    walk("src");
    for (const f of files) {
      h.update(f + "\0");
      try { h.update(fs.readFileSync(path.join(dir, f))); } catch { h.update("missing"); }
      h.update("\0");
    }
    process.stdout.write(h.digest("hex"));
  ' "$1"
}
lock_of() {
  "$node" -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$1/package-lock.json"
}

# The version is the build's too (buildVersion.mjs, from git): a commit that
# touches cli/ without changing what the stamp hashes (a test) still changes it.
want_version=$("$node" "$CLI_DIR/buildVersion.mjs" "$CLI_DIR") || die "buildVersion.mjs failed"
want_stamp="$(stamp_of "$CLI_DIR") $want_version"
have_stamp=$(cat "$CLI_DIR/dist/.install-stamp" 2>/dev/null || true)
want_lock=$(lock_of "$CLI_DIR")
have_lock=$(cat "$CLI_DIR/node_modules/.install-lock" 2>/dev/null || true)
build_current=0
[ "$want_stamp" = "$have_stamp" ] && [ -f "$CLI_DIR/dist/main.js" ] && build_current=1

drift=0
if [ "$check" = 1 ]; then
  if [ "$build_current" = 0 ] && [ "$go_only" = 0 ]; then
    printf 'STALE: %s/dist (sources changed since the last install)\n' "$CLI_DIR"
    drift=1
  fi
elif [ "$go_only" = 1 ]; then
  [ "$build_current" = 1 ] || say "termag install: the Go build runs the commands; the Node fallback build stays as it is"
elif [ "$build_current" = 0 ]; then
  if [ ! -w "$CLI_DIR" ]; then
    [ -f "$CLI_DIR/dist/main.js" ] || die "$CLI_DIR is not writable and has no build"
    printf 'termag install: %s is not writable; keeping its existing build\n' "$CLI_DIR" >&2
    drift=1
  else
    log=$(mktemp)
    trap 'rm -f "$log"; rm -rf "$CLI_DIR/.dist-build"' EXIT
    if [ "$want_lock" != "$have_lock" ] || [ ! -f "$CLI_DIR/node_modules/typescript/bin/tsc" ] \
      || [ ! -f "$CLI_DIR/node_modules/esbuild/package.json" ]; then
      if [ "$runtime_name" = Bun ]; then
        # Remove bun.lock and bun.lockb on both sides: bun prefers either over
        # package-lock.json (the lockfile of record), a stale one fails
        # --frozen-lockfile, and leaving none keeps the checkout clean.
        say "termag install: installing build dependencies (bun install)"
        if ! (cd "$CLI_DIR" && rm -f bun.lock bun.lockb && "$node" install --frozen-lockfile && rm -f bun.lock bun.lockb) >"$log" 2>&1; then
          cat "$log" >&2
          die "bun install failed in $CLI_DIR"
        fi
      else
        say "termag install: installing build dependencies (npm ci)"
        npm="$node_bin_dir/npm"
        [ -x "$npm" ] || npm=$(command -v npm 2>/dev/null) || die "npm not found next to $node or on PATH"
        if ! (cd "$CLI_DIR" && PATH="$node_bin_dir:$PATH" "$npm" ci --no-audit --no-fund --loglevel=error) >"$log" 2>&1; then
          cat "$log" >&2
          die "npm ci failed in $CLI_DIR"
        fi
      fi
      printf '%s\n' "$want_lock" > "$CLI_DIR/node_modules/.install-lock"
    fi
    say "termag install: building $CLI_DIR"
    rm -rf "$CLI_DIR/.dist-build"
    if ! (cd "$CLI_DIR" && "$node" node_modules/typescript/bin/tsc -p tsconfig.build.json --noEmit \
      && "$node" build.mjs .dist-build) >"$log" 2>&1; then
      cat "$log" >&2
      die "the build failed; the previous build (if any) is unchanged"
    fi
    printf '%s\n' "$want_stamp" > "$CLI_DIR/.dist-build/.install-stamp"
    rm -rf "$CLI_DIR/dist"
    mv "$CLI_DIR/.dist-build" "$CLI_DIR/dist"
  fi
fi

# ── The Go build on a laptop ────────────────────────────────────────────────
# Asked before the launcher is written, since the answer decides its Go block (cliGoLaptop.ts):
# box (do what a box does, below), on (the block, the binary installed if it can be), off (no
# block), unknown (signed out, offline: the launcher as it is). A helper that crashes or answers
# something else is failed: the launcher as it is, and the Go install below only --offline, which
# never fetches (the box's gh path would, on a laptop). Not asked at all (no helper, --cli-go from
# termag-reconcile, termag-reconcile's own Go step, --check): a box's path. It runs after the
# build: the helper is one of its outputs, so a first install asks with the one it just built.
laptop=
go_installer="$CHECKOUT/deploy/termag-cli-go-install"
laptop_helper="$CLI_DIR/dist/cliGoLaptop.js"
if [ "$check" = 0 ] && [ "$cli_go" = 0 ] && [ "${TERMAG_CLI_GO_SKIP_INSTALL:-}" != 1 ] && [ -f "$laptop_helper" ] && [ -f "$go_installer" ]; then
  laptop=$("$node" "$laptop_helper" "$CHECKOUT" </dev/null) || laptop=failed
  case "$laptop" in box) laptop= ;; on|off|unknown) ;; *) laptop=failed ;; esac
fi

# A laptop has the block exactly while its person is opted in (or while the orchestrator can't say);
# an opt-out takes one that was there away.
case "$laptop" in on) cli_go=1 ;; off) go_block=0 ;; esac

# ── Launcher ────────────────────────────────────────────────────────────────
# Single-quoted for sh, with any embedded ' closed, escaped and reopened.
sq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# The launcher's text, with ($1 = 1) or without ($1 = 0) the Go block. --check builds it both
# ways: it never runs the laptop helper, so it cannot know an opted-out laptop's off, and a
# launcher an off re-run writes again is not drift (the default-block want is what an install
# writes when the answer is on, unknown or a failed ask — or on a box).
launcher_want() {
want=$(cat <<EOF
#!/bin/sh
$MARKER: written by $(sq "$CLI_DIR/install.sh"). Update with \`termag update\`.
TERMAG_CLI_CHECKOUT=$(sq "$CHECKOUT")
TERMAG_CLI_BIN=$(sq "$dest")
export TERMAG_CLI_CHECKOUT TERMAG_CLI_BIN
node=$(sq "$node")
[ -x "\$node" ] || node=$(echo "$runtime_name" | tr "[:upper:]" "[:lower:]")
EOF
)
# Three tests and no process, so an opted-out box pays one [ -f ]. The binary is trusted only while
# no newer than the verified stamp termag-cli-go-install writes after it. TERMAG_CLI_GO_LAUNCHER
# tells it that a line it can't parse goes to this checkout's Node CLI, which may be newer.
if [ "$1" = 1 ]; then
  want="$want
$GO_MARKER the Go build while this machine is opted in (box-cli-go-enabled, laptop-cli-go-enabled) and deploy/termag-cli-go-install verified it; else Node, below.
go_dir=$(sq "$HOME/.local/share/termag/cli-go")
if [ -f $(sq "$HOME/.config/termag/cli-go.enabled") ] && [ -x \"\$go_dir/termag\" ] && [ -f \"\$go_dir/verified\" ] && ! [ \"\$go_dir/termag\" -nt \"\$go_dir/verified\" ]; then
  TERMAG_CLI_NODE=\$node TERMAG_CLI_GO_LAUNCHER=1
  export TERMAG_CLI_NODE TERMAG_CLI_GO_LAUNCHER
  exec \"\$go_dir/termag\" \"\$@\"
fi"
fi
want="$want
exec \"\$node\" \"\$TERMAG_CLI_CHECKOUT/cli/bin/termag.js\" \"\$@\""
}
launcher_want "$([ "$cli_go" = 1 ] || [ "$go_block" = 1 ] && echo 1 || echo 0)"

if [ -e "$dest" ] || [ -L "$dest" ]; then
  if [ -L "$dest" ] || ! grep -q "^$MARKER" "$dest" 2>/dev/null; then
    if [ "$force" = 0 ]; then
      if [ "$check" = 1 ]; then
        printf 'FOREIGN: %s was not written by this installer\n' "$dest"
        exit 1
      fi
      die "$dest exists and was not written by this installer; move it aside or re-run with --force"
    fi
  fi
fi

if [ "$(cat "$dest" 2>/dev/null || true)" != "$want" ] || [ ! -x "$dest" ] || [ -L "$dest" ]; then
  if [ "$check" = 1 ]; then
    # An installed launcher without the block may be exactly what an off re-run writes (the
    # helper said off, or the person keeps a cli-go.skip): not drift, since no install clears
    # it while the opt-out holds. Only --cli-go's caller (termag-reconcile) knows the answer
    # already and keeps the block mandatory.
    if [ "$cli_go" = 0 ] && [ -f "$dest" ] && [ ! -L "$dest" ] && ! grep -q "^$GO_MARKER" "$dest" 2>/dev/null; then
      launcher_want 0
      if [ "$(cat "$dest" 2>/dev/null || true)" = "$want" ] && [ -x "$dest" ]; then
        launcher_want "$([ "$go_block" = 1 ] && echo 1 || echo 0)"
        # The launcher is not drift, but a stale build recorded above still is: the exemption
        # clears only the launcher's.
        exit "$drift"
      fi
      launcher_want "$([ "$cli_go" = 1 ] || [ "$go_block" = 1 ] && echo 1 || echo 0)"
    fi
    if [ -e "$dest" ]; then printf 'DRIFT: %s\n' "$dest"; else printf 'MISSING: %s\n' "$dest"; fi
    drift=1
  else
    mkdir -p "$bin_dir" || die "cannot create $bin_dir"
    tmp=$(mktemp "$bin_dir/.termag.XXXXXX") || die "cannot write to $bin_dir"
    printf '%s\n' "$want" > "$tmp"
    chmod 755 "$tmp"
    mv -f "$tmp" "$dest" || { rm -f "$tmp"; die "cannot write $dest"; }
    say "termag install: wrote $dest"
  fi
fi

# The Go build follows the checkout too. After `termag update` has pulled, the binary for the new
# key is fetched; if it can't be, its stamp goes and the launcher runs Node, never a binary for
# the old checkout. Opted out, the installer exits at once, offline. Bounded as termag-reconcile's
# step is: 30 s, 10 s of it waiting for another install's lock. termag-reconcile sets
# TERMAG_CLI_GO_SKIP_INSTALL=1: its own Go step follows, with its own bound.
# A laptop's install already ran, from the orchestrator's answer, above; a failed helper's is
# --offline only, and keeps a main build as the helper does (--ancestor-ok). Not --quiet
# unless this is: `termag update` says what the Go build is, current or kept, not only a change.
go_mode=
[ "$laptop" = failed ] && go_mode='--offline --ancestor-ok'
# A box whose orchestrator offered the fallback (termag-credentials' cli-go.fallback): the same.
[ -z "$laptop" ] && [ -f "$HOME/.config/termag/cli-go.fallback" ] && go_mode=--ancestor-ok
go_quiet=
[ "$quiet" = 1 ] && go_quiet=--quiet
if { [ -z "$laptop" ] || [ "$laptop" = failed ]; } && [ "$check" = 0 ] && { [ "$cli_go" = 1 ] || [ "$go_block" = 1 ]; } && [ "${TERMAG_CLI_GO_SKIP_INSTALL:-}" != 1 ] && [ -f "$go_installer" ] && [ -f "$HOME/.config/termag/cli-go.enabled" ]; then
  if command -v timeout >/dev/null 2>&1; then
    TERMAG_CHECKOUT="$CHECKOUT" TERMAG_CLI_GO_LOCK_WAIT="${TERMAG_CLI_GO_LOCK_WAIT:-10}" timeout "${TERMAG_CLI_GO_INSTALL_TIMEOUT:-30}" bash "$go_installer" $go_mode $go_quiet \
      || printf 'termag install: the Go build did not install, so termag runs Node for now\n' >&2
  else
    TERMAG_CHECKOUT="$CHECKOUT" TERMAG_CLI_GO_LOCK_WAIT="${TERMAG_CLI_GO_LOCK_WAIT:-10}" bash "$go_installer" $go_mode $go_quiet \
      || printf 'termag install: the Go build did not install, so termag runs Node for now\n' >&2
  fi
fi

[ "$check" = 1 ] && exit "$drift"
[ "$quiet" = 1 ] && exit "$drift"

# Which CLI `termag` now runs, by the launcher's own test: the Go build says its own version (that of
# the commit it was built from, which a main build makes older or newer than the checkout's).
go_dir=$HOME/.local/share/termag/cli-go
if { [ "$cli_go" = 1 ] || [ "$go_block" = 1 ]; } && [ -f "$HOME/.config/termag/cli-go.enabled" ] && [ -x "$go_dir/termag" ] && [ -f "$go_dir/verified" ] && ! [ "$go_dir/termag" -nt "$go_dir/verified" ]; then
  say "termag install: $("$dest" --version) (the Go CLI, at $go_dir/termag) from $CHECKOUT; what it doesn't run goes to $runtime_name v$node_version at $node"
else
  say "termag install: $("$dest" --version) from $CHECKOUT ($runtime_name v$node_version at $node)"
fi

if ! on_path "$bin_dir"; then
  say "termag install: $bin_dir is not on PATH. Add it, e.g.:"
  say "  echo 'export PATH=\"$bin_dir:\$PATH\"' >> ~/.zshrc && exec zsh"
else
  found=$(command -v termag 2>/dev/null || true)
  if [ -n "$found" ] && [ "$found" != "$dest" ]; then
    say "termag install: warning: \`termag\` on PATH is $found, which comes before $dest"
  fi
fi
exit "$drift"
