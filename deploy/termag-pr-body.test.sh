#!/bin/sh
# Tests deploy/termag-pr-body, the wrapper agents pipe a PR body through.
#
#   * the body sits between the BEGIN/END markers, then the hidden termag
#     line and the visible footer
#   * box comes from --box, TERMAG_BOX_ID, IMDS, then the hostname
#   * project comes from --project, TERMAG_PROJECT, the termag project path
#     (workstream worktrees included), then the git checkout's name
#   * a marked body is unwrapped first, so a second pass doesn't stack
#   * values can't close the HTML comment
#   * a body in the skill's format (<details> and its blank lines) is kept
#     as written
#   * a missing or blank body exits 1 and prints nothing, so it can't blank
#     a PR; a bot's text on the footer line doesn't double the footer
#   * --pr: the PR's current description is read with gh pr view and only
#     the marked part is replaced — text anyone added around the markers
#     (a bot's summary block, preview links) is kept, and the marker keeps
#     its own model, effort and task; an unmarked description, or a gh that
#     can't read the PR, is refused with nothing on stdout, so gh pr edit
#     never runs
#
# Run: sh deploy/termag-pr-body.test.sh
set -u
# A chat turn on a box exports these (agent/chat-runner.js turnSessionEnv); every case says its own.
unset TERMAG_MODEL TERMAG_EFFORT TERMAG_AUTOMATION_ID

HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/termag-pr-body"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

failures=0
fail() {
  echo "FAIL: $1"
  echo "      want: $2"
  echo "      got:  $3"
  failures=$((failures + 1))
}

# curl and hostname stubs: IMDS answers only when IMDS_ID is set. The gh stub
# answers `gh pr view <pr> --json body --template {{.body}}` from $GH_PR_BODY_FILE, and
# fails with it unset, as gh would with no PR to read; $GH_ARGS_LOG, when set,
# records every invocation's arguments.
STUB="$WORK/stub"
mkdir -p "$STUB"
cat > "$STUB/curl" <<'EOF'
#!/bin/sh
[ -n "${IMDS_ID:-}" ] || exit 7
case "$*" in
  *api/token*) printf 'tok' ;;
  *instance-id*) printf '%s' "$IMDS_ID" ;;
esac
EOF
cat > "$STUB/hostname" <<'EOF'
#!/bin/sh
printf 'host-1\n'
EOF
cat > "$STUB/gh" <<'EOF'
#!/bin/sh
[ -n "${GH_ARGS_LOG:-}" ] && printf '%s\n' "$*" >> "$GH_ARGS_LOG"
case "$1 $2" in
  'pr view') [ -n "${GH_PR_BODY_FILE:-}" ] && cat "$GH_PR_BODY_FILE" ;;
  *) exit 1 ;;
esac
EOF
chmod +x "$STUB/curl" "$STUB/hostname" "$STUB/gh"

run() { env -u TERMAG_BOX_ID -u TERMAG_PROJECT -u TERMAG_ASK_THREAD -u TERMAG_MODEL -u TERMAG_EFFORT -u TERMAG_AUTOMATION_ID PATH="$STUB:$PATH" "$SCRIPT" "$@"; }

# ── model, effort and task ─────────────────────────────
marker() { grep '^<!-- termag:'; }
got="$(printf 'x\n' | env TERMAG_MODEL=claude-opus-5-5 TERMAG_EFFORT=high "$SCRIPT" --box b --project p --task feature | marker)"
[ "$got" = '<!-- termag: box=b project=p model=claude-opus-5-5 effort=high task=feature -->' ] || fail "a turn's model and effort and --task go on the marker" 'model= effort= task=' "$got"
got="$(printf 'x\n' | env -u TERMAG_EFFORT TERMAG_MODEL='accounts/fireworks/models/kimi --> x' "$SCRIPT" --box b --project p | marker)"
[ "$got" = '<!-- termag: box=b project=p model=accounts_fireworks_models_kimi_--__x -->' ] || fail "a model can't close the comment" 'model=accounts_fireworks_models_kimi_--__x' "$got"
got="$(printf 'x\n' | run --box b --project p --task 'fix -->' 2>"$WORK/err" | marker)"
[ "$got" = '<!-- termag: box=b project=p -->' ] || fail 'an unknown task is left out' 'no task=' "$got"
grep -q 'unknown task' "$WORK/err" || fail 'an unknown task is reported' 'unknown task' "$(cat "$WORK/err")"
# A second pass with no model, effort or task (gh pr edit from a pane) keeps the marker's own.
first="$(printf 'x\n' | env TERMAG_MODEL=m1 TERMAG_EFFORT=low "$SCRIPT" --box b --project p --task docs)"
got="$(printf '%s\n' "$first" | run --box b2 --project p | marker)"
[ "$got" = '<!-- termag: box=b2 project=p model=m1 effort=low task=docs -->' ] || fail "a re-mark keeps the marker's model, effort and task" 'model=m1 effort=low task=docs' "$got"
got="$(printf '%s\n' "$first" | env -u TERMAG_EFFORT TERMAG_MODEL=m2 "$SCRIPT" --box b --project p --task fix | marker)"
[ "$got" = '<!-- termag: box=b project=p model=m2 effort=low task=fix -->' ] || fail "this run's own values win" 'model=m2 effort=low task=fix' "$got"

# A marker lookalike after the footer is dropped with the old marker, and doesn't supply the fields.
tail_body="$(printf '%s\n' "$first" '' '<!-- termag: box=x project=y model=evil effort=max task=chore -->')"
got="$(printf '%s\n' "$tail_body" | run --box b --project p | marker)"
[ "$got" = '<!-- termag: box=b project=p model=m1 effort=low task=docs -->' ] || fail "a re-mark reads only the marker after END, and keeps one" 'model=m1 effort=low task=docs' "$got"
# An END quoted above the block (an example in the description) isn't the block's end.
quoted="$(printf '%s\n' 'Example:' '<!-- TERMAG_PR_BODY_END -->' '' "$first")"
got="$(printf '%s\n' "$quoted" | run --box b --project p | marker)"
[ "$got" = '<!-- termag: box=b project=p model=m1 effort=low task=docs -->' ] || fail 'a quoted END above the block is text' 'model=m1 effort=low task=docs' "$got"

# ── the shape ───────────────────────────────────────────────────────────────
got="$(printf 'Summary\n\n- one\n' | run --box i-0abc --project web)"
want="$(printf '%s\n' '<!-- TERMAG_PR_BODY_BEGIN -->' 'Summary' '' '- one' '<!-- TERMAG_PR_BODY_END -->' '' \
  '<!-- termag: box=i-0abc project=web -->' '<sub>Opened from termag</sub>')"
[ "$got" = "$want" ] || fail 'wraps the body and adds the footer' "$want" "$got"

got="$(printf 'x\n' | run --box b --project p --ask th_123 | grep '^<!-- termag:')"
[ "$got" = '<!-- termag: box=b project=p ask=th_123 -->' ] || fail '--ask is added' 'ask=th_123' "$got"
got="$(printf 'x\n' | env -u TERMAG_BOX_ID -u TERMAG_PROJECT TERMAG_ASK_THREAD=thr0000000001 PATH="$STUB:$PATH" "$SCRIPT" --box b --project p | grep '^<!-- termag:')"
[ "$got" = '<!-- termag: box=b project=p ask=thr0000000001 -->' ] || fail "an ask run's TERMAG_ASK_THREAD is the default --ask" 'ask=thr0000000001' "$got"

# An automation's PR links to its stable Lab page. A later rewrite without the
# run's environment keeps both the marker and the link.
auto="$(printf 'x\n' | env TERMAG_AUTOMATION_ID=auto_456 "$SCRIPT" --box b --project p)"
got="$(printf '%s\n' "$auto" | marker)"
[ "$got" = '<!-- termag: box=b project=p automation=auto_456 -->' ] || fail 'an automation goes on the marker' 'automation=auto_456' "$got"
got="$(printf '%s\n' "$auto" | grep '^<sub>')"
want='<sub>Opened from termag · <a href="https://app.termag.example.com/termag/labs/automations/auto_456">automation</a></sub>'
[ "$got" = "$want" ] || fail 'an automation is linked from the footer' "$want" "$got"
got="$(printf '%s\n' "$auto" | run --box b --project p)"
[ "$got" = "$auto" ] || fail 'an automation footer survives a second pass unchanged' "$auto" "$got"
got="$(printf '%s\n' "$auto" | sed 's|</sub>$|</sub><!-- preview -->|' | run --box b --project p | grep -c 'automation</a>')"
[ "$got" = 1 ] || fail 'a bot suffix does not duplicate the automation link' 1 "$got"

printf 'from a file\n' > "$WORK/body.md"
got="$(run --box b --project p "$WORK/body.md" | sed -n 2p)"
[ "$got" = 'from a file' ] || fail 'reads FILE' 'from a file' "$got"

# The termag-pr skill's format: a <details> block and its blank lines pass through untouched.
printf '## Summary\n\nShort.\n\n<details><summary>Details</summary>\n\n| a | b |\n|---|---|\n\n</details>\n' > "$WORK/details.md"
got="$(run --box b --project p "$WORK/details.md" | sed -n '2,/^<!-- TERMAG_PR_BODY_END -->$/p' | sed '$d')"
want="$(cat "$WORK/details.md")"
[ "$got" = "$want" ] || fail 'a <details> body is kept as written' "$want" "$got"
got="$(run --box b --project p "$WORK/details.md" | run --box b --project p | sed -n '2,/^<!-- TERMAG_PR_BODY_END -->$/p' | sed '$d')"
[ "$got" = "$want" ] || fail 'and survives a second pass' "$want" "$got"

# ── box ─────────────────────────────────────────────────────────────────────
got="$(printf 'x' | env -u TERMAG_PROJECT TERMAG_BOX_ID=env-box PATH="$STUB:$PATH" "$SCRIPT" --project p | grep -o 'box=[^ ]*')"
[ "$got" = 'box=env-box' ] || fail 'TERMAG_BOX_ID' 'box=env-box' "$got"

got="$(printf 'x' | IMDS_ID=i-0123456789abcdef0 run --project p | grep -o 'box=[^ ]*')"
[ "$got" = 'box=i-0123456789abcdef0' ] || fail 'IMDS instance id' 'box=i-0123456789abcdef0' "$got"

got="$(printf 'x' | run --project p | grep -o 'box=[^ ]*')"
[ "$got" = 'box=host-1' ] || fail 'hostname fallback' 'box=host-1' "$got"

# ── project ─────────────────────────────────────────────────────────────────
PROJ="$WORK/home/termag/projects/my-app"
mkdir -p "$PROJ/.worktrees/feature-x/src"
got="$(cd "$PROJ" && printf 'x' | run --box b | grep -o 'project=[^ ]*')"
[ "$got" = 'project=my-app' ] || fail 'project from the termag path' 'project=my-app' "$got"
got="$(cd "$PROJ/.worktrees/feature-x/src" && printf 'x' | run --box b | grep -o 'project=[^ ]*')"
[ "$got" = 'project=my-app' ] || fail 'project from a workstream worktree' 'project=my-app' "$got"

if command -v git >/dev/null 2>&1; then
  REPO="$WORK/elsewhere/checkout"
  mkdir -p "$REPO/sub"
  git -C "$REPO" init -q
  got="$(cd "$REPO/sub" && printf 'x' | run --box b | grep -o 'project=[^ ]*')"
  [ "$got" = 'project=checkout' ] || fail 'project from the git checkout' 'project=checkout' "$got"
fi

got="$(cd "$PROJ" && printf 'x' | env -u TERMAG_BOX_ID TERMAG_PROJECT=from-env PATH="$STUB:$PATH" "$SCRIPT" --box b | grep -o 'project=[^ ]*')"
[ "$got" = 'project=from-env' ] || fail 'TERMAG_PROJECT wins over the path' 'project=from-env' "$got"

# ── idempotent ──────────────────────────────────────────────────────────────
once="$(printf 'Body\n' | run --box b --project p)"
twice="$(printf '%s\n' "$once" | run --box b --project p)"
[ "$once" = "$twice" ] || fail 'a second pass does not stack' "$once" "$twice"
got="$(printf '%s\n' "$twice" | grep -c 'TERMAG_PR_BODY_BEGIN')"
[ "$got" = 1 ] || fail 'one BEGIN marker after two passes' 1 "$got"

# Text someone added on GitHub around the marked block survives a re-wrap.
edited="$(printf '%s\n' 'Note above' '' "$once" '' 'Added below the footer' '' 'second para')"
got="$(printf '%s\n' "$edited" | run --box b2 --project p)"
want="$(printf '%s\n' 'Note above' '' '<!-- TERMAG_PR_BODY_BEGIN -->' 'Body' '<!-- TERMAG_PR_BODY_END -->' '' \
  '<!-- termag: box=b2 project=p -->' '<sub>Opened from termag</sub>' '' 'Added below the footer' '' 'second para')"
[ "$got" = "$want" ] || fail 'keeps text before BEGIN and after the footer' "$want" "$got"
again="$(printf '%s\n' "$got" | run --box b2 --project p)"
[ "$again" = "$got" ] || fail 'a re-wrap with outside text is stable' "$got" "$again"

# A bot appended onto the footer line: one footer after a re-wrap, its text kept.
botted="$(printf '%s\n' "$once" | sed 's|^<sub>Opened from termag</sub>$|&<!-- preview-link -->|'; printf '%s\n' 'Preview: https://x')"
got="$(printf '%s\n' "$botted" | run --box b --project p)"
want="$(printf '%s\n' "$once" '' '<!-- preview-link -->' 'Preview: https://x')"
[ "$got" = "$want" ] || fail 'text a bot put on the footer line keeps one footer' "$want" "$got"
again="$(printf '%s\n' "$got" | run --box b --project p)"
[ "$again" = "$got" ] || fail 'a re-wrap after a bot footer is stable' "$got" "$again"

# ── --pr: only the marked part changes, the PR's outside text is kept ───────
# A PR whose description carries the markers and bot text around them: a
# summary block above, preview and storybook links below the footer.
pr_once="$(printf 'Old summary\n' | env TERMAG_MODEL=m1 TERMAG_EFFORT=low "$SCRIPT" --box b --project p --task docs)"
printf '%s\n' 'Bugbot overview above' '' "$pr_once" '' '<!-- CURSOR_SUMMARY -->' \
  'Preview: https://branch' 'Storybook: https://story' > "$WORK/pr-cur.md"
printf 'New summary\n' > "$WORK/pr-new.md"
got="$(GH_PR_BODY_FILE="$WORK/pr-cur.md" run --box b2 --project p --pr 42 "$WORK/pr-new.md")"
want="$(printf '%s\n' 'Bugbot overview above' '' '<!-- TERMAG_PR_BODY_BEGIN -->' 'New summary' '<!-- TERMAG_PR_BODY_END -->' '' \
  '<!-- termag: box=b2 project=p model=m1 effort=low task=docs -->' '<sub>Opened from termag</sub>' '' \
  '<!-- CURSOR_SUMMARY -->' 'Preview: https://branch' 'Storybook: https://story')"
[ "$got" = "$want" ] || fail '--pr replaces the marked part and keeps what surrounds it' "$want" "$got"
printf '%s\n' "$got" > "$WORK/pr-cur2.md"
again="$(GH_PR_BODY_FILE="$WORK/pr-cur2.md" run --box b2 --project p --pr 42 "$WORK/pr-new.md")"
[ "$again" = "$got" ] || fail '--pr on its own output is stable' "$got" "$again"
GH_ARGS_LOG="$WORK/gh.args" GH_PR_BODY_FILE="$WORK/pr-cur.md" run --box b2 --project p --pr 42 "$WORK/pr-new.md" >/dev/null
grep -qx 'pr view 42 --json body --template {{.body}}' "$WORK/gh.args" \
  || fail 'reads the description with gh pr view' 'pr view 42 --json body --template {{.body}}' "$(cat "$WORK/gh.args")"

# Compare files so command substitution cannot hide deleted trailing newlines.
for ending in bot-block inline no-newline whitespace-only; do
  case "$ending" in
    bot-block) printf '\n\n\n\n\n<!-- CURSOR_SUMMARY -->\nBot text\n<!-- /CURSOR_SUMMARY -->\n\n\n' ;;
    inline) printf ' \t<!-- preview -->\n\n' ;;
    no-newline) printf '\nBot text' ;;
    whitespace-only) printf ' \t\n\n' ;;
  esac > "$WORK/suffix"
  {
    printf '%s' "$pr_once"
    cat "$WORK/suffix"
  } > "$WORK/pr-whitespace.md"
  {
    printf '%s\n' '<!-- TERMAG_PR_BODY_BEGIN -->' 'New summary' '<!-- TERMAG_PR_BODY_END -->' '' \
      '<!-- termag: box=b2 project=p model=m1 effort=low task=docs -->'
    printf '%s' '<sub>Opened from termag</sub>'
    cat "$WORK/suffix"
  } > "$WORK/expected.md"
  GH_PR_BODY_FILE="$WORK/pr-whitespace.md" run --box b2 --project p --pr 42 "$WORK/pr-new.md" > "$WORK/actual.md"
  cmp "$WORK/expected.md" "$WORK/actual.md" \
    || fail "--pr keeps the $ending suffix byte for byte" 'identical files' 'files differ'
done

# Notes between the metadata and footer stay in place. A metadata lookalike
# below the footer is outside text and survives along with the blank lines.
printf '%s\n' 'Maintainer note before metadata' '' '- ```md' '  Example' '  ```' '' > "$WORK/metadata-prefix"
printf '\nMaintainer note\t \n\n%s\n\n\n%s\n\n' '<sub>Opened from termag</sub>' \
  '<!-- termag: box=x project=y model=quoted effort=high task=fix -->' > "$WORK/suffix"
{
  printf '%s\n' '<!-- TERMAG_PR_BODY_BEGIN -->' 'Old summary' '<!-- TERMAG_PR_BODY_END -->' ''
  cat "$WORK/metadata-prefix"
  printf '%s' '<!-- termag: box=b project=p model=m1 effort=low task=docs -->'
  cat "$WORK/suffix"
} > "$WORK/pr-note.md"
{
  printf '%s\n' '<!-- TERMAG_PR_BODY_BEGIN -->' 'New summary' '<!-- TERMAG_PR_BODY_END -->' ''
  cat "$WORK/metadata-prefix"
  printf '%s' '<!-- termag: box=b2 project=p model=m1 effort=low task=docs -->'
  cat "$WORK/suffix"
} > "$WORK/expected.md"
GH_PR_BODY_FILE="$WORK/pr-note.md" run --box b2 --project p --pr 42 "$WORK/pr-new.md" > "$WORK/actual.md"
cmp "$WORK/expected.md" "$WORK/actual.md" \
  || fail '--pr keeps a note before the footer and the exact suffix' 'identical files' 'files differ'

# A live description can retain the metadata and notes after someone removes
# the footer. Restore the attribution while keeping the notes and whitespace.
printf '[logs]: https://example.com/logs\n\n' > "$WORK/suffix"
{
  printf '%s\n' '<!-- TERMAG_PR_BODY_BEGIN -->' 'Old summary' '<!-- TERMAG_PR_BODY_END -->' ''
  cat "$WORK/metadata-prefix"
  printf '%s\n' '<!-- termag: box=b project=p model=m1 effort=low task=docs -->'
  cat "$WORK/suffix"
} > "$WORK/pr-no-footer.md"
{
  printf '%s\n' '<!-- TERMAG_PR_BODY_BEGIN -->' 'New summary' '<!-- TERMAG_PR_BODY_END -->' ''
  cat "$WORK/metadata-prefix"
  printf '%s\n' '<!-- termag: box=b2 project=p model=m1 effort=low task=docs -->'
  printf '%s\n\n' '<sub>Opened from termag</sub>'
  cat "$WORK/suffix"
} > "$WORK/expected.md"
GH_PR_BODY_FILE="$WORK/pr-no-footer.md" run --box b2 --project p --pr 42 "$WORK/pr-new.md" > "$WORK/actual.md"
cmp "$WORK/expected.md" "$WORK/actual.md" \
  || fail '--pr restores a missing footer without joining a Markdown definition to it' 'identical files' 'files differ'

{
  printf '%s\n' '<!-- TERMAG_PR_BODY_BEGIN -->' 'Old summary' '<!-- TERMAG_PR_BODY_END -->' ''
  cat "$WORK/metadata-prefix"
  printf '%s' '<!-- termag: box=b project=p model=m1 effort=low task=docs -->'
} > "$WORK/pr-no-tail.md"
{
  printf '%s\n' '<!-- TERMAG_PR_BODY_BEGIN -->' 'New summary' '<!-- TERMAG_PR_BODY_END -->' ''
  cat "$WORK/metadata-prefix"
  printf '%s\n' '<!-- termag: box=b2 project=p model=m1 effort=low task=docs -->' '<sub>Opened from termag</sub>'
} > "$WORK/expected.md"
GH_PR_BODY_FILE="$WORK/pr-no-tail.md" run --box b2 --project p --pr 42 "$WORK/pr-new.md" > "$WORK/actual.md"
cmp "$WORK/expected.md" "$WORK/actual.md" \
  || fail '--pr restores the footer without duplicating notes when metadata ends the body' 'identical files' 'files differ'

{
  printf '%s\n' '<!-- TERMAG_PR_BODY_BEGIN -->' 'Old summary' '<!-- TERMAG_PR_BODY_END -->' '' \
    'Maintainer note' '```md' '<!-- termag: box=x project=y model=quoted task=fix -->' \
    '<sub>Opened from termag</sub>' '```'
} > "$WORK/pr-example.md"
GH_PR_BODY_FILE="$WORK/pr-example.md" run --box b2 --project p --pr 42 "$WORK/pr-new.md" > "$WORK/actual.md"
grep -qx '<!-- termag: box=b2 project=p -->' "$WORK/actual.md" \
  || fail '--pr does not inherit metadata from a fenced example' 'marker with no model or task' "$(cat "$WORK/actual.md")"
grep -qx '<!-- termag: box=x project=y model=quoted task=fix -->' "$WORK/actual.md" \
  || fail '--pr retains the fenced example as written' 'quoted marker' "$(cat "$WORK/actual.md")"
[ "$(grep -cx '<sub>Opened from termag</sub>' "$WORK/actual.md")" = 2 ] \
  || fail '--pr restores attribution outside the fenced example' 'visible and quoted footers' "$(cat "$WORK/actual.md")"

# The FILE already marked (an earlier output): with --pr only its inner body
# counts; its own marker and outside text give way to the PR's.
printf 'New summary\n' | run --box b --project p > "$WORK/pr-marked.md"
got="$(GH_PR_BODY_FILE="$WORK/pr-cur.md" run --box b2 --project p --pr 42 "$WORK/pr-marked.md")"
[ "$got" = "$want" ] || fail "a marked FILE's body and the PR's outside text" "$want" "$got"

# A description with no markers (a PR not opened from termag) is refused:
# nothing on stdout, so the `&& gh pr edit` in the recipe never runs.
printf 'A hand-written description\n' > "$WORK/pr-hand.md"
rm -f "$WORK/gh.ran"
GH_PR_BODY_FILE="$WORK/pr-hand.md" run --box b --project p --pr 7 "$WORK/pr-new.md" > "$WORK/marked.md" 2>"$WORK/err" && : > "$WORK/gh.ran"
[ ! -e "$WORK/gh.ran" ] || fail '--pr on an unmarked description stops before gh pr edit' 'gh not run' 'gh ran'
[ ! -s "$WORK/marked.md" ] || fail '--pr on an unmarked description prints nothing' '' "$(cat "$WORK/marked.md")"
grep -q 'left alone' "$WORK/err" || fail '--pr on an unmarked description says the PR was left alone' 'left alone' "$(cat "$WORK/err")"

# An empty description is an unmarked one (Bugbot on #2423): gh succeeds with
# nothing to print, and the refusal still fires so gh pr edit never runs.
: > "$WORK/pr-empty.md"
rm -f "$WORK/gh.ran"
GH_PR_BODY_FILE="$WORK/pr-empty.md" run --box b --project p --pr 7 "$WORK/pr-new.md" > "$WORK/marked.md" 2>"$WORK/err" && : > "$WORK/gh.ran"
[ ! -e "$WORK/gh.ran" ] || fail '--pr on an empty description stops before gh pr edit' 'gh not run' 'gh ran'
[ ! -s "$WORK/marked.md" ] || fail '--pr on an empty description prints nothing' '' "$(cat "$WORK/marked.md")"
grep -q 'left alone' "$WORK/err" || fail '--pr on an empty description says the PR was left alone' 'left alone' "$(cat "$WORK/err")"

# A BEGIN whose END never follows it is not a marked text either (Devin on
# #2423): an END quoted above the block must not stand in for the block's end,
# or everything after BEGIN would be rewritten away.
printf '%s\n' 'Example of the end:' '<!-- TERMAG_PR_BODY_END -->' '' \
  '<!-- TERMAG_PR_BODY_BEGIN -->' 'body text continues below' '' 'Preview: https://x' > "$WORK/pr-noend.md"
rm -f "$WORK/gh.ran"
GH_PR_BODY_FILE="$WORK/pr-noend.md" run --box b --project p --pr 7 "$WORK/pr-new.md" > "$WORK/marked.md" 2>"$WORK/err" && : > "$WORK/gh.ran"
[ ! -e "$WORK/gh.ran" ] || fail '--pr on a description with no END after BEGIN stops before gh pr edit' 'gh not run' 'gh ran'
[ ! -s "$WORK/marked.md" ] || fail '--pr on a description with no END after BEGIN prints nothing' '' "$(cat "$WORK/marked.md")"
grep -q 'left alone' "$WORK/err" || fail '--pr with no END after BEGIN says the PR was left alone' 'left alone' "$(cat "$WORK/err")"

# A fresh body that quotes the END marker on a line of its own is refused
# (Devin on #2423): wrapped as-is, the line would sit inside the marked part,
# and every later rewrite would split at it and keep superseded text.
printf '%s\n' 'How the markers look:' '' '<!-- TERMAG_PR_BODY_END -->' '' '<!-- TERMAG_PR_BODY_BEGIN -->' '' 'and the body follows.' > "$WORK/quoted.md"
rm -f "$WORK/gh.ran"
run --box b --project p "$WORK/quoted.md" > "$WORK/marked.md" 2>"$WORK/err" && : > "$WORK/gh.ran"
[ ! -e "$WORK/gh.ran" ] || fail 'a body quoting the END marker on its own line stops before gh pr edit' 'gh not run' 'gh ran'
[ ! -s "$WORK/marked.md" ] || fail 'a body quoting the END marker on its own line prints nothing' '' "$(cat "$WORK/marked.md")"
grep -q 'quotes the END marker' "$WORK/err" || fail 'a body quoting the END marker says why' 'quotes the END marker' "$(cat "$WORK/err")"

# A description already carrying a stray marker line outside the marked part
# (what an earlier wrap of the body above would have left) is ambiguous and
# refused, not rewritten around (Devin on #2423).
printf '%s\n' "$once" '<!-- TERMAG_PR_BODY_END -->' '<!-- TERMAG_PR_BODY_BEGIN -->' 'superseded text' > "$WORK/pr-stray.md"
rm -f "$WORK/gh.ran"
GH_PR_BODY_FILE="$WORK/pr-stray.md" run --box b --project p --pr 7 "$WORK/pr-new.md" > "$WORK/marked.md" 2>"$WORK/err" && : > "$WORK/gh.ran"
[ ! -e "$WORK/gh.ran" ] || fail 'a description with a stray marker line stops before gh pr edit' 'gh not run' 'gh ran'
[ ! -s "$WORK/marked.md" ] || fail 'a description with a stray marker line prints nothing' '' "$(cat "$WORK/marked.md")"
grep -q 'ambiguous' "$WORK/err" || fail 'a stray marker line says the description is ambiguous' 'ambiguous' "$(cat "$WORK/err")"

# A gh that cannot read the PR (no PR body to answer with): refused too.
rm -f "$WORK/gh.ran"
run --box b --project p --pr 7 "$WORK/pr-new.md" > "$WORK/marked.md" 2>"$WORK/err" && : > "$WORK/gh.ran"
[ ! -e "$WORK/gh.ran" ] || fail 'a failed gh stops before gh pr edit' 'gh not run' 'gh ran'
[ ! -s "$WORK/marked.md" ] || fail 'a failed gh prints nothing on stdout' '' "$(cat "$WORK/marked.md")"
grep -q 'could not read PR' "$WORK/err" || fail 'a failed gh says why' 'could not read PR' "$(cat "$WORK/err")"

# ── a missing or blank body is an error, with nothing on stdout ─────────────
: > "$WORK/empty.md"
printf ' \n\t\n' > "$WORK/blank.md"
mkdir -p "$WORK/adir"
for case in "$WORK/absent.md" "$WORK/empty.md" "$WORK/blank.md" "$WORK/adir"; do
  out="$(run --box b --project p "$case" 2>"$WORK/err")"
  got=$?
  [ "$got" = 1 ] || fail "exits 1 for $case" 1 "$got"
  [ -z "$out" ] || fail "prints nothing for $case" '' "$out"
  grep -q '^termag-pr-body: ' "$WORK/err" || fail "says why for $case" 'termag-pr-body: ...' "$(cat "$WORK/err")"
done
out="$(printf '' | run --box b --project p 2>/dev/null)"
got=$?
[ "$got" = 1 ] && [ -z "$out" ] || fail 'an empty stdin is an error' '1, no output' "$got, $out"
err="$(run --box b --project p "$WORK/absent.md" 2>&1 >/dev/null)"
[ "$err" = "termag-pr-body: no body file: $WORK/absent.md" ] || fail 'names the missing file' "no body file: $WORK/absent.md" "$err"

# The skill's recipe: a missing body leaves the marked file empty and gh unrun.
run --box b --project p "$WORK/absent.md" > "$WORK/marked.md" 2>/dev/null && : > "$WORK/gh.ran"
[ ! -e "$WORK/gh.ran" ] || fail 'the recipe stops before gh pr edit' 'gh not run' 'gh ran'

# ── values can't close the comment ──────────────────────────────────────────
got="$(printf 'x' | run --box 'b -->' --project 'p<x>' --ask 'a b' | grep '^<!-- termag:')"
want='<!-- termag: box=b_--_ project=p_x_ ask=a_b -->'
[ "$got" = "$want" ] || fail 'values are sanitised' "$want" "$got"

if [ "$failures" -gt 0 ]; then
  echo "$failures failure(s)"
  exit 1
fi
echo 'termag-pr-body: all tests passed'
