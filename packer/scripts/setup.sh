#!/bin/bash
# Provisions a termag box AMI. Runs once at AMI bake time.
#
# Goal: bake a box with a full devbox toolset, so an agent on a box has the
# same capabilities a human gets on a workstation: full language toolchains
# (Go, Python, Rust, Node), the agent CLIs (Claude Code, Codex, cursor, devin,
# pi), and the dev tooling (Docker, terraform, uv, ripgrep, neovim, zsh, …).
#
# Everything user-scoped is installed under /home/termag. At launch,
# cloudinit.sh.tftpl renames `termag` → the box owner's Unix username and
# rewrites the baked-in paths, so these installs follow the rename.
#
# Environment variables (set by Packer):
#   TERMAG_BAKED_SHA     commit of the checkout shipped as /tmp/termag.bundle
#                        ("unknown" on a hand-run build)
#   AGENT_WIKI_REPO_URL
#   BAKE_MODE            full (default) | incremental: exit at once

set -euo pipefail

log() { echo "[packer] $*"; }

if [ "${BAKE_MODE:-full}" = incremental ]; then
    log "incremental bake: the toolchain is on the source image; skipping setup.sh"
    exit 0
fi

# Echo every command so the packer build log is debuggable when something
# changes upstream and an install command starts failing.
set -x

export DEBIAN_FRONTEND=noninteractive

# Packer runs this script from the builder's login dir (/home/ubuntu, mode
# 700). The `sudo -u termag -H bash` blocks below inherit that cwd, and some
# toolchain tools (goenv/pyenv) internally `cd "$PWD"` for project-version
# detection — which fails "Permission denied" because termag can't enter
# /home/ubuntu, aborting the bake. Move to a world-accessible cwd so every
# sub-shell has a PWD it can sit in; all real paths below are absolute.
cd /tmp

# Ubuntu cloud images run unattended-upgrades in the background after first
# boot. cloud-init returns "done" before that finishes, so apt locks can be
# held when our script starts. Stop the service and wait on the locks before
# running any apt commands.
sudo systemctl stop unattended-upgrades.service 2>/dev/null || true
sudo systemctl stop apt-daily.service apt-daily.timer apt-daily-upgrade.service apt-daily-upgrade.timer 2>/dev/null || true
sudo systemctl disable unattended-upgrades.service 2>/dev/null || true

# Polling `fuser` on the dpkg/apt lock files is racy: the lock can be taken
# again between the check and the next apt invocation, which is exactly how a
# bake dies with "Could not get lock /var/lib/dpkg/lock-frontend" (exit 100)
# even after waiting. Let apt itself block on the lock instead.
#
# The retry also covers a second, unrelated flake: ports.ubuntu.com is a
# round-robin of mirrors that occasionally 404s a package its own index just
# advertised (mid-sync), which likewise exits 100. Refreshing the indexes and
# retrying clears it.
# Acquire::Retries makes apt retry an individual file before giving up on the
# whole transaction, which covers a single flaky mirror backend without burning
# one of the coarse attempts below.
APT_OPTS="-o DPkg::Lock::Timeout=600 -o Acquire::Retries=3"

apt_get() {
    local attempt
    for attempt in 1 2 3; do
        # shellcheck disable=SC2086  # APT_OPTS is a deliberate word-split list
        if sudo apt-get $APT_OPTS "$@"; then
            return 0
        fi
        echo "[packer] apt-get $* failed (attempt $attempt/3); refreshing indexes and retrying..."
        sleep 10
        # shellcheck disable=SC2086
        sudo apt-get $APT_OPTS update -y || true
    done
    echo "[packer] apt-get $* failed after 3 attempts" >&2
    return 1
}

# Ubuntu's per-region EC2 mirror is a round-robin of backends that periodically
# go bad as a group. Publish AMI run 32918809708 had most of
# us-east-1.ec2.ports.ubuntu.com returning 503 for both package files and the
# InRelease index, so no amount of retrying inside apt could make progress —
# meanwhile Canonical's ports.ubuntu.com served everything fine. Probe the
# configured regional mirror and fall back to the canonical host for the
# duration of the bake when it isn't reliably up.
#
# The swap is reverted on exit, so a bake that happens during a mirror outage
# still produces an AMI with the normal in-region sources.
CODENAME="$(. /etc/os-release && echo "$VERSION_CODENAME")"
APT_SOURCES=/etc/apt/sources.list.d/ubuntu.sources
[ -f "$APT_SOURCES" ] || APT_SOURCES=/etc/apt/sources.list
REGIONAL_MIRROR="$(grep -ohE '[a-z0-9-]+\.ec2\.(ports|archive)\.ubuntu\.com' "$APT_SOURCES" 2>/dev/null | head -1 || true)"
APT_SOURCES_BAK="$APT_SOURCES.packer-orig"
MIRROR_SWAPPED=""
CANONICAL_MIRROR=""

# Restore by putting the original file back, NOT by reversing the sed: the
# security suite already points at the canonical host, so a global
# canonical->regional replace would also rewrite that line and leave the AMI
# pulling security updates from the regional mirror.
restore_mirror() {
    if [ -n "$MIRROR_SWAPPED" ]; then
        echo "[packer] restoring original $APT_SOURCES"
        sudo cp -a "$APT_SOURCES_BAK" "$APT_SOURCES"
        sudo rm -f "$APT_SOURCES_BAK"
    fi
}

if [ -n "$REGIONAL_MIRROR" ]; then
    case "$REGIONAL_MIRROR" in
        *.ec2.ports.ubuntu.com) CANONICAL_MIRROR=ports.ubuntu.com;   MIRROR_PATH=ubuntu-ports ;;
        *)                      CANONICAL_MIRROR=archive.ubuntu.com; MIRROR_PATH=ubuntu ;;
    esac

    # Require 3/3: a single 200 from a round-robin proves nothing when most of
    # the backends behind it are failing.
    mirror_healthy=1
    for _ in 1 2 3; do
        if ! curl -fsS --max-time 15 -o /dev/null \
            "http://$REGIONAL_MIRROR/$MIRROR_PATH/dists/$CODENAME/InRelease"; then
            mirror_healthy=0
            break
        fi
    done

    if [ "$mirror_healthy" -eq 1 ]; then
        echo "[packer] apt mirror $REGIONAL_MIRROR is healthy"
    else
        echo "[packer] apt mirror $REGIONAL_MIRROR is unhealthy; using $CANONICAL_MIRROR for this bake"
        sudo cp -a "$APT_SOURCES" "$APT_SOURCES_BAK"
        trap restore_mirror EXIT
        MIRROR_SWAPPED=1
        sudo sed -i "s|$REGIONAL_MIRROR|$CANONICAL_MIRROR|g" "$APT_SOURCES"
    fi
fi

# ─────────────────────────────────────────────────────────────────────────────
# System packages (mirrors the devbox base set + termag extras + pyenv build deps)
# ─────────────────────────────────────────────────────────────────────────────
apt_get update -y

# Packer reaches this instance over an SSM session, and the SSM agent runs as
# a snap under systemd. A blanket upgrade that pulls a systemd/udev/snapd point
# release restarts/re-execs the daemons holding that session, killing the bake
# mid-provision ("document process failed unexpectedly: ipc messaging received
# timeout signal" — run 33002592841). Hold those packages across the upgrade;
# unattended-upgrades patches them at runtime on real instances.
SESSION_CRITICAL_PKGS="systemd systemd-sysv systemd-resolved systemd-dev libsystemd0 libsystemd-shared libnss-systemd libpam-systemd udev libudev1 snapd"

# apt-mark shells out to `dpkg --set-selections`, which unlike apt_get has no
# DPkg::Lock::Timeout — a first-boot apt-daily/unattended-upgrades run holding
# the dpkg lock makes it exit 100 immediately (run 33015573584). Retry instead.
apt_mark() {
    local attempt
    for attempt in $(seq 1 20); do
        # shellcheck disable=SC2086  # deliberate word-split list
        if sudo apt-mark "$@" $SESSION_CRITICAL_PKGS; then
            return 0
        fi
        echo "[packer] apt-mark $* failed (attempt $attempt/20); waiting for dpkg lock..."
        sleep 15
    done
    echo "[packer] apt-mark $* failed after 20 attempts" >&2
    return 1
}

apt_mark hold
apt_get upgrade -y
apt_mark unhold

apt_get install -y \
    git \
    mosh \
    tmux \
    build-essential \
    curl \
    wget \
    unzip \
    jq \
    htop \
    ca-certificates \
    gnupg \
    lsb-release \
    software-properties-common \
    python3 \
    python3-pip \
    python3-venv \
    espeak-ng \
    zsh \
    zoxide \
    ripgrep \
    keychain \
    postgresql-client \
    rsync \
    tpm2-tools \
    libatomic1 \
    ncurses-term \
    kitty-terminfo
# ncurses-term and kitty-terminfo: terminfo for terminals ncurses-base lacks
# (WezTerm's wezterm, kitty's xterm-kitty), so tmux attaches from them over a
# plain ssh. Ghostty's entry is in no 24.04 package; install_terminfo
# (box-lib.sh) compiles a pinned copy.
# libatomic1: the desktop app's t3 server (scripts/install-t3-server.sh) is a
# Node single-executable, and Node's Linux builds link it. build-essential
# pulls it in today (gcc -> libgcc-13-dev); named here so that is not load-bearing.
# pyenv build dependencies (so `pyenv install` can compile CPython)
apt_get install -y \
    make libssl-dev zlib1g-dev libbz2-dev libreadline-dev libsqlite3-dev \
    llvm libncursesw5-dev xz-utils tk-dev libxml2-dev libxmlsec1-dev \
    libffi-dev liblzma-dev

# ─────────────────────────────────────────────────────────────────────────────
# Neovim (latest stable — the apt build is too old for the plugin set)
# ─────────────────────────────────────────────────────────────────────────────
curl -fsSL "https://github.com/neovim/neovim/releases/latest/download/nvim-linux-arm64.tar.gz" -o /tmp/nvim.tar.gz
sudo tar -xzf /tmp/nvim.tar.gz -C /opt
sudo ln -sf /opt/nvim-linux-arm64/bin/nvim /usr/local/bin/nvim
rm -f /tmp/nvim.tar.gz

# ─────────────────────────────────────────────────────────────────────────────
# GitHub CLI (gh) — upstream apt repo, not the stale Ubuntu one
# ─────────────────────────────────────────────────────────────────────────────
curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    | sudo dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg
sudo chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg
echo "deb [arch=arm64 signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    | sudo tee /etc/apt/sources.list.d/github-cli.list

# ─────────────────────────────────────────────────────────────────────────────
# HashiCorp apt repo (terraform) — arm64
# ─────────────────────────────────────────────────────────────────────────────
curl -fsSL https://apt.releases.hashicorp.com/gpg \
    | sudo gpg --dearmor -o /usr/share/keyrings/hashicorp-archive-keyring.gpg
echo "deb [arch=arm64 signed-by=/usr/share/keyrings/hashicorp-archive-keyring.gpg] https://apt.releases.hashicorp.com $(lsb_release -cs) main" \
    | sudo tee /etc/apt/sources.list.d/hashicorp.list

apt_get update -y
apt_get install -y gh terraform

# ─────────────────────────────────────────────────────────────────────────────
# AWS CLI v2 (Canonical's AMI doesn't ship this)
# ─────────────────────────────────────────────────────────────────────────────
curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip" -o /tmp/awscliv2.zip
unzip -q /tmp/awscliv2.zip -d /tmp
sudo /tmp/aws/install
rm -rf /tmp/awscliv2.zip /tmp/aws

# ─────────────────────────────────────────────────────────────────────────────
# Doppler CLI (devbox parity)
# ─────────────────────────────────────────────────────────────────────────────
curl -fsSL https://cli.doppler.com/install.sh | sudo sh || true

# ─────────────────────────────────────────────────────────────────────────────
# Docker (devbox parity — docker-ce + buildx + compose)
# ─────────────────────────────────────────────────────────────────────────────
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /tmp/docker.asc
sudo install -m 0644 /tmp/docker.asc /etc/apt/keyrings/docker.asc
rm -f /tmp/docker.asc
echo "deb [arch=arm64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(lsb_release -cs) stable" \
    | sudo tee /etc/apt/sources.list.d/docker.list
apt_get update -y
apt_get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

# ─────────────────────────────────────────────────────────────────────────────
# termag unix user (placeholder — renamed to the box owner at launch). zsh is
# the default shell to match the devbox; docker + sudo group membership follow
# the rename.
# ─────────────────────────────────────────────────────────────────────────────
if ! id termag >/dev/null 2>&1; then
    sudo useradd -m -s /bin/zsh -c "termag agent runtime" termag
fi
# Assert the shell, in case an earlier step created the user before zsh was
# installed (useradd then warns and keeps going).
sudo usermod -s /bin/zsh termag
sudo usermod -aG docker termag
# Passwordless sudo for the box owner. The box is single-tenant (one user per
# box), the account is created without a password, and users need to install
# their own tooling (apt/etc.) — so NOPASSWD is required for `sudo` to work at
# all. The policy is keyed on the `sudo` *group*, not a username, so it survives
# the `termag` → box-owner rename cloud-init does at launch; membership is baked
# here and re-asserted in cloudinit.sh.tftpl after the rename.
sudo usermod -aG sudo termag
printf '%%sudo ALL=(ALL:ALL) NOPASSWD:ALL\n' | sudo tee /etc/sudoers.d/90-termag-box >/dev/null
sudo chmod 0440 /etc/sudoers.d/90-termag-box
sudo visudo -cf /etc/sudoers.d/90-termag-box
# Key-only SSH: keys are what gate Session Manager SSH.
printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\n' | sudo tee /etc/ssh/sshd_config.d/10-termag-keys-only.conf >/dev/null
sudo chmod 0644 /etc/ssh/sshd_config.d/10-termag-keys-only.conf
# sshd -t needs /run/sshd, which socket-activated sshd creates lazily.
sudo install -d -m 0755 /run/sshd
sudo sshd -t

# Allow termag's systemd --user to keep running without an interactive session.
sudo loginctl enable-linger termag

# ─────────────────────────────────────────────────────────────────────────────
# nvm + Node + corepack (yarn/pnpm) + the npm-based agent CLIs.
# nvm-only: there is no system Node. The agent's shared launcher resolves the
# default or a working installed Node. corepack provides yarn + pnpm.
# Node is PINNED so each image's version is known (a floating --lts silently
# decided whether a bake had a security fix, CVE-2026-111497). Bump it for
# Node security releases; only a full bake installs it (refresh-box.sh keeps
# the source image's Node).
# ─────────────────────────────────────────────────────────────────────────────
sudo -u termag -H bash <<'NVM_INSTALL'
set -euo pipefail
NODE_VERSION=24.22.3
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"
nvm install "$NODE_VERSION"
nvm alias default "$NODE_VERSION"
[ "$(node -v)" = "v$NODE_VERSION" ] || { echo "[packer] node is $(node -v), not the pinned v$NODE_VERSION -- failing build"; exit 1; }
corepack enable
corepack prepare yarn@stable --activate
corepack prepare pnpm@latest --activate
# Agent CLIs that live on the Node toolchain:
# Codex's npm package is a launcher; its native binary is a per-platform optional
# dependency (@openai/codex-linux-arm64, an alias of @openai/codex@<v>-linux-arm64)
# that OpenAI publishes minutes after `latest` moves (0.177.0: latest at 00:37 UTC
# on 2026-12-11, its linux-arm64 binary at 00:48). npm silently skips an optional
# dependency it cannot resolve, so a bake in that gap got a codex with no binary.
# Install the newest release whose binary for this platform is out: the lower of
# `latest` and the platform's dist-tag (<v>-linux-arm64, moved when it publishes).
codex_plat=$(node -p 'process.platform + "-" + process.arch')
codex_latest=$(npm view @openai/codex@latest version)
codex_plat_v=$(npm view @openai/codex "dist-tags.$codex_plat" 2>/dev/null || true)
codex_plat_v=${codex_plat_v%-"$codex_plat"}
[[ "$codex_plat_v" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || codex_plat_v=$codex_latest
codex_v=$(printf '%s\n' "$codex_latest" "$codex_plat_v" | sort -V | head -n1)
npm install -g @anthropic-ai/claude-code "@openai/codex@$codex_v"
# A Codex chat's GPT models on Bedrock need Codex 0.170.0 or later: its Bedrock
# catalog is the first with GPT-6.2. latest is at least that; a bake that got an older one fails here.
codex_have=$(codex --version 2>/dev/null | awk '{print $NF}' || true)
[ "$(printf '%s\n' 0.170.0 "$codex_have" | sort -V | head -n1)" = 0.170.0 ] \
  || { echo "[packer] codex is ${codex_have:-missing}, below 0.170.0 -- failing build"; exit 1; }
# pi is installed below, once the termag checkout is cloned: its pinned
# package comes through deploy/termag-pi-update, which holds the pins.
NVM_INSTALL

# ─────────────────────────────────────────────────────────────────────────────
# Playwright (pinned) + its Chromium, headless shell and ffmpeg, so an agent can
# record a page with `recordVideo` (.webm through Playwright's own ffmpeg) or a
# trace with no per-run download. The snap Chromium above has no ffmpeg and
# Playwright does not drive it.
#
# The library lives outside nvm, in /opt/playwright, so it survives a Node
# upgrade, and NODE_PATH points there so `require('playwright')` resolves from
# any directory (NODE_PATH is a fallback: a project's own node_modules wins;
# ESM `import` ignores it, see packer/README.md). The browsers go to the shared
# /opt/ms-playwright named by PLAYWRIGHT_BROWSERS_PATH. That dir is owned by
# termag (the uid follows the rename to the box owner), so a project pinning
# another Playwright can still `npx playwright install` its own revision there.
#
# Bump PLAYWRIGHT_VERSION alone: install picks the browser revisions that
# version expects. Re-runnable: npm and `playwright install` skip what exists.
# ─────────────────────────────────────────────────────────────────────────────
PLAYWRIGHT_VERSION=1.64.1
PLAYWRIGHT_PREFIX=/opt/playwright
PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
sudo install -d -m 0755 "$PLAYWRIGHT_PREFIX"
sudo install -d -m 0755 -o termag -g termag "$PLAYWRIGHT_BROWSERS_PATH"
sudo -u termag -H env PLAYWRIGHT_VERSION="$PLAYWRIGHT_VERSION" PLAYWRIGHT_PREFIX="$PLAYWRIGHT_PREFIX" \
        PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH" bash <<'PLAYWRIGHT_INSTALL'
set -euo pipefail
export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"
# The library and the system libraries Chromium needs as root, with termag's
# Node (there is no system Node); then the browsers as termag.
sudo env "PATH=$PATH" npm install --prefix "$PLAYWRIGHT_PREFIX" --no-fund --no-audit "playwright@${PLAYWRIGHT_VERSION}"
cli="$PLAYWRIGHT_PREFIX/node_modules/playwright/cli.js"
sudo env "PATH=$PATH" PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH" node "$cli" install-deps chromium
node "$cli" install chromium ffmpeg
[ "$(node "$cli" --version)" = "Version ${PLAYWRIGHT_VERSION}" ] \
    || { echo "[packer] playwright is not the pinned ${PLAYWRIGHT_VERSION} -- failing build"; exit 1; }
ls -d "$PLAYWRIGHT_BROWSERS_PATH"/chromium-* "$PLAYWRIGHT_BROWSERS_PATH"/ffmpeg-* >/dev/null \
    || { echo "[packer] playwright chromium/ffmpeg missing from $PLAYWRIGHT_BROWSERS_PATH -- failing build"; exit 1; }
PLAYWRIGHT_INSTALL
sudo chmod -R a+rX "$PLAYWRIGHT_PREFIX" "$PLAYWRIGHT_BROWSERS_PATH"
sudo ln -sfn "$PLAYWRIGHT_PREFIX/node_modules/playwright/cli.js" /usr/local/bin/playwright
# The environment, for every way a process starts on a box:
#   /etc/environment           pam_env: ssh, SSM sessions, su, sudo, console login
#   /etc/environment.d/*.conf  the systemd --user manager, so termag-agent.service
#                              and everything it spawns (panes, `termag ask` runs)
#   /etc/zsh/zshenv            every zsh, login or not, interactive or not
# Each write replaces its own lines, so a re-run leaves one copy.
playwright_env="PLAYWRIGHT_BROWSERS_PATH=$PLAYWRIGHT_BROWSERS_PATH
NODE_PATH=$PLAYWRIGHT_PREFIX/node_modules"
sudo install -d -m 0755 /etc/environment.d
printf '%s\n' "$playwright_env" | sudo tee /etc/environment.d/60-playwright.conf >/dev/null
sudo chmod 0644 /etc/environment.d/60-playwright.conf
sudo sed -i '/^PLAYWRIGHT_BROWSERS_PATH=/d; /^NODE_PATH=/d' /etc/environment
printf '%s\n' "$playwright_env" | sudo tee -a /etc/environment >/dev/null
sudo sed -i '/# playwright (packer\/scripts\/setup.sh)$/d; /^export PLAYWRIGHT_BROWSERS_PATH=/d; /^export NODE_PATH=/d' /etc/zsh/zshenv
printf '# playwright (packer/scripts/setup.sh)\n%s\n' "$(printf '%s\n' "$playwright_env" | sed 's/^/export /')" \
    | sudo tee -a /etc/zsh/zshenv >/dev/null

# ─────────────────────────────────────────────────────────────────────────────
# goenv + Go (1.26.1) + telemetry off
# ─────────────────────────────────────────────────────────────────────────────
sudo -u termag -H bash <<'GOENV_INSTALL'
set -euo pipefail
git clone https://github.com/go-nv/goenv.git "$HOME/.goenv"
export GOENV_ROOT="$HOME/.goenv"
export PATH="$GOENV_ROOT/bin:$PATH"
eval "$(goenv init -)"
goenv install 1.26.1
goenv global 1.26.1
# Telemetry off on every image. Non-fatal: `go telemetry` is a 1.23+ subcommand and its absence is not a
# reason to fail a bake.
go telemetry off || echo "[packer/setup] go telemetry off failed (non-fatal)"
GOENV_INSTALL

# ─────────────────────────────────────────────────────────────────────────────
# Clone termag (from the shipped bundle) into the termag user's home. Before
# uv: the image's uv is the one deploy/termag-python-update pins (UV_INSTALL
# below). Its deps, the CLI and agent-wiki come after the Node toolchain, in
# the block further down.
# ─────────────────────────────────────────────────────────────────────────────
sudo -u termag -H bash <<EOF
set -euo pipefail
mkdir -p /home/termag/src
cd /home/termag/src

# The termag source is THIS checkout, shipped by box.pkr.hcl as a git bundle
# (scripts/bundle-source.sh): full history, so git log/blame/bisect work on the
# box; no credentials, no node_modules, nothing untracked. Nothing is cloned
# from a remote. A merge to main reaches new boxes through the scheduled bake,
# whose staleness check diffs agent/ for exactly this reason.
git clone /tmp/termag.bundle termag

# A bundle clone's origin is the bundle file. Point it at the checkout's real
# remote (recorded by bundle-source.sh) so a pull on the box goes somewhere
# that exists; with no remote recorded, leave the clone remote-less.
origin=\$(cat /tmp/termag.bundle.origin 2>/dev/null || true)
if [ -n "\$origin" ]; then
  git -C termag remote set-url origin "\$origin"
else
  git -C termag remote remove origin
fi

# The AMI's TermagSha tag must name what is actually on the image. Refuse to
# bake if the bundle's HEAD is not the commit CI said it was baking.
baked=\$(git -C termag rev-parse HEAD)
if [ "${TERMAG_BAKED_SHA}" != unknown ] && [ "\$baked" != "${TERMAG_BAKED_SHA}" ]; then
  echo "bundle HEAD \$baked does not match TERMAG_BAKED_SHA ${TERMAG_BAKED_SHA}" >&2
  exit 1
fi
EOF

# ─────────────────────────────────────────────────────────────────────────────
# uv (Astral) — Python package/tool manager. Fetches the prebuilt CPython for
# pyenv below, and installs browser-harness.
# The newest uv pinned in deploy/termag-python-update (UV_PINS, the list the
# Python updater's runs bring an old uv up to), from astral-sh/uv's GitHub
# release over HTTPS, its sha256 checked against the pin before anything is
# unpacked. The bake names no uv of its own,
# so a pin refresh there moves new images too. Any failure fails the bake:
# there is no fallback to astral.sh's installer.
# ─────────────────────────────────────────────────────────────────────────────
sudo -u termag -H bash <<'UV_INSTALL'
set -euo pipefail
recipe="$HOME/src/termag/deploy/termag-python-update"
"$recipe" --install-uv || { echo "[packer] the pinned uv did not install, or is not the pinned one -- failing build"; exit 1; }
export PATH="$HOME/.local/bin:$PATH"
want=$("$recipe" --newest-uv-pin)
got=$(uv --version 2>/dev/null | awk '{ print $2 }' || true)
gotx=$(uvx --version 2>/dev/null | awk '{ print $2 }' || true)
[ "$(command -v uv)" = "$HOME/.local/bin/uv" ] && [ "$(command -v uvx)" = "$HOME/.local/bin/uvx" ] && [ "$got" = "$want" ] && [ "$gotx" = "$want" ] \
  || { echo "[packer] uv is $(command -v uv) $got, uvx $(command -v uvx) $gotx, not the pinned $want in ~/.local/bin -- failing build"; exit 1; }
echo "[packer] uv $got (pinned in deploy/termag-python-update)"
# browser-harness — public repo, installed as a uv tool. Needs Chromium (baked
# above) + per-user CDP/VNC wiring at use time.
uv tool install "git+https://github.com/browser-use/browser-harness" || echo "[packer] browser-harness install skipped (non-fatal)"
UV_INSTALL

# ─────────────────────────────────────────────────────────────────────────────
# pyenv + Python (a python-build-standalone build fetched by uv) + poetry.
# pyenv treats any directory under versions/ as an installed version, so the
# symlink to uv's managed interpreter works with `pyenv global` and the shims.
# ─────────────────────────────────────────────────────────────────────────────
sudo -u termag -H bash <<'PYENV_INSTALL'
set -euo pipefail
git clone https://github.com/pyenv/pyenv.git "$HOME/.pyenv"
export PYENV_ROOT="$HOME/.pyenv"
export PATH="$PYENV_ROOT/bin:$HOME/.local/bin:$PATH"
eval "$(pyenv init -)"
uv python install 3.13
py_prefix=$("$(uv python find --managed-python 3.13)" -c 'import sys; print(sys.prefix)')
py_version=$("$py_prefix/bin/python3" -c 'import platform; print(platform.python_version())')
mkdir -p "$PYENV_ROOT/versions"
ln -sfn "$py_prefix" "$PYENV_ROOT/versions/$py_version"
pyenv global "$py_version"
pyenv rehash
uv tool install poetry
# Precompile every uv-managed stdlib, as CPython's `make install` did for the
# old pyenv build: python-build-standalone ships no stdlib bytecode, so the
# first import after the bake writes __pycache__ into the interpreter, which
# a later step's home-write guard would fail. Levels 0-2 and the
# excludes match `make install`; test/ holds files that never compile.
for py in "$(uv python dir)"/*/bin/python3; do
    "$py" -m compileall -q -j0 -o 0 -o 1 -o 2 \
        -x '/(test|idlelib/idle_test|lib2to3/tests)/|/site-packages/' \
        "$("$py" -c 'import sysconfig; print(sysconfig.get_path("stdlib"))')" >/dev/null
done
echo "[packer] Python $py_version (python-build-standalone via uv) registered with pyenv at $py_prefix"
PYENV_INSTALL

# ─────────────────────────────────────────────────────────────────────────────
# Rust (rustup) — cargo for Rust projects
# ─────────────────────────────────────────────────────────────────────────────
sudo -u termag -H bash <<'RUST_INSTALL'
set -euo pipefail
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path
RUST_INSTALL

# ─────────────────────────────────────────────────────────────────────────────
# rtk (Rust Token Killer) — pinned release binary into ~/.local/bin
# ─────────────────────────────────────────────────────────────────────────────
RTK_VERSION=v0.50.0
RTK_SHA256=d1cc49dfa2cd443fc32625444b59fe616b6c80478cca210985118347174dd758
sudo -u termag -H env RTK_VERSION="$RTK_VERSION" RTK_SHA256="$RTK_SHA256" bash <<'RTK_INSTALL'
set -euo pipefail
mkdir -p "$HOME/.local/bin"
url="https://github.com/rtk-ai/rtk/releases/download/${RTK_VERSION}/rtk-aarch64-unknown-linux-gnu.tar.gz"
if curl -fsSL "$url" -o /tmp/rtk.tgz \
   && [ "$(sha256sum /tmp/rtk.tgz | cut -d' ' -f1)" = "$RTK_SHA256" ]; then
    tar -xzf /tmp/rtk.tgz -C "$HOME/.local/bin" rtk
    chmod 755 "$HOME/.local/bin/rtk"
    echo "[packer] rtk $RTK_VERSION installed (digest verified)"
else
    echo "[packer] rtk $RTK_VERSION download failed or digest mismatch; not installed (non-fatal)"
fi
rm -f /tmp/rtk.tgz
RTK_INSTALL

# ─────────────────────────────────────────────────────────────────────────────
# clickhousectl (official ClickHouse CLI) — best-effort; the upstream installer
# surface changes, so this is non-fatal.
# ─────────────────────────────────────────────────────────────────────────────
sudo -u termag -H bash <<'CHCTL_INSTALL'
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"
curl -fsSL https://clickhouse.com/ | sh || echo "[packer] clickhousectl install skipped (non-fatal)"
CHCTL_INSTALL

# ─────────────────────────────────────────────────────────────────────────────
# Agent CLIs that ship their own per-user installers (land under ~/.local/bin)
# ─────────────────────────────────────────────────────────────────────────────

# Cursor agent CLI
sudo -u termag -H bash -c "curl https://cursor.com/install -fsS | bash"

# Devin for Terminal — its installer auto-runs an interactive `devin login` at
# the end that bombs out in the bake; the binary is placed before that, so we
# accept the non-zero exit and verify presence below.
sudo -u termag -H bash -c "curl -fsSL https://cli.devin.ai/install.sh | bash" || true
sudo -u termag test -x /home/termag/.local/bin/devin \
    || { echo "[packer] devin binary missing after install — failing build"; exit 1; }

# ─────────────────────────────────────────────────────────────────────────────
# Oh My Zsh + autosuggestions, TPM, and the devbox dotfiles. The .zshrc wires
# every toolchain above onto PATH for the agent's interactive tmux panes (zsh).
# ─────────────────────────────────────────────────────────────────────────────
sudo -u termag -H bash <<'OMZ_INSTALL'
set -euo pipefail
RUNZSH=no KEEP_ZSHRC=yes sh -c "$(curl -fsSL https://raw.githubusercontent.com/ohmyzsh/ohmyzsh/master/tools/install.sh)"
git clone https://github.com/zsh-users/zsh-autosuggestions "$HOME/.oh-my-zsh/custom/plugins/zsh-autosuggestions"
git clone https://github.com/tmux-plugins/tpm "$HOME/.tmux/plugins/tpm"
OMZ_INSTALL

# .zshrc — PATH + version-manager init (nvm, goenv, pyenv, cargo, uv, ~/.local/bin).
sudo -u termag tee /home/termag/.zshrc >/dev/null <<'ZSHRC'
export PATH="$HOME/.local/bin:$HOME/bin:$HOME/.cargo/bin:$PATH"

export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh"
[ -s "$NVM_DIR/bash_completion" ] && \. "$NVM_DIR/bash_completion"

command -v zoxide >/dev/null 2>&1 && eval "$(zoxide init zsh)"

export GOENV_ROOT="$HOME/.goenv"
export PATH="$GOENV_ROOT/bin:$PATH"
eval "$(goenv init -)"
export PATH="$PATH:$(go env GOPATH 2>/dev/null)/bin"

export PYENV_ROOT="$HOME/.pyenv"
export PATH="$PYENV_ROOT/bin:$PATH"
eval "$(pyenv init -)"

export ZSH="$HOME/.oh-my-zsh"
ZSH_THEME="robbyrussell"
plugins=(git vi-mode zsh-autosuggestions)
# The default update mode asks "[Y/n]" and reads one key, and termag types the
# agent launch into a fresh pane: the prompt ate the first letter (`laude`).
# `reminder` only prints, so nothing typed into a pane is consumed. A dotfiles
# repo (applied at box claim) that replaces ~/.zshrc must carry this line too.
zstyle ':omz:update' mode reminder
source $ZSH/oh-my-zsh.sh

export EDITOR=nvim
export VISUAL=nvim
alias vim="nvim"
ZSHRC

# .tmux.conf — devbox tmux config (mouse, pane nav, vi copy, clipboard, TPM).
sudo -u termag tee /home/termag/.tmux.conf >/dev/null <<'TMUX_CONF'
set -g mouse on
set -g status on
set -g status-style 'bg=#333333 fg=#ffffff'
set -g window-status-current-style 'bg=#5555ff fg=#ffffff bold'
set -g pane-border-status top
set -g pane-border-format ' #{?pane_active,#[fg=#5555ff bold],#[fg=#888888]}#{pane_current_command} '
bind -n C-h select-pane -L
bind -n C-j select-pane -D
bind -n C-k select-pane -U
bind -n C-l select-pane -R
bind -n C-p previous-window
bind -n C-n next-window
set-window-option -g mode-keys vi
bind-key -T copy-mode-vi v send-keys -X begin-selection
bind-key -T copy-mode-vi y send-keys -X copy-selection-and-cancel
set -g set-clipboard on
set -g extended-keys always
set -as terminal-features 'xterm*:extkeys'
set -g @plugin 'tmux-plugins/tpm'
set -g @plugin 'tmux-plugins/tmux-resurrect'
set -g @plugin 'tmux-plugins/tmux-continuum'
set -g @continuum-restore 'on'
run '~/.tmux/plugins/tpm/tpm'
TMUX_CONF

# .gitconfig — sane defaults. user.name/email are filled in at launch by cloud-init.
sudo -u termag tee /home/termag/.gitconfig >/dev/null <<'GITCONF'
[init]
    defaultBranch = main
[pull]
    rebase = true
[push]
    autoSetupRemote = true
[help]
    autocorrect = 1
GITCONF

# Neovim config (vim-plug + treesitter/telescope/tree — matches the devbox).
sudo -u termag mkdir -p /home/termag/.config/nvim
sudo -u termag tee /home/termag/.config/nvim/init.lua >/dev/null <<'INITLUA'
local plug_path = vim.fn.stdpath("data") .. "/site/autoload/plug.vim"
if vim.fn.filereadable(plug_path) == 0 then
  vim.fn.system({ "curl", "-fLo", plug_path, "--create-dirs",
    "https://raw.githubusercontent.com/junegunn/vim-plug/master/plug.vim" })
  vim.cmd("source " .. plug_path)
end
local Plug = vim.fn["plug#"]
vim.call("plug#begin")
Plug("EdenEast/nightfox.nvim")
Plug("nvim-treesitter/nvim-treesitter", { ["do"] = ":TSUpdate" })
Plug("nvim-tree/nvim-web-devicons")
Plug("nvim-tree/nvim-tree.lua")
Plug("nvim-lua/plenary.nvim")
Plug("nvim-telescope/telescope.nvim")
vim.call("plug#end")
if vim.fn.isdirectory(vim.fn.stdpath("data") .. "/plugged/nightfox.nvim") == 0 then
  vim.cmd("autocmd VimEnter * PlugInstall --sync | source $MYVIMRC")
  return
end
vim.cmd.colorscheme("carbonfox")
vim.opt.clipboard = "unnamedplus"
vim.opt.number = true
vim.opt.relativenumber = true
local ok_telescope, tb = pcall(require, "telescope.builtin")
if ok_telescope then
  vim.keymap.set("n", "<C-o>", tb.find_files, { desc = "Find files" })
  vim.keymap.set("n", "<C-f>", tb.live_grep, { desc = "Search in files" })
end
INITLUA

sudo chown -R termag:termag /home/termag/.config /home/termag/.gitconfig /home/termag/.zshrc /home/termag/.tmux.conf

# ─────────────────────────────────────────────────────────────────────────────
# Install termag's agent deps (the checkout was cloned before uv, above) with
# the nvm toolchain, build the CLI, and clone agent-wiki.
# ─────────────────────────────────────────────────────────────────────────────
sudo -u termag -H bash <<EOF
set -euo pipefail
export NVM_DIR="\$HOME/.nvm"
. "\$NVM_DIR/nvm.sh"

cd /home/termag/src
baked=\$(git -C termag rev-parse HEAD)

cd termag/agent
npm install --omit=dev
cd /home/termag/src

# The termag CLI, built in the checkout with a launcher at ~/.local/bin/termag
# that pins this nvm Node. termag-reconcile runs the same installer on every
# boot; the launcher's /home/termag paths are rewritten at first boot like the
# other text files under ~/.local.
sh termag/cli/install.sh --bin-dir "\$HOME/.local/bin"

git clone "${AGENT_WIKI_REPO_URL}" agent-wiki || true

# Record the baked commit so a live box can be checked against the TermagSha
# tag of the image it launched from.
echo "\$baked" > /home/termag/.termag-baked-sha
EOF

# Claude Code at or above deploy/claude-code-floor,
# as the Node pin is checked above: the npm install there is unpinned, and an
# image below the floor would start every box's cloud sessions on a version
# Anthropic asks runners to stay off. Read from the checkout just cloned, the
# file termag-reconcile installs for termag-claude-runner's guard.
sudo -u termag -H bash <<'CLAUDE_FLOOR'
set -euo pipefail
export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"
floor=$(head -n 1 "$HOME/src/termag/deploy/claude-code-floor" | tr -d '[:space:]')
[[ "$floor" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "[packer] deploy/claude-code-floor holds '$floor', not x.y.z -- failing build"; exit 1; }
have=$(claude --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)
if [ -z "$have" ] || [ "$(printf '%s\n%s\n' "$have" "$floor" | sort -V | head -n 1)" != "$floor" ]; then
  echo "[packer] claude is ${have:-missing}, below the floor $floor (deploy/claude-code-floor) -- failing build"
  exit 1
fi
echo "[packer] claude $have is at or above the floor $floor"
CLAUDE_FLOOR

# pi (@earendil-works/pi-coding-agent), the pi provider's agent: a
# third-party publisher on the image, so unlike claude and codex it is PINNED,
# by deploy/termag-pi-update's PINS, the one list of pi versions (the image
# installs the newest of them, as an update run's latest does). That recipe
# fetches the package, checks its sha512 against the pin, and npm installs
# that file with --ignore-scripts (its optional native helpers -- esbuild etc.
# -- are not needed, and a newer publisher's lifecycle scripts are not run);
# a package that is not the pinned one, or a pi that is not that version
# after it, fails the build. A new pin is a reviewed PR.
sudo -u termag -H bash <<'PI_INSTALL'
set -euo pipefail
export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"
"$HOME/src/termag/deploy/termag-pi-update" --install-pinned || { echo "[packer] pi's pinned package did not install, or is not the pinned one -- failing build"; exit 1; }
want=$("$HOME/src/termag/deploy/termag-pi-update" --newest-pin)
command -v pi >/dev/null || { echo "[packer] pi missing after its install -- failing build"; exit 1; }
[ "$(pi --version 2>/dev/null)" = "$want" ] || { echo "[packer] pi is not the pinned $want -- failing build"; exit 1; }
echo "[packer] pi $want installed from its pinned package"
PI_INSTALL

# ─────────────────────────────────────────────────────────────────────────────
# systemd --user unit. Cloud-init writes
# ~termag/src/termag/agent/agent.config.json with the bearer token at launch,
# then `systemctl --user enable --now termag-agent`. The unit uses
# agent/run-node.sh to locate a working runtime (nvm-only — no system node).
# ─────────────────────────────────────────────────────────────────────────────
# shellcheck source=box-lib.sh
. /var/lib/termag-bake/box-lib.sh
install_deploy_artifacts
install_box_marker
install_guest_browser
install_gh_updater
install_aws_updater
install_docker_updater
install_terminfo
install_preview_launcher
# Chromium: the browser pane runs it, and browser-harness drives it over CDP.
# Snap is the supported Chromium channel on Ubuntu 24.04 arm64. Fails the bake
# when it can't be installed (box-lib.sh).
install_chromium

# ─────────────────────────────────────────────────────────────────────────────
# Claude Code status hooks. termag tracks working/waiting/idle state via hooks
# that POST to the local agent; without them the status lights stay grey. Baked
# from deploy/claude-settings.json (file-provisioned to /tmp) so this is no
# longer the manual step it used to be in setup.md.
# ─────────────────────────────────────────────────────────────────────────────
# The hooks call termag-status, which resolves the server endpoint from the
# agent's own termag_url. Hardcoding localhost here breaks every box whose
# server is not co-located, and does so silently.

# ─────────────────────────────────────────────────────────────────────────────
# Artifact reconciliation. `deploy/` is the source of truth for the agent unit
# and the per-user scripts, but until now nothing installed it onto the live
# paths outside this bake -- so a box whose checkout was current could still be
# *running* artifacts from the AMI it launched from. Observed on a live box:
# ~/src/termag carried the merged KillMode=process fix while the installed unit
# did not, and the installed termag-status was a 95-line intermediate copy that
# predated the endpoint-resolution fix. Both merged; neither in effect.
#
# The unit is ordered before termag-agent.service, so the agent starts from the
# reconciled unit and nothing needs restarting.
#
# The wants symlink below is load-bearing, not belt-and-braces: it is what makes
# the reconciler run on a new box's first boot. termag-reconcile maintains the
# other units' symlinks itself from then on, but it cannot enable itself on a box
# that never had it -- there, one manual run of `termag-reconcile` does that.
# ─────────────────────────────────────────────────────────────────────────────
sudo chown -R termag:termag /home/termag/.local /home/termag/.config

# ─────────────────────────────────────────────────────────────────────────────
# Verify SSM agent is present and enabled (Canonical's AMI ships it via snap)
# ─────────────────────────────────────────────────────────────────────────────
snap list amazon-ssm-agent || sudo snap install amazon-ssm-agent --classic
sudo snap start amazon-ssm-agent || true

# ─────────────────────────────────────────────────────────────────────────────
# Cleanup so the AMI is leaner
# ─────────────────────────────────────────────────────────────────────────────
apt_get autoremove -y
apt_get clean
sudo rm -rf /var/lib/apt/lists/*
sudo rm -rf /tmp/* /var/tmp/* || true

# Truncate machine-id so each EC2 launched from this AMI gets a fresh one.
sudo truncate -s 0 /etc/machine-id
sudo rm -f /var/lib/dbus/machine-id
sudo ln -s /etc/machine-id /var/lib/dbus/machine-id

log "AMI bake complete. Baked termag SHA: $(sudo cat /home/termag/.termag-baked-sha 2>/dev/null || echo unknown)"
