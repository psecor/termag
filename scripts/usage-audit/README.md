# usage-audit

`scripts/usage-audit.mjs` is T0 of `docs/user-spend/implementation-plan.md`: a read-only, dependency-free
Node (18+) script that works out a box's real LLM spend from its own logs, with its own parser (it shares no
code with `agent/usage-scanner.js`). It also holds the ledger's unattributed-share query.

```sh
node scripts/usage-audit.mjs --out ./out [--home <dir>] [--now 2026-12-03T13:15:00Z] [--self-thread <ask thread id>] [--host-key <instance id>]
node scripts/usage-audit.mjs --unattributed rows.json [--home <dir>]
node scripts/usage-audit.mjs --help
```

| Flag | Meaning |
|---|---|
| `--home` | The directory whose `.claude/`, `.codex/`, `.pi/` and `.termag/chats/` are read. Default: your home |
| `--out` | Where `per-day.csv`, `per-day-detail.csv`, `per-day.md` and `summary.json` go. Default `./out` |
| `--now` | End of the windows. Later entries are excluded and reported apart |
| `--self-thread` | An ask thread to exclude (default `$TERMAG_ASK_THREAD`) |
| `--host-key` | The box's `hostKey` in the ledger (its instance id, or `legacy`), written on every `per-day.csv` row |
| `--unattributed` | The unattributed-share query over a JSON array of ledger rows (`-` reads stdin). Exit status 1 at 5% or more, 2 when no eligible priced rows exist (not measured) |

## What it reads

- Claude Code: every `.jsonl` under `.claude/projects/`. Top-level `<dir>/*.jsonl` are what the scanner sees;
  `<dir>/<session>/subagents/*.jsonl` and other nested files are what it skips.
- Codex `.codex/sessions/` and each Codex chat's and automation's own home, `.termag/chats/{,automations/}codex/<key>/home/sessions/`, as the scanner reads them (a session id counted once, the copy with the most token counts). A rollout's backend is its `session_meta.model_provider`, else its home's `config.toml` top-level `model_provider`, else `openai`, mapped as the scanner does (`openai` or none is `openai`, `amazon-bedrock-runtime` and `termag-bedrock-ergo` are `bedrock`, `vercel` is `vercel`, any other is `custom`). Card A prices `bedrock` at AWS's rate, `openai` (the bare slug) at OpenAI's API list, and any other backend not at all; pi `.pi/agent/sessions/`, and the chat turn ledger `.termag/chats/*.turns.jsonl` (cross-check only).
- Entries are deduped per session (a main transcript and its `subagents/` logs share one set) by `requestId|message.id`, else `message.id`, else `uuid`; the day is the UTC date.
  Cache writes are split by TTL from `usage.cache_creation.ephemeral_{5m,1h}_input_tokens`.

## Outputs

- `per-day.csv` is the ledger's granularity: one row per (`hostKey`, `day`, `provider`, `backend`, `model`), the key
  `/api/admin/spend/reconcile` groups its ledger rows to, so the two diff row for row. Columns are spelled as the
  ledger stores them. `provider` is the harness, so a Fireworks model in Claude Code is `claude` on `fireworks`,
  Claude Code's `auto` (Fireworks Auto) is `claude` on `fireworks` and unpriced, as a router is, and pi is `pi` (the scanner's name for it) on the backend its session names (`termag-fireworks` is `fireworks`).
  Codex's `input` includes its cache reads and writes, its `cache_write_input_tokens` are `cacheCreate`, and `cacheCreate` includes `cacheCreate1h`. `tokens` is `rowTokens`'
  total; compare that. `subagentTokens` is the part from subagent logs, which the scanner skips unless asked.
  The audit's own thread and entries after `--now` are left out, as in every window.
- `per-day-detail.csv` keeps every key: engine, kind, location, project, workstream and ask thread.
- `per-day.md` and `summary.json`: the per-day decomposition below, by window, model and project.

## Rate cards

Both are copied into the script (update them when prices change; both match main @ f27a973c8):
**A "truth"** is `services/modelPricing.ts`; **B "ledger"** is the `admin/spend/config.ts` defaults looked up the way
`admin/spend/model.ts` does. Per day, `ledger + rate card + 1-hour writes + subagents = truth`.

## Unattributed share

Rows are `{ "provider", "estimated", "projectId", "dir", "usd" }`, where `usd` is the row's priced dollars (through
`priceRow`) and `dir` is its `cwdHint` or decoded `sourceKey`. Share = `usd` of rows with `projectId` null over `usd`
of all rows, after excluding by name (each reported under `excluded`): provider `claude-cloud`, `estimated` rows,
and a `dir` equal to `--home` or under `/tmp`.

## Fixture

`fixture/home` is a fake `$HOME`: an Opus call with 600k one-hour and 400k five-minute cache writes, its duplicate in the
same file and again in the session's subagent log (both skipped), a Fable 5.2 call in a subagent log, two Fireworks GLM 5.3
Flash calls in ask clones (one with no `cwd`, found from its encoded directory name), and a pi Kimi K3 call whose model
comes from a `model_change` line and whose reasoning tokens bill as output, a Fireworks model of another account (card A prices it at the list rate, card B leaves it unpriced like Admin Spend), a pi Self-hosted call and a Fireworks router call (tokens kept, $0: no list price), a Codex call whose cached tokens are inside its `input_tokens`, and legacy chat turn records holding a running total.
`expected.json` holds the dollars for 2026-12-02; `node --test scripts/usage-audit.test.mjs` checks them.
