#!/usr/bin/env bash
# Smoke test for a running termag Operaton: health,
# REST auth on, and a deploy of the spike's process definition. CI runs it
# against operaton/compose.yaml on every PR that touches operaton/; run it by
# hand before a version bump merges, and against a scratch environment.
#
#   OPERATON_URL=http://127.0.0.1:18080 OPERATON_ADMIN_PASSWORD=... operaton/local/smoke.sh
#
# Exits non-zero on the first check that fails. Prints no credentials.
set -euo pipefail

url="${OPERATON_URL:-http://127.0.0.1:18080}"
user="${OPERATON_ADMIN_USER:-termag}"
: "${OPERATON_ADMIN_PASSWORD:?set OPERATON_ADMIN_PASSWORD}"
here="$(cd "$(dirname "$0")/.." && pwd)"
auth=(-u "$user:$OPERATON_ADMIN_PASSWORD")

fail() { echo "FAIL: $*" >&2; exit 1; }
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

echo "== waiting for $url/actuator/health"
for _ in $(seq 1 60); do
  [[ "$(code "$url/actuator/health")" == 200 ]] && break
  sleep 2
done
health="$(curl -fsS "$url/actuator/health")" || fail "health never came up"
echo "$health"
for c in db processEngine jobExecutor; do
  grep -q "\"$c\":{\"status\":\"UP\"}" <<<"$health" || fail "$c is not UP"
done

echo "== REST without credentials (expect 401)"
c="$(code "$url/engine-rest/version")"; echo "$c"; [[ "$c" == 401 ]] || fail "unauthenticated call got $c"

echo "== REST with a wrong password (expect 401)"
c="$(code -u "$user:not-the-password" "$url/engine-rest/version")"; echo "$c"; [[ "$c" == 401 ]] || fail "wrong password got $c"
# The engine delays the next login of a user after a failed one
# (login-delay-max-time in configuration/production.yml caps it at 5s).
sleep 6

echo "== REST with credentials (expect 200)"
v="$(curl -fsS "${auth[@]}" "$url/engine-rest/version")" || fail "authenticated call failed"
echo "$v"

echo "== deploy the process definition (security_patch.bpmn + intake_rules.dmn)"
dep="$(curl -fsS "${auth[@]}" -X POST "$url/engine-rest/deployment/create" \
  -F deployment-name=smoke-security-patches \
  -F deployment-source=operaton-smoke \
  -F deploy-changed-only=true \
  -F "security_patch.bpmn=@$here/testdata/security_patch.bpmn" \
  -F "intake_rules.dmn=@$here/testdata/intake_rules.dmn")" || fail "deploy refused"
python3 - "$dep" <<'PY'
import json, sys
d = json.loads(sys.argv[1])
p = list((d.get("deployedProcessDefinitions") or {}).values())
r = list((d.get("deployedDecisionDefinitions") or {}).values())
print("deployment %s: %d process, %d decision definition(s)" % (d["id"], len(p), len(r)))
for x in p + r:
    print("  %s v%s historyTimeToLive=%s" % (x["key"], x["version"], x.get("historyTimeToLive")))
PY

echo "== the definition is readable back"
curl -fsS "${auth[@]}" "$url/engine-rest/process-definition/key/security_patch" \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["key"], "v%s" % d["version"], "suspended=%s" % d["suspended"], "ttl=%s days" % d["historyTimeToLive"])'

echo "OK"
