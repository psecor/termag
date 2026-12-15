#!/usr/bin/env bash
# Exercise GenUI through the Simple UI composer, browser history and action handler.
set -euo pipefail
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
work=$(mktemp -d)
export TMPDIR=$work
export E2E_PORT=${E2E_TEST_PORT:-3970} E2E_FRONTEND_PORT=${E2E_TEST_FRONTEND_PORT:-6004} E2E_PG_PORT=${E2E_TEST_PG_PORT:-55469} E2E_BOXES=1
export E2E_FAKE_CODEX_GENUI=1 E2E_FAKE_CLAUDE=1
export E2E_FLAGS='{"chat-generative-ui-enabled":true,"chat-generative-ui-hint-enabled":true,"chat-codex-enabled":true}'
trap 'bash "$here/down.sh"; rm -rf "$work"' EXIT
bash "$here/up.sh"
node "$here/codex-genui.mjs" "http://localhost:$E2E_FRONTEND_PORT/termag"
