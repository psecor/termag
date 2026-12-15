#!/usr/bin/env bash
# `make operaton-up`: a local Operaton, the Agent processes engine, from
# #2635's operaton/compose.yaml, on
# 127.0.0.1:18080, next to the e2e stack (docs/e2e-stack.md).
#
# The REST user's password is a local throwaway, made once and kept in
# $OPERATON_LOCAL_ENV (default ~/.cache/termag-operaton/env, mode 600) with
# the lines the backend, the e2e stack and the integration tests read:
#   OPERATON_URL, OPERATON_REST_PASSWORD, TERMAG_TEST_OPERATON_URL.
# Prints the file's path, never the password.
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"
envfile="${OPERATON_LOCAL_ENV:-$HOME/.cache/termag-operaton/env}"
url=http://127.0.0.1:18080

command -v docker >/dev/null || { echo "operaton-up: docker is not installed" >&2; exit 1; }
if [[ ! -s "$envfile" ]]; then
  mkdir -p "$(dirname "$envfile")"
  # The engine's policy: 10+ characters, mixed case, a digit and a symbol.
  # Hex plus `Aa1-` meets it and needs no escaping in a URL.
  pw="$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')Aa1-"
  (umask 077; cat >"$envfile" <<ENV
OPERATON_URL=$url
OPERATON_REST_PASSWORD=$pw
TERMAG_TEST_OPERATON_URL=http://termag:$pw@127.0.0.1:18080
ENV
  )
fi
# shellcheck disable=SC1090
. "$envfile"

echo "operaton-up: building and starting operaton/compose.yaml (the first build takes a few minutes)"
OPERATON_ADMIN_PASSWORD="$OPERATON_REST_PASSWORD" docker compose -f "$repo/operaton/compose.yaml" up -d --build >/dev/null

for _ in $(seq 1 90); do
  [[ "$(curl -s -o /dev/null -w '%{http_code}' "$url/actuator/health")" == 200 ]] && break
  sleep 2
done
# No connection is curl exiting non-zero with 000, which `set -e` would stop
# on before the message below; `|| true` keeps the 000.
code="$(curl -s -o /dev/null -w '%{http_code}' -u "termag:$OPERATON_REST_PASSWORD" "$url/engine-rest/version" || true)"
case "$code" in
  200) ;;
  401)
    # The REST user keeps the password its database was created with, so the
    # data is fine; only the credentials differ.
    echo "operaton-up: the running engine has another password (started by hand?)." >&2
    echo "  To keep its data, put that password in $envfile (OPERATON_REST_PASSWORD and TERMAG_TEST_OPERATON_URL), then run this again." >&2
    echo "  To start over instead, \`make operaton-down\` drops its database, deployments and history." >&2
    exit 1 ;;
  *) echo "operaton-up: the engine never answered (HTTP $code); see \`docker compose -f operaton/compose.yaml logs operaton\`" >&2; exit 1 ;;
esac

echo "operaton-up: Operaton $(curl -s -u "termag:$OPERATON_REST_PASSWORD" "$url/engine-rest/version" | sed 's/.*"version":"\([^"]*\)".*/\1/') on $url"
echo "  credentials and URLs: $envfile"
echo "  integration tests:    set -a; . $envfile; set +a; cd backend && npm test -- src/services/agentProcesses"
echo "  the e2e stack:        make e2e-up E2E_OPERATON=1"
echo "  stop (drops its data): make operaton-down"
