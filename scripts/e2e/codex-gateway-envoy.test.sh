#!/usr/bin/env bash
# termag's side of Codex on Bedrock, end to end: the gateway's Envoy config rendered from the terraform PR's
# envoy-config in the real Envoy, its ext_authz answered by termag's own decideClaudeRequest
# (backend/src/services/claudeAuthz.ts, with chat-codex-enabled toggled), a stub bedrock-runtime, and a chat turn
# run for GPT Sol and Ergo the way the box agent runs it: chat-runner.js codexChatPrepare writes the chat's CODEX_HOME (its Bedrock
# provider, the box token from deploy/termag-claude-token reading an agent config), codex-app.js drives the real
# Codex 0.170 app-server, codex-events.js turns its lines into the chat's stream. Derived from the terraform PR's
# artifacts/codex-bedrock/codex-envoy.test.sh.
#
#   CODEX_BIN=<codex 0.170+> scripts/e2e/codex-gateway-envoy.test.sh <terraform checkout>
#
# Needs terraform, openssl, node, curl, jq, and the backend's node_modules (tsx). OUT=<dir> keeps the turn's
# transcripts (the chat stream, Codex's lines, the calls Bedrock got, the access log).
set -euo pipefail
tf_repo=$(cd "$1" && pwd); termag=$(cd "$(dirname "$0")/../.." && pwd)
: "${CODEX_BIN:?set CODEX_BIN to a Codex 0.170 or later}"
module="$tf_repo/projects/termag/root-modules/orchestrator/modules/claude-gateway/envoy-config"
P=${P:-31080}; AUTHZ=$((P + 10)); BR=$((P + 11))
work=$(mktemp -d); pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; [ -n "${KEEP:-}" ] && echo "kept $work" || rm -rf "$work"; }
trap cleanup EXIT
fail=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: want [$2] got [$3]"; fail=1; fi; }

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=t-ca -keyout "$work/ca.key" -out "$work/ca.pem" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=localhost -keyout "$work/srv.key" -out "$work/srv.csr" 2>/dev/null
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\n' >"$work/ext.cnf"
openssl x509 -req -in "$work/srv.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -CAcreateserial -days 1 -extfile "$work/ext.cnf" -out "$work/srv.pem" 2>/dev/null

cat >"$work/main.tf" <<TF
module "cfg" {
  source                = "$module"
  listen_port           = $P
  admin_port            = $((P + 1))
  github_listen_port    = $((P + 2))
  caller_proof_port     = $((P + 3))
  sts_signer_port       = $((P + 4))
  mcp_listen_port       = $((P + 6))
  orchestrator_host     = "localhost"
  orchestrator_port     = $AUTHZ
  system_ca_file        = "$work/ca.pem"
  bedrock_region        = "us-east-2"
  bedrock_host          = "127.0.0.1"
  bedrock_port          = $BR
  bedrock_tls           = false
  models                = { opus = { profile = "us.anthropic.claude-opus-5-5", foundation = "anthropic.claude-opus-5-5" } }
  openai_models         = jsondecode(file("$tf_repo/projects/termag/root-modules/orchestrator/codex-models.json")).models
  sts                   = { host = "127.0.0.1:1", port = 1, tls = false }
}
TF
( cd "$work" && terraform init -input=false >/dev/null && echo 'module.cfg.yaml' | terraform console | sed '1d;$d' >"$work/envoy.yaml" )


cat >"$work/authz.ts" <<'TS'
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { decideClaudeRequest } from '__TERMAG__/backend/src/services/claudeAuthz';
const [cert, key, port] = process.argv.slice(2);
const seen: unknown[] = [];
let codex = true;
let astra = false;
const boxes: Record<string, { userId: string; instanceId: string; managed: boolean; email?: string }> = {
  tmag_good: { userId: 'u1', instanceId: 'i1', managed: true, email: 'a@example.com' },
  tmag_unmanaged: { userId: 'u2', instanceId: 'i2', managed: false },
};
createServer({ cert: readFileSync(cert), key: readFileSync(key) }, async (req, res) => {
  if (req.url === '/_calls') { res.end(JSON.stringify(seen)); return; }
  if (req.url?.startsWith('/_codex/')) { codex = req.url.endsWith('/on'); res.end(String(codex)); return; }
  if (req.url?.startsWith('/_astra/')) { astra = req.url.endsWith('/on'); res.end(String(astra)); return; }
  const path = (req.url ?? '').replace(/^\/termag\/internal\/claude-authz/, '').split('?')[0];
  const d = await decideClaudeRequest({ path, authorization: req.headers.authorization }, {
    configured: true, gatewayEnabled: async () => true, codexEnabled: async () => codex, codexAstraEnabled: async () => astra,
    boxForToken: async (t: string) => boxes[t] ?? null,
  });
  seen.push({ path: req.url, caller: Boolean(req.headers['x-termag-caller-authorization']), allow: d.allow, status: d.allow ? 200 : d.status });
  // As routes/gatewayCheck.ts answers: an allow's headers, a refusal's status, headers and body ({ message } without one).
  if (d.allow) { res.writeHead(200, d.headers).end(); return; }
  res.writeHead(d.status, { 'content-type': 'application/json', ...(d.headers ?? {}) }).end(JSON.stringify(d.body ?? { message: d.message }));
}).listen(Number(port), '127.0.0.1');
TS
sed -i "s#__TERMAG__#$termag#" "$work/authz.ts"

# bedrock-runtime: records each call; a Responses call streams SSE. A first
# Codex turn gets a function call (exec_command), the follow-up the answer.
cat >"$work/bedrock.mjs" <<'JS'
import { createServer } from 'node:http';
import { createHash, createHmac } from 'node:crypto';
const [port] = process.argv.slice(2);
const seen = [];
// Verify the actual signature over the received path, headers and body using the fixture credentials.
function signed(req, raw) {
  const scope = 'us-east-2/bedrock/aws4_request';
  const auth = /^AWS4-HMAC-SHA256 Credential=AKIATEST\/(\d{8})\/us-east-2\/bedrock\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([a-f0-9]{64})$/.exec(req.headers.authorization ?? '');
  if (!auth) return false;
  const [, day, names, signature] = auth;
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  const hmac = (key, value) => createHmac('sha256', key).update(value).digest();
  const headers = names.split(';').map(name => `${name}:${String(req.headers[name]).trim().replace(/\s+/g, ' ')}\n`).join('');
  const bodyHash = hash(raw);
  const request = [req.method, req.url, '', headers, names, bodyHash].join('\n');
  const key = [day, 'us-east-2', 'bedrock', 'aws4_request'].reduce(hmac, 'AWS4test');
  const data = ['AWS4-HMAC-SHA256', req.headers['x-amz-date'], `${day}/${scope}`, hash(request)].join('\n');
  return req.headers['x-amz-content-sha256'] === bodyHash && hmac(key, data).toString('hex') === signature;
}
const sse = (res, evs) => { res.writeHead(200, { 'content-type': 'text/event-stream', 'x-amzn-requestid': 'br-req-1' });
  for (const e of evs) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); res.end(); };
const done = (id, output) => ({ type: 'response.completed', response: { id, status: 'completed', output, usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
createServer((req, res) => {
  if (req.url === '/_calls') { res.end(JSON.stringify(seen)); return; }
  const chunks = []; req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString(); let body = null; try { body = JSON.parse(raw); } catch {}
    seen.push({ method: req.method, path: req.url, host: req.headers.host,
      sha: req.headers['x-amz-content-sha256'] ?? null, termag: Object.keys(req.headers).filter(h => h.startsWith('x-termag-')),
      signed: req.url === '/openai/v1/responses' && signed(req, raw), originalBearer: Object.values(req.headers).some(value => String(value).includes('tmag_good')),
      model: body?.model ?? null, stream: body?.stream, store: body?.store, effort: body?.reasoning?.effort, bytes: raw.length,
      tools: (body?.tools ?? []).map(t => `${t.type}:${t.name ?? ''}`), hasOutput: JSON.stringify(body?.input ?? []).includes('function_call_output') });
    if (!req.url.startsWith('/openai/')) { res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'); return; }
    if (!JSON.stringify(body?.input ?? []).includes('function_call_output')) {
      const item = { type: 'function_call', id: 'fc1', call_id: 'call_1', name: 'exec_command', arguments: JSON.stringify({ cmd: 'echo codex-through-the-gateway' }), status: 'completed' };
      sse(res, [{ type: 'response.created', response: { id: 'r1', status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } },
        { type: 'response.output_item.done', output_index: 0, item }, done('r1', [item])]);
      return;
    }
    const out = body.input.some(item => item.type === 'function_call_output' && item.call_id === 'call_1' && JSON.stringify(item.output).includes('codex-through-the-gateway')) ? 'The command printed codex-through-the-gateway.' : 'no output seen';
    const msg = { type: 'message', id: 'm1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: out, annotations: [] }] };
    sse(res, [{ type: 'response.created', response: { id: 'r2', status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...msg, content: [] } },
      { type: 'response.output_text.delta', item_id: 'm1', output_index: 0, content_index: 0, delta: out },
      { type: 'response.output_item.done', output_index: 0, item: msg }, done('r2', [msg])]);
  });
}).listen(Number(port), '127.0.0.1');
JS

( cd "$termag/backend" && exec node_modules/.bin/tsx "$work/authz.ts" "$work/srv.pem" "$work/srv.key" "$AUTHZ" ) >"$work/authz.log" 2>&1 & pids+=($!)
node "$work/bedrock.mjs" "$BR" >"$work/bedrock.log" 2>&1 & pids+=($!)
envoy=$(bash "$termag/scripts/e2e/fakes/envoy.sh" fetch)
AWS_ACCESS_KEY_ID=AKIATEST AWS_SECRET_ACCESS_KEY=test AWS_EC2_METADATA_DISABLED=true APP_API_KEY=x \
  "$envoy" -c "$work/envoy.yaml" --disable-hot-restart --log-level warn >"$work/envoy.log" 2>&1 & pids+=($!)
for _ in $(seq 1 60); do curl -sf "http://127.0.0.1:$P/healthz" >/dev/null 2>&1 && curl -sk "https://127.0.0.1:$AUTHZ/_calls" >/dev/null 2>&1 && break; sleep 0.5; done
curl -sf "http://127.0.0.1:$P/healthz" >/dev/null || { cat "$work/envoy.log"; echo "Envoy did not start"; exit 1; }

R="http://127.0.0.1:$P/openai/v1/responses"
br() { curl -s "http://127.0.0.1:$BR/_calls"; }
flag() { curl -s --cacert "$work/ca.pem" "https://localhost:$AUTHZ/_codex/$1" >/dev/null; }
ok='{"model":"us.openai.gpt-6.2-sol","store":false,"stream":true,"input":"x"}'
refused() { # name token status code
  local o; o=$(curl -s -w '\n%{http_code}' -X POST "$R" -H "authorization: Bearer $2" -H 'content-type: application/json' -d "$ok")
  check "$1" "$3 $4" "$(tail -1 <<<"$o") $(head -1 <<<"$o" | jq -r .error.code)"
}

# termag's check on the Codex route.
refused "no token: 401 invalid_box_token" "" 401 invalid_box_token
refused "unknown token: 401 invalid_box_token" nope 401 invalid_box_token
refused "unmanaged box: 403 gateway_refused" tmag_unmanaged 403 gateway_refused
flag off
refused "chat-codex-enabled off: 403 codex_not_enabled" tmag_good 403 codex_not_enabled
check "flag off: a Claude call still goes" 200 "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'authorization: Bearer tmag_good' "http://127.0.0.1:$P/model/us.anthropic.claude-opus-5-5/invoke" -d '{}')"
check "nothing on /openai/ reached Bedrock" 0 "$(br | jq '[.[] | select(.path | startswith("/openai/"))] | length')"

# A chat turn, as the agent runs it.
mkdir -p "$work/root" "$work/ws" "$work/home"
printf '{"token":"tmag_good"}\n' >"$work/agent.config.json"; chmod 600 "$work/agent.config.json"
cat >"$work/turn.js" <<'JS'
const path = require('path');
const { spawn } = require('child_process');
const [termag, work, codex, gateway] = process.argv.slice(2);
const { codexChatPrepare } = require(path.join(termag, 'agent/chat-runner.js'));
const { createCodexNormalizer } = require(path.join(termag, 'agent/codex-events.js'));
(async () => {
  const { home } = await codexChatPrepare({ root: path.join(work, 'root'), chatKey: 'demo-chat', codex, gateway,
    model: 'us.openai.gpt-6.2-sol', tokenHelper: path.join(termag, 'deploy/termag-claude-token'), agentConfig: path.join(work, 'agent.config.json') });
  require('fs').copyFileSync(path.join(home, 'config.toml'), path.join(work, 'config.toml'));
  const p = spawn(process.execPath, [path.join(termag, 'agent/codex-app.js'), '--codex', codex, '--tier', 'full', '--cwd', path.join(work, 'ws'), '--home', home, '--model', 'us.openai.gpt-6.2-sol', '--effort', 'high'],
    { env: { ...process.env, OPENAI_API_KEY: 'sk-must-not-be-used', HOME: path.join(work, 'home') }, stdio: ['pipe', 'pipe', 'inherit'] });
  p.stdin.end('run echo codex-through-the-gateway and tell me what it printed');
  const norm = createCodexNormalizer();
  let carry = '';
  p.stdout.on('data', (c) => { const parts = (carry + c).split('\n'); carry = parts.pop();
    for (const l of parts) { require('fs').appendFileSync(path.join(work, 'codex-app.jsonl'), l + '\n'); for (const e of norm.push(l)) process.stdout.write(JSON.stringify(e) + '\n'); } });
  p.on('exit', (code) => { process.stderr.write(`codex-app exit ${code}\n`); process.exit(code ?? 1); });
})().catch((e) => { process.stderr.write(`${e.message}\n`); process.exit(3); });
JS
run_turn() { ( cd "$work" && env -u AWS_PROFILE -u AWS_BEARER_TOKEN_BEDROCK timeout 180 node "$work/turn.js" "$termag" "$work" "$CODEX_BIN" "http://127.0.0.1:$P/openai/v1" >"$work/$1.chat.jsonl" 2>"$work/$1.err" ) || true; }

flag on
astra='{"model":"us.openai.gpt-6.2-astra","store":false,"stream":true,"input":"x"}'
astra_request() {
  curl -s -w '\n%{http_code}' -X POST "$R" -H 'authorization: Bearer tmag_good' \
    -H 'content-type: application/json' -H 'x-termag-codex-astra: true' -d "$astra"
}
before=$(br | jq length)
denied=$(astra_request)
check "Astra off: 403 even with a client-supplied header" "403 codex_astra_not_enabled" "$(tail -1 <<<"$denied") $(head -1 <<<"$denied" | jq -Rr 'fromjson? | .error.code')"
check "Astra off: nothing reached Bedrock" "$before" "$(br | jq length)"
curl -fsS --cacert "$work/ca.pem" "https://localhost:$AUTHZ/_astra/on" >/dev/null
check "Astra on: 200" 200 "$(astra_request | tail -1)"
check "Astra on: profile reached Bedrock without the grant header" "us.openai.gpt-6.2-astra 0" "$(br | jq -r '.[-1] | "\(.model) \(.termag | length)"')"
curl -fsS --cacert "$work/ca.pem" "https://localhost:$AUTHZ/_astra/off" >/dev/null

# Use the same manifest-to-env mapping as claude_gateway.tf and parse it with Termag's catalog.
cat >"$work/models.ts" <<'TS'
import { readFileSync } from 'node:fs';
import { getCodexBedrockConfig } from '__TERMAG__/backend/src/services/codexChatModel';
const manifest = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const config = getCodexBedrockConfig({ CODEX_GATEWAY_URL: 'https://localhost', CODEX_DEFAULT_MODEL: manifest.default,
  CODEX_BEDROCK_MODELS: Object.entries<{ profile: string }>(manifest.models).map(([id, m]) => `${id}=${m.profile}`).join(',') });
console.log(JSON.stringify(config));
TS
sed -i "s#__TERMAG__#$termag#" "$work/models.ts"
models=$("$termag/backend/node_modules/.bin/tsx" "$work/models.ts" "$tf_repo/projects/termag/root-modules/orchestrator/codex-models.json")
check "catalog: GPT Sol remains the default" gpt-6.2-sol "$(jq -r .defaultModel <<<"$models")"
ergo=$(jq -r '.models[] | select(.id == "ergo-1.0") | .profile' <<<"$models")
check "catalog: Ergo picker maps to the US profile" us.amazon.ergo-1.0 "$ergo"
for bad in '{"model":"us.amazon.ergo-1.0","store":true}' '{"model":"us.amazon.ergo-1.0"}' '{"model":"amazon.ergo-1.0","store":false}'; do
  before=$(br | jq length)
  denial=$(curl -s -w '\n%{http_code}' -X POST "$R" -H 'authorization: Bearer tmag_good' -H 'content-type: application/json' -d "$bad")
  expected='400 store_not_allowed'
  if [[ "$bad" == *'"amazon.ergo-1.0"'* ]]; then expected='403 model_not_allowed'; fi
  check "Ergo boundary: $bad" "$expected" "$(tail -1 <<<"$denial") $(head -1 <<<"$denial" | jq -r .error.code)"
  check "Ergo boundary: denied request did not reach Bedrock" "$before" "$(br | jq length)"
done

before=$(br | jq length)
run_turn on
check "turn: two Responses calls through the gateway (tool call, then answer)" 2 "$(( $(br | jq length) - before ))"
check "turn: Codex ran the tool" 1 "$(grep -c '"tool_result".*codex-through-the-gateway' "$work/on.chat.jsonl" || true)"
check "turn: the chat's answer" "The command printed codex-through-the-gateway." "$(jq -r 'select(.type=="result") | .result' "$work/on.chat.jsonl" | tail -1)"
check "turn: result names backend bedrock and the model" "bedrock us.openai.gpt-6.2-sol" "$(jq -r 'select(.type=="result") | "\(.backend) \(.model)"' "$work/on.chat.jsonl" | tail -1)"
check "turn: sent store false and the US profile" "us.openai.gpt-6.2-sol false" "$(br | jq -r '.[-1] | "\(.model) \(.store)"')"
check "turn: verified SigV4 and no original box bearer upstream" true "$(br | jq '.[-2:] | all(.signed and (.originalBearer | not))')"
check "turn: classic tools array, no web_search" "1 0" "$(br | jq -r '.[-1].tools[]' | grep -c '^custom:apply_patch$') $(br | jq '[.[-1].tools[] | select(startswith("web_search"))] | length')"
check "turn: the check allowed the Codex path for the box" true "$(curl -s --cacert "$work/ca.pem" https://localhost:$AUTHZ/_calls | jq -r '[.[] | select(.path=="/termag/internal/claude-authz/openai/v1/responses")][-1].allow')"
check "turn: the token is in no config file" 0 "$(grep -rc tmag_good "$work/root" | awk -F: '{s+=$2} END {print s+0}')"

# The same turn through agent.js's own chat-send handler: the real agent dials a stand-in orchestrator socket, which
# sends it the chat-send the orchestrator sends (services/chatRunner.ts chatSendRpcPayload's fields for a Codex turn)
# and reads back its reply and chat-event frames. The handler copies the fields it passes on one by one, and once
# dropped codexGateway, so every Codex turn refused "termag sent this Codex turn no gateway to call".
ORCH=$((P + 12))
# One agent.js pass: its own HOME, checkout, tmux server and event log, so each model starts from a clean chat.
agent_turn() { # model label
  local model=$1 label=$2
  local ahome="$work/agent-home-$label" repo="$work/agent-proj-$label"
  mkdir -p "$ahome/.termag" "$repo"
  git -C "$repo" init -q -b main && git -C "$repo" -c user.name=t -c user.email=t@example.com commit -q --allow-empty -m init
  printf '{"termag_url":"ws://127.0.0.1:%s/termag/agent","token":"tmag_good"}\n' "$ORCH" >"$ahome/.termag/agent.config.json"
  cat >"$work/orch.js" <<'JS'
const { WebSocketServer } = require(process.argv[2] + '/agent/node_modules/ws');
const [, , , port, cwd, gateway, out, model] = process.argv;
const fs = require('fs');
const wss = new WebSocketServer({ host: '127.0.0.1', port: Number(port) });
const done = (code) => { setTimeout(() => process.exit(code), 200); };
setTimeout(() => { fs.appendFileSync(out, JSON.stringify({ timeout: true }) + '\n'); done(1); }, 150000);
wss.on('connection', (ws, req) => {
  fs.appendFileSync(out, JSON.stringify({ connected: true, auth: req.headers.authorization === 'Bearer tmag_good' }) + '\n');
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(String(raw)); } catch { return; }
    // As the orchestrator does after a hello: chat-recover, which chat sends wait for (chat-runner.js holdRecover).
    if (m.type === 'hello') { ws.send(JSON.stringify({ type: 'chat-recover', requestId: 'r0', deadKeys: [] })); return; }
    if (m.requestId === 'r0') {
      ws.send(JSON.stringify({ type: 'chat-send', requestId: 'r1', chatKey: 'p1--w1', projectId: 'p1', workstream: 'main', workstreamId: 'w1',
        cwd, text: 'run echo codex-through-the-gateway and tell me what it printed', requireCheckout: false,
        permissionMode: 'bypassPermissions', ownerTurn: true, engine: 'codex', model, effort: 'xhigh', codexGateway: gateway }));
      return;
    }
    if (m.requestId === 'r1') { fs.appendFileSync(out, JSON.stringify({ reply: m }) + '\n'); if (m.error) done(1); return; }
    if (m.type !== 'chat-event' || m.chatKey !== 'p1--w1') return;
    fs.appendFileSync(out, JSON.stringify(m.event) + '\n');
    if (m.event && m.event.type === 'turn-end') done(0);
  });
});
JS
  node "$work/orch.js" "$termag" "$ORCH" "$repo" "http://127.0.0.1:$P/openai/v1" "$work/agent-$label.events.jsonl" "$model" & orch=$!
  # Its own HOME, XDG_RUNTIME_DIR and tmux server (as scripts/e2e/box.sh gives a stand-in box): without them its local
  # socket would be this machine's own agent's (/run/user/<uid>/termag/agent.sock, agent/preview-socket.js), which it
  # would take over, and its turns would start in this user's own tmux server.
  mkdir -p "$work/agent-run-$label" "$work/agent-tmux-$label" && chmod 700 "$work/agent-run-$label" "$work/agent-tmux-$label"
  ( cd "$termag/agent" && exec env -i PATH="$(dirname "$(command -v node)"):$(dirname "$CODEX_BIN"):/usr/bin:/bin" HOME="$ahome" \
    XDG_RUNTIME_DIR="$work/agent-run-$label" TMUX_TMPDIR="$work/agent-tmux-$label" TERMAG_CHAT_CODEX="$CODEX_BIN" node agent.js "$ahome/.termag/agent.config.json" >"$work/agent-$label.log" 2>&1 ) & apid=$!; pids+=("$apid")
  wait "$orch" || true; kill "$apid" 2>/dev/null || true
  TMUX_TMPDIR="$work/agent-tmux-$label" tmux kill-server 2>/dev/null || true
}

# GPT Sol is the control on the agent.js path too (it lost its only e2e coverage when this script went Ergo-only).
before=$(br | jq length)
agent_turn us.openai.gpt-6.2-sol sol
check "Sol agent.js: took the chat-send" null "$(jq -r 'select(.reply) | .reply.error // null' "$work/agent-sol.events.jsonl" | head -1)"
check "Sol agent.js: two Responses calls through the gateway" 2 "$(( $(br | jq length) - before ))"
check "Sol agent.js: the turn's answer" "The command printed codex-through-the-gateway." "$(jq -r 'select(.type=="result") | .result' "$work/agent-sol.events.jsonl" | tail -1)"
check "Sol agent.js: no 'no gateway' refusal" 0 "$(grep -c 'no gateway to call' "$work/agent-sol.events.jsonl" || true)"
check "Sol: result identifies the Bedrock profile" "bedrock us.openai.gpt-6.2-sol" "$(jq -r 'select(.type=="result") | "\(.backend) \(.model)"' "$work/agent-sol.events.jsonl" | tail -1)"

before=$(br | jq length)
agent_turn "$ergo" ergo
check "Ergo agent.js: took the chat-send" null "$(jq -r 'select(.reply) | .reply.error // null' "$work/agent-ergo.events.jsonl" | head -1)"
check "Ergo agent.js: two Responses calls through the gateway" 2 "$(( $(br | jq length) - before ))"
check "Ergo agent.js: the turn's answer" "The command printed codex-through-the-gateway." "$(jq -r 'select(.type=="result") | .result' "$work/agent-ergo.events.jsonl" | tail -1)"
check "Ergo agent.js: no 'no gateway' refusal" 0 "$(grep -c 'no gateway to call' "$work/agent-ergo.events.jsonl" || true)"

check "Ergo: result identifies the Bedrock profile" "bedrock $ergo" "$(jq -r 'select(.type=="result") | "\(.backend) \(.model)"' "$work/agent-ergo.events.jsonl" | tail -1)"
check "Ergo: assistant text streamed" 1 "$(jq -s '[.[] | select(.type=="stream_event" and .event.delta.type=="text_delta")] | length' "$work/agent-ergo.events.jsonl")"
check "Ergo: local shell result reached the turn stream" 1 "$(grep -c '"tool_result".*codex-through-the-gateway' "$work/agent-ergo.events.jsonl" || true)"
check "Ergo: both requests streamed, used store=false and xhigh, and carried only function tools" true "$(br | jq --arg profile "$ergo" '.[-2:] | all(.model == $profile and .stream and .store == false and .effort == "xhigh" and (.tools | index("function:exec_command") != null and all(startswith("function:"))))')"
check "Ergo: first request asks for a function, second sends output" '[false,true]' "$(br | jq -c '.[-2:] | map(.hasOutput)')"
check "Ergo: verified SigV4 and no original box bearer upstream" true "$(br | jq '.[-2:] | all(.signed and (.originalBearer | not))')"

flag off
before=$(br | jq length)
saved=$ok
ok=$(jq -c --arg model "$ergo" '.model = $model' <<<"$ok")
refused "Ergo with Codex flag off" tmag_good 403 codex_not_enabled
ok=$saved
run_turn off
check "flag off: nothing reached Bedrock" 0 "$(( $(br | jq length) - before ))"
check "flag off: the turn ends in the gateway's refusal" 1 "$(jq -r 'select(.type=="result") | .result' "$work/off.chat.jsonl" | grep -c "Codex isn't on for you through the termag gateway (chat-codex-enabled)")"

if [ -n "${OUT:-}" ]; then out=$OUT; mkdir -p "$out"
cp "$work"/agent-sol.events.jsonl "$work"/agent-ergo.events.jsonl "$work"/on.chat.jsonl "$work"/on.err "$work"/off.chat.jsonl "$work"/off.err "$work"/config.toml "$work"/codex-app.jsonl "$out"/ 2>/dev/null || true
br | jq . >"$out/bedrock-calls.json"; curl -s --cacert "$work/ca.pem" https://localhost:$AUTHZ/_calls | jq . >"$out/authz-calls.json"
grep claude-gateway-request "$work/envoy.log" >"$out/access.log" || true
fi
[ $fail = 0 ] && echo "ALL PASSED" || { echo "FAILURES"; exit 1; }
