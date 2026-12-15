# shellcheck shell=bash
# here, repo, ROOT, PORT, base_env, start_daemon, wait_http and port_in_use
# come from up.sh; box_front_door and the *_extra arrays go back to it.
# shellcheck disable=SC2154,SC2034,SC2153
# Opt-in fakes for the e2e stack, sourced by up.sh, which calls each fakes_*
# hook at its point in startup. Every fake is off unless its variable is set;
# docs/e2e-stack.md describes each one and what it does not cover.
#
#   E2E_FAKE_AWS=1     Floci (S3, SSM, KMS, Secrets Manager, STS, EC2, IAM, ...)
#   E2E_FLOCI=native|docker
#                      how Floci runs (fakes/floci.sh): its native Linux build, or the
#                      floci/floci image (E2E_FLOCI_IMAGE) in one container named for the
#                      stack root. Unset: native where there is a build (Linux), else
#                      Docker (macOS) when it is running
#   E2E_AWS_SEED=f     script run once Floci is up (E2E_AWS_URL set, aws.sh on PATH)
#   E2E_SPACES=1       the spaces bucket and KMS alias in Floci, under the names the
#                      backend derives (fakes/spaces.sh); needs FAKE_AWS.
#   E2E_CREDENTIAL_STORE=1
#                      the per-user credential store's KMS key in Floci, and its ARN
#                      in the backend env; needs FAKE_AWS
#   E2E_FAKE_CLAUDE=1  stand-in claude CLI on every box, reporting status
#   E2E_FAKE_CODEX_GENUI=1  stand-in Codex app-server and loopback Responses labels
#   E2E_T3=1           the desktop app's box bridge: every box's
#                      agent runs a t3 server (upstream's release archive, pinned by digest
#                      in fakes/t3.sh, downloaded once into E2E_CACHE_DIR)
#   E2E_T3_COMMAND=c   with E2E_T3: the t3 command boxes run instead (a fork's build, say)
#   E2E_CLAUDE_BIN=p   a real claude binary on every box's PATH (not with E2E_FAKE_CLAUDE)
#   E2E_FAKE_GITHUB=1  api.github.com + github.com git stub for the backend, stand-in gh on boxes
#   E2E_REAL_GITHUB=1  with E2E_FAKE_GITHUB: boxes clone and fetch from the real github.com
#   E2E_GITHUB_MIRROR="owner/name=<checkout> ..."  with E2E_FAKE_GITHUB: serve local checkouts as public repositories
#   E2E_CHROMIUM=<binary>  the Chromium the boxes' browser panes run (the snap's needs a real HOME)
#                      with your own git credentials (read only: pushes go to the stub);
#                      the backend's GitHub calls still all go to the stub
#   E2E_DOTFILES_REPO=<https://github.com/owner/repo>
#                      with E2E_WARM_POOL: your dotfiles preference, applied on a warm-pool
#                      claim as in production, without running anything from the repository
#                      (E2E_DOTFILES_SCRIPTS=1 runs its install script: only for a repo
#                      whose script you have read)
#   E2E_PANE_CLONE=1   boxes clone a repository in the agent pane, as an agent without the
#                      durable clone unit does, instead of through termag-project-clone@
#   E2E_ASK_RUNNER=1   every box, a launched one too, gets the real termag-subagent-run at
#                      ~/.local/bin, so its agent takes asks (ask-v1, ask-chat-v1) from its
#                      first connect; with E2E_FAKE_CLAUDE their turns run the stand-in claude
#   E2E_TLS=1          nginx gateway from deploy/nginx; boxes connect over wss
#   E2E_BROKER_443=1   with E2E_CLAUDE_GATEWAY: relay 127.0.0.1:443 (from the box address) to
#                      the gateway's GitHub broker front and point the backend's
#                      GITHUB_BROKER_URL at https://localhost
#   E2E_FAKE_BEDROCK=1 Bedrock runtime stub (InvokeModel, streaming); checks SigV4
#   E2E_CLAUDE_GATEWAY=<gateway terraform checkout>
#                      the termag Claude gateway (Envoy) rendered from that checkout,
#                      behind a TLS front, against the Bedrock stub; needs FAKE_BEDROCK
#                      and TLS. Its GitHub broker listener has its own TLS front. Both
#                      listeners check each request through the checks ALB's stand-in
#                      (and the real :3041 nginx listener) and prove their caller to an
#                      STS stub that verifies SigV4
#   E2E_FAKE_MCP=1     with E2E_CLAUDE_GATEWAY (a checkout with the MCP broker listener):
#                      an MCP server stub over HTTPS (fakes/mcp-upstream.mjs) that wants
#                      `Authorization: Bearer e2e-mcp-secret`, the broker listener behind
#                      its own TLS front, and the backend's MCP_BROKER_URL
#   E2E_SSHD=1         an sshd per box whose logins land in that box's home
#   E2E_EC2_BOXES=N    register the first N boxes as kind=ec2 instead of external
#   E2E_EC2_LAUNCH=1   box provisioning on: a launched EC2 instance starts a box
#   E2E_TMUX_FAULTS=1  per-box tmux fault hook (scripts/e2e/ctl.sh fault)
#   E2E_PG_IAM=1       the backend and db:push connect as on RDS: IAM-token pool,
#                      `application` / `migration` from deploy/termag-rds-bootstrap.sql,
#                      additive db:push, db:guard (trust auth accepts the tokens)
#   E2E_WARM_POOL=N    with E2E_EC2_LAUNCH: keep N warm-pool boxes; pool boxes get a
#                      systemctl stand-in that runs the on-warm/on-claim units
#   E2E_DOTFILES_SCRIPTS=1
#                      a claim runs the dotfiles repository's install script or chezmoi;
#                      without it every box has TERMAG_DOTFILES_NO_SCRIPTS=1, so a claim
#                      only links the repository's top-level dotfiles
#   E2E_FLAGS=json     flag values (TERMAG_FLAGS), e.g. '{"preview-links-enabled":true}'
#   E2E_BACKEND_ENV=f  extra lines appended to the backend's env file
#   E2E_OVERLAP=1      the orchestrator lease on, with second-scale timings, a second
#                      backend ready to start as `ctl.sh start backend-green` on
#                      E2E_GREEN_PORT, and the box network routing like the ALB
#                     ; not with E2E_TLS

FAKE_AWS=${E2E_FAKE_AWS:-}
CREDENTIAL_STORE=${E2E_CREDENTIAL_STORE:-}
SPACES=${E2E_SPACES:-}
FAKE_CODEX_GENUI=${E2E_FAKE_CODEX_GENUI:-}
FAKE_CLAUDE=${E2E_FAKE_CLAUDE:-}
# E2E_CLAUDE_SIGNED_IN=1: every stand-in box, a launched one too, counts as
# signed in through the termag gateway (a gateway apiKeyHelper in its
# ~/.claude/settings.json), as a real box does once credentials are delivered.
# Off by default, so the stack still shows the Sign in to Claude Enterprise
# flow (fakes/claude-auth.mjs) that stand-in boxes otherwise always need.
CLAUDE_SIGNED_IN=${E2E_CLAUDE_SIGNED_IN:-}
FAKE_GITHUB=${E2E_FAKE_GITHUB:-}
DOTFILES_SCRIPTS=${E2E_DOTFILES_SCRIPTS:-}
# E2E_POOL_BROKER_CA=<pem>: boxes fetch through a broker on https://localhost (fakes/pool-broker.mjs), trusting <pem>.
POOL_BROKER_CA=${E2E_POOL_BROKER_CA:-}
FAKE_TLS=${E2E_TLS:-}
BROKER_443=${E2E_BROKER_443:-}
FAKE_BEDROCK=${E2E_FAKE_BEDROCK:-}
BEDROCK_PORT=${E2E_BEDROCK_PORT:-4690}
CLAUDE_GATEWAY_TF=${E2E_CLAUDE_GATEWAY:+$(realpath "$E2E_CLAUDE_GATEWAY")}
CLAUDE_GW_PORT=${E2E_CLAUDE_GATEWAY_PORT:-3643}
ENVOY_PORT=${E2E_CLAUDE_GATEWAY_ENVOY_PORT:-18080}
GITHUB_GW_PORT=${E2E_GITHUB_BROKER_PORT:-3644}
STS_PORT=${E2E_STS_PORT:-4691}
FAKE_MCP=${E2E_FAKE_MCP:-}
MCP_PORT=${E2E_MCP_PORT:-4693}
MCP_GW_PORT=${E2E_MCP_BROKER_PORT:-3646}
# The key the harness gives Envoy, and the role the STS stub says it belongs to.
GATEWAY_KEY_ID=AKIAE2ECLAUDEGATEWAY # gitleaks:allow (a fake key the STS stub knows)
GATEWAY_ROLE=termag-claude-gateway-task
FAKE_SSHD=${E2E_SSHD:-}
TMUX_FAULTS=${E2E_TMUX_FAULTS:-}
PG_IAM=${E2E_PG_IAM:-}
EC2_BOXES=${E2E_EC2_BOXES:-0}
EC2_LAUNCH=${E2E_EC2_LAUNCH:-}
# 4566/4567 are where LocalStack-style emulators listen, and on a Mac (where
# this Floci runs in Docker) one is often up already.
if [ "$(uname -s)" = Darwin ]; then
  aws_port_default=4586 ec2_port_default=4587
else
  aws_port_default=4566 ec2_port_default=4567
fi
EC2_PORT=${E2E_EC2_PORT:-$ec2_port_default}
WARM_POOL=${E2E_WARM_POOL:-}
WARM_POOL_TICK=${E2E_WARM_POOL_TICK:-5}
FLAGS=${E2E_FLAGS:-}
AWS_PORT=${E2E_AWS_PORT:-$aws_port_default}
FLOCI_MODE=${E2E_FLOCI:-}
FLOCI_IMAGE=${E2E_FLOCI_IMAGE:-floci/floci:2.2.0-compat}
AWS_REGION_E2E=${E2E_AWS_REGION:-us-east-2}
GITHUB_PORT=${E2E_GITHUB_PORT:-4580}
TLS_PORT=${E2E_TLS_PORT:-3443}
GATEWAY_PORT=${E2E_GATEWAY_PORT:-13040}
# The orchestrator's nginx checks listener (:3041) and the internal ALB in front of it.
CHECKS_PORT=${E2E_CHECKS_PORT:-13041}
CHECKS_ALB_PORT=${E2E_CHECKS_ALB_PORT:-3645}
SSH_PORT_BASE=${E2E_SSH_PORT_BASE:-2220}
CACHE_DIR=${E2E_CACHE_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/termag-e2e}
AWS_SEED=${E2E_AWS_SEED:+$(realpath "$E2E_AWS_SEED")}
BACKEND_ENV_EXTRA=${E2E_BACKEND_ENV:+$(realpath "$E2E_BACKEND_ENV")}
OVERLAP=${E2E_OVERLAP:-}
GREEN_PORT=${E2E_GREEN_PORT:-}
PANE_CLONE=${E2E_PANE_CLONE:-}
ASK_RUNNER=${E2E_ASK_RUNNER:-}
REAL_GITHUB=${E2E_REAL_GITHUB:-}
DOTFILES_REPO=${E2E_DOTFILES_REPO:-}
# Boxes reach GitHub through a broker only with the Claude gateway (its GitHub
# listener); without one a box's own git config is its only way to GitHub.
GITHUB_BROKER=${E2E_CLAUDE_GATEWAY:+1}
T3=${E2E_T3:-}
T3_COMMAND=${E2E_T3_COMMAND:-}
CLAUDE_BIN=${E2E_CLAUDE_BIN:-}
# macOS finds the login keychain under $HOME, and a box has its own HOME: with
# E2E_CLAUDE_BIN each box links ~/Library/Keychains to yours, so the real
# claude finds your Claude login (its config and sessions stay in the box's
# ~/.claude). Recorded here because a box the EC2 fake starts runs without
# your HOME.
CLAUDE_KEYCHAINS=
if [ -n "$CLAUDE_BIN" ] && [ "$(uname -s)" = Darwin ] && [ -d "$HOME/Library/Keychains" ]; then
  CLAUDE_KEYCHAINS=$HOME/Library/Keychains
fi
fakes_dir="$here/fakes"

# Extra environment for the backend process and for each box agent.
backend_extra=()
box_extra=()
dbpush_extra=()
# E2E_CHROMIUM=<binary>: the Chromium each box's owner pane runs (agent/browser-pane.js
# TERMAG_CHROMIUM). The snap's starts only with the user's real HOME, which a stand-in box
# doesn't have, so the owner's pane needs another build here (Playwright's, say). Ubuntu
# 23.10+ gives a non-snap Chromium no sandbox (AppArmor's user-namespace rule), so the
# stack runs it through a wrapper with --no-sandbox: a test stack, its owner's own pages.
# fakes_box_chromium writes the wrapper once the stack root exists.
fakes_box_chromium() {
  [ -n "${E2E_CHROMIUM:-}" ] || return 0
  [ -x "$E2E_CHROMIUM" ] || die "E2E_CHROMIUM $E2E_CHROMIUM is not an executable"
  mkdir -p "$ROOT/bin"
  printf '#!/bin/sh\nexec %q --no-sandbox "$@"\n' "$E2E_CHROMIUM" >"$ROOT/bin/e2e-chromium"
  chmod 755 "$ROOT/bin/e2e-chromium"
  box_extra+=("TERMAG_CHROMIUM=$ROOT/bin/e2e-chromium")
}

fakes_check() {
  case $EC2_BOXES in ''|*[!0-9]*) die "E2E_EC2_BOXES must be a number, got '$EC2_BOXES'" ;; esac
  [ "$EC2_BOXES" -le "$BOXES" ] || die "E2E_EC2_BOXES ($EC2_BOXES) is more than E2E_BOXES ($BOXES)"
  if [ -n "$AWS_SEED" ] && [ -z "$FAKE_AWS" ]; then die "E2E_AWS_SEED needs E2E_FAKE_AWS=1"; fi
  if [ -n "$CREDENTIAL_STORE" ] && [ -z "$FAKE_AWS" ]; then die "E2E_CREDENTIAL_STORE needs E2E_FAKE_AWS=1"; fi
  if [ -n "$SPACES" ] && [ -z "$FAKE_AWS" ]; then die "E2E_SPACES needs E2E_FAKE_AWS=1"; fi
  if [ -n "$EC2_LAUNCH" ] && [ -z "$FAKE_AWS" ]; then die "E2E_EC2_LAUNCH needs E2E_FAKE_AWS=1"; fi
  if [ -n "$FLOCI_MODE" ] && [ -z "$FAKE_AWS" ]; then die "E2E_FLOCI needs E2E_FAKE_AWS=1"; fi
  if [ -n "$FAKE_AWS" ]; then
    case $FLOCI_MODE in
      native) bash "$fakes_dir/floci.sh" native-ok \
        || die "E2E_FLOCI=native: Floci has no native build for $(uname -s) $(uname -m); use E2E_FLOCI=docker" ;;
      docker) bash "$fakes_dir/floci.sh" docker-ok || die "E2E_FLOCI=docker: no Docker daemon answers (start Docker Desktop)" ;;
      '')
        if bash "$fakes_dir/floci.sh" native-ok; then FLOCI_MODE=native
        elif bash "$fakes_dir/floci.sh" docker-ok; then FLOCI_MODE=docker
        else die "E2E_FAKE_AWS=1 needs Floci, which has no native build for $(uname -s) $(uname -m) and runs in Docker there, but no Docker daemon answers: start Docker Desktop and run this again"
        fi ;;
      *) die "E2E_FLOCI must be native or docker, got '$FLOCI_MODE'" ;;
    esac
  fi
  if [ -n "$WARM_POOL" ]; then
    case $WARM_POOL in *[!0-9]*) die "E2E_WARM_POOL must be a number, got '$WARM_POOL'" ;; esac
    [ -n "$EC2_LAUNCH" ] || die "E2E_WARM_POOL needs E2E_EC2_LAUNCH=1 (and E2E_FAKE_AWS=1)"
    case $WARM_POOL_TICK in ''|*[!0-9]*|0) die "E2E_WARM_POOL_TICK must be a positive number of seconds" ;; esac
  fi
  if [ -n "$FLAGS" ]; then
    # Single-quoted in backend.env, so the JSON must not contain a quote of its own.
    case $FLAGS in *"'"*) die "E2E_FLAGS must not contain a single quote" ;; esac
    node -e 'const v = JSON.parse(process.argv[1]); if (typeof v !== "object" || v === null || Array.isArray(v)) process.exit(1)' "$FLAGS" 2>/dev/null \
      || die "E2E_FLAGS must be a JSON object of flag key to value, got '$FLAGS'"
    # PR reviews on bring Review's clone with them, as in production (lib.sh).
    FLAGS=$(e2e_flags_like_production "$FLAGS")
  fi
  # The fake MCP server is on the stack's mcp-upstream-allowlist, which
  # otherwise refuses every MCP server, unless E2E_FLAGS names the list itself.
  # The mcp-tool-policy flag is served as {} (no restriction), since an unset
  # one refuses every tools/call, unless E2E_FLAGS names it.
  if [ -n "$FAKE_MCP" ]; then
    FLAGS=$(node -e '
      const v = process.argv[1] ? JSON.parse(process.argv[1]) : {};
      if (!("mcp-upstream-allowlist" in v)) v["mcp-upstream-allowlist"] = ["https://localhost:" + process.argv[2]];
      if (!("mcp-tool-policy" in v)) v["mcp-tool-policy"] = {};
      process.stdout.write(JSON.stringify(v));
    ' "$FLAGS" "$MCP_PORT")
  fi
  if [ -n "$AWS_SEED" ] && [ ! -r "$AWS_SEED" ]; then die "E2E_AWS_SEED: cannot read $AWS_SEED"; fi
  if [ -n "$T3_COMMAND" ] && [ -z "$T3" ]; then die "E2E_T3_COMMAND needs E2E_T3=1"; fi
  if [ -n "$T3_COMMAND" ] && ! command -v "$T3_COMMAND" >/dev/null 2>&1; then die "E2E_T3_COMMAND: $T3_COMMAND is not runnable"; fi
  if [ -n "$CLAUDE_BIN" ]; then
    [ -z "$FAKE_CLAUDE" ] || die "E2E_CLAUDE_BIN and E2E_FAKE_CLAUDE both put a claude on the boxes; pick one"
    [ -x "$CLAUDE_BIN" ] || die "E2E_CLAUDE_BIN: $CLAUDE_BIN is not executable"
  fi
  if [ -n "$REAL_GITHUB" ]; then
    # The stub stays the backend's GitHub: SSH keys, token checks, PRs and
    # pushes never reach your account.
    [ -n "$FAKE_GITHUB" ] || die "E2E_REAL_GITHUB needs E2E_FAKE_GITHUB=1: the backend's GitHub calls go to the stub"
    [ -z "$GITHUB_BROKER" ] || die "E2E_REAL_GITHUB does not run with E2E_CLAUDE_GATEWAY: its broker would hand boxes the stored token"
    [ -z "$FAKE_TLS" ] || die "E2E_REAL_GITHUB does not run with E2E_TLS: the boxes then trust only the stack's CA, so github.com's certificate would not verify"
  fi
  if [ -n "$DOTFILES_REPO" ]; then
    [ -n "$WARM_POOL" ] || die "E2E_DOTFILES_REPO needs E2E_WARM_POOL: dotfiles are applied only on a warm-pool claim"
    # As parseDotfilesRepoUrl saves it: no trailing slash, no .git.
    while [[ $DOTFILES_REPO == */ ]]; do DOTFILES_REPO=${DOTFILES_REPO%/}; done
    DOTFILES_REPO=${DOTFILES_REPO%.git}
    [[ $DOTFILES_REPO =~ ^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] \
      || die "E2E_DOTFILES_REPO must be https://github.com/<owner>/<repo>, got '$DOTFILES_REPO'"
  fi
  if [ -n "$BACKEND_ENV_EXTRA" ] && [ ! -r "$BACKEND_ENV_EXTRA" ]; then die "E2E_BACKEND_ENV: cannot read $BACKEND_ENV_EXTRA"; fi
  if [ -n "$BROKER_443" ]; then
    [ -n "$CLAUDE_GATEWAY_TF" ] && [ -n "$FAKE_GITHUB" ] || die "E2E_BROKER_443 needs E2E_CLAUDE_GATEWAY and E2E_FAKE_GITHUB=1: the broker is the gateway's"
    # gh takes the broker as a GitHub Enterprise host, which cannot carry a port.
    [ "$(sysctl -n net.ipv4.ip_unprivileged_port_start 2>/dev/null || echo 1024)" -le 443 ] \
      || die "E2E_BROKER_443 binds 127.0.0.1:443: run 'sudo sysctl -w net.ipv4.ip_unprivileged_port_start=443' first"
  fi
  if [ -n "$CLAUDE_GATEWAY_TF" ]; then
    [ -n "$FAKE_BEDROCK" ] && [ -n "$FAKE_TLS" ] \
      || die "E2E_CLAUDE_GATEWAY needs E2E_FAKE_BEDROCK=1 and E2E_TLS=1"
    [ -f "$CLAUDE_GATEWAY_TF/projects/termag/root-modules/orchestrator/claude-models.json" ] \
      || die "E2E_CLAUDE_GATEWAY: $CLAUDE_GATEWAY_TF has no termag Claude gateway (claude-models.json)"
  fi
  if [ -n "$FAKE_MCP" ]; then
    [ -n "$CLAUDE_GATEWAY_TF" ] || die "E2E_FAKE_MCP needs E2E_CLAUDE_GATEWAY: the broker is the gateway's"
    grep -q 'variable "mcp_listen_port"' "$CLAUDE_GATEWAY_TF/projects/termag/root-modules/orchestrator/modules/claude-gateway/envoy-config/main.tf" \
      || die "E2E_FAKE_MCP: $CLAUDE_GATEWAY_TF's gateway has no MCP broker listener"
  fi
  local ports=()
  [ -n "$BROKER_443" ] && ports+=(443)
  [ -n "$FAKE_BEDROCK" ] && ports+=("$BEDROCK_PORT")
  [ -n "$FAKE_MCP" ] && ports+=("$MCP_PORT" "$MCP_GW_PORT")
  [ -n "$CLAUDE_GATEWAY_TF" ] && ports+=("$CLAUDE_GW_PORT" "$GITHUB_GW_PORT" "$STS_PORT" "$ENVOY_PORT" \
    $((ENVOY_PORT + 1)) $((ENVOY_PORT + 2)) $((ENVOY_PORT + 3)) $((ENVOY_PORT + 4)) $((ENVOY_PORT + 5)) $((ENVOY_PORT + 6)))
  [ -n "$FAKE_AWS" ] && ports+=("$AWS_PORT")
  [ -n "$EC2_LAUNCH" ] && ports+=("$EC2_PORT")
  [ -n "$FAKE_GITHUB" ] && ports+=("$GITHUB_PORT")
  if [ -n "$FAKE_TLS" ]; then
    ports+=("$TLS_PORT" "$GATEWAY_PORT" "$CHECKS_PORT" "$CHECKS_ALB_PORT")
    [ -x /usr/sbin/nginx ] || die "E2E_TLS=1 needs nginx (see .cursor/install.sh)"
    command -v openssl >/dev/null || die "E2E_TLS=1 needs openssl"
  fi
  if [ -n "$FAKE_SSHD" ]; then
    local i
    for i in $(seq 1 "$BOXES"); do ports+=("$((SSH_PORT_BASE + i))"); done
    [ -x /usr/sbin/sshd ] || die "E2E_SSHD=1 needs openssh-server (see .cursor/install.sh)"
  fi
  local p
  for p in "${ports[@]}"; do
    if port_in_use "$p"; then die "port $p (an opt-in fake) is in use; see the E2E_*_PORT variables in docs/e2e-stack.md"; fi
  done
}

fakes_record() {
  cat >>"$ROOT/stack.env" <<EOF
FAKES="${PG_IAM:+pg-iam }${FAKE_AWS:+aws }${CREDENTIAL_STORE:+credential-store }${SPACES:+spaces }${FAKE_BEDROCK:+bedrock }${FAKE_MCP:+mcp }${CLAUDE_GATEWAY_TF:+claude-gateway }${EC2_LAUNCH:+ec2-launch }${WARM_POOL:+warm-pool }${FLAGS:+flags }${FAKE_CLAUDE:+claude }${CLAUDE_BIN:+real-claude }${T3:+t3 }${FAKE_GITHUB:+github }${REAL_GITHUB:+real-github }${DOTFILES_REPO:+dotfiles }${FAKE_TLS:+tls }${FAKE_SSHD:+sshd }${TMUX_FAULTS:+tmux-faults }"
EC2_BOXES=$EC2_BOXES
AWS_URL=${FAKE_AWS:+http://127.0.0.1:$AWS_PORT}
FLOCI_MODE=$FLOCI_MODE
EC2_URL=${EC2_LAUNCH:+http://127.0.0.1:$EC2_PORT}
AWS_REGION=${FAKE_AWS:+$AWS_REGION_E2E}
GITHUB_URL=${FAKE_GITHUB:+http://127.0.0.1:$GITHUB_PORT}
DOTFILES_REPO=$DOTFILES_REPO
TLS_URL=${FAKE_TLS:+https://localhost:$TLS_PORT/termag}
GITHUB_BROKER_FRONT=${CLAUDE_GATEWAY_TF:+https://localhost:$GITHUB_GW_PORT}
STS_URL=${CLAUDE_GATEWAY_TF:+http://127.0.0.1:$STS_PORT}
MCP_BROKER_FRONT=${FAKE_MCP:+https://localhost:$MCP_GW_PORT}
MCP_UPSTREAM_URL=${FAKE_MCP:+https://localhost:$MCP_PORT}
GATEWAY_URL=${FAKE_TLS:+http://127.0.0.1:$GATEWAY_PORT/termag}
SSH_PORT_BASE=${FAKE_SSHD:+$SSH_PORT_BASE}
EOF
}

# The t3 command the boxes run: E2E_T3_COMMAND, or the release fakes/t3.sh
# pins by digest (the boxes run the extracted binary with their own state;
# agent/t3-bridge.js passes --base-dir).
t3_box_command() {
  if [ -n "$T3_COMMAND" ]; then command -v "$T3_COMMAND"; return; fi
  E2E_CACHE_DIR="$CACHE_DIR" bash "$fakes_dir/t3.sh" fetch 2>>"$ROOT/logs/t3-install.log" \
    || die "fetching the pinned t3 release failed (logs/t3-install.log)"
}

# E2E_REAL_GITHUB: the git credential helper every box's git uses for
# https://github.com. It asks your own git (your HOME, your credential helpers:
# the keychain, gh) for a credential and hands it to the box's git for that one
# request; this helper stores nothing, and `store` and `erase` are ignored, so
# nothing is written to your keychain through it. It answers only a fetch: a
# git clone, fetch, pull or ls-remote talking to github.com over https, never a
# push (a box's pushes go to the stub anyway, fakes_box_github_gitconfig) and
# never a bare `git credential fill`, so git's own plumbing can't hand the
# token out.
#
# The box gets it through its environment, which git reads after every config
# file, behind an empty credential.helper that drops the helpers those files
# gave: git sends `store` to every helper it has, so a linked dotfiles
# .gitconfig's `helper = store` or osxkeychain, or Apple git's built-in
# osxkeychain (which GIT_CONFIG_SYSTEM does not replace), would keep the token.
# A helper the box puts on a command line (git -c credential.helper=…, read
# after the environment) still sees it: accidents, not malice.
real_github_helper() {
  local dir="$ROOT/real-github"
  mkdir -p "$dir"
  {
    echo '#!/usr/bin/env bash'
    echo '# Written by scripts/e2e/fakes/fakes.sh (E2E_REAL_GITHUB). Holds no credential.'
    printf 'HOST_HOME=%q\n' "$HOME"
    printf 'HOST_PATH=%q\n' "$PATH"
    printf 'HOST_USER=%q\n' "$(id -un)"
    cat "$fakes_dir/git-credential-host"
  } >"$dir/git-credential"
  chmod 0755 "$dir/git-credential"
  box_extra+=(GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=credential.helper GIT_CONFIG_VALUE_0=
    GIT_CONFIG_KEY_1=credential.https://github.com.helper "GIT_CONFIG_VALUE_1=!'$dir/git-credential'")
}

# The stack's CA and its localhost certificate, once.
tls_certs() {
  local t="$ROOT/tls"
  [ -f "$t/server.pem" ] && return 0
  mkdir -p "$t"
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2 -subj /CN=termag-e2e-ca \
    -keyout "$t/ca.key" -out "$t/ca.pem" 2>/dev/null
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=localhost \
    -keyout "$t/server.key" -out "$t/server.csr" 2>/dev/null
  printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\n' >"$t/ext.cnf"
  openssl x509 -req -in "$t/server.csr" -CA "$t/ca.pem" -CAkey "$t/ca.key" -CAcreateserial -days 2 \
    -extfile "$t/ext.cnf" -out "$t/server.pem" 2>/dev/null
  chmod 600 "$t/ca.key" "$t/server.key"
}

# Before the backend starts: services it must reach, and its env.
fakes_before_backend() {
  if [ -n "$FAKE_CODEX_GENUI" ]; then
    local label_port=$((PORT + 2))
    port_in_use "$label_port" && die "Codex fixture port $label_port is in use"
    tls_certs
    start_daemon codex-labels "$here" env -i "${base_env[@]}" node "$fakes_dir/codex-genui" \
      --label-server "$label_port" "$ROOT/tls/server.pem" "$ROOT/tls/server.key"
    for _ in $(seq 1 40); do port_in_use "$label_port" && break; sleep 0.25; done
    port_in_use "$label_port" || die "Codex label fixture did not listen on $label_port"
    box_extra+=("NODE_EXTRA_CA_CERTS=$ROOT/tls/ca.pem")
    printf '%s\n' "CODEX_GATEWAY_URL=https://127.0.0.1:$label_port/openai/v1" \
      CODEX_BEDROCK_MODELS=gpt-6.2-sol=us.openai.gpt-6.2-sol >>"$ROOT/backend.env"
  fi
  if [ -n "${E2E_CODEX_CLAUDE_BIN:-}" ]; then
    local native_port=$((PORT + 3))
    port_in_use "$native_port" && die "Claude fixture port $native_port is in use"
    tls_certs
    start_daemon codex-claude "$here" env -i "${base_env[@]}" node "$fakes_dir/codex-claude-proxy.cjs" \
      "$native_port" "$ROOT/tls/server.pem" "$ROOT/tls/server.key" "$ROOT"
    for _ in $(seq 1 40); do port_in_use "$native_port" && break; sleep 0.25; done
    port_in_use "$native_port" || die "Claude fixture did not listen on $native_port"
    printf '{"baseUrl":"https://127.0.0.1:%s/fireworks"}\n' "$native_port" >"$ROOT/fireworks-fixture.json"
    box_extra+=("NODE_EXTRA_CA_CERTS=$ROOT/tls/ca.pem" "ANTHROPIC_BEDROCK_BASE_URL=https://127.0.0.1:$native_port"
      CLAUDE_CODE_USE_BEDROCK=1 CLAUDE_CODE_SKIP_BEDROCK_AUTH=1)
    printf '%s\n' "CLAUDE_GATEWAY_URL=https://127.0.0.1:$native_port" CLAUDE_BEDROCK_REGION=us-east-2 \
      "FIREWORKS_GATEWAY_URL=https://127.0.0.1:$native_port/fireworks" \
      'CLAUDE_BEDROCK_MODELS=opus=us.anthropic.claude-opus-5-5,sonnet=us.anthropic.claude-sonnet-5-5,haiku=us.anthropic.claude-haiku-4-5-20251001-v1:0' >>"$ROOT/backend.env"
  fi
  if [ -n "$T3" ]; then
    T3_BIN=$(t3_box_command) || exit 1
    box_extra+=("TERMAG_T3_COMMAND=$T3_BIN")
    # t3 finds claude through the login shell's PATH, which on a stand-in box
    # is not the box's bin/: pin it to the claude the box carries, if any.
    if [ -n "$FAKE_CLAUDE" ] || [ -n "$CLAUDE_BIN" ]; then box_extra+=(TERMAG_T3_CLAUDE_COMMAND=claude); fi
    printf 'T3_COMMAND=%s\n' "$T3_BIN" >>"$ROOT/stack.env"
  fi
  if [ -n "$OVERLAP" ]; then
    [ -z "$FAKE_TLS" ] || die "E2E_OVERLAP does not run with E2E_TLS"
    printf '%s\n' ORCHESTRATOR_LEASE=true ORCHESTRATOR_LEASE_HEARTBEAT_MS=1000 \
      ORCHESTRATOR_LEASE_STALE_MS=5000 ORCHESTRATOR_DRAIN_GRACE_MS=4000 ORCHESTRATOR_DRAIN_BROWSER_DELAY_MS=1500 >>"$ROOT/backend.env"
  fi
  if [ -n "$PG_IAM" ]; then
    # What the orchestrator's RDS .env looks like (the terraform cloud-init), against
    # the local cluster. rds_iam is a plain role here, and trust auth accepts the
    # token each new connection presents.
    log "pg-iam: bootstrapping the application and migration roles"
    env -i "${base_env[@]}" ${PG_LIB:+"LD_LIBRARY_PATH=$PG_LIB"} "$PG_BIN/psql" -X -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -p "$PG_PORT" -U termag -d termag \
      -c "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'rds_iam') THEN CREATE ROLE rds_iam NOLOGIN; END IF; END \$\$" \
      -f "$repo/deploy/termag-rds-bootstrap.sql" >"$ROOT/logs/pg-iam-bootstrap.log" 2>&1 \
      || die "the role bootstrap failed (logs/pg-iam-bootstrap.log)"
    mkdir -p "$ROOT/data"
    touch "$ROOT/data/ALLOW_EMPTY_DATABASE"
    sed -i '/^DATABASE_URL=/d' "$ROOT/backend.env"
    cat >>"$ROOT/backend.env" <<EOF
PG_IAM_AUTH=true
PG_HOST=127.0.0.1
PG_PORT=$PG_PORT
PG_DATABASE=termag
PG_USERNAME=application
PG_SSLMODE=disable
TERMAG_DATA_DIR=$ROOT/data
EOF
    if [ -z "$FAKE_AWS" ]; then
      # The signer presigns locally and only needs well-formed credentials.
      printf 'AWS_REGION=%s\nAWS_ACCESS_KEY_ID=AKIAE2EPGIAM\nAWS_SECRET_ACCESS_KEY=e2e\n' "$AWS_REGION_E2E" >>"$ROOT/backend.env"
    fi
    dbpush_extra=("PG_USERNAME=migration" "DB_PUSH_MODE=additive")
  fi

  if [ -n "$FAKE_AWS" ]; then
    mkdir -p "$ROOT/floci/data"
    if [ "$FLOCI_MODE" = docker ]; then
      # One container per stack, named for the root and labelled with it, so
      # down.sh removes exactly this one (fakes/floci.sh docker-rm). Children
      # run with the stack's HOME, which holds no Docker context: the daemon
      # this shell's docker talks to is named outright.
      local name="termag-e2e-floci-${ROOT##*.}" docker_host
      docker_host=${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null || true)}
      printf '%s\n' "$name" >"$ROOT/floci/container"
      { printf 'FLOCI_CONTAINER=%q\n' "$name"; printf 'FLOCI_IMAGE=%q\n' "$FLOCI_IMAGE"
        printf 'FLOCI_PORT=%q\n' "$AWS_PORT"; printf 'FLOCI_REGION=%q\n' "$AWS_REGION_E2E"
        printf 'DOCKER_HOST=%q\n' "$docker_host"; } >"$ROOT/floci/docker.env"
      if ! docker image inspect "$FLOCI_IMAGE" >/dev/null 2>&1; then
        log "pulling $FLOCI_IMAGE"
        docker pull "$FLOCI_IMAGE" >"$ROOT/logs/floci-pull.log" 2>&1 || die "could not pull $FLOCI_IMAGE (logs/floci-pull.log)"
      fi
      log "starting floci (fake AWS) in Docker as $name on 127.0.0.1:$AWS_PORT"
      start_daemon floci "$ROOT/floci" env -i "${base_env[@]}" "DOCKER_HOST=$docker_host" \
        bash "$fakes_dir/floci.sh" docker-run "$ROOT"
    else
      local floci
      floci=$(E2E_CACHE_DIR=$CACHE_DIR bash "$fakes_dir/floci.sh" fetch) || die "could not fetch Floci"
      log "starting floci (fake AWS) on 127.0.0.1:$AWS_PORT"
      # ec2.mock keeps the EC2 API but runs no Docker-backed instances and no
      # metadata server, which would otherwise listen on *:9169.
      start_daemon floci "$ROOT/floci" env -i "${base_env[@]}" "FLOCI_STORAGE_PERSISTENT_PATH=$ROOT/floci/data" \
        "$floci" -Dquarkus.http.host=127.0.0.1 "-Dquarkus.http.port=$AWS_PORT" \
        "-Dfloci.default-region=$AWS_REGION_E2E" "-Djava.io.tmpdir=$ROOT/tmp" \
        -Dfloci.services.ec2.mock=true
    fi
    wait_http "http://127.0.0.1:$AWS_PORT/_floci/health" floci
    if [ -n "$AWS_SEED" ]; then
      log "seeding floci with $AWS_SEED"
      env -i "${base_env[@]}" "PATH=$fakes_dir:$PATH" "E2E_AWS_URL=http://127.0.0.1:$AWS_PORT" "E2E_AWS_REGION=$AWS_REGION_E2E" \
        bash "$AWS_SEED" >"$ROOT/logs/aws-seed.log" 2>&1 || die "E2E_AWS_SEED failed (logs/aws-seed.log)"
    fi
    if [ -n "$SPACES" ]; then
      log "creating the spaces bucket and KMS alias in floci"
      env -i "${base_env[@]}" "E2E_AWS_URL=http://127.0.0.1:$AWS_PORT" "E2E_AWS_REGION=$AWS_REGION_E2E" \
        bash "$fakes_dir/spaces.sh" seed "http://127.0.0.1:$FRONTEND_PORT" "http://localhost:$FRONTEND_PORT" \
        >>"$ROOT/logs/aws-seed.log" 2>&1 || die "could not seed the spaces bucket (logs/aws-seed.log)"
    fi
    if [ -n "$CREDENTIAL_STORE" ]; then
      log "creating the credential store's KMS key in floci"
      env -i "${base_env[@]}" "E2E_AWS_URL=http://127.0.0.1:$AWS_PORT" bash "$fakes_dir/credential-store.sh" seed-aws \
        >>"$ROOT/backend.env" 2>>"$ROOT/logs/aws-seed.log" || die "could not seed the credential store key (logs/aws-seed.log)"
    fi
    cat >>"$ROOT/backend.env" <<EOF
AWS_REGION=$AWS_REGION_E2E
AWS_ACCESS_KEY_ID=e2e
AWS_SECRET_ACCESS_KEY=e2e
AWS_ENDPOINT_URL=http://127.0.0.1:$AWS_PORT
EOF
  fi

  if [ -n "$FAKE_BEDROCK" ]; then
    log "starting the Bedrock runtime stub on 127.0.0.1:$BEDROCK_PORT"
    start_daemon bedrock "$fakes_dir" env -i "${base_env[@]}" "E2E_BEDROCK_PORT=$BEDROCK_PORT" \
      "E2E_BEDROCK_INVOCATION_LOG=$ROOT/logs/bedrock-invocations.jsonl" node bedrock-stub.mjs
    wait_http "http://127.0.0.1:$BEDROCK_PORT/_e2e/calls" bedrock
  fi

  if [ -n "$CLAUDE_GATEWAY_TF" ]; then
    log "rendering the Claude gateway from $CLAUDE_GATEWAY_TF"
    bash "$fakes_dir/claude-gateway.sh" render "$CLAUDE_GATEWAY_TF" "$ROOT/claude-gateway" \
      "$ENVOY_PORT" "$CHECKS_ALB_PORT" "$BEDROCK_PORT" "$GITHUB_PORT" "$STS_PORT" "$ROOT/tls/ca.pem" \
      >"$ROOT/logs/claude-gateway-render.log" 2>&1 \
      || die "could not render the Claude gateway (logs/claude-gateway-render.log)"
    log "starting the STS stub (the gateway's caller proof) on 127.0.0.1:$STS_PORT"
    start_daemon sts "$fakes_dir" env -i "${base_env[@]}" "E2E_STS_PORT=$STS_PORT" \
      "E2E_STS_KEYS=$GATEWAY_KEY_ID=e2e-fake-secret=$GATEWAY_ROLE" node sts-stub.mjs
    wait_http "http://127.0.0.1:$STS_PORT/_e2e/calls" sts
    { cat "$ROOT/claude-gateway/backend.env"
      echo "CLAUDE_GATEWAY_URL=https://localhost:$CLAUDE_GW_PORT"
      # What terraform gives the backend: the gateway's task role is the one
      # caller of the gateway's checks (Claude and GitHub).
      echo "GATEWAY_AUTHZ_ALLOWED_CALLER_ARNS=arn:aws:iam::000000000000:role/$GATEWAY_ROLE"
      echo "GATEWAY_AUTHZ_STS_URL=http://127.0.0.1:$STS_PORT"
      # Where boxes reach the broker: the gateway's GitHub front on 443, which
      # gh needs, through the relay fakes_after_backend starts.
      [ -n "$BROKER_443" ] && echo "GITHUB_BROKER_URL=https://localhost"
      # The MCP broker's own host on the same ALB, and the one loopback
      # upstream the backend lets a connector name.
      if [ -n "$FAKE_MCP" ]; then
        echo "MCP_BROKER_URL=https://localhost:$MCP_GW_PORT"
        echo "MCP_UPSTREAM_TEST_ALLOW=localhost:$MCP_PORT"
      fi
    } >>"$ROOT/backend.env"
  fi
  if [ -n "$FAKE_MCP" ]; then
    # The backend runs OAuth discovery and token calls against the stub's https,
    # signed by the stack's CA. Process env: Node reads it before dotenv.
    tls_certs
    backend_extra+=("NODE_EXTRA_CA_CERTS=$ROOT/tls/ca.pem")
  fi

  if [ -n "$EC2_LAUNCH" ]; then
    local launch_env=("${base_env[@]}" "E2E_FLOCI_URL=http://127.0.0.1:$AWS_PORT" "E2E_EC2_PORT=$EC2_PORT" "AWS_REGION=$AWS_REGION_E2E")
    log "registering a box image and turning box provisioning on"
    env -i "${launch_env[@]}" node "$fakes_dir/ec2-launcher.mjs" setup "$ROOT" >>"$ROOT/backend.env" \
      || die "the EC2 launch fake's setup failed"
    log "starting the EC2 launch fake on 127.0.0.1:$EC2_PORT"
    start_daemon ec2-launch "$fakes_dir" env -i "${launch_env[@]}" node ec2-launcher.mjs serve "$ROOT"
    for _ in $(seq 1 40); do port_in_use "$EC2_PORT" && break; sleep 0.25; done
    port_in_use "$EC2_PORT" || die "the EC2 launch fake did not listen on $EC2_PORT (logs/ec2-launch.log)"
  fi

  if [ -n "$FAKE_GITHUB" ] && [ -n "$DOTFILES_REPO" ] && [ -z "$REAL_GITHUB" ]; then
    # A box's git reaches the stub for github.com, so the stub serves the
    # dotfiles repository: fetched once, anonymously, as a public repo.
    local slug=${DOTFILES_REPO#https://github.com/}
    slug=${slug%.git}
    local bare="$ROOT/github/$slug.git"
    if [ ! -d "$bare" ]; then
      log "mirroring $DOTFILES_REPO into the GitHub stub (an anonymous fetch)"
      mkdir -p "$(dirname "$bare")"
      env -i "${base_env[@]}" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_TERMINAL_PROMPT=0 \
        git clone -q --bare -- "$DOTFILES_REPO" "$bare" >>"$ROOT/logs/github.log" 2>&1 \
        || die "could not fetch $DOTFILES_REPO anonymously; a private dotfiles repo needs E2E_REAL_GITHUB=1"
      : >"$bare/termag-e2e-public"
    fi
  fi
  if [ -n "$REAL_GITHUB" ]; then
    real_github_helper
  fi

  if [ -n "$FAKE_GITHUB" ]; then
    # E2E_GITHUB_MIRROR="owner/name=<checkout> ...": local checkouts the stub
    # serves as public repositories, at their current branch, so a box can
    # clone a real repository (termag itself, for its .termag/environment.json).
    local pair slug src mirror
    for pair in ${E2E_GITHUB_MIRROR:-}; do
      slug=${pair%%=*} src=${pair#*=}
      case $slug in */*) ;; *) die "E2E_GITHUB_MIRROR: '$pair' is not owner/name=<checkout>" ;; esac
      mirror="$ROOT/github/$slug.git"
      [ -d "$mirror" ] && continue
      log "mirroring $src into the GitHub stub as $slug"
      mkdir -p "$(dirname "$mirror")"
      git clone -q --bare -- "$src" "$mirror" >>"$ROOT/logs/github.log" 2>&1 || die "could not mirror $src"
      : >"$mirror/termag-e2e-public"
    done
    log "starting the api.github.com stub on 127.0.0.1:$GITHUB_PORT"
    start_daemon github "$fakes_dir" env -i "${base_env[@]}" "E2E_GITHUB_PORT=$GITHUB_PORT" "E2E_GITHUB_ROOT=$ROOT/github" node github-stub.mjs
    wait_http "http://127.0.0.1:$GITHUB_PORT/meta" github
    # NODE_OPTIONS has to be in the process env: dotenv runs after preloads.
    backend_extra+=("NODE_OPTIONS=--require $fakes_dir/github-redirect.cjs" "E2E_GITHUB_URL=http://127.0.0.1:$GITHUB_PORT"
      "ASK_GITHUB_GIT_URL=http://127.0.0.1:$GITHUB_PORT/_github.com"
      # The stub's repositories are e2e-org's: one of the stack's orgs, so an environment may name them
      # (backend services/environments.ts reposOutsideOrgs).
      "GITHUB_REPO_ORGS=${GITHUB_REPO_ORGS:-e2e-org,example-org,example-team}")
    # The box gh stub runs the real gh only for a host in E2E_REAL_GH_HOSTS, so gh can be driven through the
    # stack's broker while every other host, GitHub's included, is refused.
    real_gh=$(command -v gh || true)
    [ -n "$real_gh" ] && box_extra+=("E2E_REAL_GH=$real_gh")
    # The one host the real gh may run for: the GitHub broker's listener on this machine, when the stack has one.
    [ -n "$BROKER_443" ] && box_extra+=("E2E_REAL_GH_HOSTS=localhost")
  fi
  # A stand-in box runs as you, on your machine: what a dotfiles repository
  # runs on a claim is not confined to the box's HOME (deploy/termag-hook-run,
  # TERMAG_DOTFILES_NO_SCRIPTS).
  [ -n "$DOTFILES_SCRIPTS" ] || box_extra+=(TERMAG_DOTFILES_NO_SCRIPTS=1)

  # The pool size is the box-warm-pool-size flag, which falls back to 5; the
  # stack pins it (AUTH_MODE=local) so a launch-enabled stack holds no pool
  # unless E2E_WARM_POOL asks for one.
  if [ -n "$WARM_POOL" ]; then
    printf 'WARM_POOL_TARGET_SIZE=%s\nWARM_POOL_RECONCILE_SECONDS=%s\n' "$WARM_POOL" "$WARM_POOL_TICK" >>"$ROOT/backend.env"
  elif [ -n "$EC2_LAUNCH" ]; then
    printf 'WARM_POOL_TARGET_SIZE=0\n' >>"$ROOT/backend.env"
  fi
  if [ -n "$FLAGS" ]; then printf "TERMAG_FLAGS='%s'\n" "$FLAGS" >>"$ROOT/backend.env"; fi

  if [ -n "$BACKEND_ENV_EXTRA" ]; then
    { echo "# appended from E2E_BACKEND_ENV=$BACKEND_ENV_EXTRA"; cat "$BACKEND_ENV_EXTRA"; echo; } >>"$ROOT/backend.env"
  fi
}

# After the schema sync, before the backend: the start-up guard cloud-init runs.
fakes_after_schema() {
  [ -n "$PG_IAM" ] || return 0
  (cd "$repo/backend" && env -i "${backend_env[@]}" node_modules/.bin/tsx src/scripts/dbGuard.ts) >"$ROOT/logs/db-guard.log" 2>&1 \
    || die "db:guard refused (logs/db-guard.log)"
}

# After the backend is up: the nginx pair in front of it.
fakes_after_backend() {
  box_front_door="ws 127.0.0.1 $PORT"
  if [ -n "$OVERLAP" ]; then
    # The same command as the backend's, on another port; ctl.sh starts it.
    local argv green=${GREEN_PORT:-$((PORT + 3))}
    mapfile -d '' argv <"$ROOT/cmds/backend"
    printf '%s\0' "${argv[@]:0:3}" "PORT=$green" "${argv[@]:3}" >"$ROOT/cmds/backend-green"
    box_front_door="ws 127.0.0.1 $PORT,$green"
  fi
  if [ -n "$PG_IAM" ]; then
    local who
    who=$(env -i "${base_env[@]}" ${PG_LIB:+"LD_LIBRARY_PATH=$PG_LIB"} "$PG_BIN/psql" -X -At -h 127.0.0.1 -p "$PG_PORT" -U termag -d termag \
      -c "SELECT string_agg(DISTINCT usename, ',') FROM pg_stat_activity WHERE datname = 'termag' AND usename <> 'termag'")
    [ "$who" = application ] || die "pg-iam: expected the backend's connections as application, saw '$who'"
  fi
  [ -n "$FAKE_TLS" ] || return 0

  local t="$ROOT/tls" n="$ROOT/nginx"
  mkdir -p "$n/tmp"
  tls_certs

  # The real gateway and proxy snippet, re-pointed at the e2e ports. Each
  # substitution must match, so an edit to deploy/nginx fails here loudly.
  cp "$repo/deploy/nginx/termag-proxy.conf" "$n/termag-proxy.conf"
  sed -e "s#listen 3040 default_server#listen 127.0.0.1:$GATEWAY_PORT default_server#" \
      -e "s#listen 3040;#listen 127.0.0.1:$GATEWAY_PORT;#" \
      -e "s#/etc/nginx/snippets/termag-proxy.conf#$n/termag-proxy.conf#" \
      -e "s#include /srv/termag/apps/\*/nginx.conf;##" \
      -e "s#127.0.0.1:3100#127.0.0.1:$PORT#" \
      -e "s#/var/log/nginx/#$ROOT/logs/nginx-#" \
      "$repo/deploy/nginx/termag-gateway.conf" >"$n/gateway.conf"
  if ! grep -q "listen 127.0.0.1:$GATEWAY_PORT" "$n/gateway.conf" || ! grep -q "127.0.0.1:$PORT;" "$n/gateway.conf" \
     || ! grep -q "$n/termag-proxy.conf" "$n/gateway.conf" || grep -q 'include /srv/termag' "$n/gateway.conf" \
     || grep -q '/var/log/nginx' "$n/gateway.conf" || grep -qE '^[^#]*listen 3040' "$n/gateway.conf"; then
    die "deploy/nginx/termag-gateway.conf no longer matches what scripts/e2e/fakes/fakes.sh rewrites"
  fi
  sed -e "s#listen 3041;#listen 127.0.0.1:$CHECKS_PORT;#" \
      -e "s#/etc/nginx/snippets/termag-proxy.conf#$n/termag-proxy.conf#" \
      -e "s#127.0.0.1:3100#127.0.0.1:$PORT#" \
      "$repo/deploy/nginx/termag-checks.conf" >"$n/checks.conf"
  if ! grep -q "listen 127.0.0.1:$CHECKS_PORT;" "$n/checks.conf" || [ "$(grep -c "127.0.0.1:$PORT;" "$n/checks.conf")" != "$(grep -c '127.0.0.1:3100;' "$repo/deploy/nginx/termag-checks.conf")" ] \
     || grep -q '/etc/nginx/snippets' "$n/checks.conf"; then
    die "deploy/nginx/termag-checks.conf no longer matches what scripts/e2e/fakes/fakes.sh rewrites"
  fi
  # Two TLS fronts. The first stands in for the ALB boxes dial wss:// through
  # (terraform#27627), which lands on :3040 and so never serves the check
  # routes; like the ALB's own access log, its log is not the gateway's. The
  # second is terraform's internal checks ALB: only /termag/internal/* goes to
  # the real :3041 listener, anything else is the ALB's fixed 404.
  cat >"$n/tls.conf" <<EOF
server {
    listen 127.0.0.1:$TLS_PORT ssl;
    server_name localhost;
    access_log $ROOT/logs/nginx-alb-access.log;
    ssl_certificate $t/server.pem;
    ssl_certificate_key $t/server.key;
    client_max_body_size 200m;
    proxy_headers_hash_bucket_size 128;
    location ^~ /termag/internal/ {
        return 404;
    }
    location /termag {
        proxy_pass http://127.0.0.1:$PORT;
        include $n/termag-proxy.conf;
    }
}
server {
    listen 127.0.0.1:$CHECKS_ALB_PORT ssl;
    server_name localhost;
    ssl_certificate $t/server.pem;
    ssl_certificate_key $t/server.key;
    client_max_body_size 8m;
    location /termag/internal/ {
        proxy_pass http://127.0.0.1:$CHECKS_PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
    }
    location / {
        default_type application/json;
        return 404 '{"message":"Not a termag check route"}';
    }
}
EOF
  if [ -n "$CLAUDE_GATEWAY_TF" ]; then
    # The gateway's internal ALB: TLS in front of Envoy.
    cat >>"$n/tls.conf" <<EOF
server {
    listen 127.0.0.1:$CLAUDE_GW_PORT ssl;
    server_name localhost;
    ssl_certificate $t/server.pem;
    ssl_certificate_key $t/server.key;
    location / {
        proxy_pass http://127.0.0.1:$ENVOY_PORT;
        proxy_http_version 1.1;
        proxy_buffering off;
        proxy_read_timeout 900s;
    }
}
# The same ALB's host rule for the GitHub broker: streams both ways, as the
# ALB does, so a large push or clone is not held here.
server {
    listen 127.0.0.1:$GITHUB_GW_PORT ssl;
    server_name localhost;
    ssl_certificate $t/server.pem;
    ssl_certificate_key $t/server.key;
    client_max_body_size 0;
    location / {
        proxy_pass http://127.0.0.1:$((ENVOY_PORT + 2));
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_request_buffering off;
        proxy_buffering off;
        proxy_read_timeout 900s;
    }
}
EOF
  fi
  if [ -n "$FAKE_MCP" ]; then
    # The same ALB's host rule for the MCP broker; streams, as the ALB does.
    cat >>"$n/tls.conf" <<EOF
server {
    listen 127.0.0.1:$MCP_GW_PORT ssl;
    server_name localhost;
    ssl_certificate $t/server.pem;
    ssl_certificate_key $t/server.key;
    client_max_body_size 0;
    location / {
        proxy_pass http://127.0.0.1:$((ENVOY_PORT + 6));
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_request_buffering off;
        proxy_buffering off;
        proxy_read_timeout 900s;
    }
}
EOF
  fi
  cat >"$n/nginx.conf" <<EOF
daemon off;
worker_processes 1;
pid $n/nginx.pid;
error_log $ROOT/logs/nginx-error.log;
events {}
http {
    access_log $ROOT/logs/nginx-access.log;
    client_body_temp_path $n/tmp/body;
    proxy_temp_path $n/tmp/proxy;
    fastcgi_temp_path $n/tmp/fastcgi;
    uwsgi_temp_path $n/tmp/uwsgi;
    scgi_temp_path $n/tmp/scgi;
    include $n/gateway.conf;
    include $n/checks.conf;
    include $n/tls.conf;
}
EOF
  log "starting nginx: gateway on 127.0.0.1:$GATEWAY_PORT, checks listener on 127.0.0.1:$CHECKS_PORT, box TLS front on localhost:$TLS_PORT, checks ALB on localhost:$CHECKS_ALB_PORT"
  start_daemon nginx "$n" env -i "${base_env[@]}" /usr/sbin/nginx -p "$n" -c "$n/nginx.conf" -e "$ROOT/logs/nginx-error.log"
  wait_http "http://127.0.0.1:$GATEWAY_PORT/termag/health" nginx
  curl -sf --cacert "$t/ca.pem" -o /dev/null "https://localhost:$TLS_PORT/termag/health" \
    || die "the TLS listener does not answer (logs/nginx-error.log)"
  box_front_door="wss localhost $TLS_PORT"
  if [ -n "$CLAUDE_GATEWAY_TF" ]; then
    local envoy
    envoy=$(E2E_CACHE_DIR=$CACHE_DIR bash "$fakes_dir/envoy.sh" fetch) || die "could not fetch Envoy"
    log "starting the Claude gateway (Envoy) on 127.0.0.1:$ENVOY_PORT, TLS front on localhost:$CLAUDE_GW_PORT"
    # The task role's credentials in production; any key signs for the stub.
    start_daemon claude-gateway "$ROOT/claude-gateway" env -i "${base_env[@]}" \
      "AWS_ACCESS_KEY_ID=$GATEWAY_KEY_ID" AWS_SECRET_ACCESS_KEY=e2e-fake-secret AWS_EC2_METADATA_DISABLED=true \
      "$envoy" -c envoy.yaml --disable-hot-restart --log-level warn
    wait_http "http://127.0.0.1:$ENVOY_PORT/healthz" claude-gateway
    wait_http "http://127.0.0.1:$((ENVOY_PORT + 2))/healthz" claude-gateway
    wait_http "http://127.0.0.1:$((ENVOY_PORT + 5))/healthz" claude-gateway
    if [ -f "$ROOT/claude-gateway/mcp-port" ]; then wait_http "http://127.0.0.1:$((ENVOY_PORT + 6))/healthz" claude-gateway; fi
  fi
  if [ -n "$FAKE_MCP" ]; then
    log "starting the MCP server stub on https://localhost:$MCP_PORT/mcp, broker front on localhost:$MCP_GW_PORT"
    start_daemon mcp "$fakes_dir" env -i "${base_env[@]}" "E2E_MCP_PORT=$MCP_PORT" \
      "E2E_MCP_CERT=$t/server.pem" "E2E_MCP_KEY=$t/server.key" "E2E_MCP_REQUIRE=authorization=Bearer e2e-mcp-secret" \
      node mcp-upstream.mjs
    for _ in $(seq 1 40); do curl -sf --cacert "$t/ca.pem" -o /dev/null "https://localhost:$MCP_PORT/_e2e/calls" && break; sleep 0.25; done
    curl -sf --cacert "$t/ca.pem" -o /dev/null "https://localhost:$MCP_PORT/_e2e/calls" || die "the MCP server stub does not answer (logs/mcp.log)"
  fi
  if [ -n "$BROKER_443" ]; then
    log "starting the GitHub broker relay on 127.0.0.1:443 -> the gateway's GitHub front (from 127.0.0.2)"
    start_daemon broker-relay "$here" env -i "${base_env[@]}" node box-network.mjs 443 "$GITHUB_GW_PORT"
    for _ in $(seq 1 40); do port_in_use 443 && break; sleep 0.25; done
    port_in_use 443 || die "the broker relay did not listen on 443 (logs/broker-relay.log)"
  fi
  # git (libcurl) and gh (Go) ignore CURL_CA_BUNDLE.
  box_extra+=("NODE_EXTRA_CA_CERTS=$t/ca.pem" "CURL_CA_BUNDLE=$t/ca.pem" "GIT_SSL_CAINFO=$t/ca.pem" "SSL_CERT_FILE=$t/ca.pem")
}

# Per box, before its agent starts. $1 = box name, $2 = box dir.
fakes_box() {
  local name=$1 box=$2
  # E2E_TMUX_FAULTS: box.sh's tmux wrapper reads this file before each call.
  if [ -n "$TMUX_FAULTS" ]; then : >"$box/tmux-fault"; fi
  if [ -n "$FAKE_CODEX_GENUI" ]; then
    install -m 0755 "$fakes_dir/codex-genui" "$box/bin/codex"
  fi
  if [ -n "${E2E_CODEX_CLAUDE_BIN:-}" ]; then
    ln -sf "$E2E_CODEX_CLAUDE_BIN" "$box/bin/codex"
    install -d -m 700 "$box/home/.config/termag"
    install -m 600 "$ROOT/fireworks-fixture.json" "$box/home/.config/termag/fireworks.json"
  fi
  [ -n "$CLAUDE_BIN" ] && ln -sf "$CLAUDE_BIN" "$box/bin/claude"
  if [ -n "$CLAUDE_KEYCHAINS" ]; then mkdir -p "$box/home/Library" && ln -sfn "$CLAUDE_KEYCHAINS" "$box/home/Library/Keychains"; fi
  [ -n "$FAKE_CLAUDE" ] && install -m 0755 "$fakes_dir/claude" "$box/bin/claude" \
    && install -m 0644 "$fakes_dir/claude-bedrock.mjs" "$box/bin/claude-bedrock.mjs" \
    && install -m 0644 "$fakes_dir/claude-stream.mjs" "$box/bin/claude-stream.mjs" \
    && install -m 0644 "$fakes_dir/claude-json.mjs" "$box/bin/claude-json.mjs" \
    && install -m 0644 "$fakes_dir/claude-sdk.mjs" "$box/bin/claude-sdk.mjs" \
    && install -m 0644 "$fakes_dir/claude-auth.mjs" "$box/bin/claude-auth.mjs"
  # The desktop threads' Claude (the SDK-mode stand-in under the box's t3
  # server) runs the user's hooks as Claude Code does, so the box gets what
  # packer/scripts/setup.sh gives a real one: deploy/claude-settings.json as
  # ~/.claude/settings.json (credentials-apply merges into it) and
  # termag-status where those hooks call it. Only with E2E_T3: no other
  # stand-in mode reads hooks.
  if [ -n "$FAKE_CLAUDE" ] && [ -n "$T3" ]; then
    mkdir -p "$box/home/.claude" "$box/home/.local/bin"
    [ -e "$box/home/.claude/settings.json" ] || install -m 0644 "$repo/deploy/claude-settings.json" "$box/home/.claude/settings.json"
    install -m 0755 "$repo/deploy/termag-status" "$box/home/.local/bin/termag-status"
  fi
  if [ -n "$FAKE_CLAUDE" ] && [ -n "$CLAUDE_SIGNED_IN" ]; then
    mkdir -p "$box/home/.claude"
    node -e '
      const fs = require("fs"); const f = process.argv[1];
      let s = {}; try { s = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
      if (!s.apiKeyHelper) { s.apiKeyHelper = "echo e2e-gateway"; fs.writeFileSync(f, JSON.stringify(s, null, 2) + "\n"); }
    ' "$box/home/.claude/settings.json"
  fi
  if [ -n "$FAKE_GITHUB" ]; then
    # The stand-in gh, with the stub's URL in place of its placeholder, and its stub client beside it.
    sed "s|@E2E_GITHUB_URL@|http://127.0.0.1:$GITHUB_PORT|" "$fakes_dir/gh" >"$box/bin/gh" && chmod 0755 "$box/bin/gh"
    install -m 0644 "$fakes_dir/gh-stub.mjs" "$box/bin/gh-stub.mjs"
    fakes_box_github_gitconfig "$box/etc/gitconfig"
  fi
  # The agent announces asks only where the real runner is (it greps the file
  # for its phases), as termag-reconcile installs it on a box image.
  if [ -n "${ASK_RUNNER:-}" ]; then
    mkdir -p "$box/home/.local/bin"
    install -m 0755 "$repo/deploy/termag-subagent-run" "$box/home/.local/bin/termag-subagent-run"
  fi
  local warm=
  grep -q '"warm": true' "$box/home/.termag/agent.config.json" && warm=1
  if [ -z "$PANE_CLONE" ] || [ -n "$warm" ]; then fakes_units_box "$name" "$box"; fi
  if [ -z "$PANE_CLONE" ]; then fakes_clone_box "$box"; fi
  if [ -n "$warm" ]; then fakes_warm_box "$box"; fi
  return 0
}

# Where a box's git reaches GitHub (E2E_FAKE_GITHUB), in its system gitconfig
# $1. box.sh runs again for every start of the box: set, don't pile up.
fakes_box_github_gitconfig() {
  local cfg=$1 stub="http://127.0.0.1:$GITHUB_PORT/_github.com/"
  git config -f "$cfg" --unset-all "url.$stub.insteadOf" 2>/dev/null || true
  git config -f "$cfg" --unset-all "url.$stub.pushInsteadOf" 2>/dev/null || true
  if [ -n "${POOL_BROKER_CA:-}" ]; then
    # E2E_POOL_BROKER_CA: fetches go through the broker block termag-credentials writes (an environment pool box
    # writes it before claim, fakes/pool-broker.mjs stands in for the broker on https://localhost), so the stub's own
    # rewrite, which would win a tie, is left out for them, and the stand-in's certificate is trusted.
    git config -f "$cfg" http.https://localhost/.sslCAInfo "$POOL_BROKER_CA"
  elif [ -n "$REAL_GITHUB" ]; then
    # Clones and fetches go to github.com, with your credentials through the
    # box's environment (real_github_helper); a push goes to the stub, which
    # has none of your repositories.
    git config -f "$cfg" --add "url.$stub.pushInsteadOf" https://github.com/
  else
    # Every github.com URL form, fetches as well as pushes: a box never reaches the real github.com.
    git config -f "$cfg" "url.$stub.insteadOf" https://github.com/
    git config -f "$cfg" --add "url.$stub.insteadOf" git@github.com:
    git config -f "$cfg" --add "url.$stub.insteadOf" ssh://git@github.com/
    git config -f "$cfg" --add "url.$stub.insteadOf" http://github.com/
    # GitHub's other forms: ssh on a port (22, or 443 on ssh.github.com), the git protocol, git+ssh, www and a trailing dot.
    local u
    for u in ssh://git@github.com:22/ ssh://git@github.com:443/ ssh://git@ssh.github.com/ ssh://git@ssh.github.com:443/ \
      git@ssh.github.com: https://www.github.com/ http://www.github.com/ https://github.com./ \
      git://github.com/ ssh://github.com/ git+ssh://git@github.com/ ssh+git://git@github.com/; do
      git config -f "$cfg" --add "url.$stub.insteadOf" "$u"
    done
  fi
  # ssh reads the keys of your passwd entry, not the box's HOME: a push
  # over ssh would be yours.
  git config -f "$cfg" --add "url.$stub.pushInsteadOf" git@github.com:
  git config -f "$cfg" --add "url.$stub.pushInsteadOf" ssh://git@github.com/
}

# The termag units a box's agent starts with `systemctl --user` run through a
# stand-in (fakes/systemctl), from a checkout at ~/src/termag whose deploy/
# files are the repo's, as a baked box image has them.
fakes_units_box() {
  local name=$1 box=$2 real_sc
  real_sc=$(command -v systemctl || echo /usr/bin/systemctl)
  case $real_sc in "$box"/*) real_sc=/usr/bin/systemctl ;; esac
  {
    echo '#!/usr/bin/env bash'
    printf 'E2E_UNIT_DIR=%q E2E_UNIT_STATE=%q E2E_UNIT_PIDS=%q E2E_BOX=%q E2E_REAL_SYSTEMCTL=%q exec bash %q "$@"\n' \
      "$repo/deploy" "$box/home/.termag/.e2e-systemctl" "$ROOT/pids" "$name" "$real_sc" "$fakes_dir/systemctl"
  } >"$box/bin/systemctl"
  chmod 0755 "$box/bin/systemctl"
  mkdir -p "$box/home/src/termag/deploy"
}

# The durable clone (termag-project-clone@.service, agent/project-clone.js):
# the agent advertises project-clone-v1 once the unit is there, so a project
# from a repository clones beside its directory and reports cloning, then
# ready or failed, as on a box image, instead of being typed into the agent
# pane. Without a GitHub broker (it is the Claude gateway's) nothing will ever
# deliver GitHub to the box, which is what github.skip says: the box's own git
# config (the stub, or with E2E_REAL_GITHUB your credentials) is its way to
# GitHub, and the clone need not wait for a delivery.
fakes_clone_box() {
  local box=$1 co="$1/home/src/termag"
  ln -sfn "$repo/deploy/termag-project-clone" "$co/deploy/termag-project-clone"
  ln -sfn "$repo/agent" "$co/agent"
  # E2E_POOL_BROKER_CA has a broker (fakes/pool-broker.mjs): no skip, or termag-credentials would write no broker block.
  if [ -z "$GITHUB_BROKER" ] && [ -z "${POOL_BROKER_CA:-}" ]; then
    mkdir -p "$box/home/.config/termag"
    : >"$box/home/.config/termag/github.skip"
  fi
}

# A warm-pool box (the launch fake saw buildWarmCloudInit's user data): what a
# baked box image gives it and a stand-in has not. The on-warm and on-claim
# units run from the checkout fakes_units_box made, whose on-warm.d is the e2e
# one (a deployment's own hooks may clone and pull images). With the GitHub
# stub, github.com is the stub for its git, so a claim can clone
# e2e-org/dotfiles.
fakes_warm_box() {
  local co="$1/home/src/termag/deploy"
  mkdir -p "$co/on-warm.d"
  ln -sfn "$repo/deploy/termag-hook-run" "$co/termag-hook-run"
  install -m 0755 "$fakes_dir/on-warm.d/"*.sh "$co/on-warm.d/"
}

# OpenSSH's StrictModes refuses a path with a group/world-writable directory
# or one owned by someone else anywhere above it, which /tmp is.
strict_modes_ok() {
  local d=$1 uid
  uid=$(id -u)
  while [ "$d" != / ]; do
    local owner mode
    owner=$(stat -c %u "$d"); mode=$(stat -c %a "$d")
    { [ "$owner" = 0 ] || [ "$owner" = "$uid" ]; } || return 1
    (( (8#$mode & 8#022) == 0 )) || return 1
    d=$(dirname "$d")
  done
}

# After the boxes up.sh starts are running: wait for the launched ones, then
# one sshd per box.
fakes_after_boxes() {
  local b
  if [ -n "$EC2_LAUNCH" ]; then
    # Not seq: with E2E_EC2_BOXES=0, BSD seq (macOS) prints 1 and 0.
    for ((b = 1; b <= EC2_BOXES; b++)); do
      for _ in $(seq 1 120); do [ -f "$ROOT/pids/box-$b.pid" ] && break; sleep 0.25; done
      [ -f "$ROOT/pids/box-$b.pid" ] || die "box-$b was not launched (logs/ec2-launch.log, logs/backend.log)"
    done
  fi
  [ -n "$FAKE_SSHD" ] || return 0
  local s="$ROOT/sshd" i
  mkdir -p "$s"
  ssh-keygen -q -t ed25519 -N '' -f "$s/host_key"
  for i in $(seq 1 "$BOXES"); do
    local name="box-$i" box="$ROOT/boxes/box-$i" port=$((SSH_PORT_BASE + i)) strict=yes
    mkdir -m 700 "$box/home/.ssh"
    touch "$box/home/.ssh/authorized_keys"; chmod 600 "$box/home/.ssh/authorized_keys"
    if ! strict_modes_ok "$box/home/.ssh"; then
      strict=no
      [ "$i" = 1 ] && log "sshd: StrictModes off, the root's parents are group/world-writable (use a 0700 TMPDIR to turn it on)"
    fi
    # Logins land on the box, not the machine: its HOME, PATH and tmux server.
    # shellcheck disable=SC2016
    printf '#!/bin/sh\ncd %q\nexport HOME=%q PATH=%q SHELL=/bin/bash TERMAG_E2E_ROOT=%q\n[ -n "$SSH_ORIGINAL_COMMAND" ] && exec /bin/bash -c "$SSH_ORIGINAL_COMMAND"\nexec /bin/bash -l\n' \
      "$box/home" "$box/home" "$(box_path "$box" "$ROOT")" "$ROOT" >"$s/$name-login"
    chmod 0755 "$s/$name-login"
    cat >"$s/$name.conf" <<EOF
Port $port
ListenAddress 127.0.0.1
HostKey $s/host_key
PidFile $s/$name.pid
AuthorizedKeysFile $box/home/.ssh/authorized_keys
StrictModes $strict
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
ForceCommand $s/$name-login
EOF
    start_daemon "sshd-$name" "$s" env -i "${base_env[@]}" /usr/sbin/sshd -D -e -f "$s/$name.conf"
  done
  for i in $(seq 1 "$BOXES"); do
    local port=$((SSH_PORT_BASE + i)) ok=
    for _ in $(seq 1 40); do port_in_use "$port" && { ok=1; break; }; sleep 0.25; done
    [ -n "$ok" ] || die "sshd for box-$i did not listen on $port (logs/sshd-box-$i.log)"
  done
}

fakes_summary() {
  [ -n "$FAKE_AWS" ] && echo "  aws       http://127.0.0.1:$AWS_PORT  (Floci, region $AWS_REGION_E2E$([ "$FLOCI_MODE" = docker ] && printf ', in Docker as %s' "$(cat "$ROOT/floci/container")"); scripts/e2e/fakes/aws.sh)"
  [ -n "$FAKE_GITHUB" ] && echo "  github    http://127.0.0.1:$GITHUB_PORT  (api.github.com stub; backend fetches are redirected)"
  [ -n "$FAKE_TLS" ] && echo "  tls       wss://localhost:$TLS_PORT (boxes, through the box network), gateway http://127.0.0.1:$GATEWAY_PORT, CA $ROOT/tls/ca.pem"
  [ -n "$FAKE_SSHD" ] && echo "  sshd      box-N on 127.0.0.1:$((SSH_PORT_BASE + 1))..$((SSH_PORT_BASE + BOXES))"
  [ -n "$FAKE_CLAUDE" ] && echo "  claude    stand-in CLI on every box (claude -p: one Bedrock turn through the gateway settings)"
  [ -n "$FAKE_BEDROCK" ] && echo "  bedrock   http://127.0.0.1:$BEDROCK_PORT  (Bedrock runtime stub; invocation log logs/bedrock-invocations.jsonl)"
  [ -n "$CLAUDE_GATEWAY_TF" ] && echo "  claude-gw https://localhost:$CLAUDE_GW_PORT -> Envoy 127.0.0.1:$ENVOY_PORT (from $CLAUDE_GATEWAY_TF; access log logs/claude-gateway.log)"
  [ -n "$FAKE_MCP" ] && echo "  mcp       broker https://localhost:$MCP_GW_PORT -> Envoy 127.0.0.1:$((ENVOY_PORT + 6)); server stub https://localhost:$MCP_PORT/mcp (Bearer e2e-mcp-secret; /_e2e/calls)"
  [ "$EC2_BOXES" -gt 0 ] && echo "  ec2 boxes box-1..box-$EC2_BOXES registered as kind=ec2${EC2_LAUNCH:+, started by the launch fake}"
  [ -n "$EC2_LAUNCH" ] && echo "  ec2       launch fake on 127.0.0.1:$EC2_PORT, so Add box works; scripts/e2e/ctl.sh ec2 bake|clear|no-agent|agent"
  [ -n "$REAL_GITHUB" ] && echo "  real gh   boxes clone and fetch from github.com with your own git credentials (read only; pushes go to the stub)"
  [ -n "$DOTFILES_REPO" ] && echo "  dotfiles  $DOTFILES_REPO, applied on a warm-pool claim$([ -n "${DOTFILES_SCRIPTS:-}" ] && printf ', its install script run' || printf ', nothing from it run (links only)')"
  local try_dotfiles=
  [ -n "$FAKE_GITHUB" ] && [ -z "$REAL_GITHUB" ] && [ -z "$DOTFILES_REPO" ] && try_dotfiles="; public dotfiles repo https://github.com/e2e-org/dotfiles"
  [ -n "$WARM_POOL" ] && echo "  warm pool $WARM_POOL box(es), reconciled every ${WARM_POOL_TICK}s$try_dotfiles"
  [ -z "$PANE_CLONE" ] && echo "  clones    durable, through termag-project-clone@ on each box (E2E_PANE_CLONE=1 types them into the agent pane)"
  [ -n "$ASK_RUNNER" ] && echo "  asks      every box has deploy/termag-subagent-run, so it takes asks from its first connect"
  [ -n "$T3" ] && echo "  t3        every box's agent can run $(sed -n 's/^T3_COMMAND=//p' "$ROOT/stack.env")"
  [ -n "$CLAUDE_BIN" ] && echo "  claude    $CLAUDE_BIN on every box's PATH (your own Claude login)"
  [ -n "$FLAGS" ] && echo "  flags     $FLAGS (TERMAG_FLAGS)"
  [ -n "$TMUX_FAULTS" ] && echo "  faults    scripts/e2e/ctl.sh fault box-N hang|attach-delay=S|off"
  [ -n "$PG_IAM" ] && echo "  pg-iam    backend as application, db:push as migration, through the IAM-token path (logs/db-push.log, logs/db-guard.log)"
  return 0
}
