#!/usr/bin/env bash
# End-to-end check of the agent process pages ("The
# process and instance pages") on a real local stack and a real Operaton: a
# process with a question whose 15-second deadline takes the default is
# created, proposed and deployed through the API, an instance is started and
# left to time out, and a browser checks the instance page's path (the
# question amber, the steps before and after it green, the wait blue), the
# process page and the file view's laid-out diagram, and saves a screenshot
# of each (scripts/e2e/agent-process-pages.mjs). Runs on its own ports and
# TMPDIR, beside any stack that is up.
#
# GitHub is the stack's stub (E2E_FAKE_GITHUB). Needs `make operaton-up` first. Run: bash scripts/e2e/agent-process-pages.test.sh
# (or make e2e-test-agent-process-pages); E2E_SHOTS=<dir> keeps the screenshots.
set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
WORK=$(mktemp -d)
export TMPDIR=$WORK
export E2E_PORT=${E2E_TEST_PORT:-3980} E2E_FRONTEND_PORT=${E2E_TEST_FRONTEND_PORT:-6014} E2E_PG_PORT=${E2E_TEST_PG_PORT:-55479} \
  E2E_AWS_PORT=${E2E_TEST_AWS_PORT:-4596} E2E_GITHUB_PORT=${E2E_TEST_GITHUB_PORT:-4697} E2E_FAKE_GITHUB=1 \
  E2E_BOXES=1 E2E_OPERATON=1 E2E_FAKE_AWS=1 E2E_SPACES=1 \
  E2E_FLAGS='{"agent-processes-enabled":true}'
[ -n "${E2E_KEEP:-}" ] || trap 'bash "$here/down.sh" >/dev/null 2>&1; rm -rf "$WORK"' EXIT

if ! bash "$here/up.sh" >"$WORK/up.log" 2>&1; then
  cat "$WORK/up.log"
  echo "FAIL: up.sh"
  exit 1
fi
echo "ok:   up.sh brought the stack up, with Operaton"

# The stack seeds no project: the driver makes the process's project with psql on this port.
export E2E_PSQL_PORT=$E2E_PG_PORT
node "$here/agent-process-pages.mjs" "http://localhost:$E2E_FRONTEND_PORT/termag" \
  "$here/../../backend/src/services/agentProcesses/testdata/review.bpmn" "${E2E_SHOTS:-$WORK/shots}" \
  || { echo "FAIL: agent-process-pages.mjs"; tail -40 "$WORK"/termag-e2e.*/logs/backend.log 2>/dev/null; exit 1; }
