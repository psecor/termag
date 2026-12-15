#!/usr/bin/env bash
# The MCP broker's Envoy listener, rendered from a example-org/terraform
# checkout (modules/claude-gateway/envoy-config, as production renders it), run
# against a stub of the orchestrator's check and the MCP upstream stub. No
# backend or boxes: this pins Envoy's half of the contract:
# routing to the upstream the check names, header handling, the connect-time
# address check, path normalisation, the 401 rewrite, streaming, and that no
# auth header reaches a log ("No credential in a log": a sentinel in each, then
# a scan of Envoy's log; the ALBs' access logs, which the harness can't run, are
# checked in the terraform checkout).
#
#   scripts/e2e/mcp-broker-envoy.test.sh <terraform checkout>
#
# Needs terraform (or E2E_TERRAFORM), openssl, node, curl, jq.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tf_repo=$(cd "${1:?usage: mcp-broker-envoy.test.sh <terraform checkout>}" && pwd)
module="$tf_repo/projects/termag/root-modules/orchestrator/modules/claude-gateway/envoy-config"
grep -q mcp_listen_port "$module/main.tf" || { echo "SKIP: $tf_repo has no MCP broker listener"; exit 0; }
terraform=${E2E_TERRAFORM:-terraform}
P=${E2E_MCP_TEST_PORT:-28080}
AUTHZ=$((P + 10)) UP=$((P + 11)) UP2=$((P + 12)) MCP=$((P + 6))
work=$(mktemp -d)
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; if [ -n "${E2E_KEEP:-}" ]; then echo "kept $work"; else rm -rf "$work"; fi; }
trap cleanup EXIT

# Recognisable credentials: the box's token (Authorization), a cookie, a
# Proxy-Authorization and a spoofed x-termag-mcp-h-authorization from the
# client, and the upstream credential the check's allow carries.
SENT_BOX=tmag_SENTINEL_box_token_c41f07 # gitleaks:allow (test sentinel)
SENT_COOKIE=SENTINEL_cookie_c41f07
SENT_PROXY=SENTINEL_proxy_auth_c41f07
SENT_SPOOF=SENTINEL_client_mcp_h_c41f07
SENT_UP=SENTINEL_upstream_key_c41f07
# The gateway's own session token, which Envoy signs the caller proof with and sends as a header.
SENT_SESSION=SENTINEL_session_token_c41f07
SENTINELS=("$SENT_BOX" "$SENT_COOKIE" "$SENT_PROXY" "$SENT_SPOOF" "$SENT_UP" "$SENT_SESSION")

fail=0
check() { # name want got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: want [$2] got [$3]"; fail=1; fi
}

# A CA, and a localhost / 127.0.0.2 certificate for the stubs.
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=mcp-test-ca \
  -keyout "$work/ca.key" -out "$work/ca.pem" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=localhost \
  -keyout "$work/srv.key" -out "$work/srv.csr" 2>/dev/null
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:127.0.0.2\n' >"$work/ext.cnf"
openssl x509 -req -in "$work/srv.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -CAcreateserial -days 1 \
  -extfile "$work/ext.cnf" -out "$work/srv.pem" 2>/dev/null

cat >"$work/main.tf" <<TF
module "cfg" {
  source             = "$module"
  listen_port        = $P
  admin_port         = $((P + 1))
  github_listen_port = $((P + 2))
  caller_proof_port  = $((P + 3))
  sts_signer_port    = $((P + 4))
  mcp_listen_port    = $MCP
  orchestrator_host  = "localhost"
  orchestrator_port  = $AUTHZ
  system_ca_file     = "$work/ca.pem"
  bedrock_region     = "us-east-2"
  bedrock_host       = "127.0.0.1"
  bedrock_port       = 1
  bedrock_tls        = false
  models             = { default = { profile = "us.test-model-v1", foundation = "test-model-v1" } }
  sts                = { host = "127.0.0.1:1", port = 1, tls = false }
  # The upstream stub is on loopback; 127.0.0.2 stays denied.
  mcp_upstream_allowed_cidrs = ["127.0.0.1/32"]
}
TF
( cd "$work" && "$terraform" init -input=false >/dev/null && echo 'module.cfg.yaml' | "$terraform" console | sed '1d;$d' >"$work/envoy.yaml" ) || true
grep -q '"name": "mcp_broker"' "$work/envoy.yaml" 2>/dev/null || { echo "rendering the envoy-config module failed"; exit 1; }

# The orchestrator's check, for fixed
# connectors: c1 (static header, the right secret), cbad (a wrong secret, so
# the upstream answers 401), cdeny (an upstream on a denied address), cnoup (an
# allow without an upstream), cpol (c1's upstream under a tool policy that
# denies `slow`, decided by termag's own checkMcpBody on the body Envoy
# forwards), anything else 404.
cat >"$work/authz.mjs" <<'JS'
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
const { checkMcpBody } = await import(process.env.E2E_TOOL_POLICY_MODULE);
const [cert, key, port, up, up2] = process.argv.slice(2);
const seen = [];
const sentBox = process.env.E2E_SENT_BOX;
const sentUp = process.env.E2E_SENT_UP;
createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
  if (req.url === '/_calls') { res.end(JSON.stringify(seen)); return; }
  const m = /^\/termag\/internal\/mcp-authz\/c\/([^/?]+)/.exec(req.url);
  seen.push({ path: req.url, caller: Boolean(req.headers['x-termag-caller-authorization']), callerProof: Object.entries(req.headers).filter(([k]) => k === 'x-termag-caller-authorization' || k === 'x-termag-caller-x-amz-security-token').map(([, v]) => String(v)) });
  if (req.headers.authorization !== 'Bearer tmag_good' && req.headers.authorization !== `Bearer ${sentBox}`) { res.writeHead(403, { 'content-type': 'application/json' }).end('{"message":"not a box token"}'); return; }
  const meta = (id) => ({ 'x-termag-user': 'u1', 'x-termag-instance': 'i1', 'x-termag-mcp-connector': id,
    'x-termag-mcp-relink': `MCP server "${id}" is not linked. Link it at https://orchestrator.example/termag/settings/mcp?server=${id}` });
  const id = m?.[1];
  if (id === 'cpol') {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      seen.push({ policyBody: body.length });
      const bodyless = ['GET', 'HEAD', 'DELETE'].includes(req.method);
      const v = body.length === 0 && bodyless ? { ok: true }
        : body.length === 0 ? { ok: false, status: 400, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'no body' } } }
        : checkMcpBody(body, req.headers['content-encoding'], [{ deny: ['slow'] }], 'MCP server "cpol"');
      if (!v.ok) { res.writeHead(v.status, { 'content-type': 'application/json' }).end(JSON.stringify(v.body)); return; }
      res.writeHead(200, { ...meta(id), 'x-termag-mcp-upstream': `https://localhost:${up}/mcp`, 'x-termag-mcp-h-authorization': `Bearer ${sentUp}` }).end();
    });
    return;
  }
  const allow = { c1: [`https://localhost:${up}/mcp`, `Bearer ${sentUp}`], cbad: [`https://localhost:${up}/mcp`, 'Bearer wrong'],
    cdeny: [`https://127.0.0.2:${up2}/mcp`, `Bearer ${sentUp}`], cnoup: [null, `Bearer ${sentUp}`] }[id];
  if (!allow) { res.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"no such MCP connector"}'); return; }
  res.writeHead(200, { ...meta(id), ...(allow[0] ? { 'x-termag-mcp-upstream': allow[0] } : {}), 'x-termag-mcp-h-authorization': allow[1], 'x-termag-mcp-h-x-extra': 'static-extra', 'x-termag-mcp-h-x-api-key': sentUp }).end();
}).listen(Number(port), '127.0.0.1');
JS
E2E_TOOL_POLICY_MODULE="$here/../../backend/src/services/mcpToolPolicy.ts" E2E_SENT_BOX="$SENT_BOX" E2E_SENT_UP="$SENT_UP" \
  "$here/../../backend/node_modules/.bin/tsx" "$work/authz.mjs" "$work/srv.pem" "$work/srv.key" "$AUTHZ" "$UP" "$UP2" >"$work/authz.log" 2>&1 & pids+=($!)
E2E_MCP_EXPECT_API_KEY="$SENT_UP" E2E_MCP_PORT=$UP E2E_MCP_CERT=$work/srv.pem E2E_MCP_KEY=$work/srv.key E2E_MCP_REQUIRE="authorization=Bearer $SENT_UP" E2E_MCP_SLOW_MS=2000 \
  node "$here/fakes/mcp-upstream.mjs" >"$work/up.log" 2>&1 & pids+=($!)
E2E_MCP_PORT=$UP2 E2E_MCP_HOST=127.0.0.2 E2E_MCP_CERT=$work/srv.pem E2E_MCP_KEY=$work/srv.key \
  node "$here/fakes/mcp-upstream.mjs" >"$work/up2.log" 2>&1 & pids+=($!)
envoy=$(bash "$here/fakes/envoy.sh" fetch)
AWS_ACCESS_KEY_ID=AKIATEST AWS_SECRET_ACCESS_KEY=test AWS_SESSION_TOKEN=$SENT_SESSION AWS_EC2_METADATA_DISABLED=true \
  "$envoy" -c "$work/envoy.yaml" --disable-hot-restart --log-level warn >"$work/envoy.log" 2>&1 & pids+=($!)
for _ in $(seq 1 60); do curl -sf "http://127.0.0.1:$MCP/healthz" >/dev/null 2>&1 && break; sleep 0.25; done
curl -sf "http://127.0.0.1:$MCP/healthz" >/dev/null || { cat "$work/envoy.log"; echo "Envoy did not start"; exit 1; }

B="http://127.0.0.1:$MCP"
TOK=(-H 'Authorization: Bearer tmag_good')
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
init='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}'
upcalls() { curl -s "http://127.0.0.1:$UP/_e2e/calls" --cacert "$work/ca.pem" -k 2>/dev/null || curl -sk "https://localhost:$UP/_e2e/calls"; }

echo "--- routing and headers"
out=$(curl -s -D "$work/h1" "${TOK[@]}" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -H 'x-termag-mcp-h-authorization: Bearer box-injected' -H 'x-termag-mcp-upstream: https://127.0.0.2:1/x' \
  -d "$init" "$B/c/c1")
check "initialize through the broker" e2e-mcp-upstream "$(jq -r .result.serverInfo.name <<<"$out")"
check "the session id comes back" yes "$(grep -qi '^mcp-session-id: sess-' "$work/h1" && echo yes || echo no)"
calls=$(curl -sk "https://localhost:$UP/_e2e/calls")
check "the upstream saw /mcp with the check's credential" "POST /mcp true" "$(jq -r '[.[] | select(.rpc=="initialize")][0] | "\(.method) \(.path) \(.authed)"' <<<"$calls")"
check "no box token reached the upstream" false "$(jq '[.[] | .boxToken] | any' <<<"$calls")"
check "Host is the upstream's" "localhost:$UP" "$(jq -r '[.[] | select(.rpc=="initialize")][0].host' <<<"$calls")"
check "tools/list" '["echo","slow"]' "$(curl -s "${TOK[@]}" -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}' "$B/c/c1" | jq -c '[.result.tools[].name]')"
code "${TOK[@]}" "$B/c/c1/extra?x=1" >/dev/null
check "a sub-path and query map under the base" "/mcp/extra ?x=1" "$(curl -sk "https://localhost:$UP/_e2e/calls" | jq -r '.[-1] | "\(.path) \(.query)"')"

echo "--- refusals"
check "no box token: the check's 403" 403 "$(code "$B/c/c1")"
check "another connector: the check's 404" 404 "$(code "${TOK[@]}" "$B/c/someone-elses")"
check "an allow without an upstream is not routed (client header ignored)" 502 "$(code "${TOK[@]}" -H "x-termag-mcp-upstream: https://localhost:$UP/mcp" "$B/c/cnoup")"
check "a denied upstream address is refused at connect time" 403 "$(code "${TOK[@]}" -d "$init" "$B/c/cdeny")"
check "the denied upstream saw nothing" 0 "$(curl -sk "https://127.0.0.2:$UP2/_e2e/calls" | jq length)"
check "outside /c/: 404 without a check" 404 "$(code "${TOK[@]}" "$B/mcp")"

echo "--- traversal"
before=$(curl -s "https://localhost:$AUTHZ/_calls" --cacert "$work/ca.pem" | jq length)
check "/c/c1/../someone: checked as someone (404)" 404 "$(code --path-as-is "${TOK[@]}" "$B/c/c1/../someone")"
check "the check saw the normalised connector" "/termag/internal/mcp-authz/c/someone" "$(curl -s "https://localhost:$AUTHZ/_calls" --cacert "$work/ca.pem" | jq -r '.[-1].path')"
check "an encoded dot-segment is normalised too" 404 "$(code --path-as-is "${TOK[@]}" "$B/c/c1/%2e%2e/someone")"
check "an encoded slash is rejected" 400 "$(code --path-as-is "${TOK[@]}" "$B/c/c1%2F..%2Fsomeone")"
check "every check carried the caller proof" true "$(curl -s "https://localhost:$AUTHZ/_calls" --cacert "$work/ca.pem" | jq '[.[].caller] | all')"
check "an absolute-URI request still goes to the connector's upstream" 200 "$(curl -s -o /dev/null -w '%{http_code}' --request-target "http://evil.example/c/c1" "${TOK[@]}" -H 'content-type: application/json' -d "$init" "$B")"
check "…with the upstream's Host" "localhost:$UP" "$(curl -sk "https://localhost:$UP/_e2e/calls" | jq -r '.[-1].host')"
: "$before"

echo "--- OAuth metadata and 401"
check "the connector's PRM path is 404" 404 "$(code "${TOK[@]}" "$B/c/c1/.well-known/oauth-protected-resource")"
check "the root PRM path is 404" 404 "$(code "${TOK[@]}" "$B/.well-known/oauth-protected-resource/c/c1")"
check "the root AS metadata path is 404" 404 "$(code "${TOK[@]}" "$B/.well-known/oauth-authorization-server")"
body=$(curl -s -D "$work/h401" "${TOK[@]}" -H 'content-type: application/json' -d "$init" "$B/c/cbad")
check "an upstream 401 stays 401" 401 "$(awk 'NR==1{print $2}' "$work/h401")"
check "…without WWW-Authenticate" no "$(grep -qi '^www-authenticate' "$work/h401" && echo yes || echo no)"
check "…with the relink message" 'MCP server "cbad" is not linked. Link it at https://orchestrator.example/termag/settings/mcp?server=cbad' "$(jq -r .error.message <<<"$body")"

echo "--- streaming"
start=$(date +%s%N)
first=$(curl -sN "${TOK[@]}" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"slow","arguments":{}}}' "$B/c/c1" \
  | { IFS= read -r l; echo "$(( ($(date +%s%N) - start) / 1000000 )) $l"; cat >"$work/sse-rest"; })
ms=${first%% *}
check "an SSE response's first event arrives before the result (<1500 ms)" yes "$([ "$ms" -lt 1500 ] && echo yes || echo "no (${ms} ms)")"
check "…and the result follows" yes "$(grep -q 'slow: done' "$work/sse-rest" && echo yes || echo no)"
pings=$(timeout 3.5 curl -sN "${TOK[@]}" -H 'accept: text/event-stream' "$B/c/c1" | grep -c '^: ping' || true)
check "the GET stream stays open and streams (>=2 pings in 3.5 s)" yes "$([ "$pings" -ge 2 ] && echo yes || echo "no ($pings)")"

echo "--- tool policy (the check reads the body)"
if grep -q mcp_check_body_bytes "$module/main.tf"; then
  jh=(-H 'content-type: application/json' -H 'accept: application/json, text/event-stream')
  echo_call='{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"echo","arguments":{"text":"hi"}}}'
  slow_call='{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"slow","arguments":{}}}'
  check "an allowed tools/call reaches the upstream" 'echo: hi' "$(curl -s "${TOK[@]}" "${jh[@]}" -d "$echo_call" "$B/c/cpol" | jq -r '.result.content[0].text')"
  body=$(curl -s -D "$work/hpol" "${TOK[@]}" "${jh[@]}" -d "$slow_call" "$B/c/cpol")
  check "a refused tools/call is the check's 400" 400 "$(awk 'NR==1{print $2}' "$work/hpol")"
  check "…a JSON-RPC error naming the tool, with the call's id" "6 -32002 termag's policy doesn't allow slow on MCP server \"cpol\". The server's other tools still work." \
    "$(jq -r '"\(.id) \(.error.code) \(.error.message)"' <<<"$body")"
  n=$(curl -sk "https://localhost:$UP/_e2e/calls" | jq '[.[] | select(.rpc=="tools/call")] | length')
  check "a batch with one refused call is refused whole" 400 "$(code "${TOK[@]}" "${jh[@]}" -d "[$echo_call,$slow_call]" "$B/c/cpol")"
  check "…and nothing of it reached the upstream" "$n" "$(curl -sk "https://localhost:$UP/_e2e/calls" | jq '[.[] | select(.rpc=="tools/call")] | length')"
  check "a gzip-encoded body is refused" 400 "$(printf '%s' "$echo_call" | gzip | code "${TOK[@]}" "${jh[@]}" -H 'content-encoding: gzip' --data-binary @- "$B/c/cpol")"
  check "a body that isn't JSON is refused" 400 "$(code "${TOK[@]}" "${jh[@]}" -d '{"method":"tools/call"' "$B/c/cpol")"
  head -c 1100000 /dev/zero | tr '\0' 'a' >"$work/big"
  check "a body over mcp_check_body_bytes is Envoy's 413" 413 "$(code "${TOK[@]}" "${jh[@]}" --data-binary @"$work/big" "$B/c/cpol")"
  check "tools/list passes" '["echo","slow"]' "$(curl -s "${TOK[@]}" "${jh[@]}" -d '{"jsonrpc":"2.0","id":7,"method":"tools/list"}' "$B/c/cpol" | jq -c '[.result.tools[].name]')"
  pings=$(timeout 2.5 curl -sN "${TOK[@]}" -H 'accept: text/event-stream' "$B/c/cpol" | grep -c '^: ping' || true)
  check "the GET stream still streams under a policy" yes "$([ "$pings" -ge 1 ] && echo yes || echo "no ($pings)")"
else
  echo "skip: $module sends no body to the MCP check"
fi

echo "--- access log"
for _ in $(seq 1 20); do grep -q '"connector":"c1"' "$work/envoy.log" && break; sleep 0.25; done
check "the access log names the connector and never the upstream credential" "c1 no" \
  "$(grep '"kind":"mcp-broker-request"' "$work/envoy.log" | grep -m1 '"connector":"c1"' | jq -r .connector) $(grep -q "$SENT_UP" "$work/envoy.log" && echo yes || echo no)"

echo "--- no credential in a log"
# Every auth header a box, a client or the check can put on a request, through
# an allow, an upstream 401, a refused address, an unknown connector and a
# missing token, then Envoy's whole log for any of them.
leak=(-H "Authorization: Bearer $SENT_BOX" -H "Cookie: termag.sid=$SENT_COOKIE" -H "Proxy-Authorization: Basic $SENT_PROXY" -H "x-termag-mcp-h-authorization: Bearer $SENT_SPOOF")
statuses=""
for c in c1 cbad cdeny cnoup nobody; do statuses+="$(code "${leak[@]}" -H 'content-type: application/json' -d "$init" "$B/c/$c") "; done
statuses+="$(code -H "Cookie: termag.sid=$SENT_COOKIE" -H "Proxy-Authorization: Basic $SENT_PROXY" "$B/c/c1")"
check "the allow, upstream 401, denied address, no upstream, unknown connector and missing token each answered as specified" "200 401 403 502 404 403" "$statuses"
check "the sentinel token is a box token the check accepts" 200 "$(code "${leak[@]}" -H 'content-type: application/json' -d "$init" "$B/c/c1")"
check "the upstream got the check's credential (so the sentinel did travel)" true "$(curl -sk "https://localhost:$UP/_e2e/calls" | jq '[.[] | .apiKeyOk] | any')"
# Envoy flushes its access log in batches (about every 10 s), in order. A last
# request to a path nothing else uses ends the sequence: once its line is in
# the log, so is every line before it, whatever earlier requests had buffered.
code "${TOK[@]}" "$B/c/logflushmarker" >/dev/null
for _ in $(seq 1 120); do grep -q '"path":"/c/logflushmarker"' "$work/envoy.log" && break; sleep 0.25; done
check "Envoy logged each of these 7 requests, in order, before the marker (so there is a log to scan)" "200 401 403 502 404 403 200 404" \
  "$(grep '"kind":"mcp-broker-request"' "$work/envoy.log" | grep -B7 '"path":"/c/logflushmarker"' | jq -r .status | tr '\n' ' ' | sed 's/ $//')"
# Envoy's caller proof is generated at run time: take what the check received.
proofs=$(curl -s "https://localhost:$AUTHZ/_calls" --cacert "$work/ca.pem" | jq -r '[.[].callerProof? // empty | .[]] | unique | .[]')
check "the check received the signed Authorization header of the caller proof" yes "$(grep -q '^AWS4-HMAC-SHA256 ' <<<"$proofs" && echo yes || echo no)"
check "the check received the caller proof's session token (the sentinel), to scan for" yes "$(grep -qxF "$SENT_SESSION" <<<"$proofs" && echo yes || echo no)"
while IFS= read -r proof; do
  [ -n "$proof" ] && check "Envoy's log never holds a caller-proof header value (${proof:0:12}…)" 0 "$(grep -cF -- "$proof" "$work/envoy.log" || true)"
done <<<"$proofs"
for s in "${SENTINELS[@]}"; do
  for f in envoy.log authz.log up.log up2.log; do
    check "$f never holds $s" 0 "$(grep -c -- "$s" "$work/$f" || true)"
  done
done

echo "--- ALB access logs"
# The ALBs in front of Envoy and the orchestrator can't run here. An ALB
# access log has fixed fields (the request line, user agent, target and
# trace ids, no request header, no query beyond the request line), so the
# check is that no termag ALB turns access or connection logs on: one that
# does has to be reviewed for credentials in its logs.
# The ALB files' text; empty when the checkout has none (cat with no file would read stdin).
albtf=""
while IFS= read -r f; do [ -n "$f" ] && albtf+=$(cat "$f")$'\n'; done < <(grep -rlE '^resource "aws_(lb|alb)" ' "$tf_repo/projects/termag" --include='*.tf' 2>/dev/null || true)
check "the termag terraform defines its ALBs (a count to hold the checks below to)" yes "$([ "$(grep -cE '^resource "aws_(lb|alb)" ' <<<"$albtf")" -ge 5 ] && echo yes || echo no)"
check "no termag ALB mentions access_logs or connection_logs (a block, an attribute or a dynamic block)" 0 "$(grep -cE '\b(access_logs|connection_logs)\b' <<<"$albtf" || true)"

[ "$fail" = 0 ] && echo "PASS" || { echo "--- envoy.log"; tail -20 "$work/envoy.log"; exit 1; }
