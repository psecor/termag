# Golden fixture: user spend (T1)

A fake `$HOME` that runs through scanner → resolve → price to exact dollars
(Proof). Asserted by
`agent/usage-scanner.test.js` (the scanner's tokens) and
`backend/src/services/tokenUsageGolden.test.ts` (normalize, resolve, price, and
the T14 write guard). `expected.json` holds the numbers; change both tests'
expectations only through it.

Extended from the W2 audit's fixture (`fabians-space:user-spend/artifacts/w2-audit/fixture/`).

| File | What it holds | Why |
|---|---|---|
| `-home-u-termag-projects-p/s1.jsonl` | An Opus call logged twice (one line per content block, same `requestId`/`message.id`) with 600k 1-hour and 400k 5-minute cache writes; a copy of the subagent's Fable response (`isSidechain`); a user line; a `cost-state` record | Per-file dedupe, the 1-hour split, the cross-file overlap, and lines that count for `fileSets` but carry no usage |
| `-home-u-termag-projects-p/s1/subagents/agent-a1.jsonl` | The Fable response again, and an Opus subagent call with a 1-hour write. Entries carry the parent's `sessionId` plus `agentId` (as W9b measured) | Per-session dedupe: the Fable response counts once. The subagent fold lands in the parent's bucket |
| `-home-u-termag-projects-p--worktrees-w1/s3.jsonl` | A Sonnet 5.5 call ($2) and an Opus call ($1) in p's `w1` worktree | A second workstream and a model shared with `main`, so the breakdown (T5) sums Opus across workstreams; `w1` is the chat that sent ask T1, so T1 nests under it (T5) and folds into its figure (T6) |
| `-home-u--termag-subagent-threads-T1-repo/s2.jsonl` | A priced Fireworks GLM 5.3 Flash call, and a Fireworks Auto (`model: "auto"`) call | An ask clone, which resolves through AgentThread T1 to `(proj-q, ask-T1)` (T3), a priced Fireworks model, and an unpriced one ($0 plus named tokens) |
| `.termag/chats/codex/chatT1/home/sessions/…/rollout-…-1111….jsonl` | A Codex chat turn in the ask clone (cwd `~/.termag/subagent/threads/T1/repo`), two calls on `us.openai.gpt-6.2-sol`, and a `token_count` with no info | T15: a chat's own `CODEX_HOME`, read only on `codexChats: true`, resolving through AgentThread T1 |
| `.termag/chats/codex/chatT1/home/sessions/…/rollout-…-2222….jsonl` | That thread's Codex subagent (its own session id, the same cwd), one call | A Codex subagent folds into the same cwd bucket |
| `.termag/chats/codex/chatT1/home/config.toml` | `model_provider = "vercel"`: the chat switched to Vercel after its Bedrock threads, and codexConfig rewrote the home's config | A backend switch never relabels history: each rollout's `session_meta.model_provider` (`amazon-bedrock-runtime` on the Bedrock-era files) wins over the current config |
| `.termag/chats/codex/chatT1/home/sessions/…/rollout-…-4444….jsonl` | The Vercel-era thread (a switch starts a new one), one call on `openai/gpt-6.2` | Backend `vercel`, its own row beside the Bedrock one |
| `.termag/chats/automations/codex/proj-p--ws-p-nightly/home/sessions/…/rollout-…-5555….jsonl` | p's nightly automation's Codex thread, run in its home's `workspace` (under no project), one call on `us.openai.gpt-6.2-sol`, provider `amazon-bedrock-runtime` | T15c: the scanner reports the home's chat key (`<projectId>--<workstreamId>`) on the bucket, and the resolver maps `ws-p-nightly` to `nightly` |
| `.termag/chats/automations/codex/proj-p--ws-p-nightly/home/config.toml` | `model_provider = "vercel"` | The two-era rule again, in an automation's home: the rollout's own provider (bedrock) wins |
| `.codex/sessions/…/rollout-…-1111….jsonl` | A copy of the chat's thread, its first call only (provider `amazon-bedrock-runtime`, as the original) | Per-session dedupe across homes: with chats on, the chat's longer file counts and this copy doesn't; with them off, it is all the scan sees |
| `.codex/sessions/…/rollout-…-3333….jsonl` | A Codex pane on project p, `us.openai.gpt-6.1-terra` (no provider in its session_meta, as an older Codex wrote it, and no `~/.codex/config.toml`: the config fallback, `openai`) | The box's own Codex, unchanged by the flag |
| `.claude/settings.json` | Empty backend env | Pins the Claude default backend to `anthropic`, whatever the test runner's shell says |

Dollars are through the ledger's adapter, `backend/src/services/usageSpend.ts` `priceRow` (today on
`modelPricing.ts`'s rates; 1-hour writes at 2 × input, from the `cacheCreate1h` column). The `cost-state`
record is Claude Code's own: its Opus figure equals the ledger's ($8.064), and its Fable 5.2 figure ($4.00,
100k output at $40/M) matches the ledger's now. Until the rate-card fix the card priced Fable 5.2 at Fable
5.1's $10 / $50 / $1, twice this record (W9b measured $20.26 against cost-state's $10.77 on session
05ded2e7). The record first said $2.50 here, a guess at half; Claude Code's real rate is Fable 5.2's list,
$8 / $40 / $0.20, which reproduces 05ded2e7's $10.77 to the cent (`modelPricing.test.ts`). The GLM 5.3
Flash row is at Fireworks' standard list ($0.15 / $0.03 cached), what Fireworks bills, not the US-host 1.5×.

Codex rows are priced by `priceRow` with the analytics source's Codex Bedrock card (`codexBedrockUsd`), input net of cached: Codex's
`input_tokens` already holds `cached_input_tokens`, and the scanner reports both, as it always has, so the cached part is
taken out when the row is priced (T4), never in the scanner. A Codex row on any other backend (`openai`, `vercel`) has no
card: $0 with its tokens named.
