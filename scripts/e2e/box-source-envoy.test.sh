#!/usr/bin/env bash
# A box token works only from its own box (backend/src/services/boxSourceBinding.ts),
# through the gateway's real Envoy, rendered from a example-org/terraform
# checkout as production renders it. curl plays the internal ALB: it sends the
# X-Forwarded-For the ALB would, the box's own entries first and the address
# the ALB accepted the connection from last. The check is the backend's own
# binding (bindGatewayAllow) behind a stub decision: tmag_a is box A
# (10.0.1.10), tmag_b box B (10.0.2.20). It pins both halves: which address
# Envoy hands every listener's check as x-termag-source-ip, and that the
# backend allows box A's token from box A and refuses it from box B, whatever
# box B writes in its own headers.
#
#   scripts/e2e/box-source-envoy.test.sh <terraform checkout>
#
# BOX_SOURCE_MODE (enforce by default, or log-only) is the flag's value.
# Needs terraform (or E2E_TERRAFORM), openssl, node, curl, jq, and backend's
# node_modules (npm ci in backend/).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
tf_repo=$(cd "${1:?usage: box-source-envoy.test.sh <terraform checkout>}" && pwd)
module="$tf_repo/projects/termag/root-modules/orchestrator/modules/claude-gateway/envoy-config"
grep -q x-termag-source-ip "$module/main.tf" || { echo "SKIP: $tf_repo's checks carry no x-termag-source-ip"; exit 0; }
terraform=${E2E_TERRAFORM:-terraform}
mode=${BOX_SOURCE_MODE:-enforce}
P=${E2E_BOX_SOURCE_TEST_PORT:-29180}
AUTHZ=$((P + 10)) GH=$((P + 2)) MCP=$((P + 6)) FW=$((P + 7))
work=$(mktemp -d)
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; if [ -n "${E2E_KEEP:-}" ]; then echo "kept $work"; else rm -rf "$work"; fi; }
trap cleanup EXIT

fail=0
check() { # name want got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: want [$2] got [$3]"; fail=1; fi
}

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=box-source-test-ca \
  -keyout "$work/ca.key" -out "$work/ca.pem" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=localhost \
  -keyout "$work/srv.key" -out "$work/srv.csr" 2>/dev/null
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\n' >"$work/ext.cnf"
openssl x509 -req -in "$work/srv.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -CAcreateserial -days 1 \
  -extfile "$work/ext.cnf" -out "$work/srv.pem" 2>/dev/null

cat >"$work/main.tf" <<TF
module "cfg" {
  source                = "$module"
  listen_port           = $P
  admin_port            = $((P + 1))
  github_listen_port    = $GH
  caller_proof_port     = $((P + 3))
  sts_signer_port       = $((P + 4))
  mcp_listen_port       = $MCP
  fireworks_listen_port = $FW
  orchestrator_host     = "localhost"
  orchestrator_port     = $AUTHZ
  system_ca_file        = "$work/ca.pem"
  bedrock_region        = "us-east-2"
  bedrock_host          = "127.0.0.1"
  bedrock_port          = 1
  bedrock_tls           = false
  models                = { default = { profile = "us.test-model-v1", foundation = "test-model-v1" } }
  sts                   = { host = "127.0.0.1:1", port = 1, tls = false }
  fireworks             = { api_host = "127.0.0.1", port = 1, tls = false }
}
TF
( cd "$work" && "$terraform" init -input=false >/dev/null && echo 'module.cfg.yaml' | "$terraform" console | sed '1d;$d' >"$work/envoy.yaml" ) || true
grep -q '"name": "claude_gateway"' "$work/envoy.yaml" 2>/dev/null || { echo "rendering the envoy-config module failed"; exit 1; }

# The orchestrator's check: a stub decision (the token names the box), then
# the backend's own binding, as routes/gatewayCheck.ts runs it after an allow.
cat >"$work/authz.ts" <<TS
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { bindGatewayAllow } from '$repo/backend/src/services/boxSourceBinding';
const [cert, key, port, mode] = process.argv.slice(2);
const boxes: Record<string, any> = {
  'box-a': { id: 'box-a', name: 'a', kind: 'ec2', userId: 'u1', ec2InstanceId: 'i-a', region: 'us-east-2', privateIp: '10.0.1.10', user: null },
  'box-b': { id: 'box-b', name: 'b', kind: 'ec2', userId: 'u2', ec2InstanceId: 'i-b', region: 'us-east-2', privateIp: '10.0.2.20', user: null },
};
const seen: unknown[] = [];
createServer({ cert: readFileSync(cert), key: readFileSync(key) }, async (req, res) => {
  if (req.url === '/_calls') { res.end(JSON.stringify(seen)); return; }
  const tag = (req.url ?? '').split('/')[3] ?? '?';
  seen.push({ check: tag, source: req.headers['x-termag-source-ip'] ?? null });
  const tok = /^Bearer (\S+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? req.headers['x-api-key'];
  const instance = tok === 'tmag_a' ? 'box-a' : tok === 'tmag_b' ? 'box-b' : null; // gitleaks:allow
  if (!instance) { res.writeHead(401, { 'content-type': 'application/json' }).end('{"message":"Unknown or revoked box token"}'); return; }
  const allow = { 'x-termag-user': boxes[instance].userId, 'x-termag-instance': instance };
  const bound = await bindGatewayAllow(tag.toUpperCase(), allow, req.headers, {
    mode: async () => mode as any, refresh: async () => undefined, log: l => console.log(l), now: Date.now,
  }, async id => boxes[id] ?? null);
  if (!bound.ok) {
    console.log(\`[\${tag.toUpperCase()}] -> 403 \${bound.audit}\`);
    res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ message: bound.message }));
    return;
  }
  res.writeHead(200, allow).end();
}).listen(Number(port), '127.0.0.1');
TS
tsx="$repo/backend/node_modules/.bin/tsx"
[ -x "$tsx" ] || { echo "no $tsx: run npm ci in backend/"; exit 1; }
"$tsx" "$work/authz.ts" "$work/srv.pem" "$work/srv.key" "$AUTHZ" "$mode" >"$work/authz.log" 2>&1 & pids+=($!)
envoy=$(bash "$here/fakes/envoy.sh" fetch)
FIREWORKS_API_KEY=fw APP_API_KEY=cf AWS_ACCESS_KEY_ID=AKIATEST AWS_SECRET_ACCESS_KEY=test AWS_EC2_METADATA_DISABLED=true \
  "$envoy" -c "$work/envoy.yaml" --disable-hot-restart --log-level warn >"$work/envoy.log" 2>&1 & pids+=($!)
for _ in $(seq 1 60); do curl -sf "http://127.0.0.1:$P/healthz" >/dev/null 2>&1 && break; sleep 0.25; done
curl -sf "http://127.0.0.1:$P/healthz" >/dev/null || { cat "$work/envoy.log"; echo "Envoy did not start"; exit 1; }
for _ in $(seq 1 40); do curl -sk "https://localhost:$AUTHZ/_calls" >/dev/null 2>&1 && break; sleep 0.25; done

code() { curl -s -o "$work/body" -w '%{http_code}' "$@"; }
last_source() { curl -sk "https://localhost:$AUTHZ/_calls" | jq -r '.[-1].source'; }
CLAUDE="http://127.0.0.1:$P/termag/auth-check"

echo "--- box A's token from box A (the ALB appended 10.0.1.10)"
echo "\$ curl -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.1.10' \$GATEWAY/termag/auth-check"
got=$(code -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.1.10' "$CLAUDE"); echo "$got $(cat "$work/body")"
check "allowed" 204 "$got"
check "the check saw box A's address" 10.0.1.10 "$(last_source)"

echo "--- box A's token copied to box B (the ALB appended 10.0.2.20)"
echo "\$ curl -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.2.20' \$GATEWAY/termag/auth-check"
got=$(code -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.2.20' "$CLAUDE"); echo "$got $(cat "$work/body")"
if [ "$mode" = enforce ]; then check "refused" 403 "$got"; check "…saying why" true "$(jq -r '.message | test("works only from its own box")' "$work/body")"
else check "allowed (log-only)" 204 "$got"; fi

echo "--- box B forging its way in: its own X-Forwarded-For, x-envoy-external-address and x-termag-source-ip naming box A"
echo "\$ curl -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.1.10, 10.0.2.20' -H 'X-Envoy-External-Address: 10.0.1.10' -H 'X-Termag-Source-Ip: 10.0.1.10' \$GATEWAY/termag/auth-check"
got=$(code -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.1.10, 10.0.2.20' -H 'X-Envoy-External-Address: 10.0.1.10' \
  -H 'X-Termag-Source-Ip: 10.0.1.10' "$CLAUDE"); echo "$got $(cat "$work/body")"
check "the check saw the ALB's entry, not box B's" 10.0.2.20 "$(last_source)"
[ "$mode" = enforce ] && check "refused" 403 "$got"

echo "--- box B's own token from box B"
got=$(code -H 'Authorization: Bearer tmag_b' -H 'X-Forwarded-For: 10.0.1.10, 10.0.2.20' "$CLAUDE")
check "allowed" 204 "$got"

echo "--- every listener's check carries the address (box B, token A)"
H=(-H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.1.10, 10.0.2.20' -H 'X-Termag-Source-Ip: 10.0.1.10')
code "${H[@]}" "http://127.0.0.1:$FW/fireworks/auth-check" >/dev/null
check "fireworks" 10.0.2.20 "$(last_source)"
code "${H[@]}" "http://127.0.0.1:$GH/api/v3/user" >/dev/null
check "github" 10.0.2.20 "$(last_source)"
code "${H[@]}" -X POST -H 'content-type: application/json' -d '{}' "http://127.0.0.1:$MCP/c/c1" >/dev/null
check "mcp" 10.0.2.20 "$(last_source)"
check "only box A's own request carried box A's address" 1 "$(curl -sk "https://localhost:$AUTHZ/_calls" | jq '[.[] | select(.source == "10.0.1.10")] | length')"

echo "--- the orchestrator's log"
cat "$work/authz.log"
check "no token in it" "" "$(grep -E 'tmag_a|tmag_b' "$work/authz.log" || true)" # gitleaks:allow

exit $fail
