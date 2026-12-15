#!/usr/bin/env bash
# Tests the e2e stack's GitHub stand-ins (E2E_FAKE_GITHUB=1) against the api.github.com stub
# (fakes/github-stub.mjs) on a loopback port. fakes/gh, a box's gh: the token it keeps, issues and PRs
# through the stub, `gh api`, and a clear failure for any command it doesn't model (an exit 0 would read,
# to an agent, as success). And that the stack fails closed, never reaching real
# GitHub: the box gh, the backend's fetch redirect (fakes/github-redirect.cjs) and a box's git
# (fakes.sh fakes_box_github_gitconfig) refuse or reroute every GitHub host the stub doesn't serve.
#
# Run: bash scripts/e2e/fakes/gh.test.sh
set -uo pipefail

fakes=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
WORK=$(mktemp -d)
stub_pid=
trap '[ -n "$stub_pid" ] && kill "$stub_pid" 2>/dev/null; rm -rf "$WORK"' EXIT
fails=0
check() {
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1"; echo "     want: $2"; echo "     got:  $3"; fails=$((fails + 1)); fi
}

# A free port from the OS; the stub is given 30 s to listen, and the run stops with its log if it never does.
port=$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
E2E_GITHUB_PORT=$port node "$fakes/github-stub.mjs" >"$WORK/stub.log" 2>&1 &
stub_pid=$!
up=
for _ in $(seq 1 300); do
  curl -fsS "http://127.0.0.1:$port/meta" >/dev/null 2>&1 && { up=1; break; }
  kill -0 "$stub_pid" 2>/dev/null || break
  sleep 0.1
done
[ -n "$up" ] || { echo "the GitHub stub did not come up on port $port:"; cat "$WORK/stub.log"; exit 1; }

mkdir -p "$WORK/bin" "$WORK/home"
# As fakes.sh installs it on a box: the stub's URL in place of the placeholder.
sed "s|@E2E_GITHUB_URL@|http://127.0.0.1:$port|" "$fakes/gh" >"$WORK/bin/gh"
chmod 0755 "$WORK/bin/gh"
cp "$fakes/gh-stub.mjs" "$WORK/bin/gh-stub.mjs"
# This machine's own GitHub settings stay out (a termag box sets GH_HOST to its broker).
gh() { env -u GH_HOST -u GH_TOKEN -u E2E_REAL_GH HOME="$WORK/home" PATH="$WORK/bin:$PATH" "$WORK/bin/gh" "$@"; }

echo "--- auth"
echo tok_e2e | gh auth login --hostname github.com --git-protocol https --with-token
check "auth login with termag-credentials' flags keeps the token" "tok_e2e" "$(gh auth token -h github.com)"
check "auth status" "github.com: logged in (stub)" "$(gh auth status)"

echo "--- issues"
check "no issues yet" "" "$(gh issue list -R e2e-org/sample --state open)"
url=$(gh issue create -R e2e-org/sample --title "Dependabot intake can't read e2e-org/sample's alerts (403)" --body "the token lacks security events")
check "issue create prints the issue's URL" "https://github.com/e2e-org/sample/issues/1" "$url"
check "issue list shows it (number, state, title)" "1	OPEN	Dependabot intake can't read e2e-org/sample's alerts (403)" \
  "$(gh issue list -R e2e-org/sample --state open | cut -f1-3)"
check "issue list --search matches its title" "1" "$(gh issue list -R e2e-org/sample --search "Dependabot intake can't read" --state open | cut -f1)"
check "issue list --search that matches nothing" "" "$(gh issue list -R e2e-org/sample --search "nothing like it" | cut -f1)"
check "closed issues: none" "" "$(gh issue list -R e2e-org/sample --state closed)"
check "the stub keeps it per repository" "[]" "$(curl -fsS -H 'authorization: token tok_e2e' "http://127.0.0.1:$port/repos/e2e-org/sample-api/issues")"
check "and answers it by number" "Dependabot intake can't read e2e-org/sample's alerts (403)" \
  "$(curl -fsS -H 'authorization: token tok_e2e' "http://127.0.0.1:$port/repos/e2e-org/sample/issues/1" | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).title))')"
check "the stub refuses an issue with no title" "422" \
  "$(curl -s -o /dev/null -w '%{http_code}' -H 'authorization: token tok_e2e' -d '{}' "http://127.0.0.1:$port/repos/e2e-org/sample/issues")"

echo "--- the checkout's repository, as gh reads it from origin"
git init -q -b feat "$WORK/co" && git -C "$WORK/co" remote add origin https://github.com/e2e-org/sample.git
co() { (cd "$WORK/co" && gh "$@"); }
check "issue list without -R is origin's" "1" "$(co issue list | cut -f1)"
out=$(co pr view --json number,url 2>&1); rc=$?
check "pr view with no PR for the branch fails as gh does" "1 no pull requests found for branch \"feat\"" "$rc $out"
pr=$(co pr create --title "Upgrade minimist" --body "Fixes it" --base main --head feat)
check "pr create prints the PR's URL" "https://github.com/e2e-org/sample/pull/1" "$pr"
check "pr view finds it by the branch" '{"number":1,"url":"https://github.com/e2e-org/sample/pull/1"}' "$(co pr view --json number,url)"

for r in e2e-org/sample.git https://github.com/e2e-org/sample.git http://github.com/e2e-org/sample/ git@github.com:e2e-org/sample.git github.com/e2e-org/sample \
  ssh://git@github.com/e2e-org/sample.git https://www.github.com/e2e-org/sample; do
  check "-R $r is e2e-org/sample" "1" "$(gh issue list -R "$r" | cut -f1)"
done
check "GH_REPO names the repository, as gh reads it" "1" "$(GH_REPO=https://github.com/e2e-org/sample.git gh issue list | cut -f1)"
check "pr view <URL> reads the URL's repository, outside any checkout" '{"number":1,"title":"Upgrade minimist"}' \
  "$(cd "$WORK" && gh pr view https://github.com/e2e-org/sample/pull/1 --json number,title)"
check "pr view <URL> with .git and www reads the same pull request" '{"number":1}' \
  "$(cd "$WORK" && gh pr view https://www.github.com/e2e-org/sample.git/pull/1 --json number)"
out=$(co pr view https://github.com/e2e-org/sample-api/pull/1 --json number 2>&1); rc=$?
check "pr view <another repo's URL> asks that repo, not the checkout's" "1 GraphQL: Could not resolve to a PullRequest with the number of 1. (repository.pullRequest)" "$rc $out"

echo "--- gh api"
check "gh api fills in {owner}/{repo} from the checkout, as gh does" "1" "$(co api 'repos/{owner}/{repo}/pulls?state=open' | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).length))')"
check "gh api GETs a path" "e2e-octocat" "$(gh api user | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).login))')"
gh api repos/e2e-org/nope/no-such-route --silent >/dev/null 2>"$WORK/api.err"; rc=$?
check "gh api fails on an HTTP error, as gh does" "1 gh: Not Found (HTTP 404)" "$rc $(cat "$WORK/api.err")"

echo "--- anything else"
gh repo fork e2e-org/sample >/dev/null 2>"$WORK/err"; rc=$?
check "an unmodelled command exits non-zero" 1 "$rc"
check "and says so" "gh repo fork e2e-org/sample: the e2e stand-in doesn't model this command (scripts/e2e/fakes/gh)" "$(cat "$WORK/err")"
check "every call is still recorded" yes "$(grep -q '^gh repo fork e2e-org/sample$' "$WORK/home/.config/gh/calls" && echo yes || echo no)"

echo "--- it never reaches real GitHub"
# A "real gh" that says so if it is ever run.
printf '#!/bin/sh\necho "REAL GH RAN: $*"\n' >"$WORK/real-gh"; chmod 0755 "$WORK/real-gh"
realgh() { env -u GH_TOKEN E2E_REAL_GH="$WORK/real-gh" HOME="$WORK/home" PATH="$WORK/bin:$PATH" "$@"; }
for h in api.github.com uploads.github.com raw.githubusercontent.com; do
  out=$(realgh env -u GH_HOST -u E2E_REAL_GH_HOSTS "$WORK/bin/gh" api user --hostname "$h" 2>&1); rc=$?
  check "--hostname $h is refused, not passed to the real gh" "1 gh api user --hostname $h: $h is not github.com, and the e2e stand-in reaches only the stub (hosts for the real gh: E2E_REAL_GH_HOSTS, none set)" "$rc $out"
done
for h in API.GitHub.com api.github.com. Raw.GitHubUserContent.com; do
  out=$(realgh "$WORK/bin/gh" api user --hostname "$h" 2>&1); rc=$?
  check "--hostname $h (case, a trailing dot) is GitHub's too, never the real gh" "1 no" "$rc $(echo "$out" | grep -q 'REAL GH RAN' && echo yes || echo no)"
done
out=$(realgh env GH_HOST=api.github.com "$WORK/bin/gh" issue list -R e2e-org/sample 2>&1); rc=$?
check "GH_HOST=api.github.com is refused too" 1 "$rc"
check "and the real gh never ran" no "$(echo "$out" | grep -q 'REAL GH RAN' && echo yes || echo no)"
check "github.com goes to the stub even with a real gh at hand" "1" "$(realgh env -u GH_HOST "$WORK/bin/gh" issue list -R e2e-org/sample | cut -f1)"
# The real gh runs only for a host named in E2E_REAL_GH_HOSTS (the broker, in a stack that has one); every other
# spelling of a host is refused, GitHub's or not.
printf '#!/bin/sh\necho "REAL GH RAN: GH_HOST=${GH_HOST-unset} GH_REPO=${GH_REPO-unset} $*"\n' >"$WORK/real-gh"
refused() { # <label> <env…> -- <gh args…>: exits 1 and never runs the real gh
  local label=$1; shift
  local out rc
  out=$(realgh env -u GH_HOST -u GH_REPO E2E_REAL_GH_HOSTS=localhost "$@" 2>&1); rc=$?
  check "$label is refused" "1 no" "$rc $(echo "$out" | grep -q 'REAL GH RAN' && echo yes || echo no)"
}
for h in github.com:443 api.github.com:443 user@github.com ' github.com' 'github.com ' github.com/ ghcr.io 'api.github.com%2e' '[api.github.com]' \
  xn--github.com api.github.com.evil.example ghe.example.com github.com.. localhost:443 LOCALHOST.evil.example; do
  refused "--hostname '$h'" "$WORK/bin/gh" api user --hostname "$h"
done
refused "--hostname=ghe.example.com" "$WORK/bin/gh" api user --hostname=ghe.example.com
refused "-h ghe.example.com" "$WORK/bin/gh" auth token -h ghe.example.com
check "a joined -hHOST never runs the real gh" no \
  "$(realgh env -u GH_HOST E2E_REAL_GH_HOSTS=localhost "$WORK/bin/gh" auth token -hghe.example.com 2>&1 | grep -q 'REAL GH RAN' && echo yes || echo no)"
# gh api's -h is --hostname, joined or not: a joined -hHOST names that host, so the stand-in refuses it (the real gh runs
# only for a host given as --hostname HOST or -h HOST), and nothing after it is lost.
out=$(realgh env -u GH_HOST E2E_REAL_GH_HOSTS=localhost "$WORK/bin/gh" api user -hlocalhost 2>&1); rc=$?
check "gh api -hHOST names a host: refused, never the stub or the real gh" "1 no" "$rc $(echo "$out" | grep -q 'REAL GH RAN' && echo yes || echo no)"
check "and says to name it apart" yes "$(echo "$out" | grep -q -- '-hlocalhost names the host localhost' && echo yes || echo no)"
check "gh api -hgithub.com is github.com: the stub, with the flags after it kept" "e2e-octocat" \
  "$(gh api -hgithub.com user --jq .login)"
check "a flag gh doesn't have fails as gh does, and takes no argument" "1 unknown shorthand flag: 'z' in -zz" \
  "$(gh issue list -zz -R e2e-org/sample >/dev/null 2>"$WORK/z.err"; echo "$? $(head -1 "$WORK/z.err")")"
check "joined short values: -Re2e-org/sample -sopen" "OPEN" "$(gh issue list -Re2e-org/sample -sopen | head -1 | cut -f2)"
check "issue list's -h is help, not a host: gh's usage, exit 0" 0 "$(gh issue list -h >/dev/null 2>&1; echo $?)"
out=$(gh api --help 2>&1); rc=$?
check "gh api --help is help too (only api's -h is --hostname)" "0 Usage: gh api" "$rc $(echo "$out" | head -1 | cut -c1-13)"
out=$(gh api user -H "Authorization: token tok_bad" 2>&1); rc=$?
check "gh api -H sends the header: a bad token's Authorization gets the stub's 401" "1 yes" "$rc $(echo "$out" | grep -q '(HTTP 401)' && echo yes || echo no)"
check "gh api --header=Name:value too, and a good one still works" "e2e-octocat" "$(gh api user --header='Accept: application/vnd.github+json' --jq .login)"
out=$(gh api user -H nocolon 2>&1); rc=$?
check "a header with no colon fails, as gh does" "1 yes" "$rc $(echo "$out" | grep -q 'nocolon' && echo yes || echo no)"
out=$(gh pr list -R e2e-org/sample --draft=false 2>&1); rc=$?
check "pr list --draft=false (exclude drafts) is a filter the stand-in doesn't model: it fails" "1 yes" "$rc $(echo "$out" | grep -q "doesn't model --draft" && echo yes || echo no)"
pulls() { curl -fsS -H 'authorization: token tok_e2e' "http://127.0.0.1:$port/repos/e2e-org/sample/pulls?state=all" | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).length))'; }
before=$(pulls)
out=$(co pr create --title "Dry" --body "b" --base main --head dry-branch --dry-run 2>&1); rc=$?
check "pr create --dry-run prints what it would open, and exits 0" "0 yes" "$rc $(echo "$out" | grep -q 'Would have created a Pull Request' && echo yes || echo no)"
check "and opens nothing" "$before" "$(pulls)"
for f in "issue create -R e2e-org/sample --title t --label bug" "issue create -R e2e-org/sample --title t --assignee @me" "issue create -R e2e-org/sample --title t --web" \
  "pr create --title t --body b --reviewer someone" "pr view 1 -R e2e-org/sample --web" "pr view 1 -R e2e-org/sample --comments" "issue list -R e2e-org/sample --label bug" \
  "pr list -R e2e-org/sample --author someone" "pr create --title t --body b --fill-first" "api user --paginate"; do
  out=$(co $f 2>&1); rc=$?
  check "gh $f: a flag the stand-in doesn't act on fails, never a silent success" "1 yes" "$rc $(echo "$out" | grep -q "doesn't model --" && echo yes || echo no)"
done
refused "a -h-prefixed argument on a call to an allowed host" "$WORK/bin/gh" api user --hostname localhost -hghe.example.com
url=$(realgh env -u GH_HOST E2E_REAL_GH_HOSTS=localhost "$WORK/bin/gh" issue create -R e2e-org/sample --title "-help wanted" --body "-hlocalhost" 2>&1)
check "values that start with -h are values: the stub opens the issue" yes "$(echo "$url" | grep -qE '^https://github.com/e2e-org/sample/issues/[0-9]+$' && echo yes || echo no)"
refused "GH_HOST=github.com:443" env GH_HOST=github.com:443 "$WORK/bin/gh" api user
refused "GH_HOST=ghe.example.com" env GH_HOST=ghe.example.com "$WORK/bin/gh" api user
refused "an allowed host beside github.com" "$WORK/bin/gh" api user --hostname localhost --hostname github.com
refused "an allowed host beside another" "$WORK/bin/gh" api user -h localhost --hostname=ghe.example.com
refused "a full URL, on an allowed host" "$WORK/bin/gh" api https://api.github.com/user --hostname localhost
refused "a PR URL, on an allowed host" "$WORK/bin/gh" pr view https://github.com/o/r/pull/1 --hostname localhost
refused "a HOST/OWNER/REPO -R, on an allowed host" "$WORK/bin/gh" issue list -R api.github.com/o/r --hostname localhost
refused "a git@ URL, on an allowed host" "$WORK/bin/gh" repo view git@github.com:o/r.git --hostname localhost
check "an allowed host runs the real gh, as that host" "REAL GH RAN: GH_HOST=localhost GH_REPO=unset api user --hostname localhost" \
  "$(realgh env -u GH_HOST -u GH_REPO E2E_REAL_GH_HOSTS=localhost "$WORK/bin/gh" api user --hostname localhost)"
check "so does GH_HOST, with no GH_REPO carried in" "REAL GH RAN: GH_HOST=localhost GH_REPO=unset api user" \
  "$(realgh env GH_HOST=localhost GH_REPO=https://api.github.com/o/r E2E_REAL_GH_HOSTS=localhost "$WORK/bin/gh" api user)"
check "an allowed host is matched case-insensitively" "REAL GH RAN: GH_HOST=localhost GH_REPO=unset api user -h LocalHost." \
  "$(realgh env -u GH_HOST -u GH_REPO E2E_REAL_GH_HOSTS=localhost "$WORK/bin/gh" api user -h LocalHost.)"
check "with no allowed host, localhost is refused too" "1 no" \
  "$(realgh env -u GH_HOST -u E2E_REAL_GH_HOSTS "$WORK/bin/gh" api user --hostname localhost >/dev/null 2>&1; echo -n "$? "; realgh env -u E2E_REAL_GH_HOSTS "$WORK/bin/gh" api user --hostname localhost 2>&1 | grep -q 'REAL GH RAN' && echo yes || echo no)"
out=$(env -u GH_HOST -u E2E_REAL_GH -u E2E_REAL_GH_HOSTS HOME="$WORK/home" "$WORK/bin/gh" api user --hostname ghe.example.com 2>&1); rc=$?
check "another host with no real gh fails" "1 gh api user --hostname ghe.example.com: ghe.example.com is not github.com, and the e2e stand-in reaches only the stub (hosts for the real gh: E2E_REAL_GH_HOSTS, none set)" "$rc $out"
check "gh --version is the real gh's, whatever GH_HOST says" "REAL GH RAN: GH_HOST=unset GH_REPO=unset --version" \
  "$(realgh env -u GH_REPO GH_HOST=api.github.com "$WORK/bin/gh" --version | sed 's/GH_HOST=[^ ]*/GH_HOST=unset/')"
check "--hostname GITHUB.COM. is github.com: the stub" "e2e-octocat" \
  "$(env -u GH_HOST HOME="$WORK/home" "$WORK/bin/gh" api user --hostname GITHUB.COM. --jq .login 2>&1)"
check "a command gh gives no --hostname refuses it, as gh does" "1 unknown flag: --hostname" \
  "$(env -u GH_HOST HOME="$WORK/home" "$WORK/bin/gh" issue list -R e2e-org/sample --hostname github.com >/dev/null 2>"$WORK/hn.err"; echo "$? $(head -1 "$WORK/hn.err")")"
mkdir -p "$WORK/down/bin"; sed "s|@E2E_GITHUB_URL@|http://127.0.0.1:1|" "$fakes/gh" >"$WORK/down/bin/gh"; chmod 0755 "$WORK/down/bin/gh"; cp "$fakes/gh-stub.mjs" "$WORK/down/bin/"
out=$(env -u GH_HOST HOME="$WORK/home" "$WORK/down/bin/gh" issue list -R e2e-org/sample 2>&1); rc=$?
check "a stub that isn't up is a clear failure" "1 gh: could not reach the e2e GitHub stub at http://127.0.0.1:1" "$rc $(echo "$out" | head -1 | cut -c1-61)"
out=$(env -u GH_HOST HOME="$WORK/home" node "$fakes/gh-stub.mjs" https://api.github.com api user 2>&1); rc=$?
check "the stub client takes only a loopback stub URL" "1" "$rc"
check "and says why" yes "$(echo "$out" | grep -q 'never reaches real GitHub' && echo yes || echo no)"
out=$(gh api https://api.github.com/user 2>&1); rc=$?
check "gh api with a full URL is refused" "1 gh api https://api.github.com/user: the e2e stand-in models REST paths on the stub only" "$rc $out"

echo "--- the backend's fetch redirect"
redir() {
  env -u GH_HOST E2E_GITHUB_URL="http://127.0.0.1:$port" node --require "$fakes/github-redirect.cjs" -e '
    const [url, asRequest] = process.argv.slice(1);
    const init = { headers: { authorization: "token tok_e2e" } };
    (asRequest ? fetch(new Request(url, init)) : fetch(url, init))
      .then(async r => console.log(r.status, r.status === 200 ? (await r.json()).login ?? "" : ""), e => console.log("REFUSED", e.message))' "$@"
}
check "api.github.com goes to the stub" "200 e2e-octocat" "$(redir https://api.github.com/user)"
check "and a route it doesn't serve is the stub's 404, not GitHub's" "404 " "$(redir https://api.github.com/repos/e2e-org/sample/no-such-route)"
for u in https://uploads.github.com/repos/e2e-org/sample/releases/1/assets https://raw.githubusercontent.com/e2e-org/sample/main/README.md \
  https://codeload.github.com/e2e-org/sample/tar.gz/main http://api.github.com/user https://objects.githubusercontent.com/x https://ghcr.io/v2/; do
  check "$u is refused" "REFUSED fetch failed: $(node -e 'console.log(new URL(process.argv[1]).hostname)' "$u") is GitHub's" "$(redir "$u" | cut -d, -f1)"
done
for u in https://api.github.com./user https://API.GitHub.com/user https://GitHub.com./e2e-org/sample.git/info/refs; do
  check "$u (case, a trailing dot) is refused, not sent to real GitHub" REFUSED "$(redir "$u" | cut -d' ' -f1)"
done
check "a Request for another GitHub host is refused too" REFUSED "$(redir https://uploads.github.com/x request | cut -d' ' -f1)"

echo "--- a box's git"
# fakes_box_github_gitconfig as fakes.sh defines it, in the default mode (no E2E_REAL_GITHUB, no pool broker).
eval "$(sed -n '/^fakes_box_github_gitconfig() {/,/^}/p' "$fakes/fakes.sh")"
GITHUB_PORT=$port POOL_BROKER_CA= REAL_GITHUB=
fakes_box_github_gitconfig "$WORK/gitconfig"
fakes_box_github_gitconfig "$WORK/gitconfig" # box.sh runs it on every start
git init -q "$WORK/g"
for u in https://github.com/e2e-org/sample.git git@github.com:e2e-org/sample.git ssh://git@github.com/e2e-org/sample.git http://github.com/e2e-org/sample.git \
  ssh://git@github.com:22/e2e-org/sample.git ssh://git@github.com:443/e2e-org/sample.git ssh://git@ssh.github.com:443/e2e-org/sample.git \
  ssh://git@ssh.github.com/e2e-org/sample.git git@ssh.github.com:e2e-org/sample.git https://www.github.com/e2e-org/sample.git \
  git://github.com/e2e-org/sample.git ssh://github.com/e2e-org/sample.git git+ssh://git@github.com/e2e-org/sample.git ssh+git://git@github.com/e2e-org/sample.git \
  https://github.com./e2e-org/sample.git; do
  git -C "$WORK/g" remote remove origin 2>/dev/null; git -C "$WORK/g" remote add origin "$u"
  boxgit() { env -u GH_HOST GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM="$WORK/gitconfig" git -C "$WORK/g" "$@"; }
  check "$u fetches from the stub" "http://127.0.0.1:$port/_github.com/e2e-org/sample.git" "$(boxgit remote get-url origin)"
  check "$u pushes to the stub" "http://127.0.0.1:$port/_github.com/e2e-org/sample.git" "$(boxgit remote get-url --push origin)"
done

[ "$fails" -eq 0 ] && echo "all passed" || { echo "$fails failed"; exit 1; }
