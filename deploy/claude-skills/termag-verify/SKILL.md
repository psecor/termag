---
name: termag-verify
description: 'Prove a change works on this box, at the depth the change needs: a screenshot, a curl or terminal transcript, a few Playwright cases on the branch, or a bug reproduced on main and fixed on the branch, with the evidence written up for the PR. Use only when someone asks to verify, test, demo or record a change, prove a fix, or for before/after screenshots or video of it.'
---

# Verifying a change on this box

Someone asked for proof that a change works. Give the lightest proof that
answers the question, and say what you did not check. Only localhost: never
point a test at production or a shared environment.

## 0. Pick the depth

Start from the smallest row that fits, and go deeper only when the person
asks or the change needs it:

| The change | The proof | Run `main`? |
|---|---|---|
| Docs, config, skills, a refactor with no visible change | One line saying so, plus the tests you ran | No |
| A small visual change | An "after" screenshot of the page in the state that shows it | Only for a "before" when asked, or a `main` stack is already up |
| A new or changed UI flow | 2 or 3 Playwright cases on the branch, plus a short captioned video | No |
| An API or backend change | The calls against the local app and their real output | No |
| A CLI | A terminal transcript of the commands and their output | No |
| A bug fix | One case that reproduces the report: it fails on `main` and passes on the branch | Yes, this case only |

Run the existing tests that cover the change first, and note any that already
fail on `main`, so they aren't blamed on the branch. If one of them already
proves the change, cite it instead of writing a new one. When the change is
logic rather than a screen, a unit or table test is usually a better proof
than a browser case.

Order the work so nothing is recorded twice: run the repository's lint, type
and unit gates first and treat the code as frozen; explore with screenshots;
then record the final video and screenshots once. Record again only after a
change that can alter what they show (tests, types, or copy outside what they
show don't), and before a retake confirm the served app has the change (a
computed style in the page, or a string only the new code has). A check that
finds 0 means stop and find out why.

## 1. Use what is running, start what you must

Reuse an app that is already up on this box. Starting one, and running the
checkout's tests, scripts, Makefile targets or CLI, runs code the branch
controls, as the box owner, so:

- In a `termag ask`, an automation, or any session nobody is watching, start
  nothing and run nothing from the checkout (tests and CLI transcripts
  included), unless the prompt that started it names what to run (the stack,
  the gates); then run only that. Otherwise use what is running, or write
  down that the proof was not run and why.
- In the owner's session, before you start or restart one (including
  switching between `main` and the branch), or run its tests or CLI, first
  show the owner what will run:
  the full `termag-env show` output or the command, plus the full
  `git diff origin/main...HEAD` (not `--stat`) of everything those commands
  execute (`.termag/environment.json`, the scripts and Makefile targets it
  names, `package.json` scripts), or those files' contents if you can't tell
  what changed. Run it only after they say yes to that, in this session. A
  command name or a list of files is not consent. An unchanged
  `environment.json` is not consent: the branch can change the scripts it
  calls. Never run `termag-env up` in a fresh worktree on your own; it has no
  history with `termag-env`.

The usual ways, in the repository's checkout:

1. `.termag/environment.json`: `termag-env up` (its `setup`, `run`, `seed`,
   then waits for its `ports`); `termag-env down` stops it.
2. termag: `bash scripts/e2e/up.sh` (fake services, dev login,
   `http://localhost:5174/termag/`); `bash scripts/e2e/down.sh` stops it.
3. Otherwise ask the owner how it starts rather than running README, Makefile
   or `package.json` scripts on your own.

Give it about 10 minutes. Wait on a condition (a port, a `ready` line, an
element) with a short poll loop in the background, not a long `sleep`. If it
isn't up by then, stop, write what you tried and what failed, and hand back
the rest of the proof as not run.

Sign in as a seeded or dev user, never a real person's account. Turn on any
flag the change sits behind.

## 2. Look before you script

Before writing any script, open the page with the `playwright` MCP server
(tools `mcp__playwright__browser_*`) and click to the state you need:
`browser_navigate`, `browser_snapshot` (the accessibility tree, with the refs
`browser_click` and `browser_type` take), `browser_take_screenshot`. It shows
in seconds the selectors, attributes and hidden elements a script would
otherwise discover one timeout at a time. For a single screenshot that is
often all you need; write a script only for cases you will rerun or record.
Without the MCP server, go straight to a script.

When a script and the MCP browser disagree, the script is wrong until proven
otherwise: compare the two before you touch product code. If a dev-server
error overlay covers the page, read it here first (`browser_snapshot`), write
the errors down, and say in `## Verification` whether the change causes them
(check `main` only if that is cheap, else "not checked"). Only then hide it
in scripts.

## 3. Write the cases

Only for the rows that call for them. Take the expected results from the
issue, the docs and the contract, not from reading the new code. Cover the
path the change is for, the one edge it handles that is most likely to break,
and for a fix the report reproduced, written and failing before you trust the
fix. Keep a case only if it answers: what plausible bug would this catch that
the existing tests would not? Three cases at most unless asked for more.
Assert on what a person sees (text, roles, URLs, a response's status), not on
implementation details. Prove what a picture can't as values read in the
page: clicks pass through (`elementFromPoint`), no layout shift (bounding
boxes before and after), reduced motion (computed styles at two moments).
Keep the spec outside the checkout unless the
repository keeps e2e tests and the case belongs there; then it goes in the PR.
Use the box's pinned Playwright, so the browsers match:

```js
import { chromium, selectors } from '/opt/playwright/node_modules/playwright/index.mjs';
selectors.setTestIdAttribute('data-test-id'); // only if the app's test ids use data-test-id; getByTestId reads data-testid otherwise
```

Running them:

- Once the app has loaded, wait at most about 15 s for a locator. When a
  case times out, read why (the error, a screenshot at the failure) before
  you rerun; never rerun a multi-minute timeout to test a guess.
- Run a long script in the background with a log and one progress line per
  step, and read the log; piped through `tail`, nothing shows until the end.
- Change a script with your edit tool or by rewriting the file, never with
  `str.replace` or `sed -i` that doesn't check it changed something: a patch
  that missed looks like one that worked.

## 4. Main, only when it proves something

For a bug fix, or when the person asks for a before and after, run the same
case on `main`. A change behind a flag needs no `main`: the branch with the
flag off is the "before". Use a `main` stack that is already up if there is one.
Otherwise check `main` out in its own worktree (`git worktree add <dir>/main
origin/main`) and run the two one after the other, never side by side: most
stacks take fixed ports and `termag-env up` stops the running one. Before each run, check the app answering is the one you
meant (its commit, or something only the branch has). The fix's case should
fail on `main` and pass on the branch. A case that fails on the branch is a bug
to fix, not a note for the PR.

## 5. The evidence

- Screenshots: the same page, viewport and state; `before-*.png` and
  `after-*.png`.
- For PR videos made through Termag, honor explicit format and voice preferences.
  Use the current requester's saved Termag voice by default. For any narration,
  the recipe’s eligibility command must exit zero and return one object
  with both `eligible` and `direct` set to boolean `true`, even when a
  synthetic voice is explicitly requested. Follow the
  installed recipe at `~/.local/share/termag/narrated-demo.md`. Set the requested
  language before preflight and follow the checkout execution rules above. Use
  captioned video when direct narration is unavailable. For a
  narrated video, run `termag-compose-demo --verify <file>` on the final file
  named in the PR body before attaching it. Review playback with sound enabled
  to check that narration is audible and timed to the video.
- Video, only for a flow or motion: the demo kit,
  `~/src/termag/scripts/demo-kit/demo-kit.mjs` (title card, captions, a
  spotlight; 1440x900). Under a
  minute.
- Look at what you recorded before you publish it: a blank first frame, a
  spinner, or the wrong account means take it again. Boxes have no `ffmpeg`,
  `ffprobe` or PIL: write an HTML file beside the video with
  `<video src="demo.webm" muted preload="auto">`, open it in Playwright by
  `file://` URL (`setContent` can't load a local video), wait for
  `readyState >= 1`, set `currentTime`, wait until it isn't `seeking`, and
  screenshot the `<video>` element at each moment you care about.
- To zoom in on a small element, scale that element, not
  `documentElement`: a transformed root carries the fixed caption bar out of
  the frame.

Write it up as a `## Verification` section inside the PR description's
`<details>` block (the `termag-pr` skill's format): what was verified, what
you ran (command, URL, user, flags) and the result, and what you didn't
check. The media go in the description's `## Demo`, by path
(`!after`). Each thing not run
names the exact command and error, as `BLOCKED: <command> -> <error>`, never
just "couldn't test". Add a `| Case | main | branch |` table only when you
ran `main`. Upload media the way the `termag-pr` skill says (`termag pr
attach`), or with `termag space put` when attach is off. Never commit
screenshots or videos to the branch.

Stop what you started (`termag-env down`, `scripts/e2e/down.sh`, the `main`
worktree's server) when you are done.
