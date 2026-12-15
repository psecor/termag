#!/usr/bin/env bash
# Auto mode's server-side classifier review through the gateway's Claude
# listener: the Envoy
# config rendered from a example-org/terraform checkout
# (modules/claude-gateway/envoy-config, as production renders it, with
# production's claude-models.json), a stub of the orchestrator's check, and the
# fake Bedrock (fakes/bedrock-stub.mjs). Claude Code sends the review's request
# as an `anthropic_beta` body field (and may send an anthropic-beta header)
# paired with a `safeguards` body field, and Bedrock answers with
# `safeguard_results` keyed by tool-use ids, in the final message_delta when
# streaming. Both are open lists. This pins that the gateway passes both
# directions through unchanged: the request body byte for byte (Envoy buffers
# it only to sign it), the header, and the response, JSON or event stream.
# A gateway change that strips or rewrites any of it would silently send every
# Bedrock auto-mode session to the billed client-side classifier.
#
#   scripts/e2e/claude-gateway-safeguards.test.sh <terraform checkout>
#
# Needs terraform (or E2E_TERRAFORM), openssl, node, curl, jq, sha256sum.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tf_repo=$(cd "${1:?usage: claude-gateway-safeguards.test.sh <terraform checkout>}" && pwd)
orch="$tf_repo/projects/termag/root-modules/orchestrator"
module="$orch/modules/claude-gateway/envoy-config"
terraform=${E2E_TERRAFORM:-terraform}
P=${E2E_SAFEGUARDS_TEST_PORT:-29280}
AUTHZ=$((P + 10)) BR=$((P + 11))
work=$(mktemp -d)
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; if [ -n "${E2E_KEEP:-}" ]; then echo "kept $work"; else rm -rf "$work"; fi; }
trap cleanup EXIT

fail=0
check() { # name want got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: want [$2] got [$3]"; fail=1; fi
}

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=sg-test-ca \
  -keyout "$work/ca.key" -out "$work/ca.pem" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=localhost \
  -keyout "$work/srv.key" -out "$work/srv.csr" 2>/dev/null
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\n' >"$work/ext.cnf"
openssl x509 -req -in "$work/srv.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -CAcreateserial -days 1 \
  -extfile "$work/ext.cnf" -out "$work/srv.pem" 2>/dev/null

cat >"$work/main.tf" <<TF
module "cfg" {
  source              = "$module"
  listen_port         = $P
  admin_port          = $((P + 1))
  github_listen_port  = $((P + 2))
  caller_proof_port   = $((P + 3))
  sts_signer_port     = $((P + 4))
  mcp_listen_port     = $((P + 6))
  orchestrator_host   = "localhost"
  orchestrator_port   = $AUTHZ
  system_ca_file      = "$work/ca.pem"
  bedrock_region      = "us-east-2"
  bedrock_host        = "127.0.0.1"
  bedrock_port        = $BR
  bedrock_tls         = false
  models              = jsondecode(file("$orch/claude-models.json")).models
  sts                 = { host = "127.0.0.1:1", port = 1, tls = false }
}
TF
( cd "$work" && "$terraform" init -input=false >/dev/null && echo 'module.cfg.yaml' | "$terraform" console | sed '1d;$d' >"$work/envoy.yaml" ) || true
grep -q 'bedrock' "$work/envoy.yaml" 2>/dev/null || { echo "rendering the envoy-config module failed"; exit 1; }

# The orchestrator's check: tmag_good is a managed box with the gateway on.
cat >"$work/authz.mjs" <<'JS'
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
const [cert, key, port] = process.argv.slice(2);
createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
  if (req.url === '/_ready') { res.end('ok'); return; }
  if (req.headers.authorization === 'Bearer tmag_good') { res.writeHead(200, { 'x-termag-user': 'u1', 'x-termag-instance': 'i1', 'x-termag-email': 'a@example.com' }).end(); return; }
  res.writeHead(401, { 'content-type': 'application/json' }).end('{"message":"Unknown or revoked box token"}');
}).listen(Number(port), '127.0.0.1');
JS
node "$work/authz.mjs" "$work/srv.pem" "$work/srv.key" "$AUTHZ" >"$work/authz.log" 2>&1 & pids+=($!)
E2E_BEDROCK_PORT=$BR node "$here/fakes/bedrock-stub.mjs" >"$work/bedrock.log" 2>&1 & pids+=($!)
envoy=$(bash "$here/fakes/envoy.sh" fetch)
AWS_ACCESS_KEY_ID=AKIATEST AWS_SECRET_ACCESS_KEY=test AWS_EC2_METADATA_DISABLED=true APP_API_KEY=x \
  "$envoy" -c "$work/envoy.yaml" --disable-hot-restart --log-level warn >"$work/envoy.log" 2>&1 & pids+=($!)
for _ in $(seq 1 60); do curl -sf "http://127.0.0.1:$P/healthz" >/dev/null 2>&1 && curl -sf --cacert "$work/ca.pem" "https://localhost:$AUTHZ/_ready" >/dev/null 2>&1 && curl -sf "http://127.0.0.1:$BR/_e2e/calls" >/dev/null 2>&1 && break; sleep 0.5; done
curl -sf "http://127.0.0.1:$P/healthz" >/dev/null || { cat "$work/envoy.log"; echo "Envoy did not start"; exit 1; }

kept() { curl -s "http://127.0.0.1:$BR/_e2e/safeguards"; }
# Decodes an AWS event stream to its JSON events, one per line.
events() {
  node -e '
    const b = require("fs").readFileSync(process.argv[1]); let o = 0;
    while (o + 12 <= b.length) {
      const total = b.readUInt32BE(o), hl = b.readUInt32BE(o + 4);
      const payload = JSON.parse(b.subarray(o + 12 + hl, o + total - 4).toString());
      console.log(Buffer.from(payload.bytes, "base64").toString()); o += total;
    }' "$1"
}

# A checked action's follow-up request, in the InvokeModel body shape Claude
# Code sends Bedrock: the review's beta and request ride in the body. The
# values are stand-ins (the real ones change with releases, and the lists are
# open), with escapes, a non-ASCII character and odd spacing so any re-encoding
# shows in the bytes.
TOOL=toolu_01SafeguardsE2EaBcDeFgHiJ
cat >"$work/body.json" <<JSON
{"anthropic_version":"bedrock-2023-05-31","anthropic_beta":["e2e-server-review-2026-11-19","e2e-unknown-beta"],
 "max_tokens":16,
 "messages":[{"role":"user","content":"run ls"},
   {"role":"assistant","content":[{"type":"tool_use","id":"$TOOL","name":"Bash","input":{"command":"ls"}}]},
   {"role":"user","content":[{"type":"tool_result","tool_use_id":"$TOOL","content":"ok"}]}],
 "safeguards":{"e2e_opaque":[1, "café é", {"nested":true}],"e2e_future_field":null}  }
JSON
sent_sha=$(sha256sum <"$work/body.json" | cut -d' ' -f1)
for profile in $(jq -r '.models[].profile' "$orch/claude-models.json"); do
  for op in invoke invoke-with-response-stream; do
    echo "--- $op $profile"
    before=$(kept | jq length)
    status=$(curl -s -o "$work/resp" -w '%{http_code}' -X POST "http://127.0.0.1:$P/model/$profile/$op" \
      -H 'Authorization: Bearer tmag_good' -H 'content-type: application/json' \
      -H 'anthropic-beta: e2e-server-review-2026-11-19,e2e-unknown-beta' --data-binary @"$work/body.json")
    check "200 through the gateway" 200 "$status"
    got=$(kept | jq -c '.[-1]')
    check "Bedrock got the call" "$((before + 1)) $op" "$(kept | jq length) $(jq -r .op <<<"$got")"
    check "the request body reached Bedrock byte for byte" "$sent_sha" "$(jq -r .bodySha256 <<<"$got")"
    check "anthropic_beta unchanged" "$(jq -c .anthropic_beta "$work/body.json")" "$(jq -r .body <<<"$got" | jq -c .anthropic_beta)"
    check "safeguards unchanged" "$(jq -c .safeguards "$work/body.json")" "$(jq -r .body <<<"$got" | jq -c .safeguards)"
    check "the anthropic-beta header unchanged" "e2e-server-review-2026-11-19,e2e-unknown-beta" "$(jq -r .anthropicBetaHeader <<<"$got")"
    check "the response reached the client byte for byte" "$(jq -r .responseSha256 <<<"$got")" "$(sha256sum <"$work/resp" | cut -d' ' -f1)"
    if [ "$op" = invoke ]; then results=$(jq -c .safeguard_results "$work/resp")
    else results=$(events "$work/resp" | jq -sc 'map(select(.type == "message_delta")) | last | .delta.safeguard_results'); fi
    check "safeguard_results came back, keyed by the request's tool-use id" \
      "{\"$TOOL\":{\"decision\":\"allow\",\"source\":\"fake Bedrock\",\"e2e_future_field\":{\"n\":1}}}" "$results"
  done
done

echo "--- the review rides only on allowed calls"
check "no box token: the check's 401, nothing reaches Bedrock" "401 $(kept | jq length)" \
  "$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$P/model/$(jq -r '.models.sonnet.profile' "$orch/claude-models.json")/invoke" --data-binary @"$work/body.json") $(kept | jq length)"

[ $fail = 0 ] && echo "ALL PASSED" || { echo "FAILURES"; exit 1; }
