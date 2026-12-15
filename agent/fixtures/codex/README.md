# Codex fixtures

`0.169.0/*.jsonl`: what `codex-app.js` wrote to its stdout (its own `termag` lines and the app-server notifications
it forwards) while driving the real `codex app-server` of Codex CLI 0.169.0 on Linux (arm64), with a CODEX_HOME in
a scratch folder whose config.toml pointed the model at `fake-responses.js`, a stand-in Responses API that replays a
scripted reply per request. So Codex itself ran everything (its code-mode `exec` tool calling `exec_command` and
`apply_patch`, the sandbox, the thread store, resume and interrupt); only the model's words are scripted. The
checkout's path is rewritten to `/w/p1`.

- `full-tools.jsonl`: a full-access turn (sandbox danger-full-access): reasoning, `ls -1`, a new NOTES.md through
  apply_patch, then a streamed answer.
- `resume-read.jsonl`: the same thread resumed read-only (`loaded: true`), from before Codex lost its read tier; the
  tests replay it as a resume.
- `lost-thread.jsonl`: a resume of a thread that isn't there; codex-app.js starts a new one.
- `read-only-refused.jsonl` (from before Codex lost its read tier; codex-events.js still maps it): the full-tools script under the read-only sandbox: Codex refused the patch ("writing is
  blocked by read-only sandbox") and bubblewrap refused the command on this box, and neither shows as an item.
- `stop-mid-command.jsonl`: a turn stopped (SIGTERM to its process group) while `sleep 30` ran: the command's item
  started and never completed.

- `reconnecting.jsonl`: a turn whose provider's base_url is a closed port: Codex's `error` notices with `willRetry`
  ("Reconnecting... waiting for network"), for ever, until stopped.
- `config.json` (in `0.170.0/`, the version a chat's Bedrock provider needs; `0.169.0/` keeps the rest): what Codex
  0.170.0 makes of termag's config.toml (chat-runner.js codexConfig: the `amazon-bedrock-runtime` provider at the
  gateway, the box token from an auth command, the full tier's, the only one), recorded against `fake-responses.js`
  standing in for the gateway: `codex features list`, `config/read`, `skills/list` in a checkout with planted skills,
  and the requests of a turn: the path (`/openai/v1/responses` only), model, `store`, the tools (in the classic
  `tools` array, none as an `additional_tools` input item) and that the bearer was the auth command's. `node
  record-config.js <codex>` writes it again; chat-runner-codex.test.js fails until it is, after a change to
  codexConfig, and checks what it says.
- `tool-search.json` (in `0.170.0/`): what the real Codex sends of a 200-tool MCP server (`fake-mcp.js`) under
  codexConfig, as it is (`eager`) and after `codexToolSearch` wrote its catalog (`deferred`): the first request's
  namespaces, whether `tool_search` is offered, and the bytes; then the deferred run's scripted model calls
  `tool_search` and the tool it found, and the recording keeps what was loaded, the MCP server's `tools/call` and
  Codex's item. `node record-tool-search.js <codex>` writes it again; chat-runner-codex.test.js checks it.
- `read-tier.json`: why Codex has no read tier (chat-runner.js codexReadRefusal). Under `sandbox: read-only`, with
  termag's read config of before (`baseline`) and with every shell, exec, image and patch switch off as well
  (`strictest`), the model calls one tool per request at a file outside the checkout, and this is what Codex gave it
  back. apply_patch tells a file's lines and a path's existence apart under both, and a tool Codex didn't offer
  (`exec_command`, `view_image`) still runs under `baseline`. `node record-read-tier.js` writes it again (on a Codex
  bump: if the strictest config stops reading outside the checkout, a read tier can be reconsidered).

- `question.jsonl` (in `0.170.0/`): a turn whose model calls `request_user_input` with
  `default_mode_request_user_input` on, driven by `codex-app.js --questions`: the question-request and the person's
  answer (written with `chat-questions.js answerQuestion`), and Codex's reply after Codex gave the model
  `{"answers":{"color":{"answers":["Green"]}}}`. `async-messages.jsonl`: `request_user_input_async` and
  `send_message_to_user_async`, which come out as `agentMessage` items with `delivery: "async"` and never wait.

`fake-codex.js` replays a recording as a stand-in `codex app-server` for the tests. Record again on a Codex bump
(`fake-responses.js` says how to point Codex at it), and re-check what `codex-app.js`'s header relies on.
