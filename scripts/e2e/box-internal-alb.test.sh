#!/usr/bin/env bash
# A box token works only from its own box on the direct path too, through the
# boxes' internal ALB (deploy/nginx/termag-internal-boxes.conf). The real nginx
# configs (:3040 gateway and :3042 boxes listener) run in front of a stand-in
# backend that applies the backend's own binding (bindDirectRequest) to what
# nginx hands it: to a box token, and to an Actions log ticket, which names
# box A (routes/githubActionsLogs.ts bindLogTicketSource). curl plays the internal ALB: the last X-Forwarded-For entry
# is the address the ALB accepted the connection from. tmag_a is box A
# (10.0.1.10), tmag_b box B (10.0.2.20).
#
#   scripts/e2e/box-internal-alb.test.sh
#
# BOX_SOURCE_MODE (enforce by default, or log-only) is the flag's value. The
# public-listener case needs a non-loopback address on this host.
# Needs node_modules in backend/ (npm ci), curl, jq, and nginx or docker.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../.." && pwd)
mode=${BOX_SOURCE_MODE:-enforce}
P=${E2E_BOX_ALB_TEST_PORT:-29280}
PUBLIC=$P BOXES=$((P + 1)) BACKEND=$((P + 2))
work=$(mktemp -d)
pids=()
container=
cleanup() {
  for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done
  [ -n "$container" ] && docker rm -f "$container" >/dev/null 2>&1 || true
  wait 2>/dev/null || true
  if [ -n "${E2E_KEEP:-}" ]; then echo "kept $work"; else rm -rf "$work"; fi
}
trap cleanup EXIT
fail=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: want [$2] got [$3]"; fail=1; fi; }

tsx="$repo/backend/node_modules/.bin/tsx"
[ -x "$tsx" ] || { echo "no $tsx: run npm ci in backend/"; exit 1; }

# The backend: nginx's headers in, the binding's verdict out.
cat >"$work/backend.ts" <<TS
import { createServer } from 'node:http';
import { bindDirectRequest } from '$repo/backend/src/services/boxSourceBinding';
import { boxAlbSource, peerAddress } from '$repo/backend/src/auth/peerAddress';
const [port, mode] = process.argv.slice(2);
const owner = { id: 'u1', googleEmail: 'a@example.com', displayName: 'A', unixUsername: 'a', defaultAgentProvider: 'claude' };
const row = (id: string, ip: string) => ({ id, name: id, kind: 'ec2', userId: 'u1', ec2InstanceId: 'i-' + id, region: 'us-east-2', privateIp: ip });
const boxes: Record<string, any> = { tmag_a: row('box-a', '10.0.1.10'), tmag_b: row('box-b', '10.0.2.20') }; // gitleaks:allow
const byIp: Record<string, string> = { '10.0.1.10': 'box-a', '10.0.2.20': 'box-b' };
createServer(async (req, res) => {
  const tok = /^Bearer (\S+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? '';
  // An Actions log ticket carries no bearer: the box it names (here box A) is the box it binds to.
  const ticket = String(req.url ?? '').startsWith('/termag/api/cli/v1/github-broker/actions-logs/');
  const site = ticket ? 'GH-LOGS' : 'AGENT-ROUTES';
  const box = ticket ? boxes.tmag_a : boxes[tok];
  const seen = { peer: peerAddress(req), boxAlb: req.headers['x-termag-box-alb'] ?? null, boxSource: req.headers['x-termag-box-source-ip'] ?? null, viaBoxAlb: !!boxAlbSource(req) };
  console.log('[BACKEND] ' + req.method + ' ' + req.url + ' saw ' + JSON.stringify(seen));
  if (!box) { res.writeHead(401).end('{"message":"Unknown or revoked box token"}'); return; }
  const bound = await bindDirectRequest(site, req, box, owner, {
    mode: async () => mode as any, refresh: async () => undefined, log: l => console.log(l), now: Date.now,
    boxAt: async ip => (byIp[ip] ? { id: byIp[ip] } : null),
  });
  if (!bound.ok) { console.log('[' + site + '] -> 403 ' + bound.audit); res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ message: bound.message, seen })); return; }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, seen }));
}).listen(Number(port), '127.0.0.1');
TS
"$tsx" "$work/backend.ts" "$BACKEND" "$mode" >"$work/backend.log" 2>&1 & pids+=($!)

# The real nginx configs, on test ports.
mkdir -p "$work/logs" "$work/tmp" "$work/snippets"
cp "$repo/deploy/nginx/termag-proxy.conf" "$work/snippets/termag-proxy.conf"
sed -e "s#listen 3040 default_server#listen $PUBLIC default_server#" -e "s#listen 3040;#listen $PUBLIC;#" \
    -e "s#/etc/nginx/snippets/#$work/snippets/#" -e "s#include /srv/termag/apps/\*/nginx.conf;##" \
    -e "s#127.0.0.1:3100#127.0.0.1:$BACKEND#" -e "s#/var/log/nginx/#$work/logs/#" \
    "$repo/deploy/nginx/termag-gateway.conf" >"$work/gateway.conf"
sed -e "s#listen 3042;#listen 127.0.0.1:$BOXES;#" \
    -e "s#/etc/nginx/snippets/#$work/snippets/#" -e "s#127.0.0.1:3100#127.0.0.1:$BACKEND#" -e "s#/var/log/nginx/#$work/logs/#" \
    "$repo/deploy/nginx/termag-internal-boxes.conf" >"$work/boxes.conf"
grep -q "listen 127.0.0.1:$BOXES;" "$work/boxes.conf" || { echo "termag-internal-boxes.conf no longer matches what this script rewrites"; exit 1; }
cat >"$work/nginx.conf" <<EOF
daemon off;
worker_processes 1;
pid $work/nginx.pid;
error_log $work/logs/error.log;
events {}
http {
    access_log $work/logs/access.log;
    client_body_temp_path $work/tmp/body;
    proxy_temp_path $work/tmp/proxy;
    fastcgi_temp_path $work/tmp/fastcgi;
    uwsgi_temp_path $work/tmp/uwsgi;
    scgi_temp_path $work/tmp/scgi;
    include $work/gateway.conf;
    include $work/boxes.conf;
}
EOF
if command -v nginx >/dev/null 2>&1; then
  nginx -p "$work" -c "$work/nginx.conf" -e "$work/logs/error.log" & pids+=($!)
else
  container=$(docker run -d --rm --network host -v "$work:$work" nginx:stable-alpine nginx -p "$work" -c "$work/nginx.conf" -e "$work/logs/error.log")
fi
for _ in $(seq 1 120); do curl -s -o /dev/null "http://127.0.0.1:$BACKEND/" && curl -s -o /dev/null "http://127.0.0.1:$BOXES/nowhere" && break; sleep 0.25; done
curl -s -o /dev/null "http://127.0.0.1:$BACKEND/" || { cat "$work/backend.log"; echo "the backend stand-in did not start"; exit 1; }

code() { curl -s -o "$work/body" -w '%{http_code}' "$@"; }
ALB="http://127.0.0.1:$BOXES/termag/api/status"
echo "mode=$mode"

echo "--- box A's token from box A (the ALB appended 10.0.1.10)"
echo "\$ curl -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.1.10' \$BOXES_ALB/termag/api/status"
got=$(code -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.1.10' "$ALB"); echo "$got $(cat "$work/body")"
check "allowed" 200 "$got"
check "the backend saw box A's address as the box ALB's source" 10.0.1.10 "$(jq -r .seen.boxSource "$work/body")"

echo "--- box A's token copied to box B (the ALB appended 10.0.2.20)"
echo "\$ curl -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.2.20' \$BOXES_ALB/termag/api/status"
got=$(code -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.2.20' "$ALB"); echo "$got $(cat "$work/body")"
if [ "$mode" = enforce ]; then
  check "refused" 403 "$got"
  check "…saying why" true "$(jq -r '.message | test("works only from its own box")' "$work/body")"
else check "allowed (log-only)" 200 "$got"; fi

echo "--- box B forging its way in: X-Forwarded-For, X-Termag-Box-Source-Ip and X-Termag-Box-Alb naming box A"
echo "\$ curl -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.1.10, 10.0.2.20' -H 'X-Termag-Box-Source-Ip: 10.0.1.10' -H 'X-Termag-Box-Alb: 1' \$BOXES_ALB/termag/api/status"
got=$(code -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.1.10, 10.0.2.20' -H 'X-Termag-Box-Source-Ip: 10.0.1.10' -H 'X-Termag-Box-Alb: 1' "$ALB"); echo "$got $(cat "$work/body")"
[ "$mode" = enforce ] && check "refused" 403 "$got"
check "the backend saw the ALB's entry, not box B's" 10.0.2.20 "$(jq -r .seen.boxSource "$work/body")"

echo "--- box B sending two X-Forwarded-For headers, the first naming box A (nginx joins repeated headers in arrival order; the ALB's entry is last)"
echo "\$ curl -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.1.10' -H 'X-Forwarded-For: 10.0.2.20' \$BOXES_ALB/termag/api/status"
got=$(code -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.1.10' -H 'X-Forwarded-For: 10.0.2.20' "$ALB"); echo "$got $(cat "$work/body")"
check "the backend saw the last header's entry" 10.0.2.20 "$(jq -r .seen.boxSource "$work/body")"
[ "$mode" = enforce ] && check "refused" 403 "$got"
got=$(code -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.1.10' -H 'X-Forwarded-For: 10.0.1.10, 10.0.2.20' "$ALB")
check "…and when the ALB appended to the last header line" 10.0.2.20 "$(jq -r .seen.boxSource "$work/body")"
got=$(code -H 'Authorization: Bearer tmag_a' -H 'X-Forwarded-For: 10.0.2.20' -H 'X-Forwarded-For: 10.0.1.10' "$ALB")
check "the last entry decides: a header ending in box A's address is box A's" 10.0.1.10 "$(jq -r .seen.boxSource "$work/body")"

echo "--- no source address at all"
echo "\$ curl -H 'Authorization: Bearer tmag_a' \$BOXES_ALB/termag/api/status   (no X-Forwarded-For)"
got=$(code -H 'Authorization: Bearer tmag_a' "$ALB"); echo "$got $(cat "$work/body")"
if [ "$mode" = enforce ]; then check "refused" 403 "$got"; else check "allowed (log-only)" 200 "$got"; fi

echo "--- box B's own token from box B"
got=$(code -H 'Authorization: Bearer tmag_b' -H 'X-Forwarded-For: 10.0.1.10, 10.0.2.20' "$ALB"); echo "$got"
check "allowed" 200 "$got"

echo "--- a box token on the public listener (:3040): the NAT path. The peer is a non-loopback address, here this host's own"
nat=$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$' | grep -v '^127\.' | head -1 || true)
if [ -z "$nat" ]; then echo "skip (no non-loopback address on this host)"; else
  echo "\$ curl -H 'Authorization: Bearer tmag_a' -H 'X-Termag-Box-Alb: 1' -H 'X-Termag-Box-Source-Ip: 10.0.1.10' \$PUBLIC/termag/api/status   (from $nat)"
  got=$(code -H 'Authorization: Bearer tmag_a' -H 'X-Termag-Box-Alb: 1' -H 'X-Termag-Box-Source-Ip: 10.0.1.10' "http://$nat:$PUBLIC/termag/api/status"); echo "$got $(cat "$work/body")"
  check "the forged markers arrived blank" "" "$(jq -r '.seen.boxAlb // ""' "$work/body")"
  check "…so the request is not bound to a box ALB source" false "$(jq -r .seen.viaBoxAlb "$work/body")"
  if [ "$mode" = enforce ]; then check "refused: a box token belongs on the internal path" 403 "$got"; else check "allowed (log-only), and logged" 200 "$got"; fi
fi

echo "--- an Actions log ticket for box A, through the boxes ALB (gh follows the broker's redirect with no bearer)"
LOG_URL="http://127.0.0.1:$BOXES/termag/api/cli/v1/github-broker/actions-logs/LgtE2eBoxAlb0123456789.SigE2eBoxAlb0123456789" # gitleaks:allow
got=$(code -H 'X-Forwarded-For: 10.0.1.10' "$LOG_URL"); echo "from box A: $got"
check "allowed from box A" 200 "$got"
check "the backend saw box A's address as the box ALB's source" 10.0.1.10 "$(jq -r .seen.boxSource "$work/body")"
got=$(code -H 'X-Forwarded-For: 10.0.2.20' "$LOG_URL"); echo "from box B: $got"
if [ "$mode" = enforce ]; then check "refused from box B" 403 "$got"; else check "allowed from box B (log-only)" 200 "$got"; fi
check "the access log has no ticket in it" "" "$(grep -F 'E2eBoxAlb' "$work/logs/access.log" || true)"
check "...but has the redacted path" true "$(grep -qF 'github-broker/actions-logs/<redacted>' "$work/logs/access.log" && echo true || echo false)"

echo "--- the boxes listener answers only what a box uses"
check "/termag/internal/ is 404" 404 "$(code -H 'X-Forwarded-For: 10.0.1.10' "http://127.0.0.1:$BOXES/termag/internal/claude-authz/x")"
check "outside /termag/ is 404" 404 "$(code -H 'X-Forwarded-For: 10.0.1.10' "http://127.0.0.1:$BOXES/other")"

echo "--- the orchestrator's log"
grep -E '^\[(BOX-SOURCE|AGENT-ROUTES|GH-LOGS)\]' "$work/backend.log" || true
check "no token in it" "" "$(grep -E 'tmag_a|tmag_b' "$work/backend.log" | grep -v 'Bearer' || true)" # gitleaks:allow

exit $fail
