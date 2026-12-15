#!/usr/bin/env bash
# An Actions log download through the GitHub broker's real Envoy listener
# (services/githubActionsLogs.ts), rendered from a example-org/terraform
# checkout as production renders it. The check is the backend's own decision
# (services/githubAuthz.ts decideGithubRequest) with the log flag on; the
# orchestrator end is routes/githubActionsLogs.ts; GitHub's API and the
# storage its redirect points at are stubs on loopback that record what
# reached them. curl -L stands in for gh, which also follows a redirect and
# drops Authorization on the way to another host.
#
# The module is used as the checkout has it, with no change. Its GitHub
# ext_authz lists only content-type and www-authenticate as client headers,
# and Envoy adds Location (with status, path, content-length and
# www-authenticate) to any such list itself, so the check's 302 reaches the
# box with its Location.
#
#   scripts/e2e/github-broker-logs-envoy.test.sh <terraform checkout>
#
# Needs terraform (or E2E_TERRAFORM), openssl, node, curl, jq, and backend's
# node_modules (npm ci in backend/).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
tf_repo=$(cd "${1:?usage: github-broker-logs-envoy.test.sh <terraform checkout>}" && pwd)
module="$tf_repo/projects/termag/root-modules/orchestrator/modules/claude-gateway/envoy-config"
grep -q github_listen_port "$module/main.tf" || { echo "SKIP: $tf_repo has no GitHub broker listener"; exit 0; }
terraform=${E2E_TERRAFORM:-terraform}
P=${E2E_GH_LOGS_TEST_PORT:-29180}
GH=$((P + 2)) AUTHZ=$((P + 10)) API=$((P + 11)) STORAGE=$((P + 12)) ORCH=$((P + 13))
work=$(mktemp -d)
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; if [ -n "${E2E_KEEP:-}" ]; then echo "kept $work"; else rm -rf "$work"; fi; }
trap cleanup EXIT

fail=0
check() { # name want got
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: want [$2] got [$3]"; fail=1; fi
}

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=gh-logs-test-ca \
  -keyout "$work/ca.key" -out "$work/ca.pem" 2>/dev/null
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=localhost \
  -keyout "$work/srv.key" -out "$work/srv.csr" 2>/dev/null
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\n' >"$work/ext.cnf"
openssl x509 -req -in "$work/srv.csr" -CA "$work/ca.pem" -CAkey "$work/ca.key" -CAcreateserial -days 1 \
  -extfile "$work/ext.cnf" -out "$work/srv.pem" 2>/dev/null

render() { # out.yaml
  local d="$work/render"
  mkdir -p "$d"
  cat >"$d/main.tf" <<TF
module "cfg" {
  source              = "$module"
  listen_port         = $P
  admin_port          = $((P + 1))
  github_listen_port  = $GH
  caller_proof_port   = $((P + 3))
  sts_signer_port     = $((P + 4))
  orchestrator_host   = "localhost"
  orchestrator_port   = $AUTHZ
  system_ca_file      = "$work/ca.pem"
  bedrock_region      = "us-east-2"
  bedrock_host        = "127.0.0.1"
  bedrock_port        = 1
  bedrock_tls         = false
  models              = { default = { profile = "us.test-model-v1", foundation = "test-model-v1" } }
  sts                 = { host = "127.0.0.1:1", port = 1, tls = false }
  github              = { git_host = "localhost", api_host = "localhost", port = $API, tls = true }
}
TF
  ( cd "$d" && "$terraform" init -input=false >/dev/null && echo 'module.cfg.yaml' | "$terraform" console | sed '1d;$d' >"$1" ) || true
  grep -q '"name": "github_broker"' "$1" 2>/dev/null || { echo "rendering the envoy-config module failed"; exit 1; }
}

render "$work/envoy.yaml"

# The orchestrator's check (the route's split of path and query, then the
# backend's decision with the log flag on) and its log endpoint.
cat >"$work/orch.ts" <<TS
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import express from '$repo/backend/node_modules/express';
import { decideGithubRequest } from '$repo/backend/src/services/githubAuthz';
import { logTicketUrl, signLogTicket } from '$repo/backend/src/services/githubActionsLogs';
import { githubActionsLogsRouter } from '$repo/backend/src/routes/githubActionsLogs';
const [cert, key, authzPort, orchPort, apiPort] = process.argv.slice(2);
const tls = { cert: readFileSync(cert), key: readFileSync(key) };
const SECRET = 'e2e-secret';
createServer(tls, async (req, res) => {
  const url = (req.url ?? '').replace(/^\/termag\/internal\/github-authz/, '');
  const q = url.indexOf('?');
  const path = q >= 0 ? url.slice(0, q) : url;
  const d = await decideGithubRequest({ method: req.method ?? 'GET', path, search: q >= 0 ? url.slice(q) : '', authorization: req.headers.authorization as string | undefined, body: '' }, {
    boxForToken: async t => (t === 'tmag_box' ? { userId: 'u1', instanceId: 'i1', managed: true } : null),
    ownerToken: async () => 'gho_owner_token',
    actionsLogUrl: async (box, p) => logTicketUrl(\`https://localhost:\${orchPort}/termag\`, signLogTicket({ userId: box.userId, instanceId: box.instanceId, path: p }, SECRET)),
  });
  console.log(\`[GH-AUTHZ] \${req.method} \${path} -> \${d.allow ? 200 : d.status} \${d.audit}\`);
  if (d.allow) res.writeHead(200, d.headers).end();
  else res.writeHead(d.status, { 'content-type': 'application/json', ...(d.headers ?? {}) }).end(JSON.stringify({ message: d.message }));
}).listen(Number(authzPort), '127.0.0.1');
const app = express();
app.use('/termag/api/cli/v1/github-broker/actions-logs', githubActionsLogsRouter({
  secret: () => SECRET, ownerToken: async () => 'gho_owner_token', boxIsOwners: async () => true, apiBase: \`https://localhost:\${apiPort}\`,
}));
createServer(tls, app).listen(Number(orchPort), '127.0.0.1');
TS
# GitHub's API (the job log answers with a redirect to storage, as GitHub's
# does) and the storage host; each records what reached it.
cat >"$work/stub.mjs" <<'JS'
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
const [cert, key, port, name, storagePort] = process.argv.slice(2);
const seen = [];
createServer({ cert: readFileSync(cert), key: readFileSync(key) }, (req, res) => {
  if (req.url === '/_calls') { res.end(JSON.stringify(seen)); return; }
  seen.push({ method: req.method, url: req.url, authorization: req.headers.authorization ?? null });
  if (name === 'api' && req.url === '/repos/o/r/actions/jobs/42/logs') {
    res.writeHead(302, { location: `https://127.0.0.1:${storagePort}/blob/job-42.txt?sig=signed` }).end();
    return;
  }
  if (name === 'storage' && req.url.startsWith('/blob/job-42.txt?sig=signed')) {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('2026-11-10T00:00:00.0Z ##[error]Process completed with exit code 1.\n');
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' }).end('{"message":"Not Found"}');
}).listen(Number(port), '127.0.0.1');
JS
tsx="$repo/backend/node_modules/.bin/tsx"
[ -x "$tsx" ] || { echo "no $tsx: run npm ci in backend/"; exit 1; }
NODE_EXTRA_CA_CERTS="$work/ca.pem" "$tsx" "$work/orch.ts" "$work/srv.pem" "$work/srv.key" "$AUTHZ" "$ORCH" "$API" >"$work/orch.log" 2>&1 & pids+=($!)
node "$work/stub.mjs" "$work/srv.pem" "$work/srv.key" "$API" api "$STORAGE" >"$work/api.log" 2>&1 & pids+=($!)
node "$work/stub.mjs" "$work/srv.pem" "$work/srv.key" "$STORAGE" storage >"$work/storage.log" 2>&1 & pids+=($!)
envoy=$(bash "$here/fakes/envoy.sh" fetch)
AWS_ACCESS_KEY_ID=AKIATEST AWS_SECRET_ACCESS_KEY=test AWS_EC2_METADATA_DISABLED=true \
  "$envoy" -c "$work/envoy.yaml" --disable-hot-restart --log-level warn >"$work/envoy.log" 2>&1 & pids+=($!)
for _ in $(seq 1 60); do curl -s -o /dev/null "http://127.0.0.1:$GH/" 2>/dev/null && break; sleep 0.25; done
curl -s -o /dev/null "http://127.0.0.1:$GH/" || { cat "$work/envoy.log"; echo "Envoy did not start"; exit 1; }
for _ in $(seq 1 40); do curl -sk "https://localhost:$ORCH/" >/dev/null 2>&1 && break; sleep 0.25; done

B="http://127.0.0.1:$GH"
LOG="$B/api/v3/repos/o/r/actions/jobs/42/logs"
BOX=(-H 'Authorization: token tmag_box') # gitleaks:allow
calls() { curl -sk "https://localhost:$1/_calls"; }

echo "--- an Actions log download through the broker"
echo "\$ curl -sL -H 'Authorization: token tmag_box' '\$BROKER/api/v3/repos/o/r/actions/jobs/42/logs'" # gitleaks:allow
curl -s -o /dev/null -D "$work/h" "${BOX[@]}" "$LOG"
check "the check's redirect reaches the box" 302 "$(awk 'NR==1{print $2}' "$work/h")"
loc=$(awk 'tolower($1)=="location:"{print $2}' "$work/h" | tr -d '\r')
check "... sending it to the orchestrator" "https://localhost:$ORCH/termag/api/cli/v1/github-broker/actions-logs/" "${loc%/*}/"
out=$(curl -sL --cacert "$work/ca.pem" "${BOX[@]}" "$LOG")
echo "$out"
check "following it gives the job's log" "##[error]Process" "$(grep -o '##\[error\]Process' <<<"$out")"
api=$(calls "$API" | jq -c '[.[] | select(.url == "/repos/o/r/actions/jobs/42/logs")] | last')
check "GitHub's API saw the owner's token" "Bearer gho_owner_token" "$(jq -r .authorization <<<"$api")"
check "... from the orchestrator, never the box's own" 0 "$(calls "$API" | jq '[.[] | select(.authorization == "token tmag_box")] | length')"
check "the storage host got no token at all" null "$(calls "$STORAGE" | jq -r 'last.authorization')"
check "a forged ticket is refused" 403 "$(curl -sk -o /dev/null -w '%{http_code}' "https://localhost:$ORCH/termag/api/cli/v1/github-broker/actions-logs/abc.def")"
check "another API call still goes straight through" 404 "$(curl -s -o /dev/null -w '%{http_code}' "${BOX[@]}" "$B/api/v3/repos/o/r/actions/runs/9/jobs")"
check "... to GitHub, with the owner's token" "Bearer gho_owner_token" "$(calls "$API" | jq -r '[.[] | select(.url == "/repos/o/r/actions/runs/9/jobs")] | last.authorization')"

[ "$fail" -eq 0 ] || { echo "--- check log"; cat "$work/orch.log"; echo "--- envoy log"; tail -20 "$work/envoy.log"; }
exit "$fail"
