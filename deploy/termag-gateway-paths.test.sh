#!/bin/sh
# The orchestrator's nginx gateway (deploy/nginx/termag-gateway.conf) refuses a
# non-canonical request path to termag with 400: a "." or ".." segment, %2E,
# %2F or %5C in either case, a raw backslash, or a "#", in the path (not the
# query). Canonical paths, and every path a hosted app owns, pass as sent. Runs
# the real config under a temp prefix, with termag and one hosted app both
# pointed at an upstream that answers with the path it got.
# Skips when nginx, curl or python3 is not installed.
#
# Run: sh deploy/termag-gateway-paths.test.sh
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
command -v nginx >/dev/null 2>&1 || { [ -x /usr/sbin/nginx ] && PATH="$PATH:/usr/sbin"; } || true
for tool in nginx curl python3; do
  command -v "$tool" >/dev/null 2>&1 || { echo "SKIP: termag-gateway-paths needs nginx, curl and python3"; exit 0; }
done

W=$(mktemp -d)
pid=
echo_pid=
cleanup() { [ -n "$pid" ] && kill "$pid" 2>/dev/null; [ -n "$echo_pid" ] && kill "$echo_pid" 2>/dev/null; rm -rf "$W"; }
trap cleanup EXIT
failed=0
fail() { printf 'FAIL: %s\n  want: %s\n  got:  %s\n' "$1" "$2" "$3"; failed=1; }

free_port() { python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1])'; }
port=$(free_port)
upstream=$(free_port)

cat >"$W/echo.py" <<'EOF'
import http.server, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = ('path=' + self.path).encode()
        self.send_response(200)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
http.server.HTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
EOF
python3 "$W/echo.py" "$upstream" &
echo_pid=$!

mkdir -p "$W/logs" "$W/tmp"
cp "$here/nginx/termag-proxy.conf" "$W/termag-proxy.conf"
cat >"$W/app.conf" <<EOF
location /myapp {
    proxy_pass http://127.0.0.1:$upstream;
    include $W/termag-proxy.conf;
}
EOF
sed -e "s#listen 3040 default_server#listen 127.0.0.1:$port default_server#" \
    -e "s#listen 3040;#listen 127.0.0.1:$(free_port);#" \
    -e "s#/etc/nginx/snippets/termag-proxy.conf#$W/termag-proxy.conf#" \
    -e "s#include /srv/termag/apps/\*/nginx.conf;#include $W/app.conf;#" \
    -e "s#127.0.0.1:3100#127.0.0.1:$upstream#" \
    -e "s#/var/log/nginx/#$W/logs/#" \
    "$here/nginx/termag-gateway.conf" >"$W/gateway.conf"
grep -q "include $W/app.conf;" "$W/gateway.conf" || { fail 'the hosted-app include is rewritten to the test app' 'present' 'missing'; exit 1; }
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
}
EOF
nginx -p "$W" -c "$W/nginx.conf" -e "$W/logs/error.log" -t >"$W/t.out" 2>&1 || { cat "$W/t.out"; fail 'the gateway config loads' 'nginx -t ok' 'failed'; exit 1; }
nginx -p "$W" -c "$W/nginx.conf" -e "$W/logs/error.log" &
pid=$!
for _ in $(seq 1 40); do curl -s -o /dev/null "http://127.0.0.1:$port/myapp/" && break; sleep 0.1; done

# The path goes on the request line exactly as written (--path-as-is: curl
# resolves no dot segments), so these test what a raw client can send.
status() { curl -s --path-as-is -o /dev/null -w '%{http_code}' "$@"; }
body() { curl -s --path-as-is "$@"; }
# curl drops a "#" and what follows; this sends the request line as given.
raw_status() {
  python3 - "$port" "$1" <<'PY'
import socket, sys
s = socket.create_connection(('127.0.0.1', int(sys.argv[1])))
s.sendall(('GET %s HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n' % sys.argv[2]).encode())
print(s.recv(64).split(b' ')[1].decode())
PY
}

# refused <what> <path> [curl args]
refused() {
  what=$1; path=$2; shift 2
  got=$(status "$@" "http://127.0.0.1:$port$path")
  [ "$got" = 400 ] || fail "$what ($path)" 400 "$got"
}
# passed <what> <path> <path the upstream should get>
passed() {
  got=$(body "http://127.0.0.1:$port$2")
  [ "$got" = "path=$3" ] || fail "$1 ($2)" "path=$3" "$got"
}

refused 'a .. segment'                     '/termag/a/../b'
refused 'a . segment'                      '/termag/./b'
refused 'a trailing .. segment'            '/termag/a/..'
refused 'a trailing . segment'             '/termag/a/.'
refused 'a .. segment before the query'    '/termag/a/..?x=1'
refused 'an encoded dot, lower case'       '/termag/a/%2e%2e/b'
refused 'an encoded dot, upper case'       '/termag/a/%2E/b'
refused 'an encoded dot inside a segment'  '/termag/a%2eb'
refused 'an encoded slash, lower case'     '/termag/a%2fb'
refused 'an encoded slash, upper case'     '/termag/a%2Fb'
refused 'an encoded backslash, lower case' '/termag/a%5cb'
refused 'an encoded backslash, upper case' '/termag/a%5Cb'
refused 'a raw backslash'                  '/termag/a\b'
refused 'a raw backslash with dots'        '/termag/a\..\b'
refused 'a path from outside into termag'  '/myapp/../termag/b'
refused 'a path location /termag routes'   '/termagx/a/../b'
refused 'a WebSocket upgrade'              '/termag/a/../b' -H 'Connection: Upgrade' -H 'Upgrade: websocket'
for path in '/termag/a#x' '/termag/a/..#x' '/termag/a#/../b'; do
  got=$(raw_status "$path")
  [ "$got" = 400 ] || fail "a fragment marker ($path)" 400 "$got"
done

passed 'a plain path'                      '/termag/api/me'                       '/termag/api/me'
passed 'the bare prefix'                   '/termag'                              '/termag'
passed 'a segment that starts with a dot'  '/termag/.well-known/x'                '/termag/.well-known/x'
passed 'dots inside segments'              '/termag/a..b/..c/c../a.b'             '/termag/a..b/..c/c../a.b'
passed 'other encodings, as sent'          '/termag/a%20b/%41%3a'                 '/termag/a%20b/%41%3a'
passed 'anything in the query string'      '/termag/a?next=/x/../y&u=%2F%5c%2e'   '/termag/a?next=/x/../y&u=%2F%5c%2e'
passed 'a hosted app keeps its own paths'  '/myapp/a%2Fb/%2e/c'                   '/myapp/a%2Fb/%2e/c'
passed 'a path from termag into a hosted app is the app'\''s' '/termag/../myapp/x' '/termag/../myapp/x'

# A refused request's access-log line never carries its URI: a legacy agent's
# ?token= would be in it, and the agent location's query-free format doesn't
# apply to a request refused before any location.
refused 'a non-canonical agent path' '/termag/ws/./agent?token=tmag_refusedsentinel'
if grep -q refusedsentinel "$W/logs/access.log"; then
  fail 'a refused request is logged without its URI' 'no token in access.log' "$(grep refusedsentinel "$W/logs/access.log")"
fi
grep -q '"GET <refused> HTTP/1.1" 400' "$W/logs/access.log" || fail 'a refused request is logged as <refused>' '"GET <refused> HTTP/1.1" 400' "$(tail -1 "$W/logs/access.log")"

got=$(status "http://127.0.0.1:$port/termag/internal/x")
[ "$got" = 404 ] || fail 'a canonical internal path still 404s on this listener' 404 "$got"

if [ "$failed" = 0 ]; then
  echo 'PASS: the nginx gateway refuses non-canonical paths to termag'
else
  echo '--- error.log'; cat "$W/logs/error.log"
  exit 1
fi
