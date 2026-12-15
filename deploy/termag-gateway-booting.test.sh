#!/bin/sh
# While the termag backend isn't listening (a fresh orchestrator host before
# termag.service is up, which the ALB fails open to when the only other host is
# unhealthy), nginx answers a retryable 503 with Retry-After, not its 502
# (deploy/nginx/termag-gateway.conf, the map $termag_upstream_refused and
# @termag_booting). A running backend's failures stay what they were: a
# connection it drops is still nginx's 502, and its own 502 and 503 pass
# through untouched. The box agent's socket location, whose access log format
# leaves out the query (an old agent's token), keeps the plain 502.
#
# Static checks always run; the running cases need nginx, curl and python3.
#
# Run: sh deploy/termag-gateway-booting.test.sh
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
GATEWAY="$here/nginx/termag-gateway.conf"
BOXES="$here/nginx/termag-internal-boxes.conf"
failed=0
fail() { printf 'FAIL: %s\n  want: %s\n  got:  %s\n' "$1" "$2" "$3"; failed=1; }
code() { sed 's/#.*//' "$1"; }

# Every location that proxies to the backend sends nginx's 502 to
# @termag_booting, except the agent socket's and the ALB health checks (a 503
# fails the check as a 502 does).
for conf in "$GATEWAY" "$BOXES"; do
  got="$(code "$conf" | awk '
    { l = $0; sub(/^[ \t]+/, "", l) }
    l ~ /^location / { loc = l; proxied = 0; booting = 0 }
    l ~ /^proxy_pass http:\/\/127\.0\.0\.1:3100/ { proxied = 1 }
    l == "error_page 502 = @termag_booting;" { booting = 1 }
    l == "}" && loc != "" {
      if (proxied && !booting && loc != "location = /termag/ws/agent {" && loc != "location = /healthz {") print loc
      if (!proxied && booting) print "not proxied: " loc
      loc = ""
    }')"
  [ -z "$got" ] || fail "$(basename "$conf"): every backend location but the agent's and /healthz has the booting error_page" none "$got"
  got="$(code "$conf" | awk '{ l = $0; sub(/^[ \t]+/, "", l) } l == "location = /termag/ws/agent {" { f = 1 } f && /@termag_booting/ { print "booting" } f && l == "}" { f = 0 }')"
  [ -z "$got" ] || fail "$(basename "$conf"): the agent socket keeps the plain 502 (its log format must apply)" none "$got"
done

# One @termag_booting per server block that proxies to the backend, all alike.
named() { code "$1" | awk '/location @termag_booting \{/ { f = 1; n++ } f { print n ": " $0 } f && /^    \}/ { f = 0 }'; }
got="$(named "$GATEWAY" | grep -c '^[0-9]*: *location @termag_booting {' || true)"
[ "$got" = 2 ] || fail 'termag-gateway.conf has @termag_booting in both :3040 server blocks' 2 "$got"
got="$(named "$BOXES" | grep -c '^[0-9]*: *location @termag_booting {' || true)"
[ "$got" = 1 ] || fail 'termag-internal-boxes.conf has @termag_booting' 1 "$got"
first="$(named "$GATEWAY" | sed -n 's/^1: //p')"
for copy in "$(named "$GATEWAY" | sed -n 's/^2: //p')" "$(named "$BOXES" | sed -n 's/^1: //p')"; do
  [ "$copy" = "$first" ] || fail 'every @termag_booting is the same' "$first" "$copy"
done

command -v nginx >/dev/null 2>&1 || { [ -x /usr/sbin/nginx ] && PATH="$PATH:/usr/sbin"; } || true
if ! command -v nginx >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then
  [ "$failed" = 0 ] || exit 1
  echo 'SKIP: the running cases need nginx, curl and python3 (static checks passed)'
  exit 0
fi

W=$(mktemp -d)
npid=
upid=
cleanup() { [ -n "$npid" ] && kill "$npid" 2>/dev/null; [ -n "$upid" ] && kill "$upid" 2>/dev/null; rm -rf "$W"; }
trap cleanup EXIT
free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
port=$(free_port)
boxes=$(free_port)
up=$(free_port)

mkdir -p "$W/logs" "$W/tmp" "$W/snippets"
cp "$here/nginx/termag-proxy.conf" "$W/snippets/termag-proxy.conf"
# The preview server block's server_name, as the boot script renders it before
# nginx starts (deploy/termag-preview-nginx.conf), when tsx is here to run it.
if [ -x "$here/../backend/node_modules/.bin/tsx" ]; then tsx="$here/../backend/node_modules/.bin/tsx"; else tsx=$(command -v tsx || true); fi
[ -n "$tsx" ] && PREVIEW_LINKS_DOMAIN=previews.test TERMAG_PREVIEW_SNIPPET="$W/snippets/termag-preview-server-name.conf" TERMAG_NGINX_TEST='' \
  "$tsx" "$here/../backend/src/scripts/previewNginxSnippet.ts" 2>/dev/null || true
sed -e "s#listen 3040 default_server#listen 127.0.0.1:$port default_server#" \
    -e "s#listen 3040;#listen 127.0.0.1:$port;#" \
    -e "s#/etc/nginx/snippets/#$W/snippets/#" \
    -e "s#include /srv/termag/apps/\*/nginx.conf;##" \
    -e "s#127.0.0.1:3100#127.0.0.1:$up#" \
    -e "s#/var/log/nginx/#$W/logs/#" \
    "$GATEWAY" >"$W/gateway.conf"
sed -e "s#listen 3042;#listen 127.0.0.1:$boxes;#" \
    -e "s#/etc/nginx/snippets/#$W/snippets/#" \
    -e "s#127.0.0.1:3100#127.0.0.1:$up#" \
    -e "s#/var/log/nginx/#$W/logs/#" \
    "$BOXES" >"$W/boxes.conf"
cat >"$W/nginx.conf" <<EOF
daemon off;
worker_processes 1;
pid $W/nginx.pid;
error_log $W/logs/error.log;
events {}
http {
    access_log $W/logs/access.log;
    client_body_temp_path $W/tmp/body;
    proxy_temp_path $W/tmp/proxy;
    fastcgi_temp_path $W/tmp/fastcgi;
    uwsgi_temp_path $W/tmp/uwsgi;
    scgi_temp_path $W/tmp/scgi;
    include $W/gateway.conf;
    include $W/boxes.conf;
}
EOF
nginx -p "$W" -c "$W/nginx.conf" -e "$W/logs/error.log" -t >"$W/t.out" 2>&1 || { cat "$W/t.out"; fail 'the configs load' 'nginx -t ok' 'failed'; exit 1; }
nginx -p "$W" -c "$W/nginx.conf" -e "$W/logs/error.log" &
npid=$!
for _ in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$port/" && break; sleep 0.1; done

# An upstream in one of three modes: "drop" accepts and closes without
# answering (a running backend that fails), "ok" answers 200, "own503"
# answers its own 503 (a draining backend).
cat >"$W/up.py" <<'PY'
import http.server, socket, sys
port, mode = int(sys.argv[1]), sys.argv[2]
if mode == "drop":
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(("127.0.0.1", port)); s.listen()
    while True:
        c, _ = s.accept(); c.recv(65536); c.close()
class H(http.server.BaseHTTPRequestHandler):
    def answer(self):
        n = int(self.headers.get("content-length") or 0)
        if n: self.rfile.read(n)
        code, body = (200, b'{"ok":true}') if mode == "ok" else (503, b'{"error":"This orchestrator is draining"}')
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    do_GET = do_POST = answer
    def log_message(self, *a):
        pass
http.server.HTTPServer(("127.0.0.1", port), H).serve_forever()
PY
upstream() {
  [ -n "$upid" ] && { kill "$upid" 2>/dev/null; wait "$upid" 2>/dev/null || true; upid=; }
  [ "$1" = down ] && return 0
  python3 "$W/up.py" "$up" "$1" &
  upid=$!
  for _ in $(seq 1 50); do python3 -c 'import socket,sys; socket.create_connection(("127.0.0.1", int(sys.argv[1])), 0.2)' "$up" 2>/dev/null && return 0; sleep 0.1; done
  fail "the $1 upstream starts" listening 'not listening'
}
# status|Retry-After|X-Termag-Booting|Content-Type
probe() {
  curl -s -o "$W/body" -D "$W/head" "$@" >/dev/null || true
  awk 'BEGIN { IGNORECASE = 1 }
    NR == 1 { s = $2 }
    tolower($1) == "retry-after:" { r = $2 }
    tolower($1) == "x-termag-booting:" { b = $2 }
    tolower($1) == "content-type:" { t = $2 }
    END { gsub(/\r/, "", r); gsub(/\r/, "", b); gsub(/\r|;/, "", t); printf "%s|%s|%s|%s\n", s, r, b, t }' "$W/head"
}
upgrade='-H Connection:Upgrade -H Upgrade:websocket -H Sec-WebSocket-Version:13 -H Sec-WebSocket-Key:dGhlIHNhbXBsZSBub25jZQ==' # gitleaks:allow

# The backend is down: nothing listens on its port.
upstream down
for path in /termag/api/projects /termag/health/serving /termag/ /termag/previews/confirm/x /termag/api/cli/v1/preview-links/confirmations/x /termag/api/cli/v1/github-broker/actions-logs/x /termag/previews/my-app; do
  got="$(probe "http://127.0.0.1:$port$path")"
  [ "$got" = '503|5|1|text/html' ] || fail ":3040 $path, backend down: a retryable 503" '503|5|1|text/html' "$got"
done
got="$(probe -X POST -d '{}' -H 'Content-Type: application/json' "http://127.0.0.1:$port/termag/api/projects/p1/chat")"
[ "$got" = '503|5|1|text/html' ] || fail 'a POST gets the same 503 (it never reached the backend)' '503|5|1|text/html' "$got"
grep -q 'termag is starting' "$W/body" || fail 'the 503 says termag is starting' 'termag is starting' "$(cat "$W/body")"
grep -qi '^cache-control: no-store' "$W/head" || fail 'the 503 is not cached' 'Cache-Control: no-store' "$(grep -i cache-control "$W/head" || echo none)"
# shellcheck disable=SC2086
got="$(probe $upgrade "http://127.0.0.1:$port/termag/ws/status")"
[ "$got" = '503|5|1|text/html' ] || fail 'a browser socket upgrade gets the 503 too' '503|5|1|text/html' "$got"
# shellcheck disable=SC2086
got="$(probe $upgrade -H 'Authorization: Bearer tmag_x' "http://127.0.0.1:$port/termag/ws/agent")"
[ "$got" = '502|||text/html' ] || fail "the agent's socket keeps the plain 502" '502|||text/html' "$got"
if [ -f "$W/snippets/termag-preview-server-name.conf" ]; then
  got="$(probe -H 'Host: my-app.previews.test' "http://127.0.0.1:$port/app.js")"
  [ "$got" = '503|5|1|text/html' ] || fail 'a preview host gets the 503 (the preview server block)' '503|5|1|text/html' "$got"
else
  echo 'SKIP: the preview host case needs tsx (the backend'"'"'s node_modules) to render its server_name'
fi
got="$(probe "http://127.0.0.1:$boxes/termag/api/cli/v1/status")"
[ "$got" = '503|5|1|text/html' ] || fail ':3042 (boxes) gets the 503' '503|5|1|text/html' "$got"
got="$(probe "http://127.0.0.1:$boxes/healthz")"
[ "${got%%|*}" = 502 ] || fail ":3042's ALB health check is untouched (any non-200 fails it)" 502 "${got%%|*}"
# The CLI reads a 503 without a JSON body as the edge answering while the
# orchestrator restarts (cli/src/api.ts, cli-go/internal/cli/api.go): keep it
# JSON-less, or the CLI would take it for termag's own answer.
if grep -q '^[[:space:]]*[{[]' "$W/body"; then fail 'the 503 body is not JSON' 'html' "$(cat "$W/body")"; fi
# The upstream error still lands in the error log, and the access log says 503.
got=$(grep -c 'connect() failed (111.*/termag/api/projects ' "$W/logs/error.log" || true)
[ "$got" -ge 1 ] || fail "the refused connect is still in the error log" '>=1' "$got"
got=$(grep -c '"GET /termag/api/projects HTTP/1.1" 503 ' "$W/logs/access.log" || true)
[ "$got" = 1 ] || fail 'the access log has the 503' 1 "$got"

# A running backend that drops the connection: still nginx's 502, no Retry-After.
upstream drop
got="$(probe "http://127.0.0.1:$port/termag/api/projects")"
[ "$got" = '502|||text/html' ] || fail "a running backend's dropped connection is still a 502" '502|||text/html' "$got"
got="$(probe "http://127.0.0.1:$boxes/termag/api/cli/v1/status")"
[ "$got" = '502|||text/html' ] || fail 'the same on :3042' '502|||text/html' "$got"

# The backend's own 503 (draining) passes through as it sent it.
upstream own503
got="$(probe "http://127.0.0.1:$port/termag/api/projects")"
[ "$got" = '503|||application/json' ] || fail "the backend's own 503 passes through untouched" '503|||application/json' "$got"

# Up: 200.
upstream ok
got="$(probe "http://127.0.0.1:$port/termag/api/projects")"
[ "$got" = '200|||application/json' ] || fail 'backend up: 200' '200|||application/json' "$got"

if [ "$failed" = 0 ]; then
  echo 'PASS: nginx answers a retryable 503 while the backend is not listening, and a running backend'"'"'s 502 stays a 502'
else
  echo '--- access.log'; cat "$W/logs/access.log"; echo '--- error.log'; cat "$W/logs/error.log"
  exit 1
fi
