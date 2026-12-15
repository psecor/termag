#!/usr/bin/env bash
# Run an ordinary Simple UI Claude chat on the installed Codex app-server against a local native proxy.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d)
export TMPDIR=$work
export E2E_PORT=${E2E_TEST_PORT:-4990} E2E_FRONTEND_PORT=${E2E_TEST_FRONTEND_PORT:-6015} E2E_PG_PORT=${E2E_TEST_PG_PORT:-55480} E2E_BOXES=1
export E2E_CODEX_CLAUDE_BIN=${CODEX_BIN:-$(command -v codex)} E2E_FAKE_CLAUDE=1 E2E_EC2_BOXES=1
export E2E_FLAGS='{"chat-codex-enabled":true,"chat-codex-migration-enabled":true,"chat-generative-ui-enabled":true,"chat-handoff-ui-enabled":true,"fireworks-models":{"models":[{"id":"accounts/fireworks/routers/fixture","label":"Fireworks Fixture","context":64000}]}}'
trap 'bash "$here/down.sh"; rm -rf "$work"' EXIT
bash "$here/up.sh"
node "$here/codex-claude-chat.mjs" "http://localhost:$E2E_FRONTEND_PORT/termag"
