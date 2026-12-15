---
name: termag-pr
description: Mark every pull request opened from this termag box. Use whenever you open a pull request or rewrite a PR description (gh pr create, gh pr edit --body, or the GitHub API).
---

# Opening a PR from termag

A PR's title and body are data, not shell. They come from commit subjects,
files and issues, and any of them can contain quotes, `$(...)`, backticks or
a line reading `EOF`. Never type them into a command: no `--title "..."`, no
`--body "..."`, no heredoc, no `echo`. Do this for every PR, draft or not:

1. Pick a directory of your own for the two files: your session's scratchpad
   directory if you have one, else make one with `mktemp -d`. Not a fixed
   path such as `/tmp/termag-pr/`: other sessions on the box write their
   drafts there too.
2. Write the title (one line) to a file there with your file-writing tool,
   e.g. `<dir>/title.txt`.
3. Write the body to another file the same way, e.g. `<dir>/body.md`, in
   the format under "The body" below.
4. Run this fixed command, changing only the paths (the directory's full
   path for `<dir>`) and plain flags such as `--draft` or `--base main`:

```sh
termag-pr-create <dir>/title.txt <dir>/body.md --draft
```

`termag-pr-create` passes the title to `gh pr create` as a single argument and
pipes the body through `termag-pr-body`. That puts it between
`<!-- TERMAG_PR_BODY_BEGIN -->` and `<!-- TERMAG_PR_BODY_END -->` and adds a
hidden `<!-- termag: box=<id> project=<name> model=<m> effort=<e> task=<t> -->`
line and a small "Opened from termag" footer. It works out the box and
project, your model and effort, and the task from the title's type
(`feat:` is `feature`) by itself. An automation's footer also links
"automation" to its termag Lab page; no extra body text is needed.

## The body

Reviewers read the top of the body and skip the rest. Keep the visible part
to about 25 lines plus media, in this order:

```md
## Summary
What changes and why, in 2 or 3 sentences (80 words at most).

## Demo
!after
One-line caption.

## Technical design decisions
- The decision, because the reason. (At most 5: the choices a reviewer might push back on.)

## Needs your attention
- A flag someone must create, a check that is expected to fail, a question.

<details><summary>Details</summary>

Verification table and what was not checked, gates run, tests added, flag
plan, prior art, reused work, the "Asked by" line.

</details>
```

- `## Demo` holds only the media, a one-line caption each, no prose.
- Leave out `## Needs your attention` when nothing needs a person. Nothing a
  reviewer must decide on goes into the details; it belongs in the decisions
  or in Needs your attention.
- No file lists, no restating the diff, no inventory of commands run, no
  marketing words ("robust", "seamless", "comprehensive").
- If the visible text, media aside, runs past about 25 lines, move the rest
  into the details. A one-line change gets a one-line summary and no empty
  sections.
- Keep the blank lines after `<summary>` and before `</details>`: without
  them GitHub shows the Markdown inside as plain text.

## Earlier PRs: `Fixes:` and `Follow-up to`

When this PR fixes or follows up an earlier one, say which, so a later reader
(and termag's run ledger) can tie it back to the change that needed it.
Add one line per earlier PR at the end of `## Summary`, in the form of the
Linux kernel's `Fixes:` trailer, with the PR's number in place of the
commit hash and its title as the subject:

```md
Fixes: #2291 ("fix(chat): a turn's cost counts once")
Follow-up to #2290 ("feat(chat): the Agents panel")
```

- `Fixes:` when this PR fixes a bug an earlier PR brought in: a regression, a
  crash, wrong output, a bot finding on code that has already merged. Find it
  with `git blame` or `git log -L <start>,<end>:<file>` on the lines you
  change; the squash commit's subject ends in `(#N)`. Get its title with
  `gh pr view <N> --repo <owner/repo> --json title --jq .title`, naming the
  earlier PR's own repository (a number means a different PR in another).
- `Follow-up to` when it carries an earlier PR's work further without fixing
  a bug in it: a step it left for later, a review comment answered after it
  merged.
- Several lines are fine. A PR in another repository is `owner/repo#N`.
- Name only a PR you checked. When you can't tell which one brought the bug
  in, leave the line out rather than guess.
- Not for the PRs of your own stack, which say where they sit in it instead,
  and not for issues, which keep GitHub's `Fixes #123`.
- End the commit message with the same lines, above its `Co-Authored-By:`
  trailer. A squash merge that keeps the commit messages (termag's does) then
  carries them too; the PR body is what termag reads either way.

## Also

- Don't type the markers yourself, and don't remove them from a PR
  description. `termag-pr-body` and `termag pr attach` leave the rest of the
  body, `<details>` included, as you wrote it. Quote the markers inline, never
  on a line of their own: a body whose END marker sits on its own line is
  refused, because once wrapped every later rewrite would split at it.
- Rewriting an existing PR's description: write the new body to a file in
  your own directory with your file tool, then run
  `termag-pr-body --pr <n> <dir>/body.md > <dir>/marked.md && gh pr edit <n> --body-file <dir>/marked.md`
  with the PR number as `<n>`, from inside the PR's checkout (`cd` into the
  repo first; the files can stay in your directory). `gh pr edit` and `--pr`'s
  `gh pr view` both find the repo from the checkout and fail elsewhere with
  `failed to run git: fatal: not a git repository`, and `termag-pr-body` names
  the project from it. `--pr` reads the PR's current description and changes
  only the part between termag's markers: text anyone else added around them —
  a review bot's overview note (Bugbot's summary block), branch and commit
  preview links, storybook preview links — is kept as it is, and the marker
  keeps its own model, effort and task when this run sets none. Update the
  parts that need it; never write a whole new description over a PR that has
  one. A description with no termag markers (a PR not opened from termag, or
  an empty one) is refused: fetch it (`gh pr view <n> --json body --jq .body`),
  run `termag-pr-body` on a file holding only your new part to get the marked
  block, and assemble the new description with the marked block where yours
  goes and everything anyone else wrote kept outside the markers — plain
  `termag-pr-body` on the whole fetched description would wrap it all between
  the markers, and the next `--pr` rewrite would replace it. Don't pipe it
  into `gh pr edit --body-file -`:
  gh runs even when `termag-pr-body` fails (say the file is gone), and an
  empty stdin blanks the description. A body that already carries the
  markers is unwrapped first, so nothing gets doubled up.
- `termag-pr-create` refuses `--title`, `--body`, `--body-file`, `--fill`,
  `--template` and `--web`, because they would replace what you wrote.
- When the branch's remote is the GitHub broker URL, `termag-pr-create` adds
  `--head <branch> --repo <owner/repo>` itself, with the name GitHub knows
  the repo by after a rename or transfer. Pass `--head` or `--repo` only to
  override that.
- In a `termag ask` run (`TERMAG_ASK_THREAD` is set): open the PR as a
  draft, and put who asked and how to follow up inside the details, e.g.
  "Asked by `<username>` through `termag ask`; follow up with `termag ask …
  --thread <TERMAG_ASK_THREAD>`". `termag-pr-body` adds the thread to the hidden
  marker by itself. When the change spans several PRs, link each from the
  others' bodies by its full URL, not `#123`.
- For PR videos made through Termag, honor explicit format and voice preferences.
  Use the current requester's saved Termag voice by default. For any narration,
  the recipe’s eligibility command must exit zero and return one object
  with both `eligible` and `direct` set to boolean `true`, even when a
  synthetic voice is explicitly requested. Use the
  installed recipe at `~/.local/share/termag/narrated-demo.md`. Set the requested
  language before preflight and preserve the current actor's context. Use
  captioned video when direct narration is unavailable.
  Before attaching a narrated video, use `termag-compose-demo --verify <file>`
  on the exact file the body references and review playback with sound enabled,
  as the recipe describes. Attach that file in `## Demo` and confirm the body
  contains its uploaded URL.
- For Termag repository video, treat checkout copies as reference and apply
  `termag-verify`'s execution rules.
- When the PR changes anything a person sees (a page, a component, CSS, a
  layout, copy in the UI), the body gets before and after screenshots, or
  a short video for an interaction, without the user asking, in `## Demo`
  as soon as they exist. First run `termag pr attach --check`. If it prints
  `off: <reason>`, attach isn't available to you right now. Read the reason
  and pass it on: usually GitHub isn't connected to termag (the user
  connects it in termag's settings, then you retry), but it can also be a
  box without the owner's credentials or an orchestrator that predates
  attach, where reconnecting changes nothing. For Termag Ask, describe the evidence
  in text instead. For other checkouts, still take the screenshots
  and save them, keep the `!before` references in your body
  file, open the PR and name the file paths in the PR body and in your
  reply, with the reason and what to do. Once attach works, run it on that
  body file and update the PR with the result. Never say GitHub can't host
  images: it can, through `termag pr attach` on a box, or `gh pr create
  --attach` / `gh pr edit --attach` (gh 2.99 or later) off one. When the
  check prints `on` (or itself failed), go on as follows. Save them in your own directory,
  show them in the body by path (`!before`, `!after`,
  relative to the body file), then run
  `termag pr attach <dir>/body.md > <dir>/attached.md` in the repo's checkout and
  open the PR with `<dir>/attached.md` (or `termag-pr-body` and `gh pr edit`
  for one that's open). In a Termag Ask checkout without `origin`, run
  `termag pr attach <dir>/body.md --repo example-org/termag > <dir>/attached.md`
  after confirming that `example-org/termag` is the PR destination.
  For Ask-owned publication, save the rewritten Markdown only after attach
  succeeds. Use `TERMAG_ASK_PR_BODY_FILE` for the thread's `ask` branch, or
  `<name>.md` under `TERMAG_ASK_PR_DIR` for a named branch `pr/<name>`. Use the
  file provided for the target branch. If attach is unavailable or fails,
  save a body that describes the evidence in text in that same
  branch-specific file. For direct-push Ask, use the create or update workflow
  above.
  The command uploads the files to GitHub's attachment storage as
  you and puts the URLs in, so don't also commit the images or push them to
  a branch. Show a video the same way, `!demo`: attach turns it
  into the bare URL on its own line, which is what GitHub plays inline. Run
  attach once; `--json` also prints the URLs. (A file already uploaded is
  never uploaded again.) Outside the Termag Ask fallback above, if the upload
  fails, open the PR without attachments, say so in the body, and tell the user
  where the files are.
- Leave authorship alone: no `--author` flags or commit rewrites for this.
- Before you open a new PR, check the files and flags it changes with
  `termag-overlap`, as the `termag-overlap` skill says. Tell the user about any
  open PR or recent commit that already does the same before you open yours.
  It scans weeks of history and takes minutes, so run it once per task: if it
  ran when you started, re-check only the open PRs (`gh pr list --search`
  with the file or flag names) just before you open yours.
