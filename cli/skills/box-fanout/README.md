# box-fanout: laptop lead, termag box workers

A Claude Code skill for your laptop. With it, the agent on your laptop hands pieces of a task
to agents on your termag boxes with `termag ask`, runs them in parallel, and brings back their
answers and draft PRs. The laptop agent keeps your MCP servers, CLIs, secrets and logins. The
boxes do the heavy work: builds, test runs, changes. They see only what the laptop puts in their
prompts.

The pattern is a prototype. It needs nothing new from termag: `termag ask` already runs one
headless Claude Code turn on a box, in a clone of the project made just for that thread
.

## Install

You need the termag CLI on your laptop, signed in (`termag login`). The PR loop also needs `gh`, signed in (`gh auth status`), and Node 20 or newer, which the termag CLI already needs. Then:

```sh
git clone --depth 1 --filter=blob:none --sparse https://github.com/example-org/termag.git ~/.local/share/termag-box-fanout/src
git -C ~/.local/share/termag-box-fanout/src sparse-checkout set cli/skills/box-fanout
mkdir -p ~/.claude/skills/box-fanout
cp ~/.local/share/termag-box-fanout/src/cli/skills/box-fanout/{SKILL.md,pr-loop.md,pr-watch.mjs,ask-guard.mjs,hidden.mjs} ~/.claude/skills/box-fanout/
```

Then, in any Claude Code session on your laptop, try "fan this out to my boxes" or "have my box
run the full test suite on this branch". For the PR loop, try "research ABC-123, then have a box implement it, review it with Kimi, and see the PR through".

Other agents on the laptop (Codex, Cursor and so on) can follow the same steps. The skill is plain
`termag` commands. Point them at `SKILL.md`, or copy its text into their instructions file.

## The ask guard

In the PR loop, Claude Code's confirm on each `termag ask` is your yes for what goes to the box,
so the prompt has to be in the command where you can read it. `ask-guard.mjs` is a `PreToolUse`
hook that holds that line. On a command line that could run termag, it allows only a plain
`termag ask [options] -- <target> '<prompt>'` (no `-` prompt, redirect, pipe, substitution,
variable or hidden character), other plain `termag` commands, read-only commands such as `gh` and
`grep`, and the skill's own `pr-watch.mjs`, each as the only command on its line. It refuses
everything else. A line that only names termag, such as a path (`git -C ~/prj/termag status`) or a
commit message, isn't checked.

**It installs itself.** `SKILL.md`'s frontmatter registers the hook when the skill is first used
in a session, and it stays on for the rest of that session. That's every Bash command in that
session, not only box-fanout's. Nothing goes in `~/.claude/settings.json`, and sessions that never
use the skill don't run it. Run `/hooks` in a session to see it listed. A managed setting that
limits hooks to plugins (`strictPluginOnlyCustomization`) stops a personal skill's hooks from
running. If yours has that, the guard won't run, and the skill tells you so.

The guard is a backstop, not the gate. It can't see a line that builds the command name at run
time (`$(printf …)`), though such a line still needs your confirm, and the confirm shows the
disguise. So read each `termag ask` confirm before you approve it, and refuse one whose prompt
isn't plainly in the command.

## Changing the models

The PR loop's models are in one table: **Models** at the top of `pr-loop.md`. They're the
implementer (`fireworks:glm-5p3-flash`) and the reviewer (`fireworks:kimi-k3`). Change a value
there to any `termag ask --model` value: `opus`, `sonnet` or `haiku`, or `fireworks:<id>`. Then
copy the file into `~/.claude/skills/box-fanout/` again. A reinstall overwrites your local copy,
so edit the one in your clone and keep the change there.

To change the models for one run only, say so in the request ("have Opus review it").

To see which Fireworks models a box offers, ask with a model it doesn't have. The refusal lists
the ones it does.

## What it does and doesn't protect

- **Kept on the laptop:** whatever the laptop agent holds that you never put in a prompt, such as
  local MCP servers, the keychain, `~/.aws`, `~/.ssh` and personal tokens. The skill tells the agent
  never to send these, and to do any step that needs them on the laptop.
- **What a box can already do:** act as you through termag's brokers. That covers GitHub, the Claude
  gateway and the MCP servers you connected in termag's Settings (
  `docs/mcp-broker.md`). This skill doesn't change that. To give a box less, use
  `termag-credentials skip …` on that box, or connect fewer MCP servers in termag.
- **The new risk is on the laptop.** The lead agent reads replies from workers that read repositories
  and web pages, so a reply can carry text written to steer it. The skill treats every reply as
  untrusted data. Keep Claude Code's permission prompts on the laptop's tools that write or send
  things.

## Limits

- Workers run Claude Code only, on Claude, or on a Fireworks model with `--model fireworks:<model>`.
  `termag ask` doesn't run Codex, vibe or Devin.
- A worker sees the target checkout's committed code, and can fetch from origin. Push laptop work
  before you hand it off.
- Asks are owner-only: you must own both the project and its box.
- Nothing on a box watches a PR after its turn ends, so in the PR loop the laptop does the watching
  (`pr-watch.mjs`, polling GitHub every minute with your `gh`). Close the laptop session and the
  loop stops. termag's session follow will move this watching to
  termag's server once it ships.
- Each relay to a worker is a `termag ask` that Claude Code asks you to confirm, with the relay
  text in the command, so you see exactly what goes. That confirm is the loop's only hard gate:
  the box runs a relay with your GitHub access and no prompts, and the text in it came from GitHub,
  CI or a worker. So don't allow `Bash(termag ask:*)` in your settings. The skill stops the loop if
  you have.