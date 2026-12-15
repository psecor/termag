#!/bin/sh
# No auth header reaches nginx's logs on the MCP broker's path. The real
# :3041 checks listener (termag-checks.conf) and :3040 gateway
# (termag-gateway.conf) run in front of a stand-in backend, and curl sends a
# recognisable sentinel in every credential-carrying header: the box token in
# Authorization, the gateway's caller proof, a cookie, and the upstream
# credential the check's allow answers with (x-termag-mcp-h-authorization).
# Then no access or error log may hold the sentinel. A positive control, an
# nginx log_format that does log Authorization, proves the scan can see one.
#
# The backend's half is backend/src/routes/mcpAuthzSentinel.test.ts, Envoy's
# scripts/e2e/mcp-broker-envoy.test.sh. The ALB's own access log has no header
# fields.
#
# Run: sh deploy/termag-mcp-sentinel.test.sh
# Needs nginx, curl and python3; SKIP without them.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
CHECKS="$here/nginx/termag-checks.conf"
GATEWAY="$here/nginx/termag-gateway.conf"
failed=0
fail() { printf 'FAIL: %s\n  want: %s\n  got:  %s\n' "$1" "$2" "$3"; failed=1; }

command -v nginx >/dev/null 2>&1 || { [ -x /usr/sbin/nginx ] && PATH="$PATH:/usr/sbin"; } || true
for need in nginx curl python3; do
  command -v "$need" >/dev/null 2>&1 || { echo "SKIP: needs $need"; exit 0; }
done

SENT_BOX='tmag_SENTINEL_box_token_5e1b84' # gitleaks:allow (test sentinel)
SENT_CALLER='SENTINEL_caller_proof_5e1b84'
SENT_COOKIE='SENTINEL_cookie_5e1b84'
SENT_UP='SENTINEL_upstream_secret_5e1b84'
SENT_PROXY='SENTINEL_proxy_auth_5e1b84'

W=$(mktemp -d)
npid=
epid=
cleanup() { [ -n "$npid" ] && kill "$npid" 2>/dev/null; [ -n "$epid" ] && kill "$epid" 2>/dev/null; rm -rf "$W"; }
trap cleanup EXIT
free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
port=$(free_port)
checks_port=$(free_port)
echo_port=$(free_port)

# The backend: a check's allow carries the upstream credential, as
# services/mcpAuthz.ts sends one; /termag/oversize answers a header block
# nginx refuses (an error-log line); everything else is a 200.
cat >"$W/echo.py" <<'PY'
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        if "/mcp-authz/" in self.path:
            self.send_header("x-termag-user", "u1")
            self.send_header("x-termag-mcp-upstream", "https://mcp.example.test:443/mcp")
            self.send_header("x-termag-mcp-h-authorization", "Bearer " + sys.argv[2])
        if "/oversize" in self.path:
            self.send_header("x-big", "a" * 70000)
        self.send_header("content-length", "0")
        self.end_headers()
    do_POST = do_GET
    def log_message(self, *a):
        pass
http.server.HTTPServer(("127.0.0.1", int(sys.argv[1])), H).serve_forever()
PY
python3 "$W/echo.py" "$echo_port" "$SENT_UP" &
epid=$!
mkdir -p "$W/logs" "$W/tmp" "$W/snippets"
cp "$here/nginx/termag-proxy.conf" "$W/snippets/termag-proxy.conf"
sed -e "s#listen 3040 default_server#listen 127.0.0.1:$port default_server#" \
    -e "s#listen 3040;#listen 127.0.0.1:$port;#" \
    -e "s#/etc/nginx/snippets/#$W/snippets/#" \
    -e "s#include /srv/termag/apps/\*/nginx.conf;##" \
    -e "s#127.0.0.1:3100#127.0.0.1:$echo_port#" \
    -e "s#/var/log/nginx/#$W/logs/#" \
    "$GATEWAY" >"$W/gateway.conf"
sed -e "s#listen 3041;#listen 127.0.0.1:$checks_port;#" \
    -e "s#/etc/nginx/snippets/#$W/snippets/#" \
    -e "s#127.0.0.1:3100#127.0.0.1:$echo_port#" \
    "$CHECKS" >"$W/checks.conf"
# The checks listener sets no access_log of its own: it logs through the http
# level's (the distro's nginx.conf: the combined format). The leaky.log is the
# control: a format that does log Authorization, written for a request that
# asks for it with x-leak.
cat >"$W/nginx.conf" <<NGINXCONF
daemon off;
worker_processes 1;
pid $W/nginx.pid;
error_log $W/logs/error.log;
events {}
http {
    log_format leaky '\$remote_addr "\$request" auth="\$http_authorization"';
    map \$http_x_leak \$leak { default 0; 1 1; }
    access_log $W/logs/access.log combined;
    access_log $W/logs/leaky.log leaky if=\$leak;
    client_body_temp_path $W/tmp/body;
    proxy_temp_path $W/tmp/proxy;
    fastcgi_temp_path $W/tmp/fastcgi;
    uwsgi_temp_path $W/tmp/uwsgi;
    scgi_temp_path $W/tmp/scgi;
    include $W/gateway.conf;
    include $W/checks.conf;
}
NGINXCONF
if ! nginx -p "$W" -c "$W/nginx.conf" -e "$W/logs/error.log" -t >"$W/t.out" 2>&1; then
  cat "$W/t.out"
  fail 'the configs load' 'nginx -t ok' failed
  exit 1
fi
nginx -p "$W" -c "$W/nginx.conf" -e "$W/logs/error.log" &
npid=$!
for _ in $(seq 1 50); do curl -sf -o /dev/null "http://127.0.0.1:$port/termag/" && break; sleep 0.1; done

# One request with every credential header a box, the gateway or a client
# could send; extra curl arguments follow the URL.
send() {
  url=$1
  shift
  curl -s -o /dev/null -w '%{http_code}' \
    -H "authorization: Bearer $SENT_BOX" -H "x-termag-caller-authorization: $SENT_CALLER" \
    -H "cookie: termag.sid=$SENT_COOKIE" -H "proxy-authorization: Basic $SENT_PROXY" \
    -H "x-termag-mcp-h-authorization: Bearer $SENT_UP" -H 'x-termag-source-ip: 10.0.1.10' \
    "$@" "$url"
}

got="$(send "http://127.0.0.1:$checks_port/termag/internal/mcp-authz/c/c1/mcp")"
[ "$got" = 200 ] || fail 'the MCP check passes through :3041' 200 "$got"
got="$(curl -s -D - -o /dev/null "http://127.0.0.1:$checks_port/termag/internal/mcp-authz/c/c1/mcp" | grep -ci "^x-termag-mcp-h-authorization: Bearer $SENT_UP" || true)"
[ "$got" = 1 ] || fail 'the allow does carry the upstream credential to Envoy, so the scan has something to find' 1 "$got"
send "http://127.0.0.1:$checks_port/termag/internal/mcp-authz/c/c1/mcp?x=1" >/dev/null
got="$(send "http://127.0.0.1:$checks_port/termag/internal/mcp-authz/oversize")"
[ "$got" = 502 ] || fail "an oversized allow on :3041 reaches the checks proxy and is nginx's 502" 502 "$got"
send "http://127.0.0.1:$checks_port/no/such/path" >/dev/null
send "http://127.0.0.1:$port/termag/api/projects" >/dev/null
send "http://127.0.0.1:$port/termag/internal/mcp-authz/c/c1/mcp" >/dev/null
send "http://127.0.0.1:$port/termag/oversize" >/dev/null
send "http://127.0.0.1:$checks_port/termag/internal/mcp-authz/c/c1/mcp" -H 'x-leak: 1' >/dev/null
sleep 0.3

if [ -s "$W/logs/access.log" ] && [ -s "$W/logs/error.log" ]; then :; else
  fail 'both logs have lines to scan' 'non-empty' "access $(wc -l <"$W/logs/access.log") error $(wc -l <"$W/logs/error.log")"
fi
for p in "$checks_port" "$port"; do
  got="$(grep 'too big header' "$W/logs/error.log" | grep -c "host: \"127.0.0.1:$p\"" || true)"
  [ "$got" -ge 1 ] || fail "the oversized-header request on :$p wrote an error-log line" '>=1' "$got"
done
for s in "$SENT_BOX" "$SENT_CALLER" "$SENT_COOKIE" "$SENT_UP" "$SENT_PROXY"; do
  for f in access.log error.log; do
    got="$(grep -c "$s" "$W/logs/$f" || true)"
    [ "$got" = 0 ] || fail "$f never holds $s" 0 "$got"
  done
done
got="$(grep -c "Bearer $SENT_BOX" "$W/logs/leaky.log" || true)"
[ "$got" -ge 1 ] || fail 'the control (a log_format with $http_authorization) is caught by the same scan' '>=1' "$got"

[ "$failed" = 0 ] && echo PASS
exit "$failed"
