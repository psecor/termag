#!/usr/bin/env bash
# The spike's portability check, kept for every Operaton version bump:
# the compiled BPMN must still deploy on
# Flowable after only its vendor extensions are rewritten, so the runner-up
# stays a real fallback. Starts flowable-rest + Postgres in a throwaway compose
# project, deploys, and removes everything again.
#
#   operaton/local/portability.sh
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
project=termag-operaton-portability
trap 'docker compose -p "$project" -f "$work/compose.yaml" down -v >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

# Local throwaway credentials, for this container only.
cat >"$work/compose.yaml" <<'EOF'
services:
  pg:
    image: postgres:17
    environment: { POSTGRES_USER: flowable, POSTGRES_PASSWORD: local-throwaway, POSTGRES_DB: flowable }
  flowable:
    image: flowable/flowable-rest:8.0.0
    depends_on: [pg]
    ports: ["127.0.0.1:18082:8080"]
    environment:
      SPRING_DATASOURCE_URL: jdbc:postgresql://pg:5432/flowable
      SPRING_DATASOURCE_USERNAME: flowable
      SPRING_DATASOURCE_PASSWORD: local-throwaway
      SPRING_DATASOURCE_DRIVER-CLASS-NAME: org.postgresql.Driver
      FLOWABLE_REST_APP_ADMIN_USER-ID: rest-admin
      FLOWABLE_REST_APP_ADMIN_PASSWORD: local-throwaway
EOF

python3 -I "$here/testdata/flowable/convert.py" "$here/testdata/security_patch.bpmn" "$work/security_patch.bpmn20.xml"
echo "== converted: $(grep -c '<bpmndi:' "$work/security_patch.bpmn20.xml") DI elements carried over, $(grep -c 'operaton' "$work/security_patch.bpmn20.xml" || true) operaton references left"

docker compose -p "$project" -f "$work/compose.yaml" up -d --quiet-pull >/dev/null 2>&1
base=http://127.0.0.1:18082/flowable-rest
auth=(-u rest-admin:local-throwaway)
echo "== waiting for Flowable"
for _ in $(seq 1 90); do
  curl -fsS "${auth[@]}" "$base/service/management/engine" >/dev/null 2>&1 && break
  sleep 2
done
curl -fsS "${auth[@]}" "$base/service/management/engine"; echo

echo "== deploy the DMN, then the BPMN"
curl -fsS "${auth[@]}" -F "file=@$here/testdata/flowable/intake_rules.dmn" "$base/dmn-api/dmn-repository/deployments" \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print("dmn deployment", d["id"])'
curl -fsS "${auth[@]}" -F "file=@$work/security_patch.bpmn20.xml" "$base/service/repository/deployments" \
  | python3 -c 'import json,sys; d=json.load(sys.stdin); print("bpmn deployment", d["id"], d["name"])'
curl -fsS "${auth[@]}" "$base/service/repository/process-definitions?key=security_patch" \
  | python3 -c 'import json,sys; d=json.load(sys.stdin)["data"]; assert d, "no definition"; print("deployed:", d[0]["key"], "v%s" % d[0]["version"], d[0]["name"])'
echo "OK: the compiled BPMN still runs on Flowable"
