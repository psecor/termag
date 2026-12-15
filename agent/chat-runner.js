'use strict';
// The simple UI's chat runner (docs: simple-ui plan, "How the chat drives
// Claude"). One chat is one project workstream whose Claude runs headless:
// each turn is one `claude -p` process in stream-json mode with the message
// on stdin, resuming the chat's session after the first turn. The turn runs
// in its own tmux session under chat-turn.js, writing its events to a log
// the agent tails, so it outlives an agent restart (a box update); every line
// goes to the backend as a numbered `chat-event` frame. The session id is
// kept in ~/.termag/chats/<chat>.json, and Claude's own session file is the
// history (`chat-history`).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { THREAD_ID, CODEX_AWS_REGION, CODEX_MEMORY_POLICY } = require('./codex-app');
const { codexContext } = require('./codex-events');
const { execFile: execFileCb, spawn: spawnChild } = require('child_process');
const { promisify } = require('util');
const { isContextReply, isMcpReloadReply, sessionIdFrom, turnStartEvent, userLine } = require('./chat-turn');
const chatImages = require('./chat-images');
const claudePlanUsage = require('./claude-plan-usage');
const { RAW_MAX_BYTES, createHistoryCache, entryAt, historyBefore, historyForward, historyTail, historyTailAsync, linesForward, serialByKey, uuidAt, wholeLinesFrom } = require('./transcript-lines');
const chatSummary = require('./chat-summary');
const { askHaiku } = require('./haiku-oneshot');
const { generateTitle, sessionTitle, titleFrom, titlePrompt, TITLE_SYSTEM_PROMPT, TITLE_TIMEOUT_MS } = require('./session-title');
const { findPiSession, piHistoryEntries, piSessionFromClaude, piSessionSlug, piUserEntryId, rehomePiSession } = require('./pi-session');
const { ENGINE_IDS, engineSpec, engineTag, isEngineId, codexVercelModel, codexBedrockModel, CODEX_ERGO_PROFILE, CODEX_ERGO_PROVIDER, CODEX_ERGO_EFFORTS, codexFireworksModel } = require('./chat-engines');
const { FIREWORKS_LOOPBACK_KEY, FIREWORKS_PATH, fireworksGateway } = require('./codex-fireworks');
const claudePdfSupport = require('./codex-claude-pdf');
const { claudeProxyOrigin, claudeResponsesReady, isClaudeCodexProfile, codexClaudeModel } = require('./codex-claude');
const { ergoGateway } = require('./codex-ergo');
const boxNotice = require('./box-notice');
const chatHandoff = require('./chat-handoff');
const chatSender = require('./chat-sender');
const environmentRun = require('./environment-run');
const sendIds = require('./chat-send-ids');
const spaceMemory = require('./space-memory');
const chatGuest = require('./chat-guest');
const toolGroupHeadings = require('./tool-group-headings');
const { codexChatLabel } = require('./codex-chat-label');
const { createInboxSigner, inboxVerifier, readInboxDelivery } = require('./codex-inbox-auth');
const { codexResourceEnv } = require('./codex-resource-env');
const brokerMcp = require('./broker-mcp');
const { checkoutFingerprint, sameCheckout } = require('./checkout-fingerprint');
const chatApprovals = require('./chat-approvals');
const chatQuestions = require('./chat-questions');
const { createGoalReader, goalCommand, MAX_OBJECTIVE } = require('./chat-goals');
const { isPushBranch } = require('./ask-run');
const { backfillPrMark, bornInOwnWorktree, originDefaultVerified, ownBaseCommits, ownUpstreamTrusted, recordOwnBase, worktreeOwnBranch } = require('./git-worktree-own');
const { traceparentOf } = require('./trace-context');

const execFileAsync = promisify(execFileCb);

// chat-trust-v1: this runner accepts bypassPermissions. chat-auto-v1: it
// accepts auto (Claude Code's auto permission mode: a normal session whose
// classifier judges each tool call and denies rather than asks; what an
// automation run uses). chat-runner-v1 alone refuses
// any mode but dontAsk (mode-refused) and starts nothing.
// chat-live-v1: a turn started from a send with liveInput takes later
// messages in while it runs.
// chat-images-v1: a send may carry images (chat-images.js).
// chat-interrupt-v1: chat-interrupt takes scope 'turn', which stops only a
// live turn's current work (Claude's stream-json interrupt): its background
// commands keep running. Anything else, or no result in time, is SIGINT.
// chat-orchestrator-v1: a send may carry `orchestrator: true` (New session's
// "Act as an orchestrator"); its turns get ORCHESTRATOR_SYSTEM_PROMPT.
// chat-backend-v1: a send or resume claim may name a model backend (backendOf).
// chat-effort-v1: a send may carry `effort`, which its turn runs at (`--effort`).
// chat-pi-v1: a send may carry `engine: 'pi'` (engineOf): its turn runs pi
// through `termag-pi-headless --headless` (piTurnArgs), and
// chat-engine-check runs that launcher's pre-flight (checkEngine).
// chat-cursor-v1: a send may carry `engine: 'cursor'`: its turn runs
// `cursor-agent -p --output-format stream-json` (cursorTurnArgs), its stream
// through cursor-events.js, and the turn wrapper keeps its transcript
// (<root>/sessions/cursor/<session>.jsonl), which history reads.
// chat-devin-v1: a send may carry `engine: 'devin'`: its turn runs devin-acp.js,
// the Devin CLI's ACP client (devinTurnArgs: in the chat's own folder, ask mode
// under its own HOME, or bypass on an owner-trusted own tree), its stream through devin-events.js,
// and the turn wrapper keeps its transcript (<root>/sessions/devin/<session>.jsonl).
// chat-codex-v2: a send may carry `engine: 'codex'`: its turn runs codex-app.js, the
// client of `codex app-server` (codexTurnArgs: in the checkout, under a CODEX_HOME of the
// chat's own, with Full access on an owner-trusted own tree), its stream
// through codex-events.js, and the turn wrapper keeps its transcript (<root>/sessions/codex/<session>.jsonl).
// chat-codex-full-policy-v1: the driver verifies native Full access and approvals disabled before running.
// chat-codex-resume-v1: Lab can claim the same native Codex thread and hand it back to chat.
// chat-genui-v1: a send may carry `genUiPrompt`, generative UI's system prompt,
// which its turn appends (not a pi turn's).
// chat-genui-v2: it may carry `genUiHint` too, a few hundred tokens: the turn
// appends only the hint, and the prompt is a file the hint tells Claude to
// read before its first UI (genUiReference).
// chat-context-v1: the context popover's actions.
// chat-reset clears the chat's context (resetContext): the next turn starts a
// new session, and history keeps the earlier ones above a `context-cleared`
// line. chat-resume puts the cleared session back until a turn has started a
// new one (resumePrevious). chat-compact runs `/compact` as a turn of its own
// (compact), Claude Code's own compaction in the same session.
// chat-compact-bare-v1: that turn's prompt is always a bare `/compact`, never
// led by the checkout's environment notice (the next real turn gets it), and
// a Claude compact keeps its session's system prompt and tools (`orchestrator`,
// `genUiPrompt`/`genUiHint`, `brokerMcp`, as its sends carry them), so it
// reads the session's warm cache. Idle compaction of a Full access chat,
// which runs with nobody watching, waits for it.
// chat-compact-unchanged-v1: a compact sent `unattended` in a mode that loads
// the checkout's startup config (bypassPermissions) runs only on the checkout
// the owner's last attended turn in that mode ended on: HEAD and the whole
// working tree, `.claude/` and `.mcp.json` included even where ignored
// (checkout-fingerprint.js). Anything else is refused (`checkout-changed`),
// never run in a lower mode; one that runs answers `checkoutUnchanged`.
// chat-compact-isolated-v1: that compact still runs as bypassPermissions, but
// starts with none of the box user's or the checkout's Claude config: a
// scratch config dir of its own turn's with only this runner's token helper,
// the gateway URL and OTLP endpoint the orchestrator sent (isolatedCompact,
// compactRoutesOf) and termag's model and telemetry env (compactCredential),
// no MCP server, no setting source but that one, and no hook (permissionArgs
// `confine`). Its request is the session's own (the transcript, the same tools
// and system prompt), so it still reads the warm cache; it answers `isolated`.
// It takes those routes only where the owner's settings still hold them as
// termag delivered them (isolatedCompactPlan). It refuses (`unattended-refused`)
// a backend's or another engine's session, Bedrock not through termag's
// gateway, and a session with tool search off.
// chat-transcript-v1: chat-transcript-read hands the orchestrator the chat's
// session file from an offset, which it stores.
// chat-subagents-v1: chat-subagent-read hands out a subagent's own
// transcript, which Claude Code keeps beside the session's
// (<session>/subagents/agent-<id>.jsonl), as history entries
// (subagentHistory).
// chat-history-pages-v1: history says `more` when it left older entries
// out, and chat-history-before hands them out a page at a time before an
// entry's uuid (historyBefore). Its first page is bounded (HISTORY_FIRST_*).
// chat-tool-result-v1: a tool_result body over TOOL_RESULT_KEEP is a head
// and a reference, and chat-tool-result hands out the whole body on demand
// (toolResult, trimToolResults).
// chat-history-version-v1: history answers a request that quotes the version
// of the reply it already has (historyVersion) with `notModified` and no
// entries, so a reload the reply would not change costs a stat per file
// instead of reading the transcript.
// chat-status-v1: chat-status answers only whether the chat's turn is
// running (status), without reading the transcript history does.
// chat-box-notice-v1: a send may carry `boxNotices` (tell the turn the box
// restarted since the session's last one) and a `notice` of the
// orchestrator's; chat-restore-v1: chat-session-restore writes a stored
// session onto this box (box-notice.js).
// chat-confined-mcp-v1: a send or resume claim may carry `brokerMcp`
// (broker-mcp.js): a confined turn loads the owner's broker connectors, under
// its tool rules, and a sharee's bypassPermissions turn denies them.
// chat-guest-v1: a space orchestrator's send may name a `profile` and its
// prompt's author; a guest turn is read-only and path-contained, and an open
// mode is refused unless the owner wrote the prompt over an unmixed (or
// elevated) context (chat-guest.js).
// Unify UX 8: this runner sets each turn's TERMAG_SPACE and
// TERMAG_MY_FILES from the send's `files`, a Codex pane's bridge does from codex-session-start's
// (codex-resource-env.js), and the box's termag CLI (same checkout) reads them for a bare path. The
// orchestrator grants a box Project files and My files only once its agent says so.
// chat-approvals-v1: a send may carry `approvals`, and a review chat's turn on a pull
// request's checkout then runs the review tier (ASKING_MODE), whose agent asks the person before it runs something;
// chat-permission-answer takes their Allow or Deny.
const PROJECT_FILES_CAPABILITY = 'project-files-v1';
const CHAT_GOALS_CAPABILITY = 'chat-goals-v1';
// chat-queue-edit-v1: a queued message can be dropped or replaced by its send id, and the queue held
// past a turn's end for a lease (a browser editing one), while the turn runs or the chat sits idle.
const CHAT_QUEUE_EDIT_CAPABILITY = 'chat-queue-edit-v1';
const FIREWORKS_CODEX_CAPABILITY = 'chat-codex-fireworks-v1';
// chat-codex-checkout-v1: the runner answers chat-codex-checkout with whether a regular owner's Codex turn
// may run on a chat's checkout (codexTreeRefusal and turnModeFor), read on the box, where the checkout is.
// The orchestrator's migration asks before moving a turn: a pull request's or fork's checkout is where
// approvals run the review tier, and an unattended own tree caps the turn at Auto; Codex has neither tier.
const CODEX_CHECKOUT_CAPABILITY = 'chat-codex-checkout-v1';
const CLAUDE_CODEX_PDF_CAPABILITY = 'chat-codex-claude-pdfs-v1';
const CLAUDE_CODEX_CAPABILITY = 'chat-codex-claude-bedrock-v1';
// chat-backend-fallback-v1: a defaulted Fireworks turn runs on Claude where Fireworks can't start (backendFallbackOf).
const CHAT_BACKEND_FALLBACK_CAPABILITY = 'chat-backend-fallback-v1';
// chat-queue-only-v1: a Claude job keeps the send's queueOnly, so a send that waits for its own turn (an ask's finish
// notice, a session follow's update, a queued send) never joins a running turn and still starts a live one, which the
// person can steer (takesLive). ask-chat-steer-v1: the owner's message in an ask's chat goes live like any other.
const QUEUE_ONLY_CAPABILITY = 'chat-queue-only-v1';
const ASK_CHAT_STEER_CAPABILITY = 'ask-chat-steer-v1';
// chat-drop-sender-v1: chat-drop-sender drops a removed chat member's messages that haven't gone in (dropSender).
const DROP_SENDER_CAPABILITY = 'chat-drop-sender-v1';
const CAPABILITIES = ['chat-runner-v1', 'chat-demo-voice-v1', 'chat-durable-v1', 'chat-trust-v1', 'chat-auto-v1', 'chat-live-v1', 'chat-interrupt-v1', 'chat-interrupt-send-v1', 'chat-orchestrator-v1', 'chat-codex-orchestrator-v1', 'chat-backend-v1', 'chat-effort-v1', 'chat-pi-v1', 'chat-cursor-v1', 'chat-devin-v1', 'chat-approvals-v1', 'chat-review-bypass-v1', 'chat-codex-v2', 'chat-codex-full-policy-v1', CODEX_CHECKOUT_CAPABILITY, 'chat-codex-resume-v1', 'chat-codex-vercel-v1', 'chat-codex-images-v1', 'chat-codex-mcp-v1', 'chat-codex-questions-v1', 'chat-codex-auto-v1', 'chat-unattended-v1', 'chat-context-v1', 'chat-genui-v1', 'chat-genui-v2', 'chat-codex-genui-v1', 'chat-codex-labels-v1', 'chat-transcript-v1', 'chat-subagents-v1', 'chat-t3-hold-v1', 'chat-history-pages-v1', 'chat-history-version-v1', 'chat-tool-result-v1', 'chat-status-v1', 'chat-session-heal-v1', CHAT_BACKEND_FALLBACK_CAPABILITY, CHAT_QUEUE_EDIT_CAPABILITY, 'chat-compact-bare-v1', 'chat-compact-unchanged-v1', 'chat-compact-isolated-v1', chatHandoff.CAPABILITY, 'chat-agents-panel-v1', CHAT_GOALS_CAPABILITY, PROJECT_FILES_CAPABILITY, brokerMcp.CAPABILITY, ...chatImages.CAPABILITIES, ...boxNotice.CAPABILITIES, ...chatGuest.CAPABILITIES, chatHandoff.RESTART_CAPABILITY, chatSender.CAPABILITY, QUEUE_ONLY_CAPABILITY, ASK_CHAT_STEER_CAPABILITY, DROP_SENDER_CAPABILITY, chatSummary.CAPABILITY];

/** A chat key the backend sends: letters, digits, `-`, `_`, `.`; no path. */
const CHAT_KEY_RE = /^[A-Za-z0-9_.-]{1,160}$/;
const SESSION_ID_RE = /^[A-Za-z0-9-]{8,80}$/;
// A T3 thread id: a uuid, or an imported session's `import:<instance>:<session>`.
const T3_THREAD_RE = /^[A-Za-z0-9._:-]{1,200}$/;
// What a claim answers when t3 won't adopt the session for the thread.
const T3_ADOPT_REFUSALS = { busy: 't3-busy', unknown: 't3-unknown', forked: 'forked', unsupported: 't3-unsupported', offline: 't3-offline' };
const MAX_TEXT = 100_000;
// The queue-edit lease's longest hold: a browser renews it while its edit or confirmation is open, so
// it need not outlast a dead tab by more than one renewal (chat-queue-edit-v1).
const QUEUE_HOLD_MAX_MS = 5 * 60_000;
const HISTORY_MAX_ENTRIES = 600;
const HISTORY_MAX_BYTES = 8 * 1024 * 1024;
// history's first page: the newest entries within these, older ones paged in
// with chat-history-before. Opening a chat used to answer up to HISTORY_MAX_*:
// a median 2.1 MB reply, and a quarter of the 4 MB+ ones took a second.
const HISTORY_FIRST_ENTRIES = 100;
const HISTORY_FIRST_BYTES = 1024 * 1024;
// The most of one tool_result body history hands out; a longer one keeps this
// head and a reference chat-tool-result reads the whole body from. A page
// still keeps its budget in raw bytes, so trimming never makes it larger.
const TOOL_RESULT_KEEP = 16 * 1024;
// The most chat-tool-result answers with (a body is written to a file, not sent).
const TOOL_RESULT_READ_MAX = 4 * 1024 * 1024;
// The shape of history()'s reply, folded into historyVersion's digest. Bump
// this in any PR that changes what history() returns for unchanged files —
// these caps, historyEntries/capHistory's shaping, an engine's onSpec
// (pagesHistory, claudeCode), the turns/headings parsers — so a tab holding
// an ETag from before the update cannot be answered `notModified` with the
// pre-update reply (history()'s docstring).
// 2: the bounded first page and tool_result heads (HISTORY_FIRST_*,
// trimToolResults) changed what history returns for the same files.
// 3: a stored /context answer is an entry (contextUsageEntry), so a
// tab that read the history before the update reads it again, answers and all.
// 4: history says `approvals` from the chat's tier file.
// 5: idle Codex history recovers the latest context measurement from older turn logs.
// 7: the newest turn record says Claude's context breakdown (`context`, chat-context-breakdown-enabled).
// 8: a handoff's context-cleared line names the handoff (chat-handoff.js).
// 9: a Restart's two sessions say so: `handoffFrom` on the continuation, `handedOff` on the source.
// 10: history names its queued sends (`queuedSendIds`).
// 11: a cut replay's head names the compaction status as of the cut (chat-compaction-progress).
// 12: a Codex context reading names its compaction threshold (`compactWindow`, from the turn record or
// the recovered log), so a reopened unchanged chat is not answered notModified with the old reading.
// 13: an owner chat can attach an engine switch and its text carryover to a context divider.
// 14: each waiting message names its send id when it carries one (`waiting[].sendId`, chat-queue-edit-v1),
// so the browser can address one queued message to edit or drop it.
// 15: each waiting message says whether it sits in the running turn's inbox (`waiting[].inbox`) — where the
// queue edit is refused as taken, so the browser offers its pencil and trash only on the queue file's own.
const HISTORY_VERSION_SCHEMA = 15;

/** historyVersion's digest: the schema stamp first, so any change to history()'s shape invalidates every held ETag. */
function historyVersionDigest(parts) {
  return crypto.createHash('sha256').update(JSON.stringify({ schema: HISTORY_VERSION_SCHEMA, ...parts })).digest('base64url');
}
// The transcript lines one page of earlier history reads, at least (historyBefore).
const HISTORY_PAGE_LINES = 400;
// One chat-transcript-read's bytes at most (a longer single line is read whole).
const TRANSCRIPT_READ_MAX = 4 * 1024 * 1024;
const INTERRUPT_GRACE_MS = 3000;
// How long a turn-only stop waits for Claude's result before it falls back to SIGINT.
const TURN_INTERRUPT_MS = 5000;
// The day services/askNotice.ts NOTICE_GIVE_UP_MS gives the sweep to get an ask's finish notice in. An automatic send
// the runner accepted (202) and then held for a refused Codex thread keeps the same clock, measured from when the chat
// took it, so a cleared chat never runs a notice weeks later (Devin, #2421). The ask's result stays in its inbox.
const AUTOMATIC_SEND_GIVE_UP_MS = 24 * 60 * 60 * 1000;
// One line per finished chat turn, beside the chat's state. The turn directory
// is pruned; these are what a reload's running total is read from.
const TURN_RECORDS_MAX = 2000;
const RECORD_PROMPT_CHARS = 200;
// Sessions a chat left behind with a context reset, which its history still shows.
const EARLIER_SESSIONS_MAX = 20;
// Clears that Resume undid, kept so the history can still say where they were.
const UNDONE_MAX = 50;
/** The prompt of a compact turn: Claude Code runs it headless as its own compaction (verified on 2.1.310). */
const COMPACT_PROMPT = '/compact';
/**
 * Whether a send's text is one bare slash command (`/context`), the only form Claude Code runs as a command: prose
 * ahead of it, a notice included, makes the turn a message it answers instead. A compact's and a native goal's prompts
 * already stay bare for the same reason.
 */
function isBareSlashCommand(text) {
  return typeof text === 'string' && /^\/[A-Za-z][A-Za-z0-9_.:-]*(?:\s[^\n]*)?$/.test(text.trim());
}
// The box's own session titles (session-title.js generateTitle), where Claude
// names no session: at most this many calls at once across the box's chats,
// this many tries per session, each from its own empty directory and its own
// gateway-only scratch config, so it shares nothing with a turn.
const MAX_TITLE_CALLS = 2;
const TITLE_TRIES = 3;
const TITLE_CONFIG_DIR = 'chat-title-config';
const TITLE_CWD = 'chat-title';
// Tool-group headings (tool-group-headings.js), the same way: one call at a
// time per chat, so each knows the heading before it, and this many across
// the box. Their own scratch config and directory.
const MAX_HEADING_CALLS = 2;
const HEADING_CONFIG_DIR = 'chat-heading-config';
const HEADING_CWD = 'chat-heading';
// How far into a transcript the session's opening message is looked for.
const FIRST_MESSAGE_SCAN_LINES = 200;

/** Claude's transcript user uuid, or a short test id of the same shape. */
const USER_UUID_RE = /^[A-Za-z0-9-]{1,80}$/;

function isChatKey(k) { return typeof k === 'string' && CHAT_KEY_RE.test(k) && !k.includes('..'); }
function isSessionId(s) { return typeof s === 'string' && SESSION_ID_RE.test(s); }
/** A subagent's id as Claude Code names its file (`agent-<id>.jsonl`): a name, never a path. */
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
function isAgentId(s) { return typeof s === 'string' && AGENT_ID_RE.test(s); }

/**
 * The orchestrator decides each turn's mode from the project's trust
 * (backend services/chatTrust.ts): bypassPermissions for a trusted
 * repository, auto for a scheduled automation run on a trusted one
 * (backend services/automations/runner.ts), dontAsk for any other.
 * Anything else, or nothing (an orchestrator from before trust), is
 * dontAsk: a turn never runs tools unasked by default. bypass and auto are
 * both "open" modes in that every built-in tool exists and the checkout
 * must be the repository's own tree; they differ in what else loads. A
 * bypass turn is a normal Claude Code session: the checkout's settings,
 * hooks and MCP servers, with a person watching. An auto turn runs
 * unattended from whatever origin's default branch holds, so it gets the
 * same confinement as an untrusted turn apart from the tool list: no MCP
 * server, no hooks, no checkout settings, and the scratch config dir
 * (prepareChatConfigDir) in place of the owner's. Print mode runs a
 * checkout's .mcp.json commands, hooks and apiKeyHelper at start, before
 * the auto classifier sees a single tool call; whoever can push to that
 * branch would otherwise get a shell as the box user on the next run.
 */
const UNTRUSTED_MODE = 'dontAsk';
// How many polls a handoff's keep-and-clear is tried on before its turn is let go (chat-handoff.js, finishHandoff).
const HANDOFF_FINISH_TRIES = 3;
const TRUSTED_MODE = 'bypassPermissions';
const AUTO_MODE = 'auto';
const PERMISSION_MODES = [TRUSTED_MODE, AUTO_MODE, UNTRUSTED_MODE];
function permissionModeFor(requested) {
  return PERMISSION_MODES.includes(requested) ? requested : UNTRUSTED_MODE;
}
/** A mode with the normal tool surface, gated on the checkout being the repository's own tree. */
function isOpenMode(mode) {
  return mode === TRUSTED_MODE || mode === AUTO_MODE;
}
/** A mode that loads the checkout's settings, hooks and MCP servers: only a trusted, attended turn. */
function loadsCheckoutConfig(mode) {
  return mode === TRUSTED_MODE;
}

/**
 * The review tier (review-chat-approvals-enabled): a review chat's turn on a pull request's
 * checkout, which would otherwise run read-only, runs with the powers the lab's review pane gives its reviewer
 * (backend services/reviewers.ts), and whatever the reviewer would ask before it runs something comes to the person
 * in the chat as Allow or Deny (chat-approvals.js). Claude Code's own `default` mode, which asks for anything but a
 * look; Devin's `approve` tier (smart, as the lab runs it); Cursor's plan mode with auto-review, which has no way to
 * ask, so what it would ask about is refused. It loads none of the checkout's startup config, as the read tier
 * doesn't. Never a mode a send asks for (permissionModeFor refuses it): settleTurnMode settles a turn to it.
 */
const ASKING_MODE = 'default';
/**
 * No prompts on a review chat: the owner picked it for the session and the
 * server's checks passed for this send (the send's `reviewBypass`: the PR's author can write, and it isn't a fork's).
 * Every tool, nothing asked, as bypassPermissions, but still confined: none of the checkout's own startup config,
 * hooks, rules or MCP servers load, since a pull request's checkout is its author's. Only on a checkout marked `pr`,
 * never one marked `fork`. Settled by the runner, never asked for by name.
 */
const REVIEW_BYPASS_MODE = 'review-bypass';
/**
 * Whether a checkout marked `pr`, the turn's own or a multi-repo member, is the pull request the server checked: on
 * its branch, with its base repository as origin (githubSlug). A member of another repository on a branch of the same
 * name (`main`, `fix-typo`) is not it (review, #1925).
 */
function onPullRequestBranch(facts, branch, repo) {
  if (typeof branch !== 'string' || !branch || typeof repo !== 'string' || !repo) return false;
  const on = f => Boolean(f) && f.checkout === 'pr' && f.branch === branch && githubSlug(f.originUrl) === repo;
  return on(facts) || Boolean(facts && Array.isArray(facts.members) && facts.members.some(on));
}
/** A GitHub repository as the server names it for No prompts: `owner/name`, lowercased, as githubSlug gives it. */
const REVIEW_BYPASS_REPO_RE = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
/**
 * How long a send's No prompts grant stands for its own turn: the server checked it as the message was sent, so a
 * message that waited longer in the queue, or in a queue parked across a restart, asks instead (Security Agent, #1925).
 */
const REVIEW_BYPASS_FRESH_MS = 10 * 60 * 1000;
/**
 * A send's No prompts, as the job keeps it: on with the PR's branch and base repository, or why the server refused
 * it. The branch is only ever compared with the checkout's (onPullRequestBranch), never run, so any name git takes
 * (`feature/c++`) does; one with a control character, or none, asks, and says why. So does a repository that isn't
 * `owner/name`.
 */
function reviewBypassOf(on, branch, refused, repo, at = Date.now(), checkedAt = null) {
  if (on === true) {
    // eslint-disable-next-line no-control-regex
    if (!(typeof branch === 'string' && branch.length > 0 && branch.length <= 255 && !/[\u0000-\u001f\u007f]/.test(branch))) return { reviewBypassRefused: "the pull request's branch name isn't one termag can check" };
    if (!(typeof repo === 'string' && REVIEW_BYPASS_REPO_RE.test(repo))) return { reviewBypassRefused: "the pull request's repository isn't one termag can check" };
    // When the box took the grant: it stands for REVIEW_BYPASS_FRESH_MS (settleTurnMode).
    // And when the orchestrator read the choice (its clock), which No prompts' off is compared with (reviewBypassOff).
    return { reviewBypass: true, reviewBypassBranch: branch, reviewBypassRepo: repo.toLowerCase(), reviewBypassAt: at, ...(Number.isFinite(checkedAt) && { reviewBypassCheckedAt: checkedAt }) };
  }
  if (typeof refused === 'string' && refused.trim()) return { reviewBypassRefused: refused.trim().slice(0, 300) };
  return {};
}
/**
 * Whether any of a turn's checkouts is a fork's: marked `fork`, or one whose upstream the box itself finds is another
 * repository (readCheckoutFacts `fork`) or a pull ref, as when a `pr` checkout's upstream was later pointed at a fork
 * (review, #1925). No prompts never runs there.
 */
function marksFork(facts) {
  const fork = f => Boolean(f) && (f.checkout === 'fork' || f.fork === true || upstreamIsPull(f));
  return fork(facts) || Boolean(facts && Array.isArray(facts.members) && facts.members.some(fork));
}
/**
 * Whether a turn's checkout is a pull request's (git-worktree-pr.js marks it `pr`, or `fork`): the turn's own, or one
 * of a multi-repo workstream's members (readCheckoutFacts `members`, whose root is no checkout).
 */
function reviewsPullRequest(facts) {
  const marked = f => Boolean(f) && (f.checkout === 'pr' || f.checkout === 'fork');
  return marked(facts) || Boolean(facts && Array.isArray(facts.members) && facts.members.some(marked));
}
/** The engines with a review tier; pi has none. */
const ASKING_ENGINES = new Set(['claude', 'devin', 'cursor']);
/** The mode a settled turn runs in: a requested one (permissionModeFor), or the review tier the runner settled it to. */
function turnPermissionMode(mode) {
  return mode === ASKING_MODE || mode === REVIEW_BYPASS_MODE ? mode : permissionModeFor(mode);
}
/** A mode with every built-in tool: the open ones, the review tier, which asks the person first, and No prompts. */
function hasEveryTool(mode) {
  return isOpenMode(mode) || mode === ASKING_MODE || mode === REVIEW_BYPASS_MODE;
}
/** The --permission-mode Claude Code is given: No prompts is its bypassPermissions, confined (permissionArgs). */
function claudePermissionMode(mode) {
  return mode === REVIEW_BYPASS_MODE ? TRUSTED_MODE : mode;
}
/**
 * What a review turn always asks the person about, whatever rule allows it: any gh command, and git push. All of gh,
 * not a list of its writes, which would fall behind its subcommands (`gh pr update-branch`, `gh gist create`, `gh auth
 * token`, an alias that runs `pr merge`; review, #1923). Asked, never refused: the person may have the
 * reviewer post . Claude's ask rules (--settings permissions.ask); Devin's go in its folder's
 * .devin/config.json (devinChatDirs), as Exec prefixes, with no allow for gh's reads: an allow would carve them out of
 * the ask, and so would let a chain that starts with one (`gh pr view 1 && gh pr merge 1`) through unasked if Devin
 * matched the line rather than each of its commands, which its docs don't say. Devin's smart mode never runs a
 * mutating git command unasked either way (`git -C x push`).
 */
const REVIEW_ASK_COMMANDS = ['gh', 'git push'];
const CLAUDE_REVIEW_ASKS = REVIEW_ASK_COMMANDS.map(c => `Bash(${c}:*)`);
const DEVIN_REVIEW_ASKS = REVIEW_ASK_COMMANDS.map(c => `Exec(${c})`);
/**
 * No prompts asks nothing (2026-11-18): full trust, like the Lab's bypass, so automated watch, comment, update,
 * approve and merge flows run unattended. Ask mode (ASKING_MODE) keeps every ask above.
 */
/** The permission rules a Devin turn's own folder carries (devinChatDirs): the review tier's asks, or none. */
function devinRulesFor(permissionMode) {
  return turnPermissionMode(permissionMode) === ASKING_MODE ? { ask: DEVIN_REVIEW_ASKS } : null;
}

/**
 * How long a typed `claude --resume` keeps the runner off the session before
 * a shell probe may decide Claude never came up. Shorter than this, a shell
 * is the pane the command was typed into, not proof it exited. A failed or
 * empty probe never counts, at any age.
 */
const PANE_START_GRACE_MS = 60_000;

/**
 * The pane claim after one foreground probe.
 *   owns — resume was typed, Claude has not been seen
 *   seen — Claude was the foreground; it holds the session until a shell
 *   null — the runner may start a turn
 * `elapsedMs` is how long `owns` has stood. A shell clears `seen` at once
 * (Claude was there and is gone) and clears `owns` only after the grace.
 * `other` is a named program that is not Claude: past the grace it clears
 * `owns` the same way a shell does, because the launcher returned. It does
 * not clear `seen` — Claude was the foreground, and vim is not proof it
 * exited. `unknown` is a failed probe and never clears a claim.
 */
function nextPaneClaim(pane, probe, elapsedMs = 0) {
  const held = pane === 'owns' || pane === 'seen' ? pane : null;
  if (probe === 'claude' || probe === 'codex') return 'seen';
  if (probe === 'shell' && held === 'seen') return null;
  if ((probe === 'shell' || probe === 'other') && held === 'owns' && elapsedMs >= PANE_START_GRACE_MS) return null;
  return held;
}

/**
 * The mode a turn runs in, from the orchestrator's request and what the
 * checkout is. An open mode needs the repository's own tree; anything else
 * drops to dontAsk. A tree that git-worktree-add made from origin's tip with
 * nobody watching (`branch.<b>.termagUnattended`, an automation run's
 * worktree) never loads its startup config: a trusted follow-up there runs
 * as auto (every tool, the classifier, no checkout settings), since whoever
 * can push the default branch wrote that tree's .mcp.json and hooks.
 */
function turnModeFor(requested, facts) {
  const mode = permissionModeFor(requested);
  if (!isOpenMode(mode)) return mode;
  if (!checkoutOwnTree(facts)) return UNTRUSTED_MODE;
  if (facts && facts.unattended && mode === TRUSTED_MODE) return AUTO_MODE;
  return mode;
}

/**
 * Whether a turn runs in its ask thread's own clone, the one
 * deploy/termag-subagent-run made (~/.termag/subagent/threads/<id>/repo).
 * `ask` only ever comes from ask-chat.js, never from a chat-send frame.
 */
function inAskClone(home, job, stateDir = path.join(home, '.termag')) {
  const threadId = job && job.ask && job.ask.threadId;
  if (!ASK_ID_RE.test(String(threadId || '')) || typeof job.cwd !== 'string') return false;
  return path.resolve(job.cwd) === path.join(stateDir, 'subagent', 'threads', threadId, 'repo');
}

/**
 * Why an ask clone that a run gave an origin `ask` does not track is
 * refused, and the way back ({ why, fix }), or null. Such a clone starts with no origin (its own tree); once a
 * run adds one (to merge origin/main, say) every later turn on the thread is
 * read-only, and stays so: the tree may hold a fetched PR head, so neither
 * bypassPermissions (its startup config) nor auto (a shell, unattended) is
 * safe there (Security Agent, #940). The ask's system prompt says not to add
 * remotes; this tells the owner what to undo when one was.
 *
 * Not for a push-mode clone (`ask.push`, ask-push-v1): termag gave it its
 * origin, and removing that would cut the thread off from GitHub, so the fix
 * there is the branch's own (readOnlyFix). And not for a detached HEAD, in
 * either layout: that is the refusal whatever the remotes, and the way back
 * is the thread's branch (`ask` in a clone from before ask-push-v1). `why`
 * is null when the refusal says it all.
 */
function askCloneRecovery(facts, cwd, ask) {
  if (!facts || facts.repo === false || facts.unreadable) return null;
  const push = !!(ask && ask.push);
  if (!facts.branch) {
    const b = push ? ask.branch : 'ask';
    return {
      why: null,
      fix: b
        ? `switch the thread's clone back to its branch (\`git -C ${cwd} switch ${shellRef(b)}\`)`
        : `switch the thread's clone back to a branch (\`git -C ${cwd} switch <branch>\`)`,
    };
  }
  if (push) return null;
  if (!facts.originUrl || facts.upstreamRef || facts.upstreamMerge) return null;
  return {
    why: 'a run added a git remote to the thread\'s clone',
    fix: `remove that remote (\`git -C ${cwd} remote remove origin\`)`,
  };
}

/**
 * dontAsk alone still runs what the checkout or the box user's settings
 * already allow, so an untrusted turn is also closed down to reading:
 * - `--tools` leaves only the read-only built-ins: no Bash, Edit, Write or
 *   Skill tool exists for the turn, whatever an allow rule says;
 * - `--strict-mcp-config` with an empty config starts no MCP server, the
 *   checkout's .mcp.json included. A send with `brokerMcp` (broker-mcp.js)
 *   puts termag's own broker entries in that config instead, rebuilt by this
 *   runner, with `--allowedTools` for the tools the orchestrator allows (in
 *   dontAsk every other MCP call is refused; in auto it goes to the
 *   classifier), and ToolSearch beside the read-only built-ins: with it
 *   gone, Claude Code defers no tool and every MCP schema fills the context;
 * - `--setting-sources user` loads only the box user's settings, never the
 *   checkout's .claude/settings.json or settings.local.json: print mode would
 *   otherwise run their apiKeyHelper (a shell command) and apply their env at
 *   start, before --tools or dontAsk see anything;
 * - the user settings are read from a scratch CLAUDE_CONFIG_DIR that holds
 *   only the gateway credential (chatConfigDir below), so the box owner's own
 *   permission `allow` rules do not load either. Without this a sharee could
 *   ask Claude to Read `~/.ssh` or `~/.config/gh` whenever the owner had
 *   allowed those paths, since allow lists union across sources and dontAsk
 *   only refuses a path that no rule allows;
 * - `--settings` with disableAllHooks keeps the user's hooks from running.
 */
const READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob'];
const EMPTY_MCP_CONFIG = JSON.stringify({ mcpServers: {} });
// The headersHelper termag-credentials writes for its broker entries: the one beside it (credentials.js DEFAULT_SCRIPT).
const DEFAULT_MCP_HEADERS = path.join(__dirname, '..', 'deploy', 'termag-mcp-headers');
const SETTING_SOURCES = 'user';
const TURN_SETTINGS = JSON.stringify({ disableAllHooks: true });

/**
 * The file `termag-credentials apply|remove mcp` rewrites after it changes
 * ~/.claude.json's mcpServers. A
 * live turn that loads them watches it and reloads (chat-turn.js); a confined
 * turn has none to reload.
 */
function mcpVersionFile(home, mode, live) {
  return live && loadsCheckoutConfig(mode) ? path.join(home, '.config/termag/mcp-connectors.version') : null;
}

/**
 * Claude Code keeps a session's transcript under
 * ~/.claude/projects/<cwd, every non-alphanumeric turned to '-'>/<id>.jsonl.
 * A rename moves the checkout, so the cwd (and this slug) change; the turn
 * re-homes the transcript to the new slug before --resume (rehomeTranscript).
 */
function slugForCwd(cwd) {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/**
 * The permission surface of one Claude invocation, shared by a headless turn
 * and an interactive resume. Only bypassPermissions loads the checkout.
 * dontAsk also closes the tool list to the read-only built-ins. auto keeps
 * the normal tool list and still passes the closure above. `mcp` is
 * broker-mcp.js turnMcp's answer: a confined turn's broker servers and tool
 * rules, or a bypass turn's deny rules (a sharee's); null is neither.
 * `confine` gives a bypassPermissions turn the closure all the same (an
 * unattended Full access compact, chat-compact-isolated-v1): its mode and
 * tools stay the session's, and none of its startup config loads.
 */
function permissionArgs(permissionMode, settings = null, mcp = null, { approvals = false, confine = false } = {}) {
  // `default` is the review tier only when the caller says so (startTurn, for a turn settleTurnMode settled to it): a
  // resume, or any other caller, gets read-only for it, as for any mode it doesn't know. Its stdio asks need the wrapper.
  const mode = approvals ? turnPermissionMode(permissionMode) : permissionModeFor(permissionMode);
  const args = ['--permission-mode', claudePermissionMode(mode)];
  const confined = confine === true || !loadsCheckoutConfig(mode);
  const servers = confined && mcp && mcp.servers && Object.keys(mcp.servers).length ? mcp.servers : null;
  if (!hasEveryTool(mode)) args.push('--tools', confinedTools(Boolean(servers)).join(','));
  // The review tier: what Claude asks goes to the person (chat-turn.js, chat-approvals.js). No prompts asks nothing.
  const asking = mode === ASKING_MODE;
  const asks = CLAUDE_REVIEW_ASKS;
  if (confined) {
    const turnSettings = settings || asking
      // The tier's asks join any the settings already carry, never replace them.
      ? JSON.stringify({ ...(settings || {}), disableAllHooks: true, ...(asking && { permissions: { ...((settings && settings.permissions) || {}), ask: [...((settings && settings.permissions && Array.isArray(settings.permissions.ask)) ? settings.permissions.ask : []), ...asks] } }) })
      : TURN_SETTINGS;
    args.push(
      '--strict-mcp-config',
      '--mcp-config', servers ? JSON.stringify({ mcpServers: servers }) : EMPTY_MCP_CONFIG,
      '--setting-sources', SETTING_SOURCES,
      // A backend's settings and the hooks closure in one: Claude Code reads only the last --settings.
      '--settings', turnSettings,
    );
    if (asking) args.push('--permission-prompt-tool', 'stdio');
  } else if (settings) {
    args.push('--settings', JSON.stringify(settings));
  }
  if (servers && mcp.allow.length) args.push('--allowedTools', mcp.allow.join(','));
  if ((servers || !confined) && mcp && mcp.deny.length) args.push('--disallowedTools', mcp.deny.join(','));
  return args;
}

/** Whether two sends' brokerMcp (broker-mcp.js brokerMcpOf) ask for the same thing; none and none are the same. */
function sameBrokerMcp(a, b) {
  return JSON.stringify(a || null) === JSON.stringify(b || null);
}

/** The built-ins of a dontAsk turn: the read-only ones, and ToolSearch once it has MCP servers. */
function confinedTools(withMcp) {
  return withMcp ? [...READ_ONLY_TOOLS, brokerMcp.TOOL_SEARCH] : READ_ONLY_TOOLS;
}

/**
 * A `--model` value the orchestrator may send: a Claude tier alias, or a US
 * Anthropic profile id (services/claudeChatModel.ts). Anything else is dropped
 * so it never reaches the CLI. Auto omits the flag.
 */
const LAUNCH_MODEL = /^(opus|sonnet|haiku|us\.anthropic\.claude-[A-Za-z0-9._:-]{1,80})$/;

function claudeModelArg(model) {
  return typeof model === 'string' && LAUNCH_MODEL.test(model) ? model : null;
}

/**
 * Whether this box's Claude Code goes through termag's Claude gateway: the
 * owner's ~/.claude/settings.json carries the gateway's CLAUDE_CODE_USE_BEDROCK
 * (termag-credentials apply claude-gateway merges it in, and remove or
 * `skip claude-gateway` take it out), or, where the settings name none, the
 * runner's own environment does. Read at each turn: the owner may turn the
 * gateway off, or log in to Claude by hand, between two turns.
 */
function claudeSettingsEnv(home, env, fsImpl = fs) {
  try {
    const owner = JSON.parse(fsImpl.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    if (owner && typeof owner.env === 'object' && owner.env !== null) return { ...env, ...owner.env };
  } catch { /* no owner settings */ }
  return env;
}

function claudeOnGateway(home, env = process.env, fsImpl = fs) {
  const v = claudeSettingsEnv(home, env, fsImpl).CLAUDE_CODE_USE_BEDROCK;
  return v === true || v === 1 || /^(1|true)$/i.test(String(v ?? ''));
}

function managedClaudeProxy(home, env) {
  const settings = claudeSettingsEnv(home, env);
  return String(settings.CLAUDE_CODE_USE_BEDROCK) === '1' && String(settings.CLAUDE_CODE_SKIP_BEDROCK_AUTH) === '1'
    ? claudeProxyOrigin(settings.ANTHROPIC_BEDROCK_BASE_URL) : null;
}

/**
 * The `--model` a turn launches with on this box. The orchestrator sends the
 * gateway's pinned profile id while the owner has the gateway on, but a box
 * can be off it all the same (`termag-credentials skip claude-gateway`, or
 * an orchestrator older than its owner's opt-out), and there Claude Code
 * talks to Anthropic's own API, which refuses every `us.anthropic.*` id. So
 * off the gateway a profile becomes its tier alias, and one of no tier is no
 * `--model` at all (Claude Code's default) rather than a turn that fails.
 */
function claudeLaunchArg(model, onGateway) {
  const chosen = claudeModelArg(model);
  if (!chosen || onGateway || !chosen.startsWith('us.anthropic.')) return chosen;
  const tier = /^us\.anthropic\.claude-(opus|sonnet|haiku)-/.exec(chosen);
  return tier ? tier[1] : null;
}

/**
 * Claude Code's `--effort` levels. Anything else, Default included, is no
 * flag, so the turn runs at what Claude Code picks for the model.
 */
const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

function claudeEffortArg(effort) {
  return typeof effort === 'string' && EFFORT_LEVELS.includes(effort) ? effort : null;
}

/**
 * A model backend other than the default: a send or
 * resume claim names it with its model, and the orchestrator's fast model and
 * context window for it. The turn starts with the settings
 * `termag-credentials launch-settings` prints for it, which fails where the
 * box is not set up for that backend rather than running on the default.
 */
const FIREWORKS_BACKEND_MODEL = /^(?:accounts\/[a-z0-9-]+\/(?:models|routers)\/[A-Za-z0-9._-]{1,120}|auto)$/;
const BACKEND_MODELS_BY_ID = { fireworks: FIREWORKS_BACKEND_MODEL, vercel: /^[a-z0-9-]+\/[a-z0-9._-]{1,120}$/ };
// The flag's model list for Claude Code's model names and /model menu, as the
// orchestrator encodes it (fireworksMenuArg); the credentials script reads it.
const BACKEND_MODELS = /^[A-Za-z0-9+/=]{1,12000}$/;

/**
 * chat-backend-fallback-v1: a send or claim the
 * orchestrator defaulted to Fireworks (nobody chose a backend or model) names
 * `backendFallback: { model }`, the Claude model the turn starts on instead
 * when the box cannot run Fireworks (launch-settings fails: not delivered,
 * skipped, removed). Kept only for Fireworks, and only with no model (the
 * box's default) or one claudeModelArg takes; anything else drops it, so the
 * turn fails as an explicit Fireworks choice does. A send without it is
 * unchanged: a backend that is not ready ends the turn.
 */
function backendFallbackOf(backend, fallback) {
  if (backend !== 'fireworks' || !fallback || typeof fallback !== 'object' || Array.isArray(fallback)) return null;
  const model = fallback.model ?? null;
  if (model !== null && !claudeModelArg(model)) return null;
  return { model };
}

/**
 * Where a turn that carried a fallback ran (reported on turn-start, and in an
 * ask's result): `ranOn` 'fireworks' or 'claude', `fellBack` when the
 * Fireworks default could not start here, with why. Nothing for a turn
 * without a fallback, so an older orchestrator's turns report as before.
 */
const FALLBACK_REASON_MAX = 300;
function fallbackReport(backend, fellBack) {
  if (fellBack) return { ranOn: 'claude', fellBack: true, fallbackReason: String(fellBack.reason || '').slice(0, FALLBACK_REASON_MAX) };
  return backend && backend.fallback ? { ranOn: backend.backend } : {};
}

/** The backend a send or claim names, checked; null for none; throws for one this runner cannot start. */
function backendOf({ backend, model, fastModel, context, models, toolSearch, backendFallback }) {
  if (backend == null || backend === '') return null;
  const pattern = Object.hasOwn(BACKEND_MODELS_BY_ID, backend) ? BACKEND_MODELS_BY_ID[backend] : null;
  if (typeof model !== 'string' || !pattern?.test(model)) {
    throw new Error('bad backend: not a model backend and model this runner can start');
  }
  return {
    backend, model,
    ...(typeof fastModel === 'string' && pattern.test(fastModel) ? { fastModel } : {}),
    ...(Number.isInteger(context) && context > 0 ? { context } : {}),
    ...(typeof models === 'string' && BACKEND_MODELS.test(models) ? { models } : {}),
    // fireworks-tool-search-enabled: MCP tool search on the backend (backendSettings, TOOL_SEARCH_ENV). Only `true`.
    ...(toolSearch === true ? { toolSearch: true } : {}),
    // chat-backend-fallback-v1: the Claude model a defaulted turn runs on where the backend can't start (backendFallbackOf).
    ...(backendFallbackOf(backend, backendFallback) ? { fallback: backendFallbackOf(backend, backendFallback) } : {}),
  };
}

/**
 * The agent a turn runs (chat-engines.js): Claude Code (the default, and what
 * a send without `engine` gets) or pi. A send naming anything else is refused
 * rather than run on Claude.
 */
const ENGINES = ENGINE_IDS;

/** The engine a send or queued job names, checked; throws for one this runner cannot start. */
function engineOf({ engine } = {}) {
  if (engine == null || engine === '') return 'claude';
  if (!ENGINES.includes(engine)) throw new Error(`engine-refused: this runner cannot start the ${String(engine).slice(0, 40)} engine`);
  return engine;
}

/**
 * A `--model` value for pi: a provider-qualified model id as pi and the
 * model broker name them (`fireworks/glm-5.3-flash`, `bedrock/glm-5`),
 * or a bare one. Anything else is dropped, so pi runs the launcher's default.
 */
const PI_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}(?:\/[A-Za-z0-9][A-Za-z0-9._:-]{0,120})?$/;

function piModelArg(model) {
  return typeof model === 'string' && PI_MODEL.test(model) ? model : null;
}

/** pi's `--thinking` takes the effort levels as they are (and off/minimal); Default is no flag. */
const PI_THINKING = ['off', 'minimal', ...EFFORT_LEVELS];

function piThinkingArg(effort) {
  return typeof effort === 'string' && PI_THINKING.includes(effort) ? effort : null;
}

/** pi's read-only built-ins: no bash, edit or write tool exists for the turn (decision 2 of the automations plan). */
const PI_READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls'];

/**
 * The argv for one pi turn, after the launcher's `--headless`. The message
 * goes on stdin, never in argv: pi hangs on a prompt in argv while stdin is
 * open. The session is the runner's own uuid (`--session-id` creates it on
 * the first turn and continues it after). Every turn passes `--no-approve`,
 * so the checkout's `.pi/` settings, extensions and MCP servers never load.
 * The mode maps onto what Claude's permissionArgs gives each one:
 * - bypassPermissions (an owner-trusted own tree, someone watching): pi's
 *   full tools and the owner's own pi setup, MCP servers and skills
 *   included, as a bypass Claude turn loads the owner's;
 * - auto (an automation run on a trusted repository): full tools, but
 *   `--no-extensions` (pi's MCP support is a built-in extension, so no MCP
 *   server starts) and `--no-skills`, as an auto Claude turn has no MCP
 *   server and only the scratch config dir. pi has no classifier: auto is
 *   every tool unprompted;
 * - dontAsk (anything else): the same closure, and only the read-only tools.
 * A sharee's bypass turn (`noConnectors`, the send's brokerMcp none) passes
 * `--no-extensions` too: the owner's bridged connectors are an extension.
 * The launcher adds its own telemetry extension with `-e`, which
 * `--no-extensions` keeps; it never loads termag-status.ts, since a turn's
 * status comes from the runner. A chosen model is `--model`, a chosen
 * effort `--thinking`.
 */
function piTurnArgs(sessionId, permissionMode, { model = null, effort = null, noConnectors = false } = {}) {
  if (!isSessionId(sessionId)) throw new Error('a pi turn needs a session id');
  const mode = permissionModeFor(permissionMode);
  const args = ['-p', '--mode', 'json', '--session-id', sessionId, '--no-approve'];
  if (!loadsCheckoutConfig(mode)) args.push('--no-extensions', '--no-skills');
  // A sharee's bypass turn (brokerMcp none): pi's MCP support is an extension, and its bridged servers are the owner's connectors.
  else if (noConnectors) args.push('--no-extensions');
  if (!isOpenMode(mode)) args.push('--tools', PI_READ_ONLY_TOOLS.join(','));
  const chosen = piModelArg(model);
  if (chosen) args.push('--model', chosen);
  const level = piThinkingArg(effort);
  if (level) args.push('--thinking', level);
  return args;
}

/**
 * The launcher a pi turn runs (deploy/termag-pi-headless, installed by
 * termag-reconcile): `--headless` for a turn, `--check` for the pre-flight.
 * Always an absolute path when the launcher exists, the override or one on
 * PATH included, so piLauncherReady can read it; a bare name means none.
 */
function resolvePi({ home, env = process.env, exists = fs.existsSync }) {
  const name = env.TERMAG_CHAT_PI || 'termag-pi-headless';
  if (!env.TERMAG_CHAT_PI) {
    const installed = path.join(home, '.local/bin/termag-pi-headless');
    if (exists(installed)) return installed;
  }
  if (path.isAbsolute(name)) return name;
  if (name.includes('/')) return path.resolve(name);
  for (const dir of (env.PATH || '').split(':')) {
    if (dir && exists(path.join(dir, name))) return path.resolve(dir, name);
  }
  return name;
}

/**
 * Whether the launcher knows `--headless` and `--check`. One from before
 * them passes either flag on to pi, which would start an interactive pi that
 * loads the status extension; a box whose termag-reconcile has not run since
 * is refused instead.
 */
function piLauncherReady(bin, { readFile = fs.readFileSync } = {}) {
  let text;
  try { text = readFile(bin, 'utf8'); } catch { return false; }
  return text.includes('--headless') && text.includes('--check');
}

const PI_CHECK_MS = 10_000;
CAPABILITIES.push('chat-pi-headless-gateway-v2');

function selfhostBaseUrl(endpoint) {
  try {
    const url = new URL(endpoint);
    if ((url.protocol !== 'wss:' && url.protocol !== 'ws:') || url.username || url.password || !url.pathname.endsWith('/ws/agent')) return null;
    // The box's own agent URL: wss on a public host, ws to an internal one (AGENT_WS_URL may be either).
    url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
    url.pathname = url.pathname.replace(/\/ws\/agent$/, '/api/cli/v1/inference/selfhost/v1');
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

/**
 * A `--model` value for cursor-agent: one of its model names (`gpt-5`,
 * `sonnet-4-thinking`, `composer-1`). Anything else, a bracketed override
 * included, is dropped, so cursor-agent runs its own default (Auto).
 */
const CURSOR_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

function cursorModelArg(model) {
  return typeof model === 'string' && CURSOR_MODEL.test(model) ? model : null;
}

/** What a read-only Cursor turn can do, for the read-only notice: plan mode's reads (no edits, no shell). */
const CURSOR_READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob'];

/**
 * The argv for one cursor-agent turn. The message goes on stdin (prompt.txt),
 * never in argv. Cursor runs a trusted workspace's `.cursor/hooks.json`
 * (`sessionStart` before any tool, even in plan mode), and print mode refuses
 * a workspace it hasn't been told to trust. So the workspace is never the
 * checkout: it is `workspace`, an empty folder the runner keeps for the chat
 * (the same on every turn, since Cursor files a session by its workspace and
 * resumes it only there), which `--trust` trusts, and the checkout goes in
 * with `--add-dir`, readable without its hooks (checked on 2026.10.22: no
 * checkout hook ran, sessionStart and beforeShellExecution included; a shell
 * command runs in the workspace, so the message says where the checkout is,
 * cursorNotice). What a turn may do is then the mode's:
 * - dontAsk (anything not an owner-trusted own tree): `--mode plan`, which
 *   refuses every edit and every shell command, whatever the checkout's
 *   `.cursor/cli.json` allows (checked with an allow-all one);
 * - auto (an automation's full tier): `--auto-review`, Cursor's classifier,
 *   which runs safe calls and refuses the rest in print mode;
 * - bypassPermissions (an owner-trusted own tree): `--force`, everything.
 * MCP servers are never approved here (no `--approve-mcps`). `--resume`
 * goes on with the session Cursor named on the chat's first turn.
 */
function cursorTurnArgs(sessionId, permissionMode, { model = null, workspace = null, checkout = null } = {}) {
  const mode = turnPermissionMode(permissionMode);
  if (!workspace || !path.isAbsolute(workspace) || !checkout || !path.isAbsolute(checkout)) throw new Error('a Cursor turn needs its own workspace and the checkout');
  const args = ['-p', '--output-format', 'stream-json', '--trust', '--workspace', workspace, '--add-dir', checkout];
  if (mode === TRUSTED_MODE) args.push('--force');
  else if (mode === AUTO_MODE) args.push('--auto-review');
  // No prompts on a review chat: everything runs, in its own workspace under a confined HOME (headless env).
  else if (mode === REVIEW_BYPASS_MODE) args.push('--force');
  // The review tier, as the lab's review pane runs cursor-agent: plan mode (no edits) with auto-review, whose
  // classifier runs safe commands. cursor-agent -p has no way to ask anyone, so what it would ask about is refused.
  else if (mode === ASKING_MODE) args.push('--mode', 'plan', '--auto-review');
  else args.push('--mode', 'plan');
  if (sessionId != null) {
    if (!isSessionId(sessionId)) throw new Error('a Cursor turn resumes only a session id');
    args.push('--resume', sessionId);
  }
  const chosen = cursorModelArg(model);
  if (chosen) args.push('--model', chosen);
  return args;
}

/**
 * cursor-agent: the override (TERMAG_CHAT_CURSOR), then where its installer
 * puts it (~/.local/bin), then PATH. A bare name means none was found.
 */
function resolveCursor({ home, env = process.env, exists = fs.existsSync }) {
  if (env.TERMAG_CHAT_CURSOR) {
    const o = env.TERMAG_CHAT_CURSOR;
    return path.isAbsolute(o) ? o : o.includes('/') ? path.resolve(o) : o;
  }
  const installed = path.join(home, '.local/bin/cursor-agent');
  if (exists(installed)) return installed;
  for (const dir of (env.PATH || '').split(':')) {
    if (dir && exists(path.join(dir, 'cursor-agent'))) return path.resolve(dir, 'cursor-agent');
  }
  return 'cursor-agent';
}

const CURSOR_MISSING = 'cursor-agent is not installed on this box (its installer puts it in ~/.local/bin)';

/** What a Cursor turn's message tells it of its workspace (cursorTurnArgs): where the checkout is, for its shell. */
function cursorNotice(checkout) {
  return `Your workspace folder is an empty one termag keeps for this chat. The repository is checked out at ${checkout}, added as a workspace root: read its files there, and cd there before a shell command.`;
}
/** A folder made afresh: a link put in its place goes as a link (never what it points at), and so does anything in it. */
function freshDir(dir, fsImpl = fs) {
  try {
    fsImpl.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    // A folder in it its owner can't write (a Devin review turn's read-only .devin, devinChatDirs): opened up, then gone.
    if (!e || !['EACCES', 'EPERM', 'ENOTEMPTY'].includes(e.code)) throw e;
    openUp(dir, fsImpl);
    fsImpl.rmSync(dir, { recursive: true, force: true });
  }
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
/** Make a folder, and every folder in it, its owner's to empty again (0700); links are left as they are, never followed. */
function openUp(dir, fsImpl = fs) {
  let st;
  try { st = fsImpl.lstatSync(dir); } catch { return; }
  if (!st.isDirectory()) return;
  try { fsImpl.chmodSync(dir, 0o700); } catch { /* not ours: the rm says so */ }
  let names = [];
  try { names = fsImpl.readdirSync(dir); } catch { return; }
  for (const name of names) openUp(path.join(dir, name), fsImpl);
}

/**
 * A Cursor chat's own config folder (CURSOR_CONFIG_DIR), the same on every turn: cursor-agent keeps its sessions
 * there (`chats/`), so a full-access turn and a confined one go on with the same session. Everything else in it
 * goes before each turn, so no turn leaves the next a `cli-config.json` (its permissions, approval mode, sandbox).
 */
function cursorConfigDir(root, chatKey, fsImpl = fs) {
  const dir = path.join(root, 'cursor-config', chatKey);
  try {
    if (fsImpl.lstatSync(dir).isSymbolicLink()) fsImpl.unlinkSync(dir);
  } catch { /* not there yet */ }
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of fsImpl.readdirSync(dir)) if (name !== 'chats') fsImpl.rmSync(path.join(dir, name), { recursive: true, force: true });
  return dir;
}

/**
 * A confined Cursor turn's HOME (plan mode, auto-review), made again before each turn: empty but for a link to the
 * box user's Cursor login. cursor-agent reads the user's hooks from `~/.cursor/hooks.json` and Claude's from
 * `~/.claude/settings.json`, and runs `sessionStart` before plan mode refuses anything; no switch turns them off.
 * So a confined turn has none of the box user's, as a confined Claude turn has none (its scratch CLAUDE_CONFIG_DIR and
 * disableAllHooks), its MCP servers and skills included. The login: macOS keeps it in the keychain, Linux in
 * `$XDG_CONFIG_HOME/cursor/auth.json` (else `~/.config/cursor/auth.json`); cursor-agent writes that file in place,
 * so a token it refreshes reaches the real one.
 */
function cursorConfinedHome({ root, chatKey, home, env = {}, platform = process.platform, fsImpl = fs }) {
  const dir = freshDir(path.join(root, 'cursor-homes', chatKey), fsImpl);
  const link = (target, at) => {
    if (!fsImpl.existsSync(target)) return;
    fsImpl.mkdirSync(path.dirname(at), { recursive: true, mode: 0o700 });
    fsImpl.symlinkSync(target, at);
  };
  if (platform === 'darwin') {
    link(path.join(home, 'Library', 'Keychains'), path.join(dir, 'Library', 'Keychains'));
    link(path.join(home, '.cursor', 'auth.json'), path.join(dir, '.cursor', 'auth.json'));
  } else if (!(typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim())) {
    link(path.join(home, '.config', 'cursor', 'auth.json'), path.join(dir, '.config', 'cursor', 'auth.json'));
  }
  return dir;
}

/**
 * The Devin CLI: the override (TERMAG_CHAT_DEVIN), then where its installer links it (~/.local/bin/devin), then
 * PATH. A bare name means none was found.
 */
function resolveDevin({ home, env = process.env, exists = fs.existsSync }) {
  if (env.TERMAG_CHAT_DEVIN) {
    const o = env.TERMAG_CHAT_DEVIN;
    return path.isAbsolute(o) ? o : o.includes('/') ? path.resolve(o) : o;
  }
  const installed = path.join(home, '.local/bin/devin');
  if (exists(installed)) return installed;
  for (const dir of (env.PATH || '').split(':')) {
    if (dir && exists(path.join(dir, 'devin'))) return path.resolve(dir, 'devin');
  }
  return 'devin';
}

const DEVIN_MISSING = 'the Devin CLI is not installed on this box (its installer links it at ~/.local/bin/devin)';
/**
 * Why a read-only Devin turn doesn't start on a box Devin isn't signed in on (devin notReady), and chat-engine-check's
 * remedy. Box images bake Devin signed out (packer/scripts/setup.sh), so a person's first Devin review chat lands here.
 */
const DEVIN_SIGNED_OUT = "Devin isn't signed in on this box. Run `devin auth login` in a terminal there, then Retry.";

/** The box user's Devin login: $XDG_DATA_HOME/devin/credentials.toml, else ~/.local/share/devin/credentials.toml. */
function devinLogin({ home, env = {} }) {
  const data = typeof env.XDG_DATA_HOME === 'string' && path.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.join(home, '.local', 'share');
  return path.join(data, 'devin', 'credentials.toml');
}

/** The turn's process for a Devin turn: devin-acp.js, Devin's ACP client, run by this agent's node. */
const DEVIN_DRIVER = path.join(__dirname, 'devin-acp.js');

/** What a read-only Devin turn can do, for the read-only notice: Devin's ask mode reads and searches; no edits, no commands. */
const DEVIN_READ_ONLY_TOOLS = ['Read', 'Grep'];

/**
 * A Devin chat's folders under the runner's root, `devin/<chat>/`: `sessions`, Devin's session store
 * (DEVIN_SESSIONS_DIR) for every turn of the chat, kept; `workspace`, every turn's cwd, made again before each one,
 * empty but for an empty `.git` (so no git repository above it is Devin's workspace root, whose hooks Devin would
 * load), so nothing a turn left there (a planted `.claude/settings.json`) runs at the next one's start; and for a
 * read-only turn, `home`, its HOME, made again too, empty but for a link to the box user's Devin login
 * (`credentials.toml`, read in place). Devin reads hooks from its cwd's root, from every added directory and from
 * HOME (`~/.claude/settings.json`, `~/.config/devin/config.json`), and a project's SessionStart and UserPromptSubmit
 * hooks run before any model call (devin-acp.js): so no turn has the checkout there, and a read-only one doesn't
 * have the box user's HOME. A link put in place of a folder goes as a link, never what it points at.
 */
function devinChatDirs({ root, chatKey, home, env = {}, readOnly, rules = null, fsImpl = fs }) {
  const dir = path.join(root, 'devin', chatKey);
  const keep = (d) => {
    try {
      if (fsImpl.lstatSync(d).isSymbolicLink()) fsImpl.unlinkSync(d);
    } catch { /* not there yet */ }
    fsImpl.mkdirSync(d, { recursive: true, mode: 0o700 });
    return d;
  };
  keep(dir);
  const sessions = keep(path.join(dir, 'sessions'));
  const workspace = freshDir(path.join(dir, 'workspace'), fsImpl);
  fsImpl.mkdirSync(path.join(workspace, '.git'), { mode: 0o700 });
  // The review tier and No prompts (devinRulesFor): the folder's own project config, which outranks the box user's,
  // makes Devin ask before what its rules name whatever smart judges; made again with the folder, every turn.
  // Read-only, file and folder: smart lets Devin edit its workspace unasked, so content from the PR could otherwise
  // have it rewrite these rules, or add a .devin/config.local.json, which outranks them, mid-turn (review, #1923).
  if (rules) {
    const devinDir = path.join(workspace, '.devin');
    fsImpl.mkdirSync(devinDir, { mode: 0o700 });
    fsImpl.writeFileSync(path.join(devinDir, 'config.json'), `${JSON.stringify({ permissions: rules }, null, 2)}\n`, { mode: 0o400 });
    fsImpl.chmodSync(devinDir, 0o500);
  }
  if (!readOnly) return { sessions, workspace };
  const confined = freshDir(path.join(dir, 'home'), fsImpl);
  const login = devinLogin({ home, env });
  if (fsImpl.existsSync(login)) {
    const at = path.join(confined, '.local', 'share', 'devin');
    fsImpl.mkdirSync(at, { recursive: true, mode: 0o700 });
    fsImpl.symlinkSync(login, path.join(at, 'credentials.toml'));
  }
  return { sessions, workspace, home: confined };
}

/**
 * The argv (after node) for one Devin turn: devin-acp.js and what it needs. The message goes on stdin
 * (prompt.txt). Every turn runs in the chat's own workspace, never the checkout, which it works on by its path
 * (devinNotice): Devin loads its cwd's hooks, rules and MCP servers, its own and seven other tools', and the
 * own-tree check vouches only for Claude's and pi's (STARTUP_CONFIG_PATHS). bypassPermissions (an owner-trusted own
 * tree) is the full tier: Devin's bypass mode, as the box user. Anything else is the read tier: Devin's ask mode
 * under its own HOME, permission requests answered only for a look, and no command run (devin-acp.js). The review
 * tier (ASKING_MODE) is the approve tier: smart mode as the box user, each permission request put to the person
 * through the turn's folder (`--approvals`). auto has no Devin tier of its own here, so it runs read-only.
 * `--session` goes on with the session of an earlier turn.
 */
function devinTurnArgs(sessionId, permissionMode, { devin, dirs, checkout, turnDir = null } = {}) {
  const tier = devinTier(permissionMode);
  if (!devin || !path.isAbsolute(devin) || !checkout || !path.isAbsolute(checkout) || !dirs || !dirs.sessions || !dirs.workspace) throw new Error('a Devin turn needs the Devin CLI, its folders and the checkout');
  if (tier === 'read' && !dirs.home) throw new Error('a read-only Devin turn needs its own HOME');
  if (tier === 'approve' && !(turnDir && path.isAbsolute(turnDir))) throw new Error('a Devin review turn needs its turn folder, where its approvals go');
  const args = [DEVIN_DRIVER, '--devin', devin, '--tier', tier, '--cwd', dirs.workspace, '--sessions', dirs.sessions];
  if (tier === 'read') args.push('--home', dirs.home);
  if (tier === 'approve') args.push('--approvals', turnDir);
  if (sessionId != null) {
    if (!isSessionId(sessionId) || !sessionId.startsWith('devin-')) throw new Error('a Devin turn resumes only a Devin session id');
    args.push('--session', sessionId);
  }
  return args;
}

/**
 * A Devin turn's tier (devin-acp.js): full for bypassPermissions (an owner-trusted own tree), approve for the review
 * tier (smart, as the lab runs it, and the person answers what it asks), read for anything else.
 */
function devinTier(permissionMode) {
  const mode = turnPermissionMode(permissionMode);
  // No prompts runs the full tier (Devin's bypass mode, in its own folder): nothing asks, as the Lab's bypass.
  return mode === TRUSTED_MODE || mode === REVIEW_BYPASS_MODE ? 'full' : mode === ASKING_MODE ? 'approve' : 'read';
}

/** What a Devin turn's message tells it of its workspace (devinTurnArgs): where the checkout is. */
function devinNotice(checkout, permissionMode) {
  const at = `Your working folder is an empty one termag keeps for this chat. The repository is checked out at ${checkout}`;
  // The approve tier asks before any gh command, a rule that sees the start of a command: so gh never after a cd.
  if (devinTier(permissionMode) === 'approve') return `${at}: work on its files there, by that path. Run git there with \`git -C ${checkout}\`, and gh on its own, never after a cd, naming the repository with \`-R owner/repo\`. cd there before any other shell command.`;
  if (devinTier(permissionMode) !== 'read') return `${at}: work on its files there, by that path, and cd there before a shell command.`;
  return `${at}: read its files there, by that path.`;
}

/**
 * Codex: the override (TERMAG_CHAT_CODEX), then PATH (npm's global bin, where the box image installs it). A bare name
 * means none was found.
 */
function resolveCodex({ env = process.env, exists = fs.existsSync } = {}) {
  if (env.TERMAG_CHAT_CODEX) {
    const o = env.TERMAG_CHAT_CODEX;
    return path.isAbsolute(o) ? o : o.includes('/') ? path.resolve(o) : o;
  }
  for (const dir of (env.PATH || '').split(':')) {
    if (dir && exists(path.join(dir, 'codex'))) return path.resolve(dir, 'codex');
  }
  return 'codex';
}

const CODEX_MISSING = 'Codex is not installed on this box (npm install -g @openai/codex)';

/** termag's OpenTelemetry wrapper (deploy/termag-agent-otel): it execs the agent unchanged when the box has no delivery. */
const AGENT_OTEL = path.join(__dirname, '..', 'deploy', 'termag-agent-otel');

/**
 * The Codex a chat's GPT models need: 0.170.0 is the first whose built-in Bedrock catalog has GPT-6.2 Sol and Astra
 * (0.169 runs them on fallback metadata: a generic prompt, no apply_patch). Read from the installed package
 * (codexVersionOf), else `codex --version`.
 */
const CODEX_MIN_VERSION = '0.170.0';
function codexTooOld(version) {
  return `Codex on this box is ${version}, and a chat's GPT models need Codex ${CODEX_MIN_VERSION} or later. Update Codex on this box (an admin's Update on the Software tab, or \`npm install -g @openai/codex@latest\` in a terminal there), then Retry.`;
}
/** Whether `version` (x.y.z, any suffix) is at least `min`. */
function versionAtLeast(version, min) {
  const a = String(version).match(/^(\d+)\.(\d+)\.(\d+)/);
  const b = String(min).match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i]);
  return true;
}

/**
 * The installed Codex's version from its npm package, or null: `codex` on PATH is npm's link to
 * `@openai/codex/bin/codex.js`, and an override may name the platform package's native binary
 * (`@openai/codex-linux-<arch>/vendor/<triple>/bin/codex`, whose package.json is also named @openai/codex). No
 * process is run, so the agent's loop never waits on it.
 */
function codexVersionOf(codex, { fsImpl = fs } = {}) {
  let dir;
  try { dir = path.dirname(fsImpl.realpathSync(codex)); } catch { return null; }
  for (let i = 0; i < 6; i++) {
    try {
      const pkg = JSON.parse(fsImpl.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (pkg && pkg.name === '@openai/codex' && typeof pkg.version === 'string') {
        const m = /^\d+\.\d+\.\d+/.exec(pkg.version);
        return m ? m[0] : null;
      }
    } catch { /* no package here */ }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/** The Codex's version: its package's (codexVersionOf), else what `codex --version` prints; null when neither says. */
async function codexVersion(codex, { execFile = execFileAsync, fsImpl = fs, timeoutMs = 10000 } = {}) {
  const pkg = codexVersionOf(codex, { fsImpl });
  if (pkg) return pkg;
  try {
    const { stdout } = await execFile(codex, ['--version'], { timeout: timeoutMs, env: { PATH: process.env.PATH || '/usr/bin:/bin' } });
    const m = /(\d+\.\d+\.\d+)/.exec(String(stdout));
    return m ? m[1] : null;
  } catch { return null; }
}

/**
 * How a Codex turn reaches its model: Codex's built-in `amazon-bedrock-runtime` provider pointed at the termag
 * gateway's `/openai/v1` (the send's `codexGateway`, from the orchestrator's CODEX_GATEWAY_URL), its bearer the
 * box's agent token, printed by termag-claude-token (Claude Code's apiKeyHelper, deploy/) from the agent's config
 * on every call. The token is in no file of the chat's, no argv, environment or log: Codex runs the helper itself
 * (`auth = { command, args }`), and the gateway checks it with the orchestrator and drops it before Bedrock.
 */
const DEFAULT_CLAUDE_TOKEN_HELPER = path.join(__dirname, '..', 'deploy', 'termag-claude-token');
const CODEX_NO_TOKEN = "This box's agent has no token helper for Codex (deploy/termag-claude-token or the agent's config is missing). Update the box, then Retry.";
const CODEX_NO_GATEWAY = "termag sent this Codex turn no gateway to call (the orchestrator has no CODEX_GATEWAY_URL), so it doesn't run; pick a Claude model";
/** The gateway's base URL: https, or plain http on this box only (the tests' and the envoy harness's). */
const CODEX_GATEWAY = /^(https:\/\/[A-Za-z0-9.-]+(:\d+)?|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?)(\/[A-Za-z0-9._-]+)*\/?$/;
function codexGatewayArg(url) {
  return typeof url === 'string' && CODEX_GATEWAY.test(url) ? url.replace(/\/+$/, '') : null;
}

/** The turn's process for a Codex turn: codex-app.js, the app server's client, run by this agent's node. */
const CODEX_DRIVER = path.join(__dirname, 'codex-app.js');

/** What a read-only Codex turn can do, for the runner's log: none, as Codex never runs read-only (codexReadRefusal). */
const CODEX_READ_ONLY_TOOLS = ['none: Codex is refused'];

/** How much of the earlier engine's conversation a switching turn is told (engineSwitchNotice). */
const SWITCH_DIGEST_MESSAGES = 12;
const SWITCH_DIGEST_MESSAGE_CHARS = 600;
const SWITCH_DIGEST_CHARS = 3000;
/** How much of the earlier session's transcript is read for it: its tail, not a long chat's whole file. */
const SWITCH_TAIL_BYTES = 512 * 1024;

/** The words of a transcript entry's message: its text blocks, no tool call, result or thinking. */
function entryText(entry) {
  const c = entry && entry.message && entry.message.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n');
}

/** Bounded recent user and assistant text, with tool calls, results, thinking and metadata excluded. */
function transcriptDigest(entries, from) {
  const lines = [];
  for (const e of entries) {
    if (!e || (e.type !== 'user' && e.type !== 'assistant') || e.isMeta || e.origin) continue;
    let text = entryText(e).replace(/<\/?termag-box-notice>/g, '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (text.length > SWITCH_DIGEST_MESSAGE_CHARS) text = `${text.slice(0, SWITCH_DIGEST_MESSAGE_CHARS - 1)}…`;
    lines.push(`[${e.type === 'user' ? 'person' : from}] ${text}`);
  }
  let kept = lines.slice(-SWITCH_DIGEST_MESSAGES);
  while (kept.length > 1 && kept.join('\n').length > SWITCH_DIGEST_CHARS) kept = kept.slice(1);
  if (kept.length === 1 && kept[0].length > SWITCH_DIGEST_CHARS) kept = [`${kept[0].slice(0, SWITCH_DIGEST_CHARS - 1)}…`];
  return { lines: kept, omitted: kept.length < lines.length };
}

/**
 * What a turn on another engine than the chat's last one (a Claude chat that picked a GPT model, or back) is told:
 * that it starts without the conversation the person sees above, and a digest of that conversation's last messages
 * (`entries`, historyEntries' shape, oldest first), the words only, clipped, newest kept. Never the notice's closing
 * tag (box-notice.js), so the digest stays inside the notice and out of the person's bubble.
 */
function engineSwitchNotice({ from, to, entries = [] }) {
  const { lines: kept, omitted } = transcriptDigest(entries, from);
  const head = `This chat ran on ${from} until now, and this turn runs on ${to} in a new context: the conversation the person sees above is not in yours, and they may refer to it.`;
  if (!kept.length) return { text: `${head} If they refer to something you weren't told, say so and ask.`, carriedText: false };
  const text = [
    `${head} Its last messages, oldest first (tool calls and their output left out${omitted ? ', and earlier messages' : ''}):`,
    ...kept,
    'If they refer to something not here, say you don\'t have it and ask.',
  ].join('\n');
  return { text, carriedText: true };
}

/** A transcript file's last whole lines, at most `bytes` of it: what engineSwitchNotice digests. */
function transcriptTail(file, bytes = SWITCH_TAIL_BYTES) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } finally { fs.closeSync(fd); }
}

/**
 * Why a Codex turn without Full access doesn't run, or null for one with it: Codex has no tier that reads only the
 * checkout. Its read-only sandbox lets a command read the whole box where bubblewrap runs, and whatever the sandbox
 * (bubblewrap broken or not, every shell, exec and image tool turned off), its patch tool reads any path to check a
 * patch before the sandbox refuses the write: "Failed to read <path>" for a file that isn't there, "Failed to find
 * expected lines in <path>" for one whose lines don't match, a sandbox refusal for one whose do. So a model steered by
 * the checkout, a sharee or an untrusted chat could learn what is in `~/.codex/auth.json`, `~/.ssh` or another chat's
 * home, a line at a time (recorded against Codex 0.170.0: fixtures/codex/0.170.0/read-tier.json, record-read-tier.js).
 * Claude's confined tier reads only the checkout; Codex's can't be held to that, so termag runs Codex only at the
 * interactive Full tier or a Full automation with native tool review.
 */
function codexReadRefusal(mode, facts, automation = false) {
  if (mode === AUTO_MODE && automation) return null;
  if (permissionModeFor(mode) === TRUSTED_MODE) return null;
  const fix = facts && facts.unattended ? 'pick a Claude model for this chat' : 'pick a Claude model, or give this chat Full access';
  if (mode === AUTO_MODE) return `Termag does not run interactive Codex in Auto mode. Codex automatic review is available for Full automation runs. To go on, ${fix}`;
  return `This turn has no Full access, and termag runs Codex only with Full access: its read-only sandbox can still read files outside the checkout, so it isn't run read-only. To go on, ${fix}`;
}

/**
 * The refusal a pre-send compact's failed turn answers when it is permanent: a checkout Codex refuses to run on. Its
 * send is thrown with the `not-started:` prefix (backend chatRpcFailure answers 409, so an ask notice settles it rather
 * than retrying a gate that will not change). Every other never-started reason is thrown bare (a 502 that retries).
 */
const NO_START_PERMANENT_PREFIX = "could not start the turn: Codex runs only on the project's own tree";

/**
 * Why a Codex turn doesn't run on this checkout, or null: Codex runs only on the project's own tree (ownTreeRefusal),
 * and, for a branch with no upstream, only while what Codex loads from it (CODEX_STARTUP_PATHS: AGENTS.md, the
 * checkout's skills) is origin's too (`codexConfigChanged`). A Codex turn runs only with Full access
 * (codexReadRefusal), as the box user, and takes that tree's AGENTS.md and skills as instructions, so someone else's
 * tree (a pull request, a fork, a branch whose skills nobody vouched for) could steer it to anything the box user can
 * do; it is refused there instead. `facts` null (not read) refuses too.
 */
function codexTreeRefusal(facts) {
  // A branch with no upstream is the project's own only while what loads at start is origin's; Codex loads more.
  const codexStart = facts && facts.codexConfigChanged && !(facts.upstreamRef || facts.upstreamMerge)
    ? `branch ${facts.branch} tracks none of origin's branches, and what Codex loads from it differs from ${facts.codexConfigChanged.ref} (${facts.codexConfigChanged.files.slice(0, 5).join(', ')}${facts.codexConfigChanged.files.length > 5 ? ', …' : ''})`
    : null;
  const why = facts ? ownTreeRefusal(facts) || codexStart : 'the checkout was not checked';
  return why ? `Codex runs only on the project's own tree, and here ${why}. It runs with Full access and takes the tree's AGENTS.md and skills as instructions, so termag doesn't run it on code that isn't the project's; pick a Claude model for this chat` : null;
}

/** Whether a migrated Fireworks compact has this resource's live Codex thread, not a cleared or another model's session. */
function codexCompactReady(state, model) {
  return !!state && !!state.sessionId && state.engine === 'codex'
    && (state.codexFireworks ?? null) === codexFireworksModel(model);
}

/**
 * Why a Self-hosted turn doesn't run on this checkout, or null: it runs on pi, whose read tools (read, grep, find,
 * ls) take any absolute path as the box user and whose transcript tee keeps what they read, so a model steered by a
 * checkout that isn't the project's own, or by the default branch of an unattended one, could read
 * `~/.termag/agent.config.json` and other home credentials into the transcript and the next upstream completion.
 * Self-hosted therefore runs only on the project's own attended tree (Agentic Security Review, #2271, option 1);
 * `facts` null (not read) refuses too, as `codexTreeRefusal` does.
 */
function selfhostRefusal(job, facts) {
  if (!job || job.selfhostGateway !== true) return null;
  const why = facts
    ? ownTreeRefusal(facts) || (facts.unattended ? 'the tree is unattended, so nobody watches its default branch' : null)
    : 'the checkout was not checked';
  return why ? `Self-hosted runs only on the project's own attended tree, and here ${why}: its read-only tools read any path as the box user, so termag doesn't run it on code it can't vouch for. Pick a Claude model for this chat` : null;
}

/**
 * What a chat's CODEX_HOME keeps from turn to turn: the threads (rollouts a thread/resume reads) and Codex's own
 * state. Everything else goes before each turn, so nothing a turn left there (a hooks.json, an AGENTS.md, rules,
 * skills, a looser config.toml) loads at the next one's start.
 */
const CODEX_HOME_KEEP = /^(sessions|archived_sessions|thread-writer-locks|installation_id|[a-z_]+_\d+\.sqlite(-wal|-shm)?)$/;

/**
 * The config.toml every turn's Codex reads, the chat's own (CODEX_HOME holds nothing of the box user's): the model on
 * Bedrock through the gateway (codexGatewayArg), only the broker MCP servers granted to this turn, no hook, plugin, app or memory, no project trusted (so
 * a checkout's own `.codex/config.toml` never loads), no update check, no web search (a server-side tool Bedrock
 * doesn't have), and none of the Codex features termag doesn't drive: the
 * browser and computer use, image generation, remote plugins, tool suggestions, skill search, installing a skill's
 * MCP dependencies, and Codex's bundled skills (one of which installs skills).
 *
 * The provider is Codex's built-in `amazon-bedrock-runtime`, whose catalog knows the `us.openai.*` profiles (a
 * custom provider runs them on fallback metadata, with web_search). `model` is always the send's profile: the
 * catalog's first entry is a `global.` one, which the gateway refuses. `incremental_tools_legacy = false` keeps
 * Codex 0.170's tools in the request's `tools` array; on, they go in an `additional_tools` input item, which
 * Bedrock's Responses API doesn't document; recorded in agent/fixtures/codex/0.170.0/config.json.
 *
 * It is the full tier's only: Codex runs at no other (codexReadRefusal), and only on the project's own tree
 * (codexTreeRefusal), so a checkout's skills (`.agents/skills`, `.codex/skills`, which load whatever the trust) are
 * the project's own. What Codex 0.170 makes of this config is recorded in fixtures/codex/0.170.0/config.json
 * (record-config.js), which chat-runner-codex.test.js checks against the feature and key lists below.
 */
const CODEX_FEATURES_OFF = Object.freeze([
  'hooks', 'plugins', 'apps', 'memories', 'skill_mcp_dependency_install', 'browser_use', 'computer_use', 'image_generation',
  'remote_plugin', 'skill_search', 'tool_suggest', 'incremental_tools_legacy',
  // Off by default (Codex 0.170/0.171 enable it when the key is absent), so an ordinary turn cannot arm a goal the
  // model was told to pursue: only a goal turn's `--enable goals` turns it on (codex-app.js main; Security Agent, #2205).
  'goals',
]);
// Codex caps an unknown model's window at 272k, even with model_context_window configured.
// Give its app server and Lab the same text-only metadata and AWS's documented window and efforts.
const CODEX_ERGO_CONTEXT_WINDOW = 1_048_568;
const CODEX_ERGO_CATALOG = { models: [{
  slug: CODEX_ERGO_PROFILE,
  display_name: 'Amazon Ergo-1.0',
  base_instructions: 'You are a coding assistant running in Codex. Use the available tools to inspect the workspace, make requested changes, and verify your work.',
  default_reasoning_level: 'medium',
  supported_reasoning_levels: CODEX_ERGO_EFFORTS.map(effort => ({ effort, description: '' })),
  shell_type: 'unified_exec',
  visibility: 'list',
  supported_in_api: true,
  priority: 0,
  include_apps_usage_instructions: false,
  default_reasoning_summary: 'auto',
  support_verbosity: false,
  truncation_policy: { mode: 'bytes', limit: 10_000 },
  context_window: CODEX_ERGO_CONTEXT_WINDOW,
  max_context_window: CODEX_ERGO_CONTEXT_WINDOW,
  experimental_supported_tools: [],
  input_modalities: ['text'],
  // Connectors stay behind tool_search; codex-ergo.js gives Ergo the search and the tools it loads as functions.
  supports_search_tool: true,
}] };

/** A TOML basic string (JSON's escapes are TOML's for these). */
const tomlString = v => JSON.stringify(String(v));
function codexProviderAuth(tokenHelper, agentConfig) {
  return `auth = { command = ${tomlString(tokenHelper)}, args = [${tomlString(agentConfig)}] }`;
}
function codexVercelProvider(base, auth, model) {
  return [
    'name = "Vercel AI Gateway"', 'wire_api = "responses"', 'supports_websockets = false',
    `base_url = ${tomlString(base)}`, `model_catalog_url = ${tomlString(`${base}/models?model=${model}`)}`, auth,
  ];
}
function codexConfig({ gateway, model, context, tokenHelper, agentConfig, mcpServers = {}, subagents = true, questions = true, compactLimit = null }) {
  const base = codexGatewayArg(gateway);
  const vercel = Boolean(codexVercelModel(model));
  const ergo = model === CODEX_ERGO_PROFILE;
  const claude = isClaudeCodexProfile(model);
  const fireworks = Boolean(codexFireworksModel(model));
  const nativeAgents = subagents && !ergo;
  // The built-in Bedrock provider is fixed to Bedrock's remote compaction protocol.
  // Ergo's box-local Responses adapter uses the same gateway and keeps compaction local.
  const provider = vercel ? 'vercel' : ergo ? CODEX_ERGO_PROVIDER : fireworks ? 'fireworks' : 'amazon-bedrock-runtime';
  if (!base) throw new Error('a Codex turn needs a gateway');
  if (!codexModelArg(model) || vercel !== base.endsWith(CODEX_VERCEL_PATH) ||
      (claude && !claudeProxyOrigin(base)) ||
      fireworks !== base.endsWith(FIREWORKS_PATH) || (fireworks && !fireworksGateway(base))) {
    throw new Error('a Codex turn needs a matching gateway and model (a Bedrock profile, Vercel model id or Fireworks resource)');
  }
  if (!path.isAbsolute(String(tokenHelper || '')) || !path.isAbsolute(String(agentConfig || ''))) throw new Error('a Codex turn needs the token helper and the agent config');
  const auth = codexProviderAuth(tokenHelper, agentConfig);
  const connectors = brokerMcp.codexMcpConfig(mcpServers);
  return [
    '# Written by termag before every chat turn (agent/chat-runner.js codexChatHome); edits here are replaced.',
    'check_for_update_on_startup = false',
    `model_provider = ${tomlString(provider)}`,
    `model = ${tomlString(model)}`,
    // AWS documents this usable window and medium as the Codex setup for Ergo.
    ...(ergo ? [`model_context_window = ${CODEX_ERGO_CONTEXT_WINDOW}`, 'model_reasoning_effort = "medium"'] : []),
    ...(fireworks && validFireworksContext(context) ? [`model_context_window = ${context}`] : []),
    // Where the thread compacts (codexCompactLimitFor: always on Bedrock); without it, Codex's own 90% of the window.
    ...(Number.isSafeInteger(compactLimit) && compactLimit > 0 ? [`model_auto_compact_token_limit = ${compactLimit}`] : []),
    'web_search = "disabled"',
    '',
    `[model_providers.${provider}]`,
    ...(vercel ? codexVercelProvider(base, auth, model) : [
      ...(claude || ergo ? ['base_url = "http://127.0.0.1:0"'] : fireworks ? ['name = "Fireworks"', 'wire_api = "responses"', 'supports_websockets = false', `env_key = ${tomlString(FIREWORKS_LOOPBACK_KEY)}`] : [`base_url = ${tomlString(base)}`, auth]),
      ...(ergo ? [
        'name = "Amazon Ergo via Termag"', 'wire_api = "responses"', 'supports_websockets = false',
        'capabilities = { remote_compaction = "unsupported" }',
      ] : []),
    ]),
    '',
    '[features]',
    ...CODEX_FEATURES_OFF.map(f => `${f} = false`),
    ...(ergo ? ['apply_patch_freeform = false', 'view_image = false'] : []),
    // request_user_input outside Plan mode (termag never starts one): off, Codex tells the model the tool is
    // "unavailable in Default mode". On, the question comes to codex-app.js, which puts it to the person in the chat
    // (chat-questions.js). Only the owner's turn with a person to answer: never a sharee's, an automation, an ask or
    // an unattended turn.
    ...(questions ? ['default_mode_request_user_input = true'] : []),
    '',
    '[agents]',
    `enabled = ${nativeAgents}`,
    ...(nativeAgents ? [`default_subagent_model = ${tomlString(model)}`, 'max_depth = 1'] : []),
    '',
    '[skills.bundled]',
    'enabled = false',
    '',
    '[analytics]',
    'enabled = false',
    '',
    ...(connectors ? [connectors] : []),
  ].join('\n');
}

/**
 * A Codex chat's CODEX_HOME under the runner's root, `codex/<chat>/home`, the same on every turn (Codex resumes a
 * thread from the rollouts there): its threads and state kept (CODEX_HOME_KEEP), anything else taken away (an
 * auth.json an earlier termag linked to the box user's OpenAI login included, as a link), and config.toml written
 * again (codexConfig). No credential is written there: Codex asks the token helper for the box token on each call.
 */
function codexChatHome({ root, chatKey, config, catalog, fsImpl = fs }) {
  const dir = path.join(root, 'codex', chatKey, 'home');
  try {
    if (fsImpl.lstatSync(dir).isSymbolicLink()) fsImpl.unlinkSync(dir);
  } catch { /* not there yet */ }
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of fsImpl.readdirSync(dir)) {
    const at = path.join(dir, name);
    let keep = CODEX_HOME_KEEP.test(name);
    if (keep) {
      try { keep = !fsImpl.lstatSync(at).isSymbolicLink(); } catch { keep = false; }
    }
    if (!keep) fsImpl.rmSync(at, { recursive: true, force: true });
  }
  if (catalog) {
    const file = path.join(dir, 'models.json');
    fsImpl.writeFileSync(file, JSON.stringify(catalog), { mode: 0o600 });
    config = `model_catalog_json = ${tomlString(file)}\n${config}`;
  }
  fsImpl.writeFileSync(path.join(dir, 'config.toml'), config, { mode: 0o600 });
  return { home: dir };
}

/**
 * A turn with MCP connectors gets their tools on demand, through Codex's own `tool_search`, not in every request.
 * Codex defers an MCP server's tools behind `tool_search` only for a model whose catalog entry says
 * `supports_search_tool`, and its Bedrock catalog says false for every `us.openai.*` profile, so every connector's
 * schemas went in each request: 557 tools, ~197k tokens on the first request of a chat whose window is 258k, which
 * Codex then compacted every few seconds without getting smaller (bug cmwpmvsnc2cc1l37yvkxfo126). Bedrock takes the
 * deferred request through the gateway (checked on Codex 0.170.0 with gpt-6.2-astra: a 200-tool server's first
 * request went from 68,780 input tokens to 10,972, and the model found and called a deferred tool).
 *
 * So the chat's CODEX_HOME gets Codex's own catalog for this config (`codex debug models`, the Bedrock one), every
 * entry as it is but for `supports_search_tool: true`, as `models.json`, and `model_catalog_json` names it. Nothing
 * else in an entry changes, so the context window the chat's meter reads (`modelContextWindow`) is Codex's own. The
 * connectors stay the same; only when their tools reach the model changes. A catalog Codex doesn't give, or one
 * without the turn's model, leaves the config as it was (the tools sent up front, as before), so the turn still runs.
 */
async function codexToolSearch({ codex, home, model, config, fsImpl = fs }) {
  let catalog;
  try {
    const { stdout } = await execFileAsync(codex, ['debug', 'models'], {
      cwd: home, env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home }, timeout: 10000, maxBuffer: 8 * 1024 * 1024,
    });
    catalog = JSON.parse(stdout);
  } catch {
    return false;
  }
  const models = Array.isArray(catalog?.models) ? catalog.models : [];
  if (!models.some(m => m && m.slug === model)) return false;
  const file = path.join(home, 'models.json');
  fsImpl.writeFileSync(file, JSON.stringify({ ...catalog, models: models.map(m => ({ ...m, supports_search_tool: true })) }), { mode: 0o600 });
  fsImpl.writeFileSync(path.join(home, 'config.toml'), `model_catalog_json = ${tomlString(file)}\n${config}`, { mode: 0o600 });
  return true;
}

/**
 * Whether a Codex turn may put a question to the person (request_user_input, chat-questions.js): the owner's own
 * turn, with somebody there to answer it. A sharee's turn (ownerTurn unset) has no one it may ask: its answer would
 * be the owner's words in the sharee's turn. An automation, an ask's turn (another agent asked it), an unattended one
 * and an automatic one (an ask's completion notice, the send's `noQuestions`) have nobody.
 */
function codexAsksPerson(job) {
  return !!job && job.compact !== true && job.ownerTurn === true && job.automationRun !== true && !job.ask && job.unattended !== true && job.noQuestions !== true;
}

function codexRetainsBackground(mode, job) {
  return mode === TRUSTED_MODE && codexAsksPerson(job)
    && !job.spaceTurn && !job.handoff && !job.orchestrator && !job.approvals && !job.reviewBypass;
}

/**
 * Before a Codex turn's argv (async, so a slow `codex --version` holds this turn only): the Codex is new enough
 * (CODEX_MIN_VERSION), the send named a gateway and a model, the token helper is there, and the chat's CODEX_HOME
 * is made with its config. Each refusal is the turn's error, with the way on.
 */
async function codexChatPrepare({ root, chatKey, automationCheckout = null, codex, gateway, model, context, tokenHelper, agentConfig, mcpServers = {}, deferMcp = false, subagents = true, questions = true, compactLimit = null, version = codexVersion, exists = fs.existsSync, fsImpl = fs }) {
  const vercel = codexVercelModel(model);
  const fireworks = codexFireworksModel(model);
  if (!codexGatewayArg(gateway)) throw new Error(CODEX_NO_GATEWAY);
  if (!codexModelArg(model)) throw new Error("termag sent this Codex turn no Bedrock model profile, Vercel model id or Fireworks resource; pick a model again");
  if (isClaudeCodexProfile(model) && !claudeResponsesReady()) throw new Error('This box needs the Claude transport dependencies before it can start this turn');
  if (fireworks && automationCheckout) throw new Error('Codex on Fireworks is available in regular chats');
  if (vercel && automationCheckout) throw new Error('Codex on Vercel AI Gateway is available in regular chats');
  if (isClaudeCodexProfile(model) && automationCheckout) throw new Error('Codex with Claude through Bedrock is available in regular chats');
  if (!tokenHelper || !agentConfig || !exists(tokenHelper) || !exists(agentConfig)) throw new Error(CODEX_NO_TOKEN);
  const v = await version(codex);
  if (!v) throw new Error(`termag could not tell which Codex this box has (${codex} --version said nothing it reads); a chat's GPT models need Codex ${CODEX_MIN_VERSION} or later`);
  if (!versionAtLeast(v, CODEX_MIN_VERSION)) throw new Error(codexTooOld(v));
  if (!automationCheckout) {
    const config = codexConfig({ gateway, model, context, tokenHelper, agentConfig, mcpServers, subagents, questions, compactLimit });
    const dirs = codexChatHome({ root, chatKey, config, catalog: model === CODEX_ERGO_PROFILE ? CODEX_ERGO_CATALOG : undefined, fsImpl });
    if (vercel) {
      // CLI overrides pin the managed base URL and auth helper above checkout config.
      const provider = codexVercelProvider(codexGatewayArg(gateway), codexProviderAuth(tokenHelper, agentConfig), vercel);
      return { ...dirs, vercelProvider: `model_providers.vercel={ ${provider.join(', ')} }` };
    }
    if (fireworks) {
      return { ...dirs, fireworks: { gateway: fireworksGateway(gateway), tokenHelper, agentConfig } };
    }
    if (isClaudeCodexProfile(model)) return { ...dirs, claudeProxy: { gateway: claudeProxyOrigin(gateway), tokenHelper, agentConfig } };
    // Ergo's own catalog defers connectors behind tool_search, which codex-ergo.js translates for Bedrock.
    if (model === CODEX_ERGO_PROFILE) {
      if (!ergoGateway(gateway)) throw new Error('Ergo needs the managed Bedrock Responses gateway');
      return { ...dirs, ergoProxy: { gateway, tokenHelper, agentConfig } };
    }
    if (deferMcp || Object.keys(mcpServers).length) await codexToolSearch({ codex, home: dirs.home, model, config, fsImpl });
    return dirs;
  }

  // Broker reads share the isolated automation home and its checkout permissions.
  const config = codexConfig({ gateway, model, tokenHelper, agentConfig, mcpServers, subagents, questions: false, compactLimit });
  const dirs = codexChatHome({ root: path.join(root, 'automations'), chatKey, config, fsImpl });
  const workspace = path.join(dirs.home, 'workspace');
  fsImpl.mkdirSync(workspace, { mode: 0o700 });
  const catalogPath = path.join(dirs.home, 'models.json');
  const { stdout } = await execFileAsync(codex, ['debug', 'models', '--bundled'], {
    cwd: workspace, env: { PATH: process.env.PATH, HOME: dirs.home, CODEX_HOME: dirs.home }, timeout: 10000, maxBuffer: 8 * 1024 * 1024,
  });
  // The built-in Bedrock reviewer defaults to a global profile the gateway refuses. Keep the installed
  // model's metadata and pin both the coding agent and its reviewer to the authorized US profile.
  const entry = JSON.parse(stdout).models.find(m => m.slug === model.slice('us.openai.'.length));
  if (!entry) throw new Error('The installed Codex has no bundled catalog entry for the automation model');
  fsImpl.writeFileSync(catalogPath, JSON.stringify({ models: [{ ...entry, slug: model, auto_review_model_override: model }] }), { mode: 0o600 });
  const unattended = [
    `model_catalog_json = ${tomlString(catalogPath)}`, 'default_permissions = "automation"', 'project_doc_max_bytes = 0',
    config, '[permissions.automation.filesystem]', '":minimal" = "read"', `${tomlString(automationCheckout)} = "read"`,
    '[permissions.automation.network]', 'enabled = false', '',
  ];
  fsImpl.writeFileSync(path.join(dirs.home, 'config.toml'), unattended.join('\n'), { mode: 0o600 });
  return dirs;
}

/**
 * A `--model` value for Codex: a US Bedrock profile, Vercel model id or Fireworks resource.
 */
const CODEX_VERCEL_PATH = '/api/cli/v1/inference/vercel/codex/v1';
const CODEX_MODEL = /^us\.openai\.[a-z0-9][a-z0-9.-]{0,80}$/;

function validFireworksContext(value) {
  return Number.isInteger(value) && value >= 1000 && value <= 100_000_000;
}

function codexFeatureRoute(model, gateway) {
  const base = codexGatewayArg(gateway);
  return base && ((CODEX_MODEL.test(model) && base.endsWith('/openai/v1')) ||
    (isClaudeCodexProfile(model) && claudeProxyOrigin(base))) ? base : null;
}

function codexModelArg(model) {
  return typeof model === 'string' && (CODEX_MODEL.test(model) || isClaudeCodexProfile(model)) ? model : codexBedrockModel(model) ?? codexVercelModel(model) ?? codexFireworksModel(model);
}

/** Codex's reasoning efforts: the chat's levels are all Codex's; Default is no value (the model's own). */
function codexEffortArg(effort) {
  return typeof effort === 'string' && EFFORT_LEVELS.includes(effort) ? effort : null;
}

/**
 * Interactive turns open the checkout. Full automation turns run in their own startup directory with the
 * native reviewer and use the checkout for their work. Both may resume the thread of an earlier turn.
 * The automation tier comes from the job (`automation`, its `automationRun`, never the mode alone), so an
 * `auto`-mode turn that is not an automation is refused rather than run with the automation tier.
 */
/**
 * An ask's Codex turn (ask-codex-v1): the orchestrator's system prompt for the ask, which a Claude ask turn appends
 * (turnArgs --append-system-prompt), written to the turn's folder for codex-app.js to send as Codex's developer
 * instructions. null for any other turn, or an ask with no prompt.
 */
function codexAskInstructions(job, fsImpl = fs) {
  if (!job || !job.ask || typeof job.ask.systemPrompt !== 'string' || !job.ask.systemPrompt.trim()) return null;
  if (typeof job.turnDir !== 'string' || !path.isAbsolute(job.turnDir)) return null;
  const connectorNotice = 'Termag brokered MCP connectors are unavailable in this Codex ask, including connectors available to the parent chat. If the request depends on one, tell the sender that it requires a human-authored chat turn with connector access.';
  const file = path.join(job.turnDir, 'ask-instructions.md');
  fsImpl.writeFileSync(file, `${job.ask.systemPrompt}\n\n${connectorNotice}`, { mode: 0o600 });
  return file;
}

/** Chat guidance for Codex start and resume, including the UI catalog in Full access. */
function codexChatInstructions(home, job, includeGenUi) {
  const prompt = includeGenUi && !job.automationRun ? genUiPromptOf(job.genUiPrompt) : null;
  const reference = prompt ? genUiReference(home, job) : null;
  const instructions = joinPrompts(reference?.hint ?? prompt, demoVoiceGuidance(job));
  if (!instructions) return null;
  const file = path.join(job.turnDir, 'genui-instructions.md');
  fs.writeFileSync(file, instructions, { mode: 0o600 });
  return file;
}

function codexTurnArgs(sessionId, permissionMode, { codex, home: codexHome, checkout, model = null, effort = null, orchestratorSkill = null, automation = false, instructionsFile = null, questions = null, claudeProxy = null, pdfConfigFile = null, vercelProvider = null, fireworks = null, ergoProxy = null } = {}) {
  const refused = codexReadRefusal(permissionMode, null, automation);
  if (refused) throw new Error(refused);
  if (!codex || !path.isAbsolute(codex) || !checkout || !path.isAbsolute(checkout) || !codexHome || !path.isAbsolute(codexHome)) throw new Error('a Codex turn needs Codex, its CODEX_HOME and the checkout');
  const args = [CODEX_DRIVER, '--codex', codex, '--tier', automation ? 'automation' : 'full', '--cwd', checkout, '--home', codexHome];
  if (orchestratorSkill) args.push('--orchestrator-skill', orchestratorSkill);
  if (instructionsFile && path.isAbsolute(instructionsFile)) args.push('--instructions-file', instructionsFile);
  // The turn's folder, where Codex's questions to the person go (chat-questions.js): an interactive turn only.
  if (questions && !automation && path.isAbsolute(questions)) args.push('--questions', questions);
  if (sessionId != null) {
    if (!THREAD_ID.test(sessionId)) throw new Error('a Codex turn resumes only a Codex thread id');
    args.push('--session', sessionId);
  }
  const m = codexModelArg(model);
  if (m) args.push('--model', m);
  if (vercelProvider) args.push('--vercel-provider', vercelProvider);
  if (fireworks) args.push('--fireworks-gateway', fireworks.gateway, '--fireworks-token-helper', fireworks.tokenHelper, '--fireworks-agent-config', fireworks.agentConfig);
  if (ergoProxy) args.push('--ergo-gateway', ergoProxy.gateway, '--ergo-token-helper', ergoProxy.tokenHelper, '--ergo-agent-config', ergoProxy.agentConfig);
  if (pdfConfigFile) args.push('--pdf-config-file', pdfConfigFile);
  if (claudeProxy) args.push('--claude-gateway', claudeProxy.gateway, '--claude-token-helper', claudeProxy.tokenHelper, '--claude-agent-config', claudeProxy.agentConfig);
  const e = codexEffortArg(effort);
  if (e) args.push('--effort', e);
  return args;
}

const PI_LAUNCHER_MISSING = 'termag-pi-headless is not installed on this box (run termag-reconcile)';
const PI_LAUNCHER_OUTDATED = 'termag-pi-headless on this box has no --headless or --check (update the box)';

/**
 * chat-engine-check: whether a pi turn could start on this box now. The
 * launcher's `--check` runs no model (contract: exit 0 ready, 127 pi,
 * pi-headless or the AWS CLI missing, 75 the owner's AWS SSO session missing or lapsed,
 * 69 the broker down) and says why on one stderr line, which is the remedy.
 * Claude needs no check here.
 */
async function checkEngine({ engine } = {}, { home, env = process.env, execFile = execFileAsync, exists = fs.existsSync, readFile = fs.readFileSync, timeoutMs = PI_CHECK_MS, agentConfig = null, tokenHelper = DEFAULT_CLAUDE_TOKEN_HELPER } = {}) {
  const which = engineOf({ engine });
  if (which === 'cursor') {
    const cursor = resolveCursor({ home, env, exists });
    return path.isAbsolute(cursor) && exists(cursor) ? { ok: true, engine: which } : { ok: false, engine: which, code: 'launcher-missing', remedy: CURSOR_MISSING };
  }
  if (which === 'devin') {
    const devin = resolveDevin({ home, env, exists });
    if (!path.isAbsolute(devin) || !exists(devin)) return { ok: false, engine: which, code: 'launcher-missing', remedy: DEVIN_MISSING };
    // Its login, where a read-only turn's HOME links it from (devinChatDirs): no file, no signed-in Devin.
    if (!exists(devinLogin({ home, env }))) return { ok: false, engine: which, code: 'auth-missing', remedy: DEVIN_SIGNED_OUT };
    return { ok: true, engine: which };
  }
  if (which === 'codex') {
    const codex = resolveCodex({ env, exists });
    if (!path.isAbsolute(codex) || !exists(codex)) return { ok: false, engine: which, code: 'launcher-missing', remedy: CODEX_MISSING };
    // Its model is reached through the gateway with the box token (codexConfig): no login of the box user's.
    if (!exists(tokenHelper) || !agentConfig || !exists(agentConfig)) return { ok: false, engine: which, code: 'auth-missing', remedy: CODEX_NO_TOKEN };
    const v = await codexVersion(codex, { execFile });
    if (!v || !versionAtLeast(v, CODEX_MIN_VERSION)) return { ok: false, engine: which, code: 'launcher-outdated', remedy: codexTooOld(v || 'of a version termag could not read') };
    return { ok: true, engine: which };
  }
  if (which !== 'pi') return { ok: true, engine: which };
  const bin = resolvePi({ home, env, exists });
  const missing = { ok: false, engine: which, code: 'launcher-missing', remedy: PI_LAUNCHER_MISSING };
  // Not absolute: no launcher on this box, not even on PATH (resolvePi).
  if (!path.isAbsolute(bin) || !exists(bin)) return missing;
  if (!piLauncherReady(bin, { readFile })) return { ok: false, engine: which, code: 'launcher-outdated', remedy: PI_LAUNCHER_OUTDATED };
  try {
    await execFile(bin, ['--check'], { env, timeout: timeoutMs });
    return { ok: true, engine: which };
  } catch (err) {
    const remedy = String(err.stderr || '').trim().split('\n').pop() || err.message;
    if (err.code === 'ENOENT') return missing;
    if (err.killed || err.signal) return { ok: false, engine: which, code: 'check-timeout', remedy: `the pi check did not finish in ${Math.round(timeoutMs / 1000)}s` };
    const exitCode = typeof err.code === 'number' ? err.code : null;
    // The AWS CLI's line names pi-headless too ("pi-headless needs it"): match it first.
    const code = exitCode === 127 ? (/AWS CLI/.test(remedy) ? 'aws-missing' : /pi-headless/.test(remedy) ? 'launcher-missing' : 'pi-missing')
      : exitCode === 75 ? 'broker-auth'
        : exitCode === 69 ? 'broker-down'
          : 'check-failed';
    return { ok: false, engine: which, code, exitCode, remedy };
  }
}

const CREDENTIALS_SCRIPT = path.join(__dirname, '..', 'deploy', 'termag-credentials');

/** The Claude Code settings for a backend, from the box's credentials script; its reason when it refuses. */
async function backendSettings(b, { env = process.env, execFile = execFileAsync, script = CREDENTIALS_SCRIPT } = {}) {
  const args = ['launch-settings', '--backend', b.backend, '--model', b.model,
    ...(b.fastModel ? ['--fast', b.fastModel] : []), ...(b.context ? ['--context', String(b.context)] : []),
    ...(b.models ? ['--models', b.models] : []), '-'];
  // With tool search on, the script leaves Claude Code's experimental betas on, so MCP tool schemas
  // are deferred. Off, it is unset, whatever the runner's
  // own environment holds. A script that predates the variable ignores it.
  const runEnv = { ...env };
  delete runEnv.TERMAG_TOOL_SEARCH;
  if (b.toolSearch === true) runEnv.TERMAG_TOOL_SEARCH = '1';
  let stdout;
  try {
    ({ stdout } = await execFile(script, args, { env: runEnv, timeout: 15_000 }));
  } catch (err) {
    const why = String(err.stderr || '').trim().split('\n').pop().replace(/^termag-credentials: /, '');
    throw new Error(`${b.backend} is not ready on this box: ${why || err.message}`);
  }
  const settings = JSON.parse(stdout);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error(`${b.backend} settings are not an object`);
  return gatewaySettings(settings);
}

/**
 * The telemetry resource for one of the chat's Claude runs, as `--settings`
 * env (docs/agents/gotchas.md, the agent telemetry resource): the owner's
 * (`termag-credentials apply telemetry`) with the chat's project and
 * workstream, as a pane of the same workstream sends them, the repository,
 * branch and commit of its checkout (`cwd`), and its kind in place of the
 * settings' `external`: `chat` for a turn, `oneshot` (with `oneshot` its
 * task, title or heading) for a Haiku call off one, `interactive` for an Open
 * in full UI resume, which is a pane. `inference` names the run's backend
 * (`default`, the box's own, which the script reads, or a model backend such
 * as `fireworks`) and the model it starts on, as termag.inference.backend and
 * termag.inference.model (inferenceOf, "The
 * inference backend"). The box script decides, as it does for a
 * pane's launch (telemetry-launch), so a box without termag's telemetry gets
 * nothing. null on any failure or a bad value: the run goes ahead with the
 * settings' resource, never fails for this.
 */
async function chatTelemetryEnv({ project, workstream, kind = null, oneshot = null, ask = null, cwd = null, inference = null }, { home, env = process.env, execFile = execFileAsync, script = CREDENTIALS_SCRIPT } = {}) {
  const pair = codexResourceEnv({ project, workstream });
  const extra = {
    TERMAG_PROJECT: pair.TERMAG_PROJECT || '', TERMAG_WORKSTREAM: pair.TERMAG_WORKSTREAM || '',
    TERMAG_SESSION_KIND: kind || '', TERMAG_ONESHOT: oneshot || '',
    // The chat's checkout, which the box script reads the repository, branch and commit from
    // (termag-credentials work-resource); `-` for none, since the runner's own directory is not the chat's.
    TERMAG_WORK_DIR: typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : '-',
    ...askTelemetryEnv(ask),
    ...inferenceEnv(inference),
  };
  try {
    const { stdout } = await execFile(script, ['telemetry-launch', '-'], { env: { ...env, ...(home ? { HOME: home } : {}), ...extra }, timeout: 10_000 });
    const resource = JSON.parse(stdout)?.env?.OTEL_RESOURCE_ATTRIBUTES;
    return typeof resource === 'string' && resource ? { OTEL_RESOURCE_ATTRIBUTES: resource } : null;
  } catch { return null; }
}

const INFERENCE_BACKEND_RE = /^[a-z]{1,32}$/;
const INFERENCE_MODEL_RE = /^[A-Za-z0-9._:/@-]{1,160}$/;

/**
 * The run's inference backend and model for telemetry-launch
 * (TERMAG_INFERENCE_BACKEND, TERMAG_INFERENCE_MODEL), empty when not known, so
 * a value the runner's own environment inherited never names a run's backend.
 * The box script checks both again.
 */
function inferenceEnv(inference) {
  const backend = inference && typeof inference.backend === 'string' && INFERENCE_BACKEND_RE.test(inference.backend) ? inference.backend : '';
  const model = backend && typeof inference.model === 'string' && INFERENCE_MODEL_RE.test(inference.model) ? inference.model : '';
  return { TERMAG_INFERENCE_BACKEND: backend, TERMAG_INFERENCE_MODEL: model };
}

/** A Claude run's inference for chatTelemetryEnv: its model backend's, or the box's default with the model it launches with. */
function inferenceOf(backend, model = null) {
  return backend && typeof backend === 'object' ? { backend: backend.backend, model: backend.model } : { backend: 'default', model };
}

const ASK_TELEMETRY_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ASK_TELEMETRY_SESSION_RE = /^[A-Za-z0-9-]{8,64}$/;

/**
 * Who asked, from an ask job's `telemetry` (backend services/askTelemetry.ts):
 * the thread, the message's hop, and the parent's box, project, workstream and
 * Claude Code session. Each value that does not pass is left out (the project
 * and workstream together), never the turn; null without a thread.
 */
function askTelemetryOf(raw, threadId = null) {
  if (!raw || typeof raw !== 'object') return threadId && ASK_ID_RE.test(threadId) ? { thread: threadId } : null;
  const thread = typeof raw.thread === 'string' && ASK_ID_RE.test(raw.thread) ? raw.thread : threadId;
  if (!thread || !ASK_ID_RE.test(thread)) return null;
  const out = { thread };
  if (Number.isSafeInteger(raw.hop) && raw.hop > 0 && raw.hop < 1e6) out.hop = raw.hop;
  const p = raw.parent && typeof raw.parent === 'object' ? raw.parent : {};
  const name = v => (typeof v === 'string' && ASK_TELEMETRY_NAME_RE.test(v) ? v : null);
  const parent = {};
  if (name(p.box)) parent.box = p.box;
  if (name(p.project) && name(p.workstream)) Object.assign(parent, { project: p.project, workstream: p.workstream });
  if (typeof p.session === 'string' && ASK_TELEMETRY_SESSION_RE.test(p.session)) parent.session = p.session;
  if (Object.keys(parent).length) out.parent = parent;
  return out;
}

/** askTelemetryOf as the TERMAG_ASK_* telemetry-launch reads (deploy/termag-credentials); {} for none. */
function askTelemetryEnv(ask) {
  if (!ask) return {};
  const p = ask.parent || {};
  return {
    TERMAG_ASK_THREAD: ask.thread, TERMAG_ASK_HOP: ask.hop ? String(ask.hop) : '',
    TERMAG_ASK_PARENT_BOX: p.box || '', TERMAG_ASK_PARENT_PROJECT: p.project || '',
    TERMAG_ASK_PARENT_WORKSTREAM: p.workstream || '', TERMAG_ASK_PARENT_SESSION: p.session || '',
  };
}

/** `settings` (a backend's, or none) with the telemetry env on top; `settings` itself without any. */
function withTelemetry(settings, telemetry) {
  if (!telemetry) return settings;
  return { ...(settings || {}), env: { ...((settings && settings.env) || {}), ...telemetry } };
}

const AUTO_COMPACT_ENV = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';

/**
 * The context size a Claude turn auto-compacts at, from
 * CLAUDE_CODE_AUTO_COMPACT_WINDOW as Claude Code reads it: the turn's
 * `--settings` env first, then the owner's settings env (which the scratch
 * config dir copies, prepareChatConfigDir; the gateway delivers the variable
 * there from claude-context-tokens), then the turn's process env. A plain
 * count is tokens, `k` and `M` scale it, and the result is clamped to Claude
 * Code's 100K..1M; null when no source sets a usable value. Claude Code caps
 * it at the model's own window, which the browser does too (frontend
 * chat/contextUsage.ts contextView). The window goes out on turn-start
 * (chat-turn.js turnStartEvent), because Claude Code's result reports the
 * model's window, not this one.
 */
function autoCompactWindowOf(settings, home, turnEnvironment, fsImpl = fs) {
  let owner = null;
  try { owner = JSON.parse(fsImpl.readFileSync(path.join(home, '.claude/settings.json'), 'utf8')).env; } catch { /* no owner settings */ }
  for (const env of [settings && settings.env, owner, turnEnvironment]) {
    const raw = env && typeof env === 'object' ? env[AUTO_COMPACT_ENV] : undefined;
    if (typeof raw !== 'string') continue;
    const m = /^\s*(\d+(?:\.\d+)?)\s*([kKmM]?)\s*$/.exec(raw);
    const n = m ? Number(m[1]) * (/k/i.test(m[2]) ? 1e3 : /m/i.test(m[2]) ? 1e6 : 1) : NaN;
    // A value Claude Code ignores leaves the window to the next place it reads one.
    if (!Number.isFinite(n) || n <= 0) continue;
    return Math.min(1_000_000, Math.max(100_000, Math.round(n)));
  }
  return null;
}

const CODEX_COMPACT_ENV = 'TERMAG_CODEX_AUTO_COMPACT_TOKENS';
// The range the box takes for it, as the orchestrator clamps it (services/claudeGateway.ts codexAutoCompactTokens):
// low enough to cut a long thread's re-reads, high enough that a turn's own prompt and tools never fill it.
const CODEX_COMPACT_MIN = 64_000;
const CODEX_COMPACT_MAX = 1_000_000;

/**
 * Where a Codex turn auto-compacts, as `model_auto_compact_token_limit` in its config.toml (codexConfig), or null for
 * Codex's own (90% of the model's window, about 232k on gpt-6.2's 258k). The orchestrator delivers it from the flag
 * codex-context-tokens into the owner's Claude settings env, with the Bedrock gateway settings that Codex's turns use
 * too. A plain count only, in CODEX_COMPACT_MIN..MAX; anything
 * else (the owner's own edit) is Codex's own.
 */
function codexCompactLimitOf(home, fsImpl = fs) {
  let raw;
  try { raw = JSON.parse(fsImpl.readFileSync(path.join(home, '.claude/settings.json'), 'utf8')).env?.[CODEX_COMPACT_ENV]; } catch { return null; }
  if (typeof raw !== 'string' || !/^\d{1,9}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= CODEX_COMPACT_MIN && n <= CODEX_COMPACT_MAX ? n : null;
}

/**
 * Whether a Codex turn's result is Bedrock's `Input is too long.`: its thread is larger than Bedrock takes in one
 * request. Codex reads that as an error like any other, not a full window, and every later turn of the thread runs
 * Codex's remote compact first, which sends Bedrock the same whole thread and is refused the same way.
 * By its text, which the chat's message keeps, since Bedrock
 * uses its code (`validation_error`) for other refusals too.
 */
function codexTooLong(result) {
  return !!result && result.is_error === true && typeof result.result === 'string' && /\bInput is too long\b/i.test(result.result);
}

/**
 * Whether a turn's own log shows it ran the model: a reply (a Codex turn's messages, tool calls and reasoning are all
 * assistant events), or a compaction that succeeded. A goal command Codex applies locally (a clear, or a set or resume
 * that starts no turn) only writes its acknowledgment, so it is no proof the thread fits (Devin, #2421).
 */
function turnRanInference(log) {
  for (const line of log.split('\n')) {
    if (!line.includes('"assistant"') && !line.includes('"compact_boundary"')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'assistant') return true;
    if (e.type === 'system' && e.subtype === 'compact_boundary') return true;
  }
  return false;
}

/**
 * The latest a Codex turn on Bedrock may compact, whatever codex-context-tokens says. Codex's own trigger is 90% of the
 * catalog's window, and Bedrock's catalog gives GPT-6.2 Sol 500k (475k effective), so unset it waits for 450k. Bedrock
 * refused the next request of a thread that had reached 376,825 input tokens (Codex's own count 401k) with `Input is
 * too long.`, which Codex does not read as a full window. Compacting then fails the same way, since Codex's remote
 * compact sends Bedrock the whole thread, so every later turn failed in three seconds and the thread could not recover.
 * That was no token limit: Bedrock's model cards give the GPT-6
 * models a window of about 1M (1,050,000 for GPT-6.2 Sol), and Bedrock refuses any request body over 32,000,000
 * bytes that way, tokens or not. That thread's body was 32.2 MB, 28 MiB of it the encrypted reasoning of earlier turns,
 * which Codex sends again on every request and which counts no tokens. The cards do bill the whole request at
 * long-context rates once its input passes 272k: twice the input and cache rates, 1.5 times the output. 250k by
 * Codex's count, which ran 24k ahead of Bedrock's, leaves about 46k under 272k when Codex compacts: room for a turn's
 * growth before its next check, and it would have kept that thread's body near 17 MB. Codex holds a higher value to its own 90%, so a model with a 258k
 * window still compacts at 232k.
 */
const CODEX_BEDROCK_COMPACT_CEILING = 250_000;

/**
 * Where this turn's Codex compacts, for its config.toml and the context ring: the owner's limit (codexCompactLimitOf),
 * held at CODEX_BEDROCK_COMPACT_CEILING on Bedrock and written there even with no limit set. Vercel AI Gateway and
 * Fireworks models keep the owner's limit or Codex's own (null): Bedrock's refusal is Bedrock's. The exact model id is
 * available at every call site and codexFireworksModel is the launch path's structured Fireworks classifier, so this
 * needs neither a gateway check nor a model-name substring.
 */
function codexCompactLimitFor(home, model, fsImpl = fs) {
  const set = codexCompactLimitOf(home, fsImpl);
  if (codexVercelModel(model) || codexFireworksModel(model)) return set;
  return Math.min(set ?? CODEX_BEDROCK_COMPACT_CEILING, CODEX_BEDROCK_COMPACT_CEILING);
}

/**
 * Where the box compacts a Codex thread on Bedrock before its next turn, in bytes of the thread's history since its
 * last compaction (codexHistoryBytes). Bedrock refuses any request body over 32,000,000 bytes with `Input is too
 * long.`, whatever its tokens, and Codex sends that whole history on every request, every earlier turn's encrypted
 * reasoning included: each reasoning item carries the ones before it, so a thread's bytes grow with the square of its
 * steps and can pass 32 MB well below any token limit. Past that, the remote compact that would shrink it sends the
 * same history and is refused too, and no turn of the thread can run again ("Where
 * Codex compacts"). 20 MB leaves room for the compact's own request and for a turn's growth before the next check;
 * the count overstates the request by about 5% (each line's own envelope), which only errs early. Growth within one
 * long turn isn't caught: the box only looks between turns.
 */
const CODEX_COMPACT_BYTES = 20_000_000;
const CODEX_THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A chat's Codex thread's rollout, as Codex keeps it in the chat's CODEX_HOME (sessions/YYYY/MM/DD), or null. */
function codexRolloutFile(codexHome, threadId, fsImpl = fs) {
  if (typeof threadId !== 'string' || !CODEX_THREAD_ID.test(threadId)) return null;
  const suffix = `-${threadId}.jsonl`;
  const names = dir => { try { return fsImpl.readdirSync(dir).sort().reverse(); } catch { return []; } };
  const sessions = path.join(codexHome, 'sessions');
  for (const y of names(sessions)) {
    for (const m of names(path.join(sessions, y))) {
      for (const d of names(path.join(sessions, y, m))) {
        const found = names(path.join(sessions, y, m, d)).find(n => n.startsWith('rollout-') && n.endsWith(suffix));
        if (found) return path.join(sessions, y, m, d, found);
      }
    }
  }
  return null;
}

const RESPONSE_ITEM = Buffer.from('"type":"response_item"');
const COMPACTED = Buffer.from('"type":"compacted"');
/** Where a rollout line names its type: after its timestamp and ordinal, well inside its first 160 bytes. */
const ROLLOUT_HEAD = 160;

/**
 * The bytes of a Codex thread's history since its last compaction, as its rollout holds them: the compaction's line
 * (its replacement history) and every response item after it, each line whole. Read from the end, and only as far as
 * `stopAt`: a thread far past it reads no further than that. Null for a rollout that can't be read.
 */
function codexHistoryBytes(file, stopAt = Infinity, { chunk = 4 * 1024 * 1024, fsImpl = fs } = {}) {
  let fd;
  try { fd = fsImpl.openSync(file, 'r'); } catch { return null; }
  try {
    let pos = fsImpl.fstatSync(fd).size;
    let carry = Buffer.alloc(0);
    let total = 0;
    // One line, read from the end: true once the count is done (a compaction reached, or stopAt).
    const take = line => {
      const head = line.subarray(0, ROLLOUT_HEAD);
      if (head.includes(COMPACTED)) { total += line.length; return true; }
      if (head.includes(RESPONSE_ITEM)) total += line.length;
      return total >= stopAt;
    };
    while (pos > 0) {
      const n = Math.min(chunk, pos);
      pos -= n;
      const buf = Buffer.alloc(n);
      fsImpl.readSync(fd, buf, 0, n, pos);
      const data = carry.length ? Buffer.concat([buf, carry]) : buf;
      // The bytes before the first newline may be the end of a line that started earlier: kept for the next read.
      const first = pos > 0 ? data.indexOf(10) : -1;
      if (pos > 0 && first < 0) { carry = data; continue; }
      // Each whole line, last first: data[first] is a newline (or, at the file's start, first is -1).
      let end = data.length;
      while (end > first) {
        const at = end > 0 ? data.lastIndexOf(10, end - 1) : -1;
        if (end > at + 1 && take(data.subarray(at + 1, end))) return total;
        end = at;
      }
      if (pos > 0) carry = data.subarray(0, first);
    }
    return total;
  } catch { return null; } finally {
    try { fsImpl.closeSync(fd); } catch { /* closed */ }
  }
}

const MAX_CONTEXT_ENV = 'CLAUDE_CODE_MAX_CONTEXT_TOKENS';

/**
 * The context window a backend turn's Claude Code runs its model with: the
 * launch settings' CLAUDE_CODE_MAX_CONTEXT_TOKENS (termag-credentials
 * launch-settings --context, from the flag's `context`), which Claude Code
 * uses for a model it does not know. Its stream reports that window only in
 * the turn's result, so until then (an automation's run is one long turn), and
 * in a reopened chat, whose transcript has no result, the browser had to guess
 * one from the model's name: 200k for every non-Claude id. It goes out on
 * turn-start and in the turn's record (frontend chat/contextUsage.ts
 * withLaunchWindow). null when the settings name none.
 */
function launchWindowOf(settings) {
  const raw = settings && settings.env && typeof settings.env === 'object' ? settings.env[MAX_CONTEXT_ENV] : undefined;
  if (typeof raw !== 'string' || !/^\d{1,9}$/.test(raw)) return null;
  const n = Number(raw);
  return n > 0 ? n : null;
}

/**
 * `settings` with `model: ""` (Claude Code's default) when the box owner's
 * settings save a Fireworks id as `model`, else as is; for a run off a backend
 * (termag-credentials claude_launch does the same for a pane). Claude Code's
 * /model menu lists the Fireworks models on a box set up for them, and Enter
 * there saves the pick; a run
 * on the backend sets its own model, but one on the owner's own login would
 * start on the saved id and fail. The owner's file is never written.
 */
function withDefaultModel(settings, home, fsImpl = fs) {
  let saved;
  try { saved = JSON.parse(fsImpl.readFileSync(path.join(home, '.claude/settings.json'), 'utf8')).model; } catch { return settings; }
  return typeof saved === 'string' && (FIREWORKS_BACKEND_MODEL.test(saved) || saved.startsWith('claude-code/')) ? { ...(settings || {}), model: '' } : settings;
}

/**
 * Only what prepareChatConfigDir carries from the owner's settings: the
 * credential helper and string env, and the backend's /model menu
 * (modelPicker, which grants nothing). The file launch-settings reads is the
 * box user's to write, and anything else in it (permission allow rules, a
 * status line command, hooks) would undo a confined turn's closure, since
 * --settings outranks the scratch settings.
 */
function gatewaySettings(settings) {
  const out = {};
  if (typeof settings.apiKeyHelper === 'string') out.apiKeyHelper = settings.apiKeyHelper;
  const picker = settings.modelPicker;
  if (picker && typeof picker === 'object' && Array.isArray(picker.options)) {
    out.modelPicker = {
      ...(typeof picker.replaceBuiltInOptions === 'boolean' ? { replaceBuiltInOptions: picker.replaceBuiltInOptions } : {}),
      options: picker.options
        .filter(o => o && typeof o.model === 'string')
        .map(o => ({ model: o.model, ...(typeof o.label === 'string' ? { label: o.label } : {}), ...(typeof o.description === 'string' ? { description: o.description } : {}) })),
    };
  }
  if (settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)) {
    out.env = Object.fromEntries(Object.entries(settings.env).filter(([, v]) => typeof v === 'string'));
  }
  return out;
}

/**
 * The argv for one turn. The message goes on stdin, never in argv. The
 * permission flags are permissionArgs, the same list an interactive resume
 * uses. A live turn (chat-turn.js) reads stream-json messages for as long as
 * it runs, and replays each one on stdout when Claude takes it in, which is
 * where the chat shows it. A turn whose message carries images reads
 * stream-json too (one line, its images as content blocks), with nothing to
 * replay. A chosen model is `--model` ahead of `--resume`, so the session
 * stays last; Auto passes no model. Off the gateway (`onGateway` false,
 * claudeOnGateway) a profile id goes in as its alias (claudeLaunchArg). On a backend (backendOf) the model is
 * that backend's and `settings` its launch settings. A chosen effort is
 * `--effort`; Default passes none. A turn with generative UI's prompt reads
 * what it appends from `appendPromptFile` (appendedSystemPrompt, written
 * into the turn's directory), not argv: that prompt is about 32 KB, and its
 * hint carries a path. With the prompt filed (genUiReference), `readDir` is
 * the file's directory, added so even a confined turn may Read it.
 */
function claudeBackendModel(backend, settings) {
  if (backend.backend !== 'vercel') return backend.model;
  const id = `claude-code/${backend.model}`;
  // The launch settings name the display id the catalog advertised, `[1m]` only where it
  // advertises the long window (deploy/termag-credentials launch_settings). Trust it as it is.
  const advertised = settings?.env?.ANTHROPIC_MODEL;
  if (advertised === id || advertised === `${id}[1m]`) return advertised;
  // A pane's settings leave ANTHROPIC_MODEL empty and say whether the window is on instead:
  // only then is `[1m]` the id, and a short model never gets a context suffix it does not have.
  return settings?.env?.CLAUDE_CODE_DISABLE_1M_CONTEXT === '0' ? `${id}[1m]` : id;
}

function turnArgs(sessionId, permissionMode, { live = false, images = false, model = null, backend = null, settings = null, ask = null, orchestrator = false, effort = null, appendPromptFile = null, readDir = null, onGateway = true, mcp = null, approvals = false, confine = false } = {}) {
  // The review tier answers Claude's permission requests on stdin (chat-turn.js), so its input is stream-json.
  const asking = approvals && turnPermissionMode(permissionMode) === ASKING_MODE;
  const args = [
    '-p',
    ...(live ? ['--input-format', 'stream-json', '--replay-user-messages']
      : images || asking ? ['--input-format', 'stream-json'] : ['--input-format', 'text']),
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    // An ask's turn passes its own --disallowedTools below, and never gets mcp (sendMessage).
    // `approvals`: startTurn settled a review tier (the review tier or No prompts), which this mode then means.
    ...permissionArgs(permissionMode, settings, ask ? null : mcp, { approvals, confine }),
  ];
  const chosen = backend ? claudeBackendModel(backend, settings) : claudeLaunchArg(model, onGateway);
  if (chosen) args.push('--model', chosen);
  const level = claudeEffortArg(effort);
  if (level) args.push('--effort', level);
  if (ask) {
    // An ask's turn (agent/ask-chat.js) runs with nobody watching: a wakeup or
    // cron left pending would keep claude -p up, and the reply with it.
    args.push('--disallowedTools', ASK_DISALLOWED_TOOLS);
    const publish = askPublishRules(permissionMode, ask);
    if (publish.length) args.push('--allowedTools', publish.join(','));
    if (ask.systemPrompt) args.push('--append-system-prompt', ask.systemPrompt);
  } else if (appendPromptFile) {
    args.push('--append-system-prompt-file', appendPromptFile);
    // The directory of generative UI's reference (genUiReference): a confined turn may Read only its working directories.
    if (readDir) args.push('--add-dir', readDir);
  } else if (orchestrator) {
    args.push('--append-system-prompt', ORCHESTRATOR_SYSTEM_PROMPT);
  }
  if (sessionId) args.push('--resume', sessionId);
  return args;
}

const ASK_DISALLOWED_TOOLS = 'ScheduleWakeup CronCreate';

/**
 * What an auto ask turn may run with no classifier verdict: the push of its own
 * thread branch, exactly as its system prompt says (backend agentMessages.ts
 * pushSystemPrompt). An ask capped at auto (a project from a shared environment)
 * has nobody to answer a permission prompt, so a push left to it is refused. The
 * clone's pre-push hook still refuses the default branch. termag-pr-create stays
 * with the classifier: it reads any file it is given and forwards --repo/--head,
 * so a wildcard rule would let checkout content publish a credential file.
 * termag-subagent-run passes the same rule to a headless run.
 */
function askPublishRules(permissionMode, ask) {
  if (permissionModeFor(permissionMode) !== AUTO_MODE || !ask || ask.push !== true) return [];
  const b = typeof ask.branch === 'string' ? ask.branch : '';
  if (!isPushBranch(b)) return [];
  return [`Bash(git push origin HEAD:${b})`];
}

/**
 * Appended to the system prompt of every turn of a chat started with "Act as
 * an orchestrator". It stays out of the conversation, and the opt-in
 * agent-orchestrator skill (deploy/claude-skills) waits for exactly this
 * explicit request.
 */
/** The most a generative UI prompt from the orchestrator may weigh (it is about 32 KB). */
const GENUI_PROMPT_MAX = 64 * 1024;
/** A generative UI prompt a turn may append: text the orchestrator sent, bounded, or null. */
function genUiPromptOf(prompt) {
  return typeof prompt === 'string' && prompt.trim() && prompt.length <= GENUI_PROMPT_MAX && !prompt.includes('\0') ? prompt : null;
}

/** Where the hint names the reference's file (frontend chat/genui/prompt.ts GEN_UI_REFERENCE_PLACEHOLDER). */
const GENUI_REFERENCE_PLACEHOLDER = '{{GEN_UI_REFERENCE}}';
/** The most the hint may weigh: it is about 1.5 KB. */
const GENUI_HINT_MAX = 8 * 1024;
/** A hint a turn may append in place of the prompt: bounded, naming the reference exactly once, or null. */
function genUiHintOf(hint) {
  return typeof hint === 'string' && hint.trim() && hint.length <= GENUI_HINT_MAX && !hint.includes('\0')
    && hint.split(GENUI_REFERENCE_PLACEHOLDER).length === 2 ? hint : null;
}

/**
 * The file generative UI's prompt is read from when the turn carries only the
 * hint (chat-genui-v2): ~/.termag/genui/<the prompt's sha256, 16 hex>/reference.md,
 * written once, then left for every chat and turn with that catalog. The path
 * is in the hint, so it is the same bytes on every turn of a session (the
 * prompt cache) until the catalog changes; the turn gets its directory as
 * `--add-dir`, so even a confined turn may Read it. null when the job carries
 * no hint (an older orchestrator, an ask), or the file can't be written: the
 * turn then appends the whole prompt, as before.
 */
function genUiReference(home, job, fsImpl = fs) {
  if (job.ask) return null;
  const prompt = genUiPromptOf(job.genUiPrompt);
  const hint = genUiHintOf(job.genUiHint);
  if (!prompt || !hint) return null;
  const dir = path.join(home, '.termag/genui', crypto.createHash('sha256').update(prompt).digest('hex').slice(0, 16));
  const file = path.join(dir, 'reference.md');
  try {
    if (!fsImpl.existsSync(file)) {
      fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Whole or not at all: a turn starting beside this one never reads half a reference.
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
      fsImpl.writeFileSync(tmp, prompt, { mode: 0o600 });
      fsImpl.renameSync(tmp, file);
    }
  } catch {
    return null;
  }
  return { dir, file, hint: hint.replace(GENUI_REFERENCE_PLACEHOLDER, file) };
}

function demoVoiceGuidance(job) {
  // Ask providers get their publishing instructions from the orchestrator.
  // Automations can check the current box without an attended context.
  if (job.ask || job.compact || job.demoVoiceContext === 'demo_voice_disabled_for_this_job') return null;
  if (!job.automationRun && !/^[A-Za-z0-9_-]{32}$/.test(job.demoVoiceContext ?? '')) return null;
  return 'For PR videos, default to the current requester’s saved Termag voice using \`~/.local/share/termag/narrated-demo.md\`. Honor explicit format and voice choices. Set the requested language in the recipe before checking eligibility. Run \`termag demo-voice eligibility --json\` through the recipe in this turn. Use any narration, including an explicitly requested synthetic voice, only when it succeeds with one object whose eligible and direct are both true. Verify and review the exact file referenced by the PR body before uploading it. Use captioned video if direct narration is unavailable.';
}

/**
 * What a turn with generative UI's prompt appends to Claude's system prompt,
 * through --append-system-prompt-file: the orchestrator's prompt first when
 * the chat is one, then generative UI's (the hint when the prompt is filed,
 * `reference`, genUiReference, else the whole prompt), then the branch
 * upstream prompt when `branches`, then the agents panel's (AGENTS_PANEL_PROMPT)
 * when `agentsPanel` and the send asked for it, with `termag launch`'s
 * (AGENTS_LAUNCH_PROMPT) when `launch` too (the turn has a shell) and the send
 * said a launch can start from this chat. null when the job carries none of
 * them (an ask never does), and the turn keeps the plain --append-system-prompt.
 */
/** Appended prompts in order, the empty ones left out, or null when none is left. */
function joinPrompts(...parts) {
  const kept = parts.filter(p => typeof p === 'string' && p.trim());
  return kept.length ? kept.join('\n\n') : null;
}

function appendedSystemPrompt(job, reference = null, { branches = false, agentsPanel = false, launch = false } = {}) {
  const ui = job.ask ? null : reference ? reference.hint : genUiPromptOf(job.genUiPrompt);
  const parts = [ui, demoVoiceGuidance(job)].filter(Boolean);
  if (branches && !job.ask) parts.push(BRANCH_UPSTREAM_PROMPT);
  if (agentsPanel && job.agentsPanel === true && !job.ask) {
    parts.push(AGENTS_PANEL_PROMPT);
    if (launch && job.agentsLaunch === true) parts.push(AGENTS_LAUNCH_PROMPT);
  }
  if (parts.length === 0) return null;
  // The file replaces turnArgs' plain --append-system-prompt, so an
  // orchestrator chat's prompt goes first in it whatever else filed it.
  if (job.orchestrator === true) parts.unshift(ORCHESTRATOR_SYSTEM_PROMPT);
  return joinPrompts(...parts);
}

/**
 * For a Claude chat turn that asked for an open mode in a checkout with an
 * origin. A branch the session makes that tracks nothing, off origin's
 * branches, fails ownTreeRefusal, and every later turn is read-only. It
 * hangs on the mode asked for and the origin, not on whether this turn was
 * refused, so the bytes stay the same across a session's turns (the prompt
 * cache). Why a turn is read-only goes in its message (readOnlyNotice).
 */
/**
 * chat-agents-panel-enabled: a person's chat turn on Claude whose send carried `agentsPanel`
 * hears that its asks and spawned sessions are its agents, in the session's Agents panel rather than the sidebar. The
 * box-wide skills (deploy/claude-skills) can't say this behind a flag, so it travels with the send. Static, so its bytes
 * only change when the flag does (the prompt cache).
 */
const AGENTS_PANEL_PROMPT = 'Your agents (termag): the asks you run with `termag ask` and the sessions you spawn are your agents. termag lists them in this session\'s Agents panel, under this session, not as sessions of their own in the sidebar, and the person opens them from there; an ask that needs the person shows above this chat\'s composer. Keep using `termag ask` for work you want back.';

/**
 * With AGENTS_PANEL_PROMPT, only where `termag launch` can work and the person is there to ask for it: the owner's own
 * attended turn at Full access (launchesFrom), in a chat the send said isn't one made from an environment (the launch
 * route refuses those, services/sessionLaunch.ts). Static, as the panel's is.
 */
const AGENTS_LAUNCH_PROMPT = 'When the person wants a separate session of their own instead (one that sits in their sidebar, that they talk to directly, and that never reports back to you), start it with `termag launch --title "<short name>" - < <dir>/prompt.md`, writing the prompt to a file first as for `termag ask`. It makes a new checkout of this project on the box termag picks, on this chat\'s model, sends the prompt, and prints the new session\'s `ws:<id>` at once without waiting for it; tell the person its title, and use `termag send ws:<id>` to message it later.';

/**
 * Whether a turn hears of `termag launch` (AGENTS_LAUNCH_PROMPT): only the owner's own turn, attended, at Full access.
 * Never a turn capped below it (read-only, auto, the review tiers) nor an unattended one (a session follow's update
 * quotes GitHub, in a turn nobody watches; Cursor's security review, #2334): a new session is the person's own, so
 * only a turn the person is in may be told how to make one.
 */
function launchesFrom(job, mode) {
  return mode === TRUSTED_MODE && job.ownerTurn === true && job.unattended !== true && job.automationRun !== true;
}

const BRANCH_UPSTREAM_PROMPT = 'Branches in this checkout: termag gives a turn its full tools (shell, edits, MCP servers) only while the checked-out branch tracks a branch of origin, or was started on one, in the project\'s own clone or in the worktree termag made for this session. Otherwise every later turn is read-only. So start a new branch from origin\'s branch (`git switch -c <branch> origin/<base>`, which tracks it), not from a fetched pull request or a detached HEAD, and publish it with `git push -u origin <branch>` when you first push. In a worktree, make the branch there: switching the worktree to a branch made elsewhere (in another worktree or by a fetch) makes later turns read-only. If you must leave a branch that tracks nothing, say so to the person.';

/**
 * What a compact turn takes of its chat's sends (sendMessage): the orchestrator's prompt, generative UI's prompt or
 * hint (not on another backend), the agents panel's prompt (AGENTS_PANEL_PROMPT, chat-agents-panel-enabled), and the
 * broker connectors. Its system prompt and tools are then the same bytes as the session's turns, so the compact reads
 * the warm cache instead of writing it all again (chat-compact-bare-v1). Never `termag launch`'s (AGENTS_LAUNCH_PROMPT):
 * a compact is no owner's turn (launchesFrom), and idle compaction never runs at Full access, where alone a send has it.
 */
function compactPromptFields({ orchestrator, genUiPrompt, genUiHint, sentMcp, onBackend, agentsPanel }) {
  const prompt = onBackend ? null : genUiPromptOf(genUiPrompt);
  const mcp = brokerMcp.brokerMcpOf(sentMcp);
  return {
    ...(orchestrator === true ? { orchestrator: true } : {}),
    ...(prompt ? { genUiPrompt: prompt } : {}),
    ...(prompt && genUiHintOf(genUiHint) ? { genUiHint: genUiHintOf(genUiHint) } : {}),
    ...(agentsPanel === true ? { agentsPanel: true } : {}),
    ...(mcp ? { brokerMcp: mcp } : {}),
  };
}

const ORCHESTRATOR_SYSTEM_PROMPT = 'The user started this session with "Act as an orchestrator". If you have not already done so in this conversation, invoke the agent-orchestrator skill before anything else, and follow it until the user tells you to stop orchestrating. If a termag command or feature misbehaves, even if you find a workaround, file it with `termag bug report` (the termag-bug-report skill).';
const ASK_ID_RE = /^[a-z0-9]{8,40}$/;

/**
 * The ask a turn belongs to (agent/ask-chat.js): the thread, the run when
 * the turn answers an ask (none for a person's message in that chat), the
 * orchestrator's system prompt and the asker's git identity. null when the
 * job carries none; a thrown Error when it carries a bad one.
 */
function askOfJob(ask) {
  if (ask == null) return null;
  if (typeof ask !== 'object') throw new Error('ask must be an object');
  if (!ASK_ID_RE.test(String(ask.threadId || ''))) throw new Error('ask.threadId is not a thread id');
  if (ask.runId != null && !ASK_ID_RE.test(String(ask.runId))) throw new Error('ask.runId is not a message id');
  const str = v => (typeof v === 'string' ? v : '');
  return {
    threadId: ask.threadId,
    ...(ask.runId ? { runId: ask.runId } : {}),
    systemPrompt: str(ask.systemPrompt),
    gitName: str(ask.gitName).replace(/[\r\n<>]/g, ' ').trim(),
    gitEmail: str(ask.gitEmail).replace(/[\r\n<>\s]/g, ''),
    ...(askPath(ask.prBodyFile) ? { prBodyFile: ask.prBodyFile } : {}),
    ...(askPath(ask.prDir) ? { prDir: ask.prDir } : {}),
    // A push-mode clone (ask-push-v1): its origin is termag's, and its branch is the thread's (askCloneRecovery).
    ...(ask.push === true ? { push: true } : {}),
    ...(ask.push === true && isPushBranch(str(ask.branch)) ? { branch: ask.branch } : {}),
    // What termag-subagent-run --prepare told this turn (a clone converted for pushing), ahead of its message.
    ...(boxNotice.sentNotice(ask.notice) ? { notice: boxNotice.sentNotice(ask.notice) } : {}),
    // Who asked, for the turn's telemetry resource (chatTelemetryEnv); the thread alone from an older orchestrator.
    telemetry: askTelemetryOf(ask.telemetry, ask.threadId),
    // ask-codex-v1: the source checkout's verdict (agent/ask-chat.js codexSourceRefusal), which the clone's own check
    // cannot make. Absent when the source was the project's own tree, or from an orchestrator that does not judge it.
    ...(typeof ask.codexTreeRefused === 'string' && ask.codexTreeRefused ? { codexTreeRefused: ask.codexTreeRefused.slice(0, 2000) } : {}),
  };
}

const askPath = p => typeof p === 'string' && path.isAbsolute(p) && p.length <= 4096 && !/[\0\r\n]/.test(p);

/**
 * What an ask's turn adds to Claude's environment: commits in the clone are
 * the asker's, and the PR descriptions go where termag-subagent-run --report
 * reads them (TERMAG_ASK_PR_BODY_FILE, TERMAG_ASK_PR_DIR/<name>.md).
 */
/**
 * Which session the turn is: its project id and workstream, for `termag ask`
 * run inside it to say who asks (a turn has no tmux pane to name).
 */
function turnSessionEnv(job) {
  const env = {};
  if (typeof job.projectId === 'string' && job.projectId) env.TERMAG_PROJECT_ID = job.projectId;
  if (typeof job.workstream === 'string' && job.workstream) env.TERMAG_WORKSTREAM = job.workstream;
  if (job.demoVoiceContext && !job.compact) env.TERMAG_DEMO_VOICE_CONTEXT = job.demoVoiceContext;
  // The session's Project files and the owner's My files (filesOf): `termag space put <file> <path>` with no
  // space named saves to the first, `--mine` to the second. Neither set leaves the CLI's default as before.
  const files = filesOf(job.files);
  if (files && files.project) env.TERMAG_SPACE = files.project;
  if (files && files.mine) env.TERMAG_MY_FILES = files.mine;
  // The model and effort the turn was sent with, for the marker termag-pr-body puts on a PR it opens.
  // None for the model's own default; termag-pr-body reduces them to [A-Za-z0-9._-].
  if (markerValue(job.model)) env.TERMAG_MODEL = job.model;
  if (markerValue(job.effort)) env.TERMAG_EFFORT = job.effort;
  // A visible automation's PR links to its stable Lab page. The automation id,
  // not the execution project id, keeps that link correct for a remote checkout.
  if (job.automationRun === true && markerValue(job.automationId)) env.TERMAG_AUTOMATION_ID = job.automationId;
  return env;
}

const markerValue = v => typeof v === 'string' && v.length > 0 && v.length <= 200 && !/[\0\r\n]/.test(v);

const SPACE_NAME_RE = /^[a-z0-9-]{2,40}$/;

/**
 * A send's `files` (project-files-v1): `{ project, mine }`, each a space name or null. The
 * orchestrator sends it only to a box it granted both to, and only while project-files-enabled
 * is on for the owner; anything else (an older orchestrator, a malformed name) is no files.
 */
function filesOf(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const name = v => (typeof v === 'string' && SPACE_NAME_RE.test(v) ? v : null);
  const out = { project: name(raw.project), mine: name(raw.mine) };
  return out.project || out.mine ? out : null;
}

function askEnv(ask) {
  if (!ask) return {};
  const env = {};
  if (ask.gitEmail) {
    const name = ask.gitName || ask.gitEmail;
    Object.assign(env, { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: ask.gitEmail, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: ask.gitEmail });
  }
  // The thread, for the marker termag-pr-body puts in a PR the run opens itself.
  env.TERMAG_ASK_THREAD = ask.threadId;
  if (ask.prBodyFile) env.TERMAG_ASK_PR_BODY_FILE = ask.prBodyFile;
  if (ask.prDir) env.TERMAG_ASK_PR_DIR = ask.prDir;
  return env;
}

/** Single-quote a shell word. Resume never puts these words on a typed line. */
function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * What Open in full UI types for a confined resume: a fixed path under
 * $HOME whose name is the chat key. The flags and CLAUDE_CONFIG_DIR live in
 * the script that path names, written by writeResumeLauncher, so a pane shell
 * never parses the JSON settings or anything the user can influence.
 * Not `exec` of that path: the script already `exec`s Claude, and an outer
 * `exec` would replace the pane's shell, so `/exit` kills the pane.
 */
function confinedResumeLine(chatKey, { home = null, stateDir = null } = {}) {
  if (!isChatKey(chatKey)) return null;
  // state-dir.js keeps a state folder inside the home, the only place the backend's isSafeResumeLine accepts.
  const rel = home && stateDir ? path.relative(home, stateDir) : '.termag';
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return `"$HOME/${rel}/chat-resume/${chatKey}"`;
}

/** A directory a trusted resume may cd to: absolute, one line, the path just inspected. */
function isResumeCwd(cwd) {
  return typeof cwd === 'string' && path.isAbsolute(cwd) && cwd.length > 1 && cwd.length <= 4096
    && !cwd.includes('\0') && !cwd.includes('\n') && !cwd.includes('\r');
}

/** A claude binary a trusted resume may exec. Absolute, so the pane's PATH is not searched after cd. */
function isAbsoluteCommand(bin) {
  return typeof bin === 'string' && path.isAbsolute(bin) && !bin.includes('\0') && !bin.includes('\n') && !bin.includes('\r');
}

/**
 * Write the launcher and return the line to type.
 * `argv` is permissionArgs plus `--resume <id>`: the same flags a turn uses,
 * without the headless `-p` surface.
 * A confined resume (`configDir` set) exports the scratch config dir and
 * execs that argv. A trusted resume requires an absolute binary and a cwd,
 * and does not set the scratch dir. Either one cds when `cwd` is a directory
 * this runner may name: Claude looks the session up under that directory's
 * slug, and the confinement is the flags, not which directory the process
 * starts in. A confined resume with no such directory (the checkout could
 * not be shown) launches without a cd. The typed line is only the script
 * path. The script execs Claude, so the pane's shell stays the parent and
 * `/exit` returns to it.
 */
function writeResumeLauncher({ home, stateDir = path.join(home, '.termag'), chatKey, bin, argv, configDir, codexHome, files, resourceEnv, cwd, fsImpl = fs }) {
  const line = confinedResumeLine(chatKey, { home, stateDir });
  if (!line || typeof bin !== 'string' || !bin) return null;
  const confined = typeof configDir === 'string' && configDir.length > 0;
  const cdTo = isResumeCwd(cwd) ? cwd : null;
  if (confined) {
    // An unusable cwd is left out. The flags still confine the turn.
  } else if (!cdTo || !isAbsoluteCommand(bin) || configDir) {
    return null;
  }
  const dir = path.join(stateDir, 'chat-resume');
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, chatKey);
  const body = [codexHome ? '#!/bin/bash -p' : '#!/bin/sh'];
  if (confined) body.push(`export CLAUDE_CONFIG_DIR=${shQuote(configDir)}`);
  if (codexHome) {
    // Match codexEnv even when the pane shell has exported its own credentials.
    body.push(
      'for name in $(compgen -e); do',
      '  case "$name" in CODEX_*|OPENAI_*|AWS_BEARER_TOKEN_BEDROCK) unset "$name" ;; esac',
      'done',
      `export CODEX_HOME=${shQuote(codexHome)} AWS_REGION=${shQuote(CODEX_AWS_REGION)}`,
    );
  }
  if (resourceEnv) {
    // A Codex pane's resource names and file destinations, validated by the
    // same code that names a managed Codex pane's bridge environment
    // (codex-resource-env.js). Cleared first, so the pane shell's stale
    // exports never name a different session or destination.
    body.push('unset TERMAG_PROJECT TERMAG_WORKSTREAM TERMAG_SPACE TERMAG_MY_FILES');
    for (const [name, value] of Object.entries(resourceEnv)) body.push(`export ${name}=${shQuote(value)}`);
  } else {
    // The session's Project files and My files (filesOf, as a turn's): `termag
    // space put <file> <path>` with no space named saves to the first, `--mine`
    // to the second. Both are cleared first, for the same reason.
    const resumedFiles = filesOf(files);
    body.push('unset TERMAG_SPACE TERMAG_MY_FILES');
    if (resumedFiles && resumedFiles.project) body.push(`export TERMAG_SPACE=${shQuote(resumedFiles.project)}`);
    if (resumedFiles && resumedFiles.mine) body.push(`export TERMAG_MY_FILES=${shQuote(resumedFiles.mine)}`);
  }
  // The chat runner owns this session's space memory (space-memory.js): the box's hooks must not add it
  // again in the pane, as they don't in its headless turns.
  body.push('export TERMAG_SPACE_MEMORY_MANAGED=1');
  // A pane, as its resource says (telemetry-launch keeps the settings' kind), for the tools it runs.
  body.push('export TERMAG_SESSION_KIND=interactive');
  if (cdTo) body.push(`cd ${shQuote(cdTo)} || exit 1`);
  body.push(`exec ${[bin, ...argv].map(shQuote).join(' ')}`);
  body.push('');
  fsImpl.writeFileSync(file, body.join('\n'), { mode: 0o700 });
  if (typeof fsImpl.chmodSync === 'function') fsImpl.chmodSync(file, 0o700);
  return line;
}

/**
 * The interactive resume for a mode turnModeFor already decided.
 * bypassPermissions (an owner-ticked own attended tree) is a launcher that
 * cds to `cwd` — the directory that mode was decided on — and execs `bin`
 * with `--permission-mode bypassPermissions --resume <id>`. Nothing is typed
 * as a bare `claude`: the pane shell's cwd is not that directory.
 * Every other mode is the confined launcher: dontAsk or auto, the read-only
 * tool closure when the mode is dontAsk, empty strict MCP, disabled hooks,
 * user-only setting sources, and the scratch config dir. It cds to the same
 * directory when that directory is one this runner may name, so `--resume`
 * looks the session up there. Without one, it launches in the pane's cwd
 * and the caller does not move the transcript.
 * Returns null when the session id is not one this runner would resume, or
 * when a trusted resume has no absolute cwd or binary.
 */
function resumeLaunch({ home, stateDir = path.join(home, '.termag'), chatKey, sessionId, mode, bin = 'claude', cwd, backend = null, settings = null, appendPrompt = null, mcp = null, files = null, fsImpl = fs }) {
  if (!isSessionId(sessionId)) return null;
  // On a backend, the pane continues there, on the chat's model. The
  // session's frozen space-memory index (space-memory.js frozenPromptFor)
  // goes in as its turns pass it, byte for byte: `--resume` keeps no
  // appended system prompt, and the pane's hooks stay quiet (MANAGED_ENV).
  const argv = spaceMemory.withSpaceMemory(
    [...permissionArgs(mode, settings, mcp), ...(backend ? ['--model', claudeBackendModel(backend, settings)] : []), '--resume', sessionId],
    appendPrompt ? { appendPrompt } : null,
  );
  const resumeCwd = isResumeCwd(cwd) ? cwd : undefined;
  if (loadsCheckoutConfig(permissionModeFor(mode))) {
    const line = writeResumeLauncher({ home, stateDir, chatKey, bin, argv, cwd: resumeCwd, files, fsImpl });
    if (!line) return null;
    return { confined: false, configDir: null, cwd: resumeCwd, argv, line };
  }
  const configDir = prepareChatConfigDir(home, fsImpl, { at: path.join(stateDir, 'chat-config') });
  const line = writeResumeLauncher({ home, stateDir, chatKey, bin, argv, configDir, cwd: resumeCwd, files, fsImpl });
  if (!line) return null;
  return { confined: true, configDir, cwd: resumeCwd || null, argv, line };
}

function codexResumeLaunch({ home, stateDir, chatKey, sessionId, bin, cwd, codexHome, files, project, workstream, ergoProxy }) {
  // A local app server uses the chat's own threads and config even if the box
  // already has a shared Codex daemon. The TUI opens with checkout settings
  // disabled. Disable paste detection so tmux's /exit submits a command.
  const argv = ['resume', sessionId, '--no-daemon', '--no-alt-screen', '-s', 'danger-full-access', '-a', 'on-request',
    '-C', cwd, '-c', 'disable_paste_burst=true', '-c', `developer_instructions=${tomlString(CODEX_MEMORY_POLICY)}`,
    '-c', `projects={ ${tomlString(fs.realpathSync(cwd))} = { trust_level = "untrusted" } }`];
  // Here the TUI is the app server (no --remote bridge), so termag's telemetry
  // wrapper starts it, as the managed bridge starts `codex app-server`: the
  // wrapper adds the otel export overrides and reads TERMAG_PROJECT /
  // TERMAG_WORKSTREAM onto the resource. Where the box has no delivery it
  // execs Codex unchanged. The pane's destinations and names are validated
  // exactly as codex-session-start's are (codex-resource-env.js).
  const resourceEnv = codexResourceEnv({ project, workstream, files });
  const wrapped = fs.existsSync(AGENT_OTEL);
  const command = wrapped ? AGENT_OTEL : bin;
  const args = wrapped ? ['codex', '--', bin, ...argv] : argv;
  return writeResumeLauncher({
    home, stateDir, chatKey,
    bin: ergoProxy ? process.execPath : command,
    argv: ergoProxy ? [require.resolve('./codex-ergo'), ergoProxy.gateway, ergoProxy.tokenHelper, ergoProxy.agentConfig, command, ...args] : args,
    cwd, codexHome, resourceEnv,
  });
}

/** Split a stdout chunk into complete lines, carrying the unfinished tail. */
function splitLines(carry, chunk) {
  const text = carry + chunk;
  const parts = text.split('\n');
  const rest = parts.pop();
  return { lines: parts.filter(l => l.trim() !== ''), rest };
}

/** One stream-json line as an event, or null for anything that is not one. */
function parseEvent(line) {
  try {
    const ev = JSON.parse(line);
    return ev && typeof ev === 'object' && typeof ev.type === 'string' ? ev : null;
  } catch { return null; }
}

/**
 * The Claude Code CLI to run: the native install (~/.local/bin), else one on
 * PATH, else the newest nvm global. The agent runs under systemd, whose PATH
 * has no nvm, which is where boxes install Claude Code with npm.
 */
function resolveClaude({ home, env = process.env, exists = fs.existsSync, readdir = fs.readdirSync }) {
  if (env.TERMAG_CHAT_CLAUDE) return env.TERMAG_CHAT_CLAUDE;
  const native = path.join(home, '.local/bin/claude');
  if (exists(native)) return native;
  for (const dir of (env.PATH || '').split(':')) {
    if (dir && exists(path.join(dir, 'claude'))) return path.join(dir, 'claude');
  }
  const nvm = path.join(env.NVM_DIR || path.join(home, '.nvm'), 'versions/node');
  let versions = [];
  try { versions = readdir(nvm); } catch { /* no nvm */ }
  versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const v of versions) {
    const bin = path.join(nvm, v, 'bin/claude');
    if (exists(bin)) return bin;
  }
  return 'claude';
}

/**
 * The toolchain dirs ~/.zshrc puts on PATH, which a turn never gets: it starts
 * from the agent, not a login shell, and Claude Code's Bash tool resets PATH to
 * claude's own before every command, so `go`, `gofmt` and `cargo` were
 * "command not found" in chat and ask turns on boxes that have them. The same
 * dirs deploy/termag-claude-runner adds, in its order, each only where it
 * exists. Returns [dirs, the *_ROOT variables to set].
 */
function toolchainDirs(env, exists = fs.existsSync) {
  const home = env.HOME;
  if (!home) return [[], {}];
  const goenv = env.GOENV_ROOT || path.join(home, '.goenv');
  const pyenv = env.PYENV_ROOT || path.join(home, '.pyenv');
  const roots = {};
  if (exists(goenv)) roots.GOENV_ROOT = goenv;
  if (exists(pyenv)) roots.PYENV_ROOT = pyenv;
  const dirs = [path.join(home, '.cargo/bin'), path.join(pyenv, 'bin'), path.join(pyenv, 'shims'), path.join(goenv, 'bin'), path.join(goenv, 'shims')];
  return [dirs.filter(d => exists(d)), roots];
}

/**
 * The environment of a turn: the agent's, without the tmux variables (so the
 * box's status hooks, which key on the pane, post nothing for it), with the
 * box's toolchains on PATH (toolchainDirs) and the claude binary's own
 * directory first (an nvm install finds its node).
 */
function turnEnv(env, claudeBin, configDir, exists = fs.existsSync) {
  const next = { ...env };
  delete next.TMUX;
  delete next.TMUX_PANE;
  const [tools, roots] = toolchainDirs(env, exists);
  for (const [k, v] of Object.entries(roots)) if (!next[k]) next[k] = v;
  for (const d of tools) if (!(next.PATH || '').split(':').includes(d)) next.PATH = next.PATH ? `${d}:${next.PATH}` : d;
  const dir = path.dirname(claudeBin);
  if (dir && dir !== '.' && !(next.PATH || '').split(':').includes(dir)) next.PATH = `${dir}:${next.PATH || ''}`;
  if (configDir) next.CLAUDE_CONFIG_DIR = configDir;
  return next;
}

/**
 * A scratch config dir for the turn's `--setting-sources user`: it carries
 * only the gateway credential, never the owner's permission `allow` rules.
 *   settings.json     the owner's apiKeyHelper + env, nothing else
 *   projects          a symlink to ~/.claude/projects, so transcripts stay in
 *                     the usual place (history and resume read them there)
 *   .credentials.json a symlink to the owner's, for an OAuth login
 * Rebuilt each turn so a rotated credential is picked up. Returns the dir.
 * `at` puts it at that absolute path instead of `dir` under the home, and
 * `settingsOf` picks its settings.json from the owner's parsed settings
 * (an unattended Full access compact's: compactCredential).
 */
function prepareChatConfigDir(home, fsImpl = fs, { dir: name = '.termag/chat-config', at = null, linkProjects = true, settingsOf = ownerCredential } = {}) {
  const real = path.join(home, '.claude');
  const dir = at || path.join(home, name);
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (linkProjects) {
    fsImpl.mkdirSync(path.join(real, 'projects'), { recursive: true });
    linkInto(fsImpl, path.join(dir, 'projects'), path.join(real, 'projects'));
  }
  const creds = path.join(real, '.credentials.json');
  if (fsImpl.existsSync(creds)) linkInto(fsImpl, path.join(dir, '.credentials.json'), creds);
  let owner = {};
  try { owner = JSON.parse(fsImpl.readFileSync(path.join(real, 'settings.json'), 'utf8')); } catch { /* no owner settings */ }
  let gateway = {};
  // An empty scratch settings still confines reads.
  try { gateway = settingsOf(owner && typeof owner === 'object' && !Array.isArray(owner) ? owner : {}); } catch { /* none */ }
  // Beside it and renamed over it: a turn starting meanwhile reads the old file or the new one, never half of one.
  const settings = path.join(dir, 'settings.json');
  fsImpl.writeFileSync(`${settings}.tmp`, JSON.stringify(gateway), { mode: 0o600 });
  fsImpl.renameSync(`${settings}.tmp`, settings);
  return dir;
}

/** A confined turn's scratch settings: the owner's apiKeyHelper and env, nothing else. */
function ownerCredential(owner) {
  const out = {};
  for (const k of ['apiKeyHelper', 'env']) if (owner[k] != null) out[k] = owner[k];
  return out;
}

/**
 * The env an unattended Full access compact keeps of the owner's settings (compactCredential): the model and cache
 * keys termag delivers there for its Claude gateway (backend services/claudeGateway.ts gatewaySettings), and, with
 * telemetry, the telemetry keys (services/credentialDelivery.ts; deploy/termag-credentials TELEMETRY_KEYS) and the
 * exporter variables termag-credentials writes blank (TELEMETRY_BLANK), only while blank. The prompt cache TTL and
 * the compact window are among them, so the compact writes the cache its session reads. None says where a request
 * goes: the gateway's URL and Bedrock switches and the OTLP endpoint are the orchestrator's (compactRoutesOf).
 */
const COMPACT_ENV = /^(?:AWS_REGION|ANTHROPIC_MODEL|ANTHROPIC_SMALL_FAST_MODEL|ANTHROPIC_DEFAULT_(?:OPUS|SONNET|HAIKU)_MODEL|CLAUDE_CODE_AUTO_COMPACT_WINDOW|CLAUDE_CODE_(?:SUBAGENT_)?PROMPT_CACHE_TTL)$/;
const COMPACT_TELEMETRY_ENV = /^(?:CLAUDE_CODE_ENABLE_TELEMETRY|CLAUDE_CODE_ENHANCED_TELEMETRY_BETA|OTEL_(?:METRICS|LOGS|TRACES)_EXPORTER|OTEL_EXPORTER_OTLP_PROTOCOL|OTEL_METRICS_INCLUDE_SESSION_ID|OTEL_RESOURCE_ATTRIBUTES)$/;
const COMPACT_ENV_BLANK = /^OTEL_EXPORTER_OTLP_(?:(?:METRICS|LOGS|TRACES)_)?(?:HEADERS|CLIENT_KEY|CLIENT_CERTIFICATE)$|^OTEL_EXPORTER_OTLP_(?:METRICS|LOGS|TRACES)_(?:ENDPOINT|PROTOCOL)$/;

/** An http(s) URL with no credentials in it, as sent; null for anything else. */
function routeUrl(v) {
  if (typeof v !== 'string' || !v || v.length > 2048) return null;
  try {
    const u = new URL(v);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password ? v : null;
  } catch { return null; }
}

/**
 * Where an unattended Full access compact sends its requests and its telemetry, from the orchestrator's
 * `isolatedCompact` (routes/chat.ts): its Claude gateway's Bedrock URL and its OTLP endpoint, each null when it has
 * none. Never the box user's settings: they are any Full access turn's to write, and a planted URL there would get
 * the box's token and the whole transcript, and answer with the summary the session goes on from (Bugbot on #2357).
 */
function compactRoutesOf(sent) {
  const s = sent && typeof sent === 'object' && !Array.isArray(sent) ? sent : {};
  return { gateway: routeUrl(s.claudeGateway), otlp: routeUrl(s.otlpEndpoint) };
}

/** The owner's settings env (~/.claude/settings.json), or {}: the box user's to write, so read for comparison only. */
function ownerSettingsEnv(home, fsImpl = fs) {
  try {
    const owner = JSON.parse(fsImpl.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
    return owner && owner.env && typeof owner.env === 'object' && !Array.isArray(owner.env) ? owner.env : {};
  } catch { return {}; }
}

/** Two URLs the same but for trailing slashes. */
const sameRoute = (a, b) => typeof a === 'string' && typeof b === 'string' && a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '');
const TOOL_SEARCH_ON = /^(?:1|true|force)$/i;

/**
 * What an unattended Full access compact runs with (chat-compact-isolated-v1), or why it can't, from the
 * orchestrator's `sent` routes (compactRoutesOf) checked against the owner's settings env as termag delivered it
 * (`ownerEnv`; `env`, the turn's own, where the owner's has no such key):
 * - On Bedrock (`onBedrock`) only through termag's gateway: the owner's ANTHROPIC_BEDROCK_BASE_URL is the
 *   orchestrator's, as termag-credentials writes it, and this runner has its token helper (`helper`). A URL that
 *   differs is someone else's (Security Agent, Bugbot on #2357), and personal Bedrock signs with the AWS credential
 *   chain, whose config can name commands of the box user's (credential_process, awsAuthRefresh). Both are refused.
 * - Telemetry only to termag's collector, and only when the owner's endpoint is it: a box with a collector of its own
 *   sends none of its telemetry to termag (Devin on #2357), and a planted endpoint gets nothing.
 * - Tool search on: with it off a session's requests carry its MCP tools' schemas, which a compact with no MCP server
 *   can't, so it would miss the cache it is for (Devin on #2357). Refused.
 * Returns `{ gateway, otlp }`, each a URL or null, or `{ refused }`.
 */
function isolatedCompactPlan(ownerEnv, env, sent, { onBedrock = false, helper = null } = {}) {
  const routes = compactRoutesOf(sent);
  const pick = k => (Object.prototype.hasOwnProperty.call(ownerEnv, k) ? ownerEnv[k] : (env || {})[k]);
  const toolSearch = pick('ENABLE_TOOL_SEARCH');
  if ((toolSearch != null && toolSearch !== '' && !TOOL_SEARCH_ON.test(String(toolSearch))) || /^(?:1|true)$/i.test(String(pick('CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS') ?? ''))) {
    return { refused: 'tool search is off in this session, so its compact would carry other tools and miss its cache' };
  }
  if (onBedrock && !(routes.gateway && helper && sameRoute(pick('ANTHROPIC_BEDROCK_BASE_URL'), routes.gateway))) {
    return { refused: "this box's Claude is on Bedrock, but not through termag's gateway" };
  }
  return { gateway: onBedrock ? routes.gateway : null, otlp: routes.otlp && sameRoute(pick('OTEL_EXPORTER_OTLP_ENDPOINT'), routes.otlp) ? routes.otlp : null };
}

/**
 * An unattended Full access compact's scratch settings (chat-compact-isolated-v1). On termag's gateway (`helper`,
 * this runner's own token helper command, and `gateway`, the orchestrator's URL for it): that helper and the Bedrock
 * switches with that URL. With `otlp`, the orchestrator's OTLP endpoint and the owner's telemetry keys. Of the owner's
 * env, only COMPACT_ENV (and those telemetry keys), as strings. Never the owner's apiKeyHelper, gateway URL, endpoint,
 * hooks, status line, plugins or any other key: nobody is watching, and the box user's settings are any of its
 * processes' to write, a Full access turn's included. Nor any other env key: CLAUDE_CODE_PLUGIN_DIRS loads a plugin
 * (its hooks and MCP servers), and PATH, LD_PRELOAD or NODE_OPTIONS reach every command Claude starts. Without a
 * helper or a gateway it has no Bedrock route, so it uses the owner's linked login, or fails to authenticate.
 */
function compactCredential(owner, { helper = null, gateway = null, otlp = null } = {}) {
  const from = owner.env && typeof owner.env === 'object' && !Array.isArray(owner.env) ? owner.env : {};
  const env = {};
  for (const [k, v] of Object.entries(from)) {
    if (typeof v !== 'string') continue;
    if (COMPACT_ENV.test(k) || (otlp && (COMPACT_TELEMETRY_ENV.test(k) || (COMPACT_ENV_BLANK.test(k) && v === '')))) env[k] = v;
  }
  const onGateway = typeof helper === 'string' && helper && routeUrl(gateway);
  if (onGateway) Object.assign(env, { CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1', ANTHROPIC_BEDROCK_BASE_URL: gateway });
  if (otlp && routeUrl(otlp)) env.OTEL_EXPORTER_OTLP_ENDPOINT = otlp;
  return { ...(onGateway ? { apiKeyHelper: helper } : {}), ...(Object.keys(env).length ? { env } : {}) };
}

/** Point `link` at `target` (a symlink), replacing anything already there. */
function linkInto(fsImpl, link, target) {
  try {
    if (fsImpl.readlinkSync(link) === target) return;
    fsImpl.rmSync(link, { recursive: true, force: true });
  } catch { /* not a symlink or absent */ try { fsImpl.rmSync(link, { recursive: true, force: true }); } catch { /* absent */ } }
  fsImpl.symlinkSync(target, link);
}

/**
 * A subagent's own transcript, `<projects>/<slug>/<session>/subagents/agent-<id>.jsonl`,
 * under any slug: a rename moves the session's file (rehomeTranscript) and
 * leaves its folder where Claude Code wrote it. Null when none has it.
 */
function findSubagentTranscript(home, sessionId, agentId, { readdir = fs.readdirSync, exists = fs.existsSync } = {}) {
  if (!isSessionId(sessionId) || !isAgentId(agentId)) return null;
  const root = path.join(home, '.claude/projects');
  let dirs = [];
  try { dirs = readdir(root); } catch { return null; }
  for (const d of dirs) {
    const file = path.join(root, d, sessionId, 'subagents', `agent-${agentId}.jsonl`);
    if (exists(file)) return file;
  }
  return null;
}

/**
 * Move a session's transcript to the slug dir of `newCwd` so `--resume` finds
 * it after a rename moved the checkout. A no-op when it is already there or
 * there is no transcript yet.
 */
function rehomeTranscript(home, sessionId, newCwd, fsImpl = fs) {
  const file = findTranscript(home, sessionId, { readdir: fsImpl.readdirSync, exists: fsImpl.existsSync });
  if (!file) return;
  const newDir = path.join(home, '.claude/projects', slugForCwd(newCwd));
  if (path.dirname(file) === newDir) return;
  try {
    fsImpl.mkdirSync(newDir, { recursive: true });
    fsImpl.renameSync(file, path.join(newDir, `${sessionId}.jsonl`));
  } catch { /* leave it; --resume may miss, but the turn still runs */ }
}

/**
 * The conversation in a session's JSONL transcript, as the entries the
 * browser renders: user and assistant messages of the main thread, without
 * Claude Code's meta entries, except those a tool call added (a skill's
 * SKILL.md after its Skill call), which keep `isMeta` and the call's id so
 * the browser folds them into that call. Each entry keeps the stream-json
 * shape ({type, message, uuid}), so history and live events share one reducer.
 */
function messagePrompt(content) {
  content = spaceMemory.stripNotice(boxNotice.stripNotice(content));
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const texts = content.filter(p => p && p.type === 'text' && typeof p.text === 'string').map(p => p.text);
  return texts.length ? texts.join('\n') : null;
}

/**
 * What identifies a user message as a prompt: its text and its own images'
 * ids (a stored reference's, or the sha256 of inline bytes, as the image
 * store names them). A message may be images alone, so its text may be ''.
 * Null for a line that is only tool results: it is no prompt, and an
 * image-only prompt's '' must not match it.
 */
function messageIdentity(content) {
  content = spaceMemory.stripNotice(boxNotice.stripNotice(content));
  if (typeof content === 'string') return { text: content, images: [] };
  if (!Array.isArray(content)) return null;
  const text = messagePrompt(content);
  const images = content.filter(p => p && (p.type === 'image' || p.type === 'document') && p.source).map(p => imageId(p.source));
  if (text == null && !images.length) return null;
  return { text: text ?? '', images };
}

function imageId(source) {
  if (source.type === 'termag' && typeof source.id === 'string') return source.id;
  if (source.type === 'base64' && typeof source.data === 'string') {
    return crypto.createHash('sha256').update(Buffer.from(source.data, 'base64')).digest('hex');
  }
  return '';
}

/**
 * The uuid of the first user prompt in a transcript slice. A user line that
 * is only tool results is not a prompt, and a terminal turn is a different
 * uuid from the runner turn that happens to say the same words.
 */
function userPromptUuid(lines) {
  for (const raw of typeof lines === 'string' || lines == null ? String(lines || '').split('\n') : lines) {
    const line = String(raw);
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || e.type !== 'user' || e.isMeta || e.isSidechain || !e.message) continue;
    if (messageIdentity(e.message.content) == null) continue;
    if (typeof e.uuid === 'string' && USER_UUID_RE.test(e.uuid)) return e.uuid;
  }
  return null;
}

/**
 * An assistant message's prompt size, as its API call reported it: the
 * composer's context ring (frontend chat/contextUsage.ts) reads it from a
 * reopened chat's history as from a live turn. Only the input counts, and
 * only numbers; nothing when the transcript has none.
 */
function promptUsage(usage) {
  if (!usage || typeof usage !== 'object') return {};
  const out = {};
  for (const k of ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    if (Number.isFinite(usage[k])) out[k] = usage[k];
  }
  return Object.keys(out).length ? { usage: out } : {};
}

/**
 * An entry that is not conversation: a divider marking where the context
 * changed. capHistory keeps each one that falls before its cut ahead of the
 * kept tail. A Codex context snapshot is not one of these: only the newest
 * reading is meaningful (each session appends it last), so re-marking one from
 * the dropped prefix would put a stale fill in front of a current session.
 */
function isHistoryMarker(e) {
  return Boolean(e) && (e.type === 'context-cleared' || e.type === 'context-compacted');
}

/** The Codex context snapshot: a reading of the context, never something anyone said. */
function isContextSnapshot(e) {
  return Boolean(e) && e.type === 'system' && e.subtype === 'codex_context';
}

/**
 * The newest `max` entries, with every divider marker from before the cut
 * kept ahead of them (a `context-cleared` or `context-compacted`, a few bytes
 * each). They are where the context changed: without them a long session
 * after a clear reloads as one continuous conversation, and the browser's
 * since-cleared cost has no clear to count from. The Codex context snapshot
 * spends no slot and is never re-marked: it must never push a message out of a
 * bounded history, and a prefix snapshot is a reading of an earlier thread.
 */
function capHistory(entries, max = HISTORY_MAX_ENTRIES) {
  if (entries.length <= max) return entries;
  // Walk back from the newest entry, spending the budget on everything but the
  // snapshot, and cut where the (max + 1)th from the end starts. Markers
  // between that point and the kept tail stay in it, in their own order.
  let kept = 0;
  let cut = entries.length;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isContextSnapshot(entries[i])) continue;
    if (kept === max) { cut = i + 1; break; }
    kept++;
  }
  if (cut >= entries.length) return entries;
  const markers = entries.slice(0, cut).filter(isHistoryMarker);
  return [...markers, ...entries.slice(cut)];
}

/** A chat-history-before cursor: the session and byte offset of the line a page's first entry came from. */
function parseHistoryCursor(cursor) {
  const m = typeof cursor === 'string' ? /^([A-Za-z0-9-]{1,80}):(\d{1,15})$/.exec(cursor) : null;
  return m ? { sessionId: m[1], start: Number(m[2]) } : null;
}

// A chat-history delta cursor: the session its byte offset counts in, the
// offset the browser has read to, a hash of the bytes just before it (so a
// rewritten file is caught), and hashes of the undone clears and earlier
// sessions its entries were built with, which a change to is a whole read.
// v2: history's entries changed shape for the same lines (a /context answer is one now), so a cursor from
// before the update doesn't parse, and the browser's next read is a whole one, not a delta past lines it read as nothing.
// v3 also recovers the Codex context snapshot on a whole read.
// v4: a Codex context snapshot names its compaction threshold (`compactWindow`), so a cursor from before the
// update doesn't parse and the browser's next read is a whole one, not an empty delta that keeps its old reading.
const DELTA_CURSOR_RE = /^v4:([A-Za-z0-9-]{0,80}):(\d{1,15}):([0-9a-f]{0,12}):([0-9a-f]{0,12}):([0-9a-f]{0,12})$/;
const DELTA_TAIL_BYTES = 32;

/** A short stable hash of a small value the history was built with. */
function stateHash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);
}

/** The hash of the DELTA_TAIL_BYTES bytes of `file` before byte offset `offset`. */
function tailHash(file, offset) {
  if (!Number.isInteger(offset) || offset <= 0) return stateHash('');
  const from = Math.max(0, offset - DELTA_TAIL_BYTES);
  const buf = Buffer.alloc(offset - from);
  const fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buf, 0, buf.length, from); } finally { fs.closeSync(fd); }
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12);
}

/** The chat-history delta cursor a reply carries, for the browser's next refetch. */
function deltaCursor(sessionId, offset, tail, undone, earlier) {
  return `v4:${sessionId ?? ''}:${offset}:${tail}:${stateHash(undone)}:${stateHash(earlier)}`;
}

function parseDeltaCursor(cursor) {
  const m = typeof cursor === 'string' ? DELTA_CURSOR_RE.exec(cursor) : null;
  return m ? { sessionId: m[1] || null, offset: Number(m[2]), tail: m[3], undone: m[4], earlier: m[5] } : null;
}

/** Whether `at` still points at an offset of `file` the browser's entries end at. */
function cursorBoundaryHolds(file, at) {
  let size;
  try { size = fs.statSync(file).size; } catch { return false; }
  if (!Number.isSafeInteger(at.offset) || at.offset < 0 || at.offset > size) return false;
  if (at.offset > 0) {
    const prev = Buffer.alloc(1);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, prev, 0, 1, at.offset - 1); } finally { fs.closeSync(fd); }
    if (prev[0] !== 0x0a) return false;
  }
  return tailHash(file, at.offset) === at.tail;
}

/** A transcript line that begins a turn: something the person (or Claude Code for them) said, not a tool's result. */
function startsTurn(e) {
  if (!e || e.type !== 'user' || e.isMeta || e.isSidechain || e.isCompactSummary || !e.message) return false;
  return messageIdentity(e.message.content) != null;
}

/**
 * A message Claude took in while it worked, as the transcript keeps it: no
 * user line, only a `queued_command` attachment (the person's mid-turn
 * message from a live turn, or a background task's notification). As a user
 * entry under the uuid its live replay had, or null for anything else.
 */
function queuedCommandEntry(e) {
  const a = e && e.type === 'attachment' && !e.isSidechain ? e.attachment : null;
  if (!a || a.type !== 'queued_command' || a.commandMode !== 'prompt' || typeof a.prompt !== 'string' || !a.prompt) return null;
  const uuid = typeof a.source_uuid === 'string' ? a.source_uuid : (typeof e.uuid === 'string' ? e.uuid : undefined);
  return {
    type: 'user',
    uuid,
    // The line's own uuid is what transcript paging looks up, while `uuid` is what the
    // browser matches the live message by. A pager names `anchor` for the page before.
    ...(typeof e.uuid === 'string' && { anchor: e.uuid }),
    timestamp: typeof e.timestamp === 'string' ? e.timestamp : undefined,
    ...(/^\s*<task-notification>/.test(a.prompt) && { origin: { kind: 'task-notification' } }),
    // Taken in while a turn ran, so never a turn's own prompt (entriesBeforeTurn).
    queued: true,
    message: { role: 'user', content: a.prompt },
  };
}

/**
 * Whether a session line is one historyEntries makes an entry of (or, a
 * compaction's summary, folds into one), so a history read's budgets count
 * only those: a block of file-history snapshots must not fill a page.
 */
function isHistoryLine(e) {
  if (!e) return false;
  if (e.type === 'system' && e.subtype === 'compact_boundary') return true;
  if (contextUsageEntry(e)) return true;
  if (queuedCommandEntry(e)) return true;
  if ((e.type !== 'user' && e.type !== 'assistant') || e.isSidechain || !e.message) return false;
  if (e.isCompactSummary) return true;
  return !e.isMeta || (e.type === 'user' && typeof e.sourceToolUseID === 'string');
}

/**
 * Whether a session line is one the browser's history paging can start from:
 * an entry it draws as itself, under a uuid its next page can walk back from
 * (`firstUuid` on the browser side). A compaction's boundary and the summary
 * it left are drawn as one divider and no entry of their own, so a page
 * holding only those is not one `chat-history-before` can ask past, and the
 * line such a page left behind would be unreachable. A line that is no
 * `historyEntries` entry at all is never one either.
 */
function pageAnchor(e) {
  if (!e || e.type === 'system' || e.isCompactSummary) return false;
  const entry = queuedCommandEntry(e);
  if (entry) return typeof entry.uuid === 'string';
  if (!isHistoryLine(e)) return false;
  return typeof e.uuid === 'string';
}

/** A tool_use id: what a `tool_result` names the call it answers. */
const TOOL_USE_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;

/** Tool output as text, as the browser reads it (sdkChat.ts resultText): a string, or a content array's text parts. */
function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(p => (p && typeof p === 'object' && typeof p.text === 'string'
    ? p.text
    : p?.type === 'image' ? '[image]' : p?.type === 'document' ? '[PDF]' : '')).filter(Boolean).join('\n');
}

/**
 * Entries with every tool_result body over TOOL_RESULT_KEEP cut to its head,
 * and a `termag: {kind: 'tool-result', sessionId, uuid, toolUseId, chars}` on
 * the part, which chat-tool-result reads the whole body by (toolResult).
 * Applied after the images are stripped, so a result holding images is
 * measured as the references it now carries. `sessionId`: the session the
 * entries are from, which the read needs to find the line again.
 */
function trimToolResults(entries, sessionId) {
  if (!isSessionId(sessionId)) return entries;
  return entries.map(e => {
    if (!e || e.type !== 'user' || typeof e.uuid !== 'string' || !Array.isArray(e.message?.content)) return e;
    let changed = false;
    const content = e.message.content.map(part => {
      if (!part || part.type !== 'tool_result' || typeof part.tool_use_id !== 'string' || !TOOL_USE_ID_RE.test(part.tool_use_id)) return part;
      // Already a head with its reference (an earlier read trimmed it): its
      // content is the head, and counting that as the body would lose its chars.
      if (part.termag) return part;
      const text = toolResultText(part.content);
      if (text.length <= TOOL_RESULT_KEEP) return part;
      changed = true;
      return {
        ...part,
        content: `${text.slice(0, TOOL_RESULT_KEEP)}\n\n… (${text.length - TOOL_RESULT_KEEP} more characters)`,
        termag: { kind: 'tool-result', sessionId, uuid: e.uuid, toolUseId: part.tool_use_id, chars: text.length },
      };
    });
    return changed ? { ...e, message: { ...e.message, content } } : e;
  });
}

/**
 * `value` with every string over `max` cut to its head, and the same value
 * back (the same object) when nothing was over it. A tool_use's whole input is
 * walked: the call's own fields are short (command, file_path, description),
 * and what is long is a file's body or a prompt.
 */
function trimLongStrings(value, max = TOOL_RESULT_KEEP, depth = 0) {
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max)}\n… (${value.length - max} more characters)` : value;
  if (depth >= 8 || value == null || typeof value !== 'object') return value;
  let changed = false;
  const cut = v => { const t = trimLongStrings(v, max, depth + 1); if (t !== v) changed = true; return t; };
  const out = Array.isArray(value) ? value.map(cut) : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cut(v)]));
  return changed ? out : value;
}

/**
 * An assistant entry's tool_use calls with their inputs' long strings cut to
 * their heads (trimLongStrings): a `Write` carrying a whole file is one JSONL
 * line bigger than any first page, and dropped whole it takes its call, its
 * timing and its pairing with the result with it. There is no body to read a
 * tool_use's input back from (unlike a tool_result's: chat-tool-result), so
 * the input is cut, not referenced. The call's id and short fields stay.
 */
function trimToolUseInputs(entry, max = TOOL_RESULT_KEEP) {
  if (!entry || entry.type !== 'assistant' || !Array.isArray(entry.message?.content)) return entry;
  let changed = false;
  const content = entry.message.content.map(part => {
    if (!part || part.type !== 'tool_use' || !part.input || typeof part.input !== 'object') return part;
    const input = trimLongStrings(part.input, max);
    if (input === part.input) return part;
    changed = true;
    return { ...part, input };
  });
  return changed ? { ...entry, message: { ...entry.message, content } } : entry;
}

/**
 * A session file's lines as the browser's history entries. `sidechain`: a
 * subagent's own file, whose every line is a sidechain's (subagentHistory);
 * a session's sidechain lines (an older Claude Code's) stay out of its own.
 * `events`: the read that made `jsonl` already parsed its lines (historyTail's
 * `parsed`), so they are not parsed a second time; one that does not line up
 * with `jsonl` is ignored, and a line it did not parse (a small one read
 * without `keeps`) is parsed here.
 */
const CONTEXT_CATEGORIES_MAX = 40;

/**
 * A `/context` answer as Claude Code stores it: a `system` line, subtype `local_command`, with the markdown
 * in its content and the numbers in `contextUsage` ({ model, total_tokens, raw_max_tokens, percentage, categories:
 * [{ name, tokens, kind }] }; Claude Code 2.1.327). As a history entry (`context-usage`) for the context ring's
 * breakdown on a reopened chat, re-validated: the browser draws only what parses. Null for any other line.
 */
function contextUsageEntry(e) {
  if (!e || e.type !== 'system' || e.subtype !== 'local_command' || !e.contextUsage || typeof e.contextUsage !== 'object') return null;
  const u = e.contextUsage;
  const n = v => (Number.isFinite(v) && v >= 0 ? v : null);
  const str = (v, max) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
  const categories = (Array.isArray(u.categories) ? u.categories : []).slice(0, CONTEXT_CATEGORIES_MAX)
    .map(c => (c && typeof c === 'object' && str(c.name, 80) && n(c.tokens) != null ? { name: c.name, tokens: c.tokens, kind: str(c.kind, 20) } : null))
    .filter(Boolean);
  if (categories.length === 0) return null;
  const at = typeof e.timestamp === 'string' ? e.timestamp : null;
  return {
    type: 'context-usage',
    uuid: typeof e.uuid === 'string' ? e.uuid : undefined,
    at,
    timestamp: at || undefined,
    usage: { model: str(u.model, 120), totalTokens: n(u.total_tokens), maxTokens: n(u.raw_max_tokens), percentage: n(u.percentage), categories },
  };
}

/**
 * Claude Code's answer to the turn's get_context_usage (chat-turn.js) as the context ring's breakdown: its
 * categories (system prompt, tools, MCP, agents, memory files, skills, messages, the autocompact buffer, free space),
 * the totals and what the messages are made of. The answer itself is about 70 KB (every tool, skill and agent by
 * name); this keeps about 1 KB, re-validated, as `context-usage` entries are. Null for anything else.
 */
function contextBreakdownOf(r) {
  if (!r || typeof r !== 'object' || !Array.isArray(r.categories)) return null;
  const n = v => (Number.isSafeInteger(v) && v >= 0 ? v : null);
  const str = (v, max) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null);
  const categories = r.categories.slice(0, CONTEXT_CATEGORIES_MAX)
    .map(c => (c && typeof c === 'object' && str(c.name, 80) && n(c.tokens) != null ? { name: c.name, tokens: c.tokens, kind: str(c.kind, 20), ...(str(c.id, 40) ? { id: c.id } : {}) } : null))
    .filter(Boolean);
  if (categories.length === 0) return null;
  // Claude Code's names, or this function's own (a record's `context`, read again).
  const raw = r.messageBreakdown && typeof r.messageBreakdown === 'object' ? r.messageBreakdown : null;
  const kept = !raw && r.messages && typeof r.messages === 'object' ? r.messages : null;
  const m = raw || (kept && { toolCallTokens: kept.toolCalls, toolResultTokens: kept.toolResults, attachmentTokens: kept.attachments, assistantMessageTokens: kept.assistant, userMessageTokens: kept.user });
  return {
    model: str(r.model, 120), totalTokens: n(r.totalTokens), maxTokens: n(r.maxTokens),
    percentage: Number.isFinite(r.percentage) && r.percentage >= 0 ? r.percentage : null,
    autoCompactThreshold: r.isAutoCompactEnabled === false ? null : n(r.autoCompactThreshold),
    categories,
    ...(m ? { messages: { toolCalls: n(m.toolCallTokens), toolResults: n(m.toolResultTokens), attachments: n(m.attachmentTokens), assistant: n(m.assistantMessageTokens), user: n(m.userMessageTokens) } } : {}),
  };
}

/** A turn log's get_context_usage answer as the event the browser gets; one that failed says only that. Null for any other line. */
function contextBreakdownEvent(ev) {
  if (!isContextReply(ev)) return null;
  const b = ev.response.subtype === 'success' ? contextBreakdownOf(ev.response.response) : null;
  return b ? { type: 'context-breakdown', ...b } : { type: 'context-breakdown', unavailable: true };
}

/** A turn log's newest breakdown (contextBreakdownEvent), for its record; null with none. */
function latestBreakdownIn(log) {
  let out = null;
  for (const line of String(log || '').split('\n')) {
    if (!line.includes('"control_response"') || !line.includes('termag-context-')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    const b = contextBreakdownEvent(ev);
    if (b && !b.unavailable) out = b;
  }
  if (!out) return null;
  const { type: _type, ...breakdown } = out;
  return breakdown;
}

function historyEntries(jsonl, max = HISTORY_MAX_ENTRIES, { sidechain = false, report = null, events = null } = {}) {
  const lines = jsonl.split('\n').filter(line => line.trim());
  // One event per line or nothing: a list that does not line up is not trusted.
  const parsed = Array.isArray(events) && events.length === lines.length ? events : null;
  let out = [];
  let context = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Never more than twice the cap held at once: an 8 MiB tail of small lines is a lot of entries.
    if (out.length >= 2 * max) {
      out = capHistory(out, max);
      if (report) report.cut = true;
    }
    let e = parsed ? parsed[i] : undefined;
    if (e == null) { try { e = JSON.parse(line); } catch { continue; } }
    // A /compact's boundary is where the context was compacted: the browser draws it as a divider.
    if (e && e.type === 'system' && e.subtype === 'compact_boundary') {
      context = null;
      const pre = e.compactMetadata?.preTokens ?? e.compact_metadata?.pre_tokens ?? null;
      const at = typeof e.timestamp === 'string' ? e.timestamp : null;
      out.push({ type: 'context-compacted', uuid: typeof e.uuid === 'string' ? e.uuid : undefined, at, timestamp: at || undefined, preTokens: Number.isFinite(pre) ? pre : null });
      continue;
    }
    if (e?.type === 'system' && e.subtype === 'codex_context') {
      context = { type: 'system', subtype: 'codex_context', tokens: e.tokens, window: e.window, model: e.model,
        ...(e.compactWindow === null || compactWindowOk(e.compactWindow) ? { compactWindow: e.compactWindow } : {}) };
      continue;
    }
    const queued = queuedCommandEntry(e);
    if (queued) { out.push(queued); continue; }
    // A /context answer: the context ring's breakdown, which a reopened chat had no other way to get.
    const usage = contextUsageEntry(e);
    if (usage) { out.push(usage); continue; }
    if (!e || (e.type !== 'user' && e.type !== 'assistant')) continue;
    if ((e.isSidechain && !sidechain) || !e.message) continue;
    // The summary a compaction leaves is Claude's next context, not something anyone said.
    // Its uuid is what the compact turn's record names (userPromptUuid), so the
    // boundary carries it: the browser pins that turn's cost to the divider.
    if (e.isCompactSummary) {
      const boundary = out[out.length - 1];
      if (boundary && boundary.type === 'context-compacted' && !boundary.summaryUuid && typeof e.uuid === 'string') boundary.summaryUuid = e.uuid;
      continue;
    }
    const toolMeta = e.isMeta && e.type === 'user' && typeof e.sourceToolUseID === 'string';
    if (e.isMeta && !toolMeta) continue;
    out.push({
      type: e.type,
      uuid: typeof e.uuid === 'string' ? e.uuid : undefined,
      timestamp: typeof e.timestamp === 'string' ? e.timestamp : undefined,
      ...(toolMeta && { isMeta: true, sourceToolUseID: e.sourceToolUseID }),
      ...(e.isSynthetic || e.isVisibleInTranscriptOnly || e.parent_tool_use_id ? { cliHidden: true } : {}),
      ...(e.queued === true && { queued: true }),
      // A steering line is already its own transcript line (Codex writes one): a pager names it, while
      // a Claude queued_command's `uuid` is its live source uuid, so only its own `anchor` is a line.
      ...(e.queued === true && typeof e.uuid === 'string' && { anchor: e.uuid }),
      // A user-role line Claude Code wrote itself (a background task's notification): never the person's bubble.
      ...(typeof e.origin?.kind === 'string' && { origin: { kind: e.origin.kind } }),
      message: {
        id: typeof e.message.id === 'string' ? e.message.id : undefined,
        role: e.message.role,
        // `<synthetic>` marks a message Claude Code wrote itself (a refused command), not the model.
        ...(typeof e.message.model === 'string' && { model: e.message.model }),
        content: e.type === 'user' ? spaceMemory.stripNotice(boxNotice.stripNotice(e.message.content)) : e.message.content,
        ...(e.type === 'assistant' && promptUsage(e.message.usage)),
      },
    });
  }
  // report.cut: the cap left older entries out.
  if (report && out.length > max) report.cut = true;
  // Pushed before the cap, so capHistory keeps the latest snapshot (context is
  // overwritten by each reading) without its spending a message's slot.
  if (context) out.push(context);
  const entries = capHistory(out, max);
  return entries;
}

/**
 * Whether a repo chat's checkout is there: HEAD resolves to a commit. A box
 * that clones in the pane types the checkout ahead of everything else and
 * the project is set up at once, so a first turn must wait for this; an
 * empty project's dir is a fresh `git init` with no commit and asks for no
 * checkout.
 */
async function checkoutReady(cwd, execFile) {
  try {
    await execFile('git', ['-C', cwd, 'rev-parse', '--verify', '-q', 'HEAD^{commit}'], { timeout: 5000 });
    return true;
  } catch { return false; }
}

/**
 * `owner/name` for a GitHub https or ssh remote, lowercased; null otherwise.
 * An optional userinfo (`https://user:secret@github.com/...`) is ignored:
 * `url.insteadOf` rewrites a remote that way, and the rewrite must not hide
 * which repository the URL names.
 */
function githubSlug(url) {
  if (typeof url !== 'string') return null;
  const m = /^(?:https:\/\/(?:[^@/\s]+@)?github\.com\/|ssh:\/\/(?:[^@/\s]+@)?github\.com\/|git@github\.com:)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

/**
 * A pull-request head: GitHub's refs/pull/<n>/head, the runner's fetch of it
 * (refs/remotes/<remote>/pr/<n> or the abbrev <remote>/pr/<n>), or the same
 * fetch spelled pull/<n>/head. The remote itself may contain '/'
 * (`team/upstream`), so a segment may be a remote *and* a path: match one or
 * more segments before `pr`/`pull` (Cursor Security, PR 2625). The merge refs
 * git records for those fetch refspecs (refs/heads/pr/<n> and
 * refs/heads/pull/<n>/head) count too, so the remote's shape cannot hide a
 * pull head from the check.
 */
function isPullRef(name) {
  return /^refs\/pull\/\d+\/head$/.test(name)
    || /^refs\/remotes\/(?:[^/]+\/)+pr\/\d+$/.test(name)
    || /^refs\/remotes\/(?:[^/]+\/)+pull\/\d+\/head$/.test(name)
    || /^(?:[^/]+\/)+pr\/\d+$/.test(name)
    || /^(?:[^/]+\/)+pull\/\d+\/head$/.test(name)
    || /^refs\/heads\/pr\/\d+$/.test(name)
    || /^refs\/heads\/pull\/\d+\/head$/.test(name);
}

/** True when both URLs name one repository. A GitHub slug wins over the raw string. */
function sameRepository(originUrl, upstreamUrl) {
  if (typeof originUrl !== 'string' || typeof upstreamUrl !== 'string') return false;
  const origin = githubSlug(originUrl);
  const upstream = githubSlug(upstreamUrl);
  if (origin || upstream) return origin != null && origin === upstream;
  const norm = (u) => u.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  return norm(originUrl) !== '' && norm(originUrl) === norm(upstreamUrl);
}

/** A pull head as git records it in `branch.<n>.merge` for GitHub's fetch refspecs. */
function isPullMergeRef(name) {
  return /^refs\/pull\/\d+\/head$/.test(name)
    || /^refs\/heads\/pr\/\d+$/.test(name)
    || /^refs\/heads\/pull\/\d+\/head$/.test(name);
}

/**
 * The branch part of a tracking name once its known remote is stripped, or
 * null when the name is not under that remote. `<remote>/<branch>` is the
 * abbreviated upstream git reports, but the full `refs/remotes/<remote>/<branch>`
 * shape is accepted too.
 */
function trackingBranchAfter(remote, name) {
  if (!remote || typeof name !== 'string') return null;
  for (const prefix of [`refs/remotes/${remote}/`, `${remote}/`]) {
    if (name.startsWith(prefix)) return name.slice(prefix.length);
  }
  return null;
}

/**
 * The branch's upstream is a pull-request ref, by its tracking name or its
 * configured merge ref. The remote is stripped whole before the branch is
 * read: `<remote>/<branch>` is ambiguous when both may contain slashes, so
 * the resolved remote from readCheckoutFacts is authoritative and only the
 * remaining branch is tested for the canonical pull shapes. Without it, the
 * broad shape is all there is to go on (Devin, PR 2625).
 */
function upstreamIsPull(facts) {
  const remote = typeof facts.upstreamRemote === 'string' ? facts.upstreamRemote : '';
  if (remote && !remote.startsWith('-')) {
    const branch = trackingBranchAfter(remote, facts.upstreamRef || '');
    if (branch != null && (/^pr\/\d+$/.test(branch) || /^pull\/\d+\/head$/.test(branch))) return true;
    return isPullMergeRef(facts.upstreamMerge || '');
  }
  return isPullRef(facts.upstreamRef || '') || isPullRef(facts.upstreamMerge || '');
}

/**
 * Whether this checkout is the repository's own tree. A pull-request or fork
 * workstream is not, including after a later commit: bypassPermissions would
 * run its apiKeyHelper, hooks and .mcp.json as the box user.
 *
 * The project's own tree is an attached branch whose upstream is this
 * repository and a `refs/heads/*` ref. The main worktree is not that by
 * itself: `git fetch origin pull/<n>/head:<local>` then checkout leaves no
 * marker and no upstream, and that chat stays read-only. A branch-off also
 * needs `termagCheckout` `own`. A `pr` or `fork` marker stays refused.
 * Another ref that merely points at the same commit does not count, and is
 * not consulted: a pull ref sharing main's commit must not lock the main
 * chat. Not a git checkout, and a git checkout with no origin: nothing was
 * checked out from a pull request, so the owner's tick stands. A
 * pull-request or fork marker, and a pull upstream, still refuse. A git
 * checkout whose branch cannot be read is not its own tree. A branch with
 * no upstream counts in the main worktree when git's reflog says it was
 * created on a branch of origin and its startup config is still that
 * branch's (originStartOf): what the check guards is .claude/, .mcp.json
 * and .pi/ from someone else loading under bypassPermissions, and a missing
 * upstream was only a proxy for that. A linked worktree gets the same on
 * its `own` branch, which includes one the session made there off the
 * worktree's own branch, the main worktree's current same-repo branch, or
 * origin's default branch (bornInOwnWorktree + bornStartOf, marked by
 * readCheckoutFacts). A worktree's branch nothing attests, an ask's clone,
 * a pull head fetched into a local branch, a branch started off another of
 * origin's branches, and one that changed its startup config still need an
 * upstream.
 */
function sameRepoHeadsUpstream(facts) {
  const merge = facts.upstreamMerge;
  if (typeof merge !== 'string' || !/^refs\/heads\/.+/.test(merge)) return false;
  // The canonical merge shapes only: an ordinary branch such as
  // `refs/heads/release/pr/123` is not a pull head (Devin, PR 2625).
  if (isPullMergeRef(merge)) return false;
  return sameRepository(facts.originUrl, facts.upstreamUrl);
}

function checkoutOwnTree(facts) {
  return ownTreeRefusal(facts) === null;
}

/**
 * Why a checkout is not the repository's own tree (checkoutOwnTree), in
 * words for the person, or null when it is. A turn that asked for an open
 * mode and drops to dontAsk says this (turn-start's `readOnly`, and an ask's
 * reply), so a read-only turn is never silent.
 */
function ownTreeRefusal(facts) {
  if (!facts) return null;
  if (facts.repo === false) return memberRefusal(facts.members);
  if (facts.unreadable) return 'the checkout could not be read';
  if (!facts.branch) return 'HEAD is detached';
  const foreign = foreignSourceRefusal(facts);
  if (foreign) return foreign;
  // No origin: a project with no repository. It is a git init, often with a
  // commit, so the missing-directory case above does not cover it. The
  // owner's tick is enough. A pull-request or fork workstream, and a pull
  // upstream, were already refused.
  if (!facts.originUrl) return null;
  // A branch that tracks nothing, started on a branch of origin in the
  // project's own clone (`git switch -c <b>` off main), whose startup config
  // is still origin's: the session's own working branch.
  // A linked worktree's own branch (marked by termag, or made there by the
  // session, readCheckoutFacts) gets the same.
  if (!facts.upstreamRef && !facts.upstreamMerge && (facts.mainWorktree === true || facts.checkout === 'own') && facts.startedOnOrigin) return null;
  if (!facts.upstreamRef && !facts.upstreamMerge && facts.configChanged) {
    return `branch ${plain(facts.branch)} tracks none of origin's branches, and its startup config differs from ${plain(facts.configChanged.ref)} (${changedList(facts.configChanged.files)})`;
  }
  if (!sameRepoHeadsUpstream(facts)) {
    return facts.upstreamRef || facts.upstreamMerge
      ? `branch ${plain(facts.branch)} tracks ${plain(facts.upstreamRef || facts.upstreamMerge)}, not a branch of origin`
      : `the checkout has an origin but branch ${plain(facts.branch)} tracks none of its branches`;
  }
  if (facts.mainWorktree === true || facts.checkout === 'own') return null;
  return 'it is a worktree not marked as the project\'s own';
}

/**
 * A path, ref or branch name with its backticks and angle brackets dropped:
 * git allows both in ref names, and a backtick would open a command span in
 * the fix while `</termag-box-notice>` would close the notice early.
 */
function plain(s) {
  return String(s).replace(/[`<>]/g, '');
}

/**
 * A branch or ref name as one shell word for a fix's command: git allows
 * ; | & $ ( ) and quotes in ref names, so anything past a plain charset is
 * single-quoted. Backticks are dropped first (plain) so the chip stays one span.
 */
function shellRef(s) {
  const p = plain(s);
  return /^[A-Za-z0-9._\/@+-]+$/.test(p) ? p : shQuote(p);
}

/**
 * Where a restore fix takes startup-config files from: the exact commit the
 * check compared with (configChanged.commit, a merge-base or a verified
 * commit), never the named ref's tip, which moves on when origin does and
 * may hold other contents (Devin, PR 2010). `{ label, source }`; the ref
 * alone only for facts from before the commit was carried.
 */
function restoreSource(changed) {
  const ref = plain(changed.ref);
  const commit = typeof changed.commit === 'string' && /^[0-9a-f]{40,64}$/.test(changed.commit) ? changed.commit : '';
  if (!commit) return { label: `${ref} has them`, source: shellRef(changed.ref) };
  const short = commit.slice(0, 12);
  return { label: ref === short ? `commit ${short} has them` : `commit ${short} (where this branch meets ${ref}) has them`, source: commit };
}

/** Startup-config files for a reason or a fix: the first three, and how many more. */

function changedList(files) {
  const list = Array.isArray(files) ? files.map(plain) : [];
  return list.length > 3 ? `${list.slice(0, 3).join(', ')} and ${list.length - 3} more` : list.join(', ');
}

/**
 * What gives a read-only checkout its tools back, run by the person in a
 * terminal on the box (the turn itself has no shell), or null where the
 * refusal is the point: a pull-request or fork checkout, another repository.
 * Two ways out are the person's own say-so, never taken for them: a `pr`
 * mark on a branch git's reflogs say was made in this worktree off its own
 * branch (prMarkBornHere: the old backfill's mistake), and a linked
 * worktree's branch nothing attests, which can go back to the worktree's own
 * branch or be marked by the person who knows it is theirs.
 */
function readOnlyFix(facts) {
  if (!facts || facts.repo === false || facts.unreadable || !facts.originUrl) return null;
  if (!facts.branch) return 'switch the checkout back to a branch (`git switch <branch>`)';
  const b = plain(facts.branch);
  const qb = shellRef(facts.branch);
  const origin = githubSlug(facts.originUrl);
  const upstream = githubSlug(facts.upstreamUrl);
  const otherRepo = origin && upstream && upstream !== origin;
  if (facts.checkout === 'pr' && facts.prMarkBornHere && !facts.fork && !upstreamIsPull(facts) && !otherRepo) {
    return `git's reflogs say branch ${b} was made in this worktree from ${plain(facts.prMarkBornHere)}, not fetched from a pull request; if it is your own work, clear termag's pull-request mark with \`git config --unset branch.${qb}.termagCheckout\``;
  }
  if (facts.checkout === 'pr' && facts.prRestore && !facts.fork && !upstreamIsPull(facts) && !otherRepo) {
    const { label, source } = restoreSource(facts.prRestore);
    return `git's reflogs say branch ${b} was made in this worktree, but its startup config differs from where it started: put ${changedList(facts.prRestore.files)} back as ${label} (\`git restore --source=${source} --staged --worktree -- <file>\`, deleting a new one, then commit that if branch ${b} had committed the change); the next turn then says how to clear termag's pull-request mark`;
  }
  if (facts.checkout === 'pr' || facts.checkout === 'fork' || facts.fork || upstreamIsPull(facts)) return null;
  if (otherRepo) return null;
  // A linked worktree's branch that nothing attests stays refused whatever
  // its upstream (ownTreeRefusal), so a push or set-upstream alone won't help.
  if (facts.mainWorktree !== true && facts.checkout !== 'own' && facts.configChanged) {
    // Made on a trusted start whose startup config it no longer has
    // (bornStartOf): putting the files back is what lets the runner mark it
    // own next turn. Marking it by hand, with an upstream, would load the
    // changed config, so that is offered only as the person's own choice
    // (Bugbot, PR 2010).
    const { label, source } = restoreSource(facts.configChanged);
    return `put ${changedList(facts.configChanged.files)} back as ${label} (\`git restore --source=${source} --staged --worktree -- <file>\`, deleting a new one, then commit that if branch ${b} had committed the change), or, only if those changes are yours and should load, mark it as the project's own with \`git config branch.${qb}.termagCheckout own\`${facts.upstreamRef || facts.upstreamMerge ? '' : ` and push it with \`git push -u origin ${qb}\``}`;
  }
  if (facts.mainWorktree !== true && facts.checkout !== 'own') {
    // The `own` mark satisfies the worktree's provenance, not the separate
    // origin requirement: a branch started at a commit id or fetched into
    // one has no origin-start evidence (originStartOf), so it needs an
    // upstream too.
    const mark = facts.markNeedsUpstream
      ? `if branch ${b} is your own work and not from a pull request, mark it as the project's own with \`git config branch.${qb}.termagCheckout own\` and give it an upstream on origin with \`git push -u origin ${qb}\``
      : `if branch ${b} is your own work and not from a pull request, mark it as the project's own with \`git config branch.${qb}.termagCheckout own\``;
    return facts.worktreeOwnBranch
      ? `switch this worktree back to its own branch (\`git switch ${shellRef(facts.worktreeOwnBranch)}\`) and start new branches there from origin (\`git switch -c <branch> origin/<base>\`), or, ${mark}`
      : mark;
  }
  if (sameRepoHeadsUpstream(facts)) return null;
  const set = `\`git branch --set-upstream-to=origin/<base> ${qb}\``;
  if (facts.configChanged && !facts.upstreamRef && !facts.upstreamMerge) {
    const { label, source } = restoreSource(facts.configChanged);
    return `put ${changedList(facts.configChanged.files)} back as ${label} (\`git restore --source=${source} --staged --worktree -- <file>\`, deleting a new one), or, if those changes are yours, push branch ${b} with \`git push -u origin ${qb}\``;
  }
  return facts.upstreamRef || facts.upstreamMerge
    ? `point branch ${b} at a branch of origin: ${set}`
    : `give branch ${b} an upstream on origin: push it with \`git push -u origin ${qb}\`, or ${set}`;
}

/**
 * What a read-only turn's message tells the model (box-notice.js puts it
 * ahead of the person's text, never in the system prompt): which tools are
 * gone, and that termag took them, so it says why instead of reporting
 * ToolSearch, MCP or Bash as broken.
 */
function readOnlyNotice(readOnly, fix, tools, mcpServers = []) {
  const missing = mcpServers.length
    ? `no shell, no edits; MCP only from ${mcpServers.join(', ')}, and only the tools termag allows for reading`
    : 'no shell, no edits, no MCP servers, no ToolSearch';
  return [
    `termag runs this turn read-only: only ${tools.join(', ')} exist (${missing}), because ${readOnly}.`,
    'This is termag\'s checkout check, not a broken tool, so don\'t retry the missing ones.',
    fix
      ? `If the person asked for more than reading, tell them that first, and the fix: ${fix}. The turn after that gets every tool again.`
      : 'If the person asked for more than reading, tell them that first, and why.',
  ].join(' ');
}

/**
 * Why a branch came from someone other than the project (a pull request, a
 * fork, a pull ref, another repository), or null.
 */
function foreignSourceRefusal(facts) {
  if (facts.checkout === 'pr' || facts.checkout === 'fork') return `branch ${plain(facts.branch)} was checked out from a ${facts.checkout === 'pr' ? 'pull request' : 'fork'}`;
  if (facts.fork) return `branch ${plain(facts.branch)} tracks a fork`;
  if (upstreamIsPull(facts)) return `branch ${plain(facts.branch)} tracks a pull-request ref`;
  const origin = githubSlug(facts.originUrl);
  const upstream = githubSlug(facts.upstreamUrl);
  if (origin && upstream && upstream !== origin) return `branch ${plain(facts.branch)} tracks another repository`;
  return null;
}

/**
 * A directory that is no checkout, such as a multi-repo workstream's root:
 * the owner's tick stands unless a repository
 * under it came from a pull request or a fork, or could not be read. The
 * turn runs in the root, but its agent works in each repository, the PR's
 * tree included. Only that is refused: before multi-repo PR checkouts, a
 * member on a detached HEAD or with no upstream kept the tick, and still does.
 */
function memberRefusal(members) {
  for (const m of members || []) {
    const why = m.unreadable ? 'the checkout could not be read' : foreignSourceRefusal(m);
    if (why) return `${m.name}: ${why}`;
  }
  return null;
}

async function gitOut(execFile, cwd, args) {
  const { stdout } = await execFile('git', ['-C', cwd, ...args], { timeout: 5000 });
  return String(stdout || '');
}

/**
 * A remote's URL: its first configured one when that names a GitHub
 * repository, else as `git remote get-url` expands insteadOf; throws when it
 * has none. A box's GitHub broker rewrite (insteadOf, in /etc/gitconfig)
 * turns every GitHub remote into the broker's, where githubSlug reads no
 * repository and a fork's upstream would not count as a fork. An alias such
 * as `gh:owner/name` names its repository only once expanded.
 */
async function remoteUrl(execFile, cwd, remote) {
  let configured = '';
  try {
    configured = (await gitOut(execFile, cwd, ['config', '--get-all', `remote.${remote}.url`])).split('\n')[0].trim();
  } catch { /* no url configured: get-url says what git uses */ }
  if (githubSlug(configured)) return configured;
  return (await gitOut(execFile, cwd, ['remote', 'get-url', remote])).trim() || null;
}

/**
 * An ask thread's clone (inAskClone): its `ask` branch is created from the
 * base it was seeded with, and a run may add an origin whose main contains
 * that base. #940 keeps such a clone read-only (askCloneRecovery), so a
 * start on origin never counts there. Under any state folder (state-dir.js), not
 * only ~/.termag: a broader match only takes the start away.
 */
const ASK_CLONE_GIT_DIR = /\/subagent\/threads\/[^/]+\/repo\/\.git$/;

/**
 * What Claude Code and pi load from a checkout as they start, before any
 * permission check sees a tool call: Claude's .claude/ (settings.json and
 * settings.local.json with their apiKeyHelper, env, hooks and allow rules,
 * and the hook scripts, agents, commands and skills kept beside them),
 * .mcp.json's server commands, and pi's .pi/ (settings, extensions, MCP).
 * Any directory's, since a turn may start below the repository's top. The
 * bare .claude and .pi entries name the directory itself, so a symlink or
 * gitlink put in its place (which the /** globs never list) counts too.
 */
const STARTUP_CONFIG_PATHS = [':(top,glob)**/.claude/**', ':(top,glob)**/.claude', ':(top,glob)**/.mcp.json', ':(top,glob)**/.pi/**', ':(top,glob)**/.pi'];
/**
 * What Codex loads from its cwd beyond that, whatever the trust (codex-app.js's header): the checkout's skills
 * (`.agents/skills`, `.codex/skills`, their descriptions in the instructions) and AGENTS.md, any directory's. A branch
 * with no upstream vouches for these only when they too are origin's (originStartOf `codexChanged`), else a Codex
 * turn is refused there (codexTreeRefusal); a Claude or pi turn doesn't load them, so they don't refuse one.
 */
const CODEX_STARTUP_PATHS = [':(top,glob)**/.agents/**', ':(top,glob)**/.agents', ':(top,glob)**/.codex/**', ':(top,glob)**/.codex', ':(top,glob)**/AGENTS.md'];

/**
 * Directories an install writes (`npm install`, `pip install`): a gitignored file under one is an
 * artifact, not this checkout's startup config, and an install rewrites them on every branch. Named
 * here rather than derived from .gitignore: a rule that ignores `.claude/` or `.agents/` wholesale
 * must still count what a turn would load from it.
 */
const INSTALL_DIRS = new Set(['node_modules', 'bower_components', '.venv', 'venv', 'virtualenv', 'site-packages', '__pycache__', '.tox']);

// A wake grants another Full turn without a new send. Bind it to the checked-out commit and the effective Git
// configuration, and hash startup files from disk even when Git would ignore them or skip a stat check.
async function codexWakeCheckoutIdentity(cwd) {
  const git = args => gitOut(execFileAsync, cwd, ['-c', 'core.fsmonitor=false', ...args]);
  const startupPaths = [...CODEX_STARTUP_PATHS, ':(top,glob)**/AGENTS.override.md'];
  const installExcludes = [...INSTALL_DIRS].map(dir => `--exclude=${dir}/`);
  const [rootLine, gitDirLine, branch, commit, config, tracked, untracked] = await Promise.all([
    git(['rev-parse', '--show-toplevel']),
    git(['rev-parse', '--absolute-git-dir']),
    git(['symbolic-ref', 'HEAD']),
    git(['rev-parse', '--verify', 'HEAD^{commit}']),
    git(['config', '--null', '--list']),
    git(['ls-files', '--cached', '-z', '--', ...startupPaths]),
    // Directory excludes prune the untracked walk. Do not apply the checkout's ignore rules to startup files.
    git(['ls-files', '--others', ...installExcludes, '-z', '--', ...startupPaths]),
  ]);
  if ([rootLine, gitDirLine, branch, commit, config, tracked, untracked].some(value => value.includes('\uFFFD'))) return null;
  const root = fs.realpathSync(rootLine.replace(/\r?\n$/, ''));
  // A subdirectory or a composite workspace cannot supply a complete checkout snapshot here.
  if (root !== fs.realpathSync(cwd)) return null;
  const gitDir = fs.realpathSync(gitDirLine.replace(/\r?\n$/, ''));
  const directoryId = dir => {
    const { dev, ino } = fs.statSync(dir);
    return [dir, dev, ino];
  };
  const digest = crypto.createHash('sha256').update(JSON.stringify([directoryId(root), directoryId(gitDir), branch, commit, config]));
  const files = [...new Set([...tracked.split('\0'), ...untracked.split('\0')].filter(Boolean))].sort();
  if (files.length > 4096) return null;
  let remaining = 16 * 1024 * 1024;
  for (const name of files) {
    const file = path.resolve(root, name);
    if (!file.startsWith(`${root}${path.sep}`)) return null;
    let stat;
    try { stat = fs.lstatSync(file); } catch (err) {
      if (err.code === 'ENOENT') continue; // A tracked startup file may already be deleted.
      throw err;
    }
    if (!stat.isFile() || stat.size > remaining || fs.realpathSync(file) !== file) return null;
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size !== stat.size) return null;
      const contents = Buffer.alloc(stat.size);
      if (fs.readSync(fd, contents) !== contents.length) return null;
      const after = fs.fstatSync(fd);
      if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) return null;
      remaining -= contents.length;
      digest.update(JSON.stringify([name, stat.mode, contents.length])).update(contents);
    } finally { fs.closeSync(fd); }
  }
  return digest.digest('hex');
}

/** Capture evidence before Codex can start a turn, and only for a checked attended tree. */
async function codexWakeAuthorization(cwd) {
  try {
    const before = await codexWakeCheckoutIdentity(cwd);
    if (!before) return null;
    const facts = await readCheckoutFacts(cwd, execFileAsync, { members: false });
    if (!facts.repo || facts.unattended || codexTreeRefusal(facts)) return null;
    return before === await codexWakeCheckoutIdentity(cwd) ? before : null;
  } catch { return null; }
}

/** A branch of origin by its fetched ref (`origin/<b>`, not a pull ref), or null. */
function originBranchRef(name) {
  const m = /^(?:refs\/remotes\/)?origin\/(.+)$/.exec(name);
  // Any pull ref under origin (pr/<n>, pr/<n>/head, pull/<n>/head, pull/<n>/merge), not just isPullRef's heads.
  if (!m || m[1] === 'HEAD' || /^(?:pr|pull)\/\d+(?:\/|$)/.test(m[1])) return null;
  return `refs/remotes/origin/${m[1]}`;
}

/** The origin branch a local branch tracks (`branch.<b>.remote` origin, a refs/heads merge, no pr/fork marker), or null. */
async function trackedOriginRef(execFile, cwd, name) {
  const local = name.replace(/^refs\/heads\//, '');
  if (!local || local.startsWith('-') || local === 'HEAD') return null;
  const get = async key => { try { return (await gitOut(execFile, cwd, ['config', '--local', '--get', key])).trim(); } catch { return ''; } };
  const marker = await get(`branch.${local}.termagCheckout`);
  if (marker === 'pr' || marker === 'fork') return null;
  const merge = await get(`branch.${local}.merge`);
  if ((await get(`branch.${local}.remote`)) !== 'origin' || !/^refs\/heads\/.+/.test(merge) || isPullRef(merge)) return null;
  // refs/heads/pr/<n> on origin is the runner's PR fetch: originBranchRef refuses it as it does origin/pr/<n>.
  return originBranchRef(`origin/${merge.slice('refs/heads/'.length)}`);
}

/**
 * The origin branch a branch with no upstream was started from, or null,
 * for the main worktree's own-tree check (ownTreeRefusal). Two things must
 * hold. The oldest entry of its reflog is git's own `branch: Created from
 * <ref>` (a rename keeps it; `git fetch origin pull/<n>/head:<b>` writes
 * `fetch …` instead), and <ref> is a branch of origin, a local branch that
 * tracks one, or HEAD while on such a branch (HEAD's reflog says which).
 * FETCH_HEAD, a pull ref, a commit id or a tag is none of those. And
 * nothing that loads at start (STARTUP_CONFIG_PATHS) differs from the
 * merge-base with that origin branch, in HEAD, the working tree, as an
 * untracked file, or as an ignored one written since the branch was made
 * (ignoredSince): the startup config is origin's, which is what an upstream
 * on origin vouches for. `{ ref }` when both hold, `{ ref, changed }` (the
 * startup-config files that differ) when only the first does, and null
 * otherwise, an expired or unreadable reflog included.
 */
/**
 * Gitignored untracked startup-config files (a .claude/settings.local.json,
 * a hook script, an .mcp.json) written at or after the branch was made,
 * `createdAt` in unix seconds. git cannot tell a person's own ignored
 * settings from ones a patch brought in, so only files that predate the
 * branch (by ctime, which a patch or `touch` cannot set back) are taken as
 * the person's: one the branch's work wrote (or touched)
 * counts as changed startup config, as an untracked one does.
 */
async function ignoredSince(execFile, cwd, createdAt, paths = STARTUP_CONFIG_PATHS, { skipInstallDirs = false } = {}) {
  const files = (await gitOut(execFile, cwd, ['ls-files', '--others', '--ignored', '--exclude-standard', '--', ...paths])).split('\n').map(f => f.trim()).filter(Boolean);
  if (!files.length) return [];
  // Codex loads no startup config from an install tree (it never starts a turn inside one, and its
  // `**/AGENTS.md` glob reaches every package's copy), so those are the one dimension it can skip.
  const kept = skipInstallDirs ? files.filter(f => !f.split('/').slice(0, -1).some(seg => INSTALL_DIRS.has(seg))) : files;
  return kept.filter(f => {
    try { const st = fs.lstatSync(path.resolve(cwd, f)); return Math.max(st.mtimeMs, st.ctimeMs) >= createdAt * 1000; } catch { return true; }
  });
}

/**
 * The STARTUP_CONFIG_PATHS files that differ between HEAD and `ref`, in
 * HEAD, the working tree, as an untracked file, or as an ignored one
 * written since `createdAt` (unix seconds; ignoredSince), or null when `ref`
 * shares no commit with HEAD. The startup config is `ref`'s when this is
 * empty, which is what an upstream on a trusted base vouches for.
 * `opts.head` judges a branch that is not checked out (`refs/heads/<b>`,
 * for the backfill): only what it has committed, since it has no working
 * tree here.
 */
async function startupConfigFiles(execFile, cwd, ref, createdAt, paths = STARTUP_CONFIG_PATHS, opts = {}) {
  const head = opts.head || 'HEAD';
  const base = (await gitOut(execFile, cwd, ['merge-base', head, ref])).trim();
  if (!/^[0-9a-f]{40,64}$/.test(base)) return null;
  const changed = [
    ...(await gitOut(execFile, cwd, ['diff', '--name-only', '--no-ext-diff', base, head, '--', ...paths])).split('\n'),
    ...(head !== 'HEAD' ? [] : [
      ...(await gitOut(execFile, cwd, ['diff', '--name-only', '--no-ext-diff', base, '--', ...paths])).split('\n'),
      ...(await gitOut(execFile, cwd, ['ls-files', '--others', '--exclude-standard', '--', ...paths])).split('\n'),
      ...(await ignoredSince(execFile, cwd, createdAt, paths, opts)),
    ]),
  ].map(f => f.trim()).filter(Boolean);
  return [...new Set(changed)].sort();
}

/**
 * The main worktree's current branch as `git worktree list --porcelain`
 * names it, or '' when it is detached or the list cannot be read. The main
 * worktree is the first block.
 */
async function mainWorktreeBranchName(execFile, cwd) {
  return (await mainWorktreeHead(execFile, cwd)).branch;
}

/**
 * The main worktree's current branch and the commit it has checked out
 * (`HEAD` in the porcelain list), each '' when unknown.
 */
async function mainWorktreeHead(execFile, cwd) {
  try {
    const first = (await gitOut(execFile, cwd, ['worktree', 'list', '--porcelain'])).split(/\n\s*\n/)[0] || '';
    const m = /^branch refs\/heads\/(.+)$/m.exec(first);
    const h = /^HEAD ([0-9a-f]{40,64})$/m.exec(first);
    return { branch: m ? m[1].trim() : '', oid: h ? h[1] : '' };
  } catch { return { branch: '', oid: '' }; }
}

/**
 * A local branch's marker and configured upstream: `{ marker, remote,
 * merge, url }`, url being the remote's address (null when it has none).
 */
async function branchUpstream(execFile, cwd, name) {
  const get = async key => { try { return (await gitOut(execFile, cwd, ['config', '--local', '--get', key])).trim(); } catch { return ''; } };
  const marker = await get(`branch.${name}.termagCheckout`);
  const remote = await get(`branch.${name}.remote`);
  const merge = await get(`branch.${name}.merge`);
  let url = null;
  if (remote && merge) { try { url = await remoteUrl(execFile, cwd, remote); } catch { /* that remote has no url */ } }
  return { marker, remote, merge, url };
}

/**
 * The bases termag already trusts, so a branch made in a linked worktree may
 * keep its tools, each as `{ ref, name, verified }` (the ref to compare
 * with, how a reason names it, and whether it is a fixed commit) or null:
 *
 * - origin's default branch, by name (`originBase`): its tip, as the main
 *   worktree's check has it.
 * - a local branch marked `own` whose upstream is still this repository's
 *   (`localTrusted`): the commit its startup config was verified on
 *   (ownBaseCommit), never its tip, which moves with whatever lands on it.
 * - `origin/<name>` for such a branch (`originBase`): only when that branch
 *   tracks exactly `origin/<name>`, and then the same verified commit. The
 *   remote ref is anyone's to push to, and the mark says nothing about it.
 * - the main worktree's current same-repo branch: the commit that worktree
 *   has checked out (it runs that tree anyway), verified like an own
 *   branch's base, never its remote or local tip, which a push or fetch
 *   moves past it; as `origin/<name>`, only when that is exactly the branch
 *   it tracks.
 *
 * origin's default branch is only what the symbolic origin/HEAD records
 * (originDefaultVerified), never a guess from branch names.
 *
 * `compare` judges a checkout against one: the startup-config files that
 * differ, and `commit`, the commit compared with (what a branch it marks
 * own records). A verified commit must be in the checkout's history, or
 * there is no comparison.
 */
// How far back the main worktree's reflogs are read, and how many earlier
// checked-out commits of its branch count as bases (bornTrustOf).
const MAIN_REFLOG_SCAN = 64;
const MAIN_HEAD_HISTORY = 8;

/**
 * The commits the main worktree had checked out while it was on `branch`,
 * newest first, from its HEAD reflog (`git log -g --format='%H %gs'`, one
 * `<oid> <subject>` per line). The walk starts at the newest entry, which
 * must be `head`, the commit that worktree is on now, and goes back only
 * through entries that leave HEAD on the same branch: commits, and merges
 * and pulls that fast-forwarded or merged. A checkout onto the branch, or the
 * clone, counts and ends it, since before it HEAD was elsewhere; anything
 * else ends it without counting (a reset, a rebase, a cherry-pick, a
 * detached checkout, a message it does not know), except the no-op
 * `reset: moving to HEAD` a stash writes: it cannot change what the branch
 * has checked out, so the walk steps past it (Cursor Bugbot, PR 2010
 * post-merge). So a commit the worktree was only detached at never appears.
 * Pure: the caller keeps only the ones still in `head`'s history.
 */
function mainBranchCheckouts(log, branch, head) {
  const out = [];
  if (!branch || !head) return out;
  const lines = String(log || '').split('\n').map(l => l.trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const m = /^([0-9a-f]{40,64}) (.*)$/.exec(lines[i]);
    if (!m) break;
    const [, oid, subject] = m;
    if (i === 0 && oid !== head) break;
    if (/^commit(?: \((?:amend|merge)\))?: /.test(subject) || /^(?:merge|pull)\b[^:]*: (?:Fast-forward|Merge made by )/.test(subject)) {
      out.push(oid);
      continue;
    }
    // `git stash` records a no-op `reset: moving to HEAD`: HEAD did not move,
    // so it cannot change what the branch has checked out and does not end
    // the walk. Any other reset may have moved it off the branch. (Cursor
    // Bugbot, PR 2010 post-merge.)
    if (subject === 'reset: moving to HEAD') continue;
    const co = /^checkout: moving from \S+ to (\S+)$/.exec(subject);
    if ((co && co[1] === branch) || /^clone: from /.test(subject)) out.push(oid);
    break;
  }
  return out;
}

async function bornTrustOf(execFile, cwd, { originUrl }) {
  // Only the default the symbolic origin/HEAD names is the trunk (never
  // originHeadBranch's main/master guess), as markOwnCheckout requires
  // (Cursor Security, PR 2010).
  const originDefault = await originDefaultVerified(execFile, cwd);
  const { branch: mainBranch, oid: mainOid } = await mainWorktreeHead(execFile, cwd);
  const resolves = async r => { try { await gitOut(execFile, cwd, ['rev-parse', '--verify', '--quiet', r]); return true; } catch { return false; } };
  const isAncestor = async (a, b) => { try { await gitOut(execFile, cwd, ['merge-base', '--is-ancestor', a, b]); return true; } catch { return false; } };
  const pulls = merge => !!merge && (isPullRef(merge) || !merge.startsWith('refs/heads/'));
  // The main worktree's branch vouches for the commit it has checked out
  // (that tree runs it), never its remote or local tip, which a push or a
  // fetch moves past what it runs (Cursor Security, PR 2010). Verified, so
  // a child must have it in its history and is diffed from it.
  // Earlier commits count too, so a clean child cut before the main
  // worktree fast-forwarded still finds the one it has (Devin, PR 2010),
  // but only with evidence that worktree had each one checked out on that
  // branch (mainBranchCheckouts: its own HEAD reflog, read back only while
  // it was on the branch), and only while each is still in the history of
  // the commit it has checked out now. A commit it was merely detached at,
  // or one that branch was reset or rebased away from, vouches for nothing
  // (Devin, Cursor Security, PR 2010 post-merge). Never the remote tip, and
  // nothing once the reflog has expired or reads ambiguously.
  let mainBase;
  const mainHeadBase = async () => {
    if (mainBase !== undefined) return mainBase;
    if (!/^[0-9a-f]{40,64}$/.test(mainOid) || !mainBranch) return (mainBase = null);
    let log = '';
    // --no-show-signature: with log.showSignature a signed fast-forward prints
    // gpg verification lines to stdout, which the strict parser would take
    // for a malformed entry and end the walk (Devin, PR 2010 post-merge).
    try { log = await gitOut(execFile, cwd, ['log', '-g', `-n${MAIN_REFLOG_SCAN}`, '--format=%H %gs', '--no-show-signature', 'main-worktree/HEAD', '--']); } catch { /* no reflog: the current commit only */ }
    const candidates = [mainOid];
    for (const c of mainBranchCheckouts(log, mainBranch, mainOid)) {
      if (candidates.length > MAIN_HEAD_HISTORY) break;
      if (!candidates.includes(c) && await isAncestor(c, mainOid)) candidates.push(c);
    }
    return (mainBase = { ref: mainOid, name: mainOid.slice(0, 12), verified: true, candidates });
  };
  const verifiedOf = async (name, opts) => {
    const candidates = await ownBaseCommits(execFile, cwd, name, opts);
    return candidates.length ? { ref: candidates[0], name: candidates[0].slice(0, 12), verified: true, candidates } : null;
  };
  // A verified base as judged for `head`: the newest of its commits in
  // head's history (an own branch re-verified after a rebase keeps the
  // earlier ones, ownBaseCommits), or null. Any other base as it is.
  const pick = async (base, head = 'HEAD') => {
    if (!base || !base.verified) return base;
    for (const c of base.candidates || [base.ref]) {
      if (await isAncestor(c, head)) return { ...base, ref: c, name: c.slice(0, 12) };
    }
    return null;
  };
  // A branch's own recorded base (termagOwnBase, written by the runner when
  // it marked the branch or by markOwnCheckout), for re-reading that same
  // branch: the chain it was verified through may be gone or unreadable
  // now (an unmarked intermediate, a parent reset behind its own base).
  // Only a record counts, never a bare `own` mark or the creation-commit
  // fallback, and only with a same-repo upstream or none.
  const recordedOwn = async name => {
    const up = await branchUpstream(execFile, cwd, name);
    if (up.marker !== 'own' || pulls(up.merge)) return null;
    return await ownUpstreamTrusted(execFile, cwd, name) ? verifiedOf(name, { recordedOnly: true }) : null;
  };
  const originBase = async name => {
    const ref = `refs/remotes/origin/${name}`;
    if (name === originDefault) return await resolves(ref) ? { ref, name: `origin/${name}` } : null;
    const up = await branchUpstream(execFile, cwd, name);
    if (up.marker === 'pr' || up.marker === 'fork' || pulls(up.merge)) return null;
    if (up.marker === 'own') {
      if (up.remote !== 'origin' || up.merge !== `refs/heads/${name}`) return null;
      return await ownUpstreamTrusted(execFile, cwd, name) ? verifiedOf(name) : null;
    }
    // The main worktree's branch vouches only for the origin branch it
    // tracks: `feature` tracking origin/main says nothing about
    // origin/feature, which anyone who can push there moves (Cursor
    // Security, PR 2010).
    return name === mainBranch && up.remote === 'origin' && up.merge === `refs/heads/${name}` && sameRepository(originUrl, up.url)
      ? await mainHeadBase() : null;
  };
  const localTrusted = async name => {
    if (!name || name === 'HEAD' || name.startsWith('-')) return null;
    const up = await branchUpstream(execFile, cwd, name);
    if (up.marker === 'pr' || up.marker === 'fork' || pulls(up.merge)) return null;
    if (up.marker === 'own') return await ownUpstreamTrusted(execFile, cwd, name) ? verifiedOf(name) : null;
    if (name === mainBranch && up.remote && up.merge && sameRepository(originUrl, up.url)) return await mainHeadBase();
    return null;
  };
  // The commit is resolved once, and that same commit is what the startup
  // config is diffed from and what a restore fix names: a fetch in another
  // worktree moving the shared origin ref between two reads cannot pair
  // one commit's file list with another (Devin, PR 2010).
  const compare = async (given, createdAt, head = 'HEAD') => {
    const base = await pick(given, head);
    if (!base) return null;
    let commit = '';
    try { commit = (await gitOut(execFile, cwd, ['merge-base', head, base.ref])).trim(); } catch { return null; }
    if (!/^[0-9a-f]{40,64}$/.test(commit)) return null;
    const changed = await startupConfigFiles(execFile, cwd, commit, createdAt, STARTUP_CONFIG_PATHS, { head });
    if (changed === null) return null;
    const codexChanged = await startupConfigFiles(execFile, cwd, commit, createdAt, CODEX_STARTUP_PATHS, { skipInstallDirs: true, head });
    return { ref: base.ref, name: base.name, commit, changed, ...(codexChanged && codexChanged.length ? { codexChanged } : {}) };
  };
  return { isAncestor, originBase, localTrusted, recordedOwn, pick, compare };
}

/**
 * The trusted start a linked worktree's own branch has when its upstream is
 * not fetched yet: the start git's reflog names (originStartOf), kept only
 * when it is one of bornTrustOf's bases, and compared with that base. An
 * `own` marker on its own is not proof (a session can set one with
 * readOnlyFix, and a marker may predate this check), so a branch cut from
 * an arbitrary `origin/<name>` is not compared with that same untrusted
 * ref, and one cut from an own branch is compared with that branch's
 * verified commit, not its tip. null when there is no trusted start, or
 * `{ ref, commit, createdAt, changed, codexChanged }` when there is: `ref`
 * names the base for a reason, `commit` is the exact commit compared with
 * (what a restore fix names, and what a re-read may record), `createdAt`
 * the ignored-file cutoff used.
 */
async function trustedOriginStart(execFile, cwd, branch, { originUrl, self = false }) {
  const { originBase, localTrusted, recordedOwn, compare } = await bornTrustOf(execFile, cwd, { originUrl });
  const shaped = (cmp, createdAt) => ({ ref: cmp.name, commit: cmp.commit, createdAt, ...(cmp.changed.length ? { changed: cmp.changed } : {}), ...(cmp.codexChanged ? { codexChanged: cmp.codexChanged } : {}) });
  // The creation chain, as originStartOf reads it: origin's default branch
  // compared by merge-base (so a branch rebased onto a newer trunk is
  // compared with that trunk commit), or a trusted local base's verified
  // commit.
  const walk = async () => {
    const start = await originStartOf(execFile, cwd, branch, { ownLocal: true });
    if (!start) return null;
    // originStartOf may name a start from a local own branch by that branch's
    // differently named upstream (`work` -> `origin/feature`). The local
    // branch is the source bornStartOf trusts, so judge it by its own identity
    // first: otherwise a child of an own branch that tracks a non-default
    // origin branch would keep its tools on the first read (bornStartOf) and
    // lose them on the next (the bare upstream name).
    let base = start.source ? await localTrusted(start.source) : null;
    if (!base) {
      const fromOrigin = /^(?:refs\/remotes\/)?origin\/(.+)$/.exec(start.ref);
      base = fromOrigin ? await originBase(fromOrigin[1]) : await localTrusted(start.ref);
    }
    const cmp = await compare(base, start.createdAt);
    return cmp ? shaped(cmp, start.createdAt) : null;
  };
  const viaChain = await walk();
  if (!self || (viaChain && !viaChain.changed)) return viaChain;
  // `self`: the branch is marked own (readCheckoutFacts). Its own recorded
  // base is the fallback for a chain originStartOf cannot follow (two
  // `switch -c` in one turn) or one whose parent has since moved behind its
  // own base (Bugbot, Devin, PR 2010). It never beats a clean comparison
  // with the chain: a branch rebased onto a newer origin default keeps the
  // trunk's startup config, which an older record would call a change
  // (Devin, PR 2010). compare still requires the recorded commit in this
  // branch's history and diffs the startup config, working tree too.
  const own = await recordedOwn(branch);
  const createdAt = own ? await branchCreatedAt(execFile, cwd, branch) : null;
  const cmp = own ? await compare(own, createdAt) : null;
  const viaRecord = cmp ? shaped(cmp, createdAt) : null;
  if (viaRecord && !viaRecord.changed) return viaRecord;
  // Neither is clean: report the chain's comparison when there is one (the
  // current trunk), else the record's.
  return viaChain || viaRecord;
}

/**
 * The ignored-file cutoff for a branch, in unix seconds: when git's reflog
 * says it was created, else when termag recorded its base's creation time
 * (`termagOwnBaseAt`, written with termagOwnBase, so it outlives reflog
 * expiry), else 0. 0 is the strict end: every ignored startup-config file
 * counts as a change, so a legacy record whose reflog is gone keeps its
 * tools only while it has none (Devin, PR 2010).
 */
async function branchCreatedAt(execFile, cwd, branch) {
  const fromReflog = await branchReflogCreatedAt(execFile, cwd, branch);
  if (fromReflog !== null) return fromReflog;
  let recorded = '';
  try { recorded = (await gitOut(execFile, cwd, ['config', '--local', '--get', `branch.${branch}.termagOwnBaseAt`])).trim(); } catch { /* none recorded */ }
  const at = /^\d{1,12}$/.test(recorded) ? Number(recorded) : NaN;
  return Number.isFinite(at) && at <= Date.now() / 1000 ? at : 0;
}

/**
 * When git's reflog says `branch` was created, in unix seconds, or null
 * (no reflog, or one that has expired).
 */
async function branchReflogCreatedAt(execFile, cwd, branch) {
  try {
    const lines = (await gitOut(execFile, cwd, ['log', '-g', '--date=unix', '--format=%gd%x09%gs', `refs/heads/${branch}`, '--'])).trim().split('\n');
    const [selector, subject] = lines[lines.length - 1].split('\t');
    if (!/^branch: Created from \S+$/.test(subject || '')) return null;
    const at = Number((/@\{(\d+)\}$/.exec(selector || '') || [])[1]);
    return Number.isFinite(at) ? at : null;
  } catch { return null; }
}

/**
 * The trusted base a branch made in a linked own worktree starts from, and
 * the startup-config files that differ from it. bornInOwnWorktree proves
 * the branch was made there, not that its tree is the project's: an
 * arbitrary `origin/<name>` has the same shape as a same-repo pull
 * request's head, a local branch that only tracks origin may carry its own
 * commits, and a `pr`/`fork` mark, a pull ref or a fork is someone else's
 * tree. So the creation chain (which may run through branches made in the
 * worktree but never read) must end at one of the bases bornTrustOf
 * trusts. An own branch whose verified commit is not in this branch's
 * history (reset, or rewritten) is walked past to its own start. `{ ref,
 * name, commit, changed, codexChanged }` (as bornTrustOf's compare), or
 * null. `head` is `refs/heads/<branch>` for a branch not checked out (the
 * backfill).
 */
async function bornStartOf(execFile, cwd, branch, born, { originUrl, head = 'HEAD' }) {
  const { originBase, localTrusted, pick, compare } = await bornTrustOf(execFile, cwd, { originUrl });
  const seen = new Set([branch]);
  const baseOf = async (info, depth) => {
    if (!info || !info.from || depth > 8) return null;
    const remote = /^(?:refs\/remotes\/)?origin\/(.+)$/.exec(info.from);
    if (remote && remote[1] !== 'HEAD' && !/^(?:pr|pull)\/\d+(?:\/|$)/.test(remote[1])) return originBase(remote[1]);
    // A local branch start, or HEAD (bornInOwnWorktree reports the branch it
    // was on as `from`). An intermediate branch made in this worktree but
    // never read has neither a marker nor an upstream: follow its own start.
    const local = info.from.replace(/^refs\/heads\//, '');
    if (!local || local === branch || seen.has(local)) return null;
    seen.add(local);
    const trusted = await pick(await localTrusted(local), head);
    if (trusted) return trusted;
    const next = await bornInOwnWorktree(execFile, cwd, local, { ignoreMarker: true });
    return next ? await baseOf(next, depth + 1) : null;
  };
  return compare(await baseOf(born, 0), born.createdAt, head);
}

/**
 * Whether termag counts `branch` as made in the linked worktree at `cwd` on
 * a trusted start with that start's startup config: what the runner needs
 * to mark it `own` (readCheckoutFacts), the backfill to leave it unmarked
 * (git-worktree-own.js), and readOnlyFix to offer clearing a `pr` mark on
 * it. One test for all three, so none lets through a branch another
 * refuses. `head` and `headLog` as bornStartOf's and bornInOwnWorktree's.
 * `{ born, start }`, or null.
 */
async function bornAttestsOwn(execFile, cwd, branch, { head = 'HEAD', headLog = null, originUrl } = {}) {
  const born = await bornInOwnWorktree(execFile, cwd, branch, { ignoreMarker: true, ...(headLog ? { headLog } : {}) });
  if (!born) return null;
  let url = originUrl;
  if (url === undefined) { try { url = await remoteUrl(execFile, cwd, 'origin'); } catch { url = null; } }
  if (!url) return null;
  const start = await bornStartOf(execFile, cwd, branch, born, { originUrl: url, head });
  return start && start.changed.length === 0 ? { born, start } : null;
}

/**
 * Whether a branch born in a linked worktree descends from an unattended
 * one: any branch in its creation chain carries `termagUnattended`. The cap
 * is per branch, so a child that dropped it would let the next trusted
 * follow-up load a tree the product refused to run (turnModeFor). The chain
 * is walked the way bornStartOf resolves trust: the ref the branch was
 * created from (`from`, the tree it actually has) as well as the HEAD it
 * left (`parent`). Two `switch -c` in one turn, and `switch -c <b>
 * <unattended-own-branch>` from an attended branch, are both covered.
 */
async function bornUnattended(execFile, cwd, born) {
  const capped = async name => {
    try {
      return (await gitOut(execFile, cwd, ['config', '--local', '--get', `branch.${name}.termagUnattended`])).trim() === 'true';
    } catch { return false; }
  };
  const seen = new Set();
  // Each path may run as deep as bornInOwnWorktree's own chain
  // (BORN_MAX_HOPS = 8, so nine branches); `seen` stops cycles, so the
  // breadth of one level must not spend another path's budget (Devin: an
  // ancestor six parents away).
  const pending = [{ info: born, depth: 0 }];
  while (pending.length) {
    const { info, depth } = pending.shift();
    if (depth > 8) continue;
    for (const ref of [info.parent, info.from]) {
      if (!ref || typeof ref !== 'string') continue;
      const name = ref.replace(/^refs\/heads\//, '');
      if (!name || name === 'HEAD' || seen.has(name)) continue;
      // A real local branch keeps its literal name, even one named
      // `origin/<n>`: bornInOwnWorktree reads its refs/heads reflog, so a
      // non-null chain proves the local branch and its own ancestry.
      const chain = await bornInOwnWorktree(execFile, cwd, name, { ignoreMarker: true });
      seen.add(name);
      if (await capped(name)) return true;
      if (chain) {
        pending.push({ info: chain, depth: depth + 1 });
        continue;
      }
      // Otherwise `from` may be `origin/<n>`: that names the same tree as
      // the local branch `<n>`, where the cap lives.
      const remote = /^(?:refs\/remotes\/)?origin\/(.+)$/.exec(name);
      if (!remote || seen.has(remote[1])) continue;
      seen.add(remote[1]);
      if (await capped(remote[1])) return true;
    }
  }
  return false;
}

/**
 * Where git's reflog says a branch that tracks nothing started, and (in the
 * main worktree) the startup-config files that differ from that branch of
 * origin: `{ ref, changed, codexChanged }`, or null. `ownLocal` (a linked
 * worktree's, through trustedOriginStart) only reads the start, `{ ref,
 * source, createdAt }`, naming a local own branch origin does not have yet
 * by that branch: trustedOriginStart decides whether it is a trusted base
 * and compares with that base's verified commit, never this ref's tip.
 */
async function originStartOf(execFile, cwd, branch, { ownLocal = false } = {}) {
  const startRef = async (name) => {
    const tracked = originBranchRef(name) || await trackedOriginRef(execFile, cwd, name);
    if (!ownLocal || originBranchRef(name)) return { ref: tracked };
    const resolves = async r => { try { await gitOut(execFile, cwd, ['rev-parse', '--verify', '--quiet', r]); return true; } catch { return false; } };
    const local = name.replace(/^refs\/heads\//, '');
    if (!local || local.startsWith('-') || local === 'HEAD') return { ref: tracked };
    // Keep the literal local branch beside the ref that names the start: a
    // start from an own branch that tracks a differently named origin branch
    // is named by that upstream, but the branch itself is the source whose
    // identity trust is judged by (trustedOriginStart.localTrusted), and
    // whose verified commit it is compared with.
    const source = local;
    if (tracked && await resolves(tracked)) return { ref: tracked, source };
    let marker = '';
    try { marker = (await gitOut(execFile, cwd, ['config', '--local', '--get', `branch.${local}.termagCheckout`])).trim(); } catch { /* unmarked */ }
    return { ref: marker === 'own' && await resolves(`refs/heads/${local}`) ? `refs/heads/${local}` : tracked, source };
  };
  try {
    const lines = (await gitOut(execFile, cwd, ['log', '-g', '--date=unix', '--format=%H%x09%gd%x09%gs', `refs/heads/${branch}`, '--'])).trim().split('\n');
    const [start, selector, subject] = lines[lines.length - 1].split('\t');
    const from = /^branch: Created from (\S+)$/.exec(subject || '');
    if (!/^[0-9a-f]{40,64}$/.test(start || '') || !from) return null;
    const createdAt = Number((/@\{(\d+)\}$/.exec(selector || '') || [])[1]);
    if (!Number.isFinite(createdAt)) return null;
    let ref = null;
    let source = null;
    if (from[1] === 'HEAD') {
      // `git switch -c <b>` moves HEAD from the branch it was on to <b> at the start commit. A later
      // `git branch -m` leaves that line naming <b>'s first name, so any name the branch has had counts.
      const names = new Set([branch]);
      for (const l of lines) {
        const m = /^Branch: renamed refs\/heads\/(\S+) to refs\/heads\/\S+$/.exec(l.split('\t')[2] || '');
        if (m) names.add(m[1]);
      }
      const moves = (await gitOut(execFile, cwd, ['log', '-g', '--format=%H%x09%gs', 'HEAD', '--'])).trim().split('\n')
        .map(l => l.split('\t'))
        .map(([h, gs]) => {
          const m = h === start && typeof gs === 'string' ? /^checkout: moving from (\S+) to (\S+)$/.exec(gs) : null;
          return m && names.has(m[2]) ? m[1] : null;
        })
        .filter(Boolean);
      const prev = moves.length ? moves[moves.length - 1] : '';
      if (prev) ({ ref, source } = await startRef(prev));
    } else {
      ({ ref, source } = await startRef(from[1]));
    }
    if (!ref) return null;
    if (ownLocal) return { ref: ref.replace(/^refs\/(?:remotes|heads)\//, ''), ...(source ? { source } : {}), createdAt };
    // Resolved once: the same commit is diffed from and named by a restore
    // fix, whatever a concurrent fetch does to the origin ref (Devin, PR 2010).
    const commit = (await gitOut(execFile, cwd, ['merge-base', 'HEAD', ref])).trim();
    if (!/^[0-9a-f]{40,64}$/.test(commit)) return null;
    const changed = await startupConfigFiles(execFile, cwd, commit, createdAt);
    if (changed === null) return null;
    const codexChanged = await startupConfigFiles(execFile, cwd, commit, createdAt, CODEX_STARTUP_PATHS, { skipInstallDirs: true });
    const name = ref.replace(/^refs\/(?:remotes|heads)\//, '');
    const out = { ref: name, commit };
    if (source) out.source = source;
    if (changed.length) out.changed = changed;
    if (codexChanged && codexChanged.length) out.codexChanged = codexChanged;
    return out;
  } catch { return null; }
}

/**
 * Store `branch`'s unattended cap and read it back (as agent.js
 * markUnattended does): true only when the stored value is there.
 */
async function persistUnattended(execFile, cwd, branch) {
  const key = `branch.${branch}.termagUnattended`;
  try {
    await gitOut(execFile, cwd, ['config', '--local', key, 'true']);
    return (await gitOut(execFile, cwd, ['config', '--local', '--get', key])).trim() === 'true';
  } catch { return false; }
}

/**
 * This worktree's branch, as startTurn decides the checkout. `execFile` is
 * promisified, as checkoutReady's is. The main worktree is `--git-dir` and
 * `--git-common-dir` being the same directory. A branch-off is the `own`
 * marker plus this branch's upstream (`@{upstream}`, or the configured
 * remote and merge when that ref is not fetched yet). Only this branch's
 * marker and its own upstream count: `for-each-ref --points-at HEAD` is
 * repo-global, so a fetched `origin/pr/N` that shares main's commit would
 * lock the main chat down too. Not purely a read: in a linked worktree, a
 * branch the session made there (bornInOwnWorktree) is marked `own` the
 * first time it is seen, once bornStartOf shows it started on a trusted
 * base with that base's startup config.
 */
async function readCheckoutFacts(cwd, execFile = execFileAsync, { members = true } = {}) {
  let inside = false;
  try {
    inside = (await gitOut(execFile, cwd, ['rev-parse', '--is-inside-work-tree'])).trim() === 'true';
  } catch { inside = false; }
  if (!inside) return members ? { repo: false, members: await memberCheckouts(cwd, execFile) } : { repo: false };
  try {
    // A pane checkout's worktree can exist before its first commit lands (deploy/termag-subagent-run
    // wait_for_checkout): --is-inside-work-tree answers true and HEAD names a branch, but HEAD resolves to no commit.
    // Report it as unreadable, the shape an ask's source wait (ask-chat.js codexSourceRefusal) and wait_for_checkout
    // (which polls `rev-parse -q --verify HEAD^{commit}`) both treat as not landed yet.
    try { await gitOut(execFile, cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']); }
    catch { return { repo: true, unreadable: true }; }
    const gitDir = (await gitOut(execFile, cwd, ['rev-parse', '--path-format=absolute', '--git-dir'])).trim().replace(/\/+$/, '');
    const commonDir = (await gitOut(execFile, cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim().replace(/\/+$/, '');
    const mainWorktree = gitDir !== '' && gitDir === commonDir;
    const head = (await gitOut(execFile, cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    const branch = head && head !== 'HEAD' ? head : null;
    let checkout = null;
    let unattended = false;
    if (branch) {
      try {
        const marked = (await gitOut(execFile, cwd, ['config', '--local', '--get', `branch.${branch}.termagCheckout`])).trim();
        if (marked === 'pr' || marked === 'fork' || marked === 'own') checkout = marked;
      } catch { /* this branch was not checked out from a pull request */ }
      try {
        unattended = (await gitOut(execFile, cwd, ['config', '--local', '--get', `branch.${branch}.termagUnattended`])).trim() === 'true';
      } catch { /* made by a person, or before the marker */ }
    }
    let originUrl = null;
    try { originUrl = await remoteUrl(execFile, cwd, 'origin'); } catch { /* no origin */ }
    // A linked worktree's branch the session made there, off the worktree's
    // own branch or a branch of origin (bornInOwnWorktree), is that tree's
    // own: marked `own` the first time it is seen, so it outlives the
    // reflog, the worktree and git-worktree-own's `pr` backfill. One marked
    // `pr` keeps its mark (git-worktree-pr.js's or the backfill's, which
    // cannot be told apart); the fix names the evidence (readOnlyFix).
    const linkedOwnTree = branch && originUrl && !mainWorktree && !ASK_CLONE_GIT_DIR.test(commonDir);
    let prMarkBornHere = null;
    let prRestore = null;
    let ownBranch = '';
    let bornStart = null;
    if (linkedOwnTree && checkout === 'pr') {
      // The unset readOnlyFix offers removes the latch the backfill set, so
      // it is offered only where the runner would have marked the branch
      // own itself (bornAttestsOwn), never for a mere birth in the worktree.
      const attested = await bornAttestsOwn(execFile, cwd, branch, { originUrl });
      if (attested) prMarkBornHere = attested.born.from;
      // A `pr` the backfill inferred because the startup config differed
      // from a trusted start (Bugbot, PR 2010): the way out is putting those
      // files back as that start has them, after which the attestation holds
      // and the clear-mark fix above is offered. Only for the backfill's own
      // mark, made in this worktree, with a trusted, resolvable baseline;
      // never a clear-mark offer while the check fails, and nothing for a
      // pull request's or fork's mark.
      else if (await backfillPrMark(execFile, cwd, branch)) {
        const born = await bornInOwnWorktree(execFile, cwd, branch, { ignoreMarker: true });
        const at = born ? await bornStartOf(execFile, cwd, branch, born, { originUrl }) : null;
        if (at && at.changed.length) prRestore = { ref: at.name, commit: at.commit, files: at.changed };
      }
    } else if (linkedOwnTree && checkout === 'own' && !unattended) {
      // An own branch whose cap may never have been written (a mark from
      // before the cap was made durable, or a write that failed): walk its
      // chain again each read, cap this turn, and try to store it.
      const born = await bornInOwnWorktree(execFile, cwd, branch, { ignoreMarker: true });
      if (born && await bornUnattended(execFile, cwd, born)) {
        unattended = true;
        await persistUnattended(execFile, cwd, branch);
      }
    } else if (linkedOwnTree && checkout === null) {
      const born = await bornInOwnWorktree(execFile, cwd, branch, { ignoreMarker: true });
      if (born) {
        // bornInOwnWorktree says the branch was made there, not that its
        // tree is the project's: mark it own only when its creation chain
        // ends at a base termag trusts and its startup config is still that
        // base's (bornStartOf, the test bornAttestsOwn applies). Anything
        // else stays read-only; the person can still mark it own themselves
        // (readOnlyFix).
        bornStart = await bornStartOf(execFile, cwd, branch, born, { originUrl });
        if (bornStart && bornStart.changed.length === 0) {
          // A descendant of an unattended checkout keeps its cap, or the next
          // trusted follow-up would load this tree's startup config. The cap
          // is written and read back before the branch is published own: an
          // own mark that outlived a lost cap would skip this walk on every
          // later read (Cursor Security, PR 2010). If it can't be made
          // durable, nothing is published and the turn stays read-only.
          let capDurable = true;
          if (!unattended && await bornUnattended(execFile, cwd, born)) {
            unattended = true;
            capDurable = await persistUnattended(execFile, cwd, branch);
          }
          if (capDurable) {
            try {
              await gitOut(execFile, cwd, ['config', '--local', `branch.${branch}.termagCheckout`, 'own']);
              // The commit compared with: what this branch's own children are
              // compared with (ownBaseCommits), not the tip it moves on to.
              await recordOwnBase(execFile, cwd, branch, bornStart.commit);
              // The ignored-file cutoff that went with it, so a re-read after
              // the reflog expires keeps it (branchCreatedAt).
              if (Number.isInteger(born.createdAt) && born.createdAt > 0) {
                await gitOut(execFile, cwd, ['config', '--local', `branch.${branch}.termagOwnBaseAt`, String(born.createdAt)]);
              }
            } catch { /* the attestation still holds for this turn */ }
            checkout = 'own';
          }
        }
      }
    }
    if (linkedOwnTree && checkout === null) ownBranch = await worktreeOwnBranch(execFile, cwd);
    let upstreamUrl = null;
    let upstreamRef = null;
    let upstreamMerge = null;
    let upstreamRemote = null;
    try {
      const up = (await gitOut(execFile, cwd, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])).trim();
      if (up && up !== '@{upstream}') {
        upstreamRef = up;
        // The short upstream name is `<remote>/<branch>`, but the remote itself
        // may contain '/' (a same-repo alias such as `team/upstream`). Split off
        // the first segment only as a fallback: prefer the full configured remote
        // so a slash-named alias resolves and the branch is not read as foreign.
        // Read the effective scope, not --local: git resolved @{upstream} from
        // the same merged config, so a worktree-scoped branch.<n>.remote (a fork
        // selected for this worktree) must not be hidden by the common config
        // and read as a same-repo origin branch (Devin, PR 2625).
        let remote = '';
        if (branch) {
          try { remote = (await gitOut(execFile, cwd, ['config', '--get', `branch.${branch}.remote`])).trim(); } catch { remote = ''; }
        }
        if (!remote || remote.startsWith('-')) remote = up.split('/')[0];
        upstreamRemote = remote;
        upstreamUrl = await remoteUrl(execFile, cwd, remote);
      }
    } catch { /* the tracking ref is not fetched yet, or there is no upstream */ }
    if (branch) {
      try {
        // The same effective scope as above: @{upstream} failed here (the
        // tracking ref is missing or not fetched), but the configured remote is
        // still merged the same way. A --local read would hide a
        // worktree-scoped fork remote behind the common config and judge this
        // checkout the project's own tree (Cursor Bugbot, PR 2625).
        const remote = (await gitOut(execFile, cwd, ['config', '--get', `branch.${branch}.remote`])).trim();
        // git allows repeated branch.<n>.merge entries and resolves @{upstream}
        // from the FIRST, while --get returns the LAST. A worktree that appends a
        // PR merge after the shared origin branch still tracks origin/main; a
        // --get read would classify it as a pull request and make chat read-only
        // (Devin, PR 2625).
        const merge = (await gitOut(execFile, cwd, ['config', '--null', '--get-all', `branch.${branch}.merge`])).split('\0', 1)[0].trim();
        if (remote && merge && !remote.startsWith('-') && !merge.startsWith('-')) {
          if (!upstreamMerge) upstreamMerge = merge;
          if (!upstreamRef) {
            upstreamRef = merge.startsWith('refs/heads/') ? `${remote}/${merge.slice('refs/heads/'.length)}` : merge;
            upstreamRemote = remote;
            try { upstreamUrl = await remoteUrl(execFile, cwd, remote); } catch { /* that remote has no url */ }
          }
        }
      } catch { /* this branch has no configured upstream */ }
    }
    // Only this branch's own upstream. A colleague fork, a backup, or any
    // other remote that happens to have a same-named ref is not this checkout.
    let fork = checkout === 'fork';
    const origin = githubSlug(originUrl);
    const upstream = githubSlug(upstreamUrl);
    if (origin && upstream && upstream !== origin) fork = true;
    const start = branch && originUrl && !upstreamRef && !upstreamMerge && !ASK_CLONE_GIT_DIR.test(gitDir)
      && (mainWorktree || (linkedOwnTree && checkout === 'own'))
      // bornStartOf already resolved the chain, which originStartOf cannot
      // follow through an intermediate branch made in the worktree. A linked
      // own tree opens only on one of bornStartOf's trusted bases: an `own`
      // marker on its own is not proof (readOnlyFix offers it, and a stale
      // marker may predate this check), so a branch cut from an arbitrary
      // `origin/<name>` is not compared against that same untrusted ref.
      ? (mainWorktree
        ? await originStartOf(execFile, cwd, branch)
        : (bornStart ? null : await trustedOriginStart(execFile, cwd, branch, { originUrl, self: true })))
      : null;
    // A linked own branch re-verified clean against a newer trusted commit
    // than its record (rebased onto origin's default branch): that commit
    // becomes its record, so its children are compared with what it now
    // has; the one it replaces is kept (recordOwnBase), so a child cut
    // before, in this worktree or another, still finds the base it has.
    // Only a clean comparison moves it. A pushed own branch is checked the
    // same way for this alone: its upstream already decides its own turn,
    // so nothing here changes that (Devin, PR 2010).
    let refresh = start && !mainWorktree && checkout === 'own' ? start : null;
    if (!refresh && linkedOwnTree && checkout === 'own' && !fork && upstreamMerge
      && upstreamMerge.startsWith('refs/heads/') && !isPullMergeRef(upstreamMerge)) {
      refresh = await trustedOriginStart(execFile, cwd, branch, { originUrl, self: true });
    }
    if (refresh && !refresh.changed && refresh.commit) {
      try {
        await recordOwnBase(execFile, cwd, branch, refresh.commit);
        let at = '';
        try { at = (await gitOut(execFile, cwd, ['config', '--local', '--get', `branch.${branch}.termagOwnBaseAt`])).trim(); } catch { /* none */ }
        if (!at && Number.isInteger(refresh.createdAt) && refresh.createdAt > 0) {
          await gitOut(execFile, cwd, ['config', '--local', `branch.${branch}.termagOwnBaseAt`, String(refresh.createdAt)]);
        }
      } catch { /* read again next turn */ }
    }
    // A linked worktree's unmarked branch with no upstream: would the manual
    // `own` mark readOnlyFix offers be enough on its own? only when the
    // branch's start is a base bornTrustOf trusts with no config difference
    // (trustedOriginStart); one made at a commit id, fetched into a branch,
    // or cut from an untrusted origin branch still needs an upstream.
    let markNeedsUpstream = false;
    if (linkedOwnTree && checkout === null && !upstreamRef && !upstreamMerge) {
      const markOnly = await trustedOriginStart(execFile, cwd, branch, { originUrl });
      markNeedsUpstream = !markOnly || !!markOnly.changed;
    }
    // startedOnOrigin: the origin branch it started on, startup config unchanged; configChanged: the files that are not.
    const started = bornStart
      ? bornStart.changed.length
        ? { configChanged: { ref: bornStart.name, commit: bornStart.commit, files: bornStart.changed } }
        : (!upstreamRef && !upstreamMerge ? { startedOnOrigin: bornStart.name } : {})
      : !start ? {} : start.changed ? { configChanged: { ref: start.ref, ...(start.commit ? { commit: start.commit } : {}), files: start.changed } } : { startedOnOrigin: start.ref };
    // What Codex loads beyond that (CODEX_STARTUP_PATHS), when it isn't origin's: only a Codex turn is refused for it.
    if (bornStart && bornStart.codexChanged) started.codexConfigChanged = { ref: bornStart.name, files: bornStart.codexChanged };
    else if (!bornStart && start && start.codexChanged) started.codexConfigChanged = { ref: start.ref, files: start.codexChanged };
    const linked = { ...(prMarkBornHere ? { prMarkBornHere } : {}), ...(prRestore ? { prRestore } : {}), ...(ownBranch ? { worktreeOwnBranch: ownBranch } : {}), ...(markNeedsUpstream ? { markNeedsUpstream: true } : {}) };
    return { repo: true, branch, checkout, originUrl, upstreamUrl, upstreamRef, upstreamMerge, upstreamRemote, fork, mainWorktree, unattended, ...started, ...linked };
  } catch {
    return { repo: true, unreadable: true };
  }
}

// More than a multi-repo project holds (MULTI_REPO_MAX, 8): past it the rest is not read, and refuses.
const MEMBER_MAX = 16;

/**
 * The checkouts directly under a directory that is none (memberRefusal):
 * each subdirectory with a `.git`, its facts and its name. A `.git` git
 * cannot read is unreadable, as is anything past MEMBER_MAX.
 */
async function memberCheckouts(cwd, execFile) {
  let names;
  try { names = fs.readdirSync(cwd).filter(n => !n.startsWith('.')).sort(); } catch { return []; }
  const dirs = names.filter(n => fs.existsSync(path.join(cwd, n, '.git')));
  const out = [];
  for (const name of dirs.slice(0, MEMBER_MAX)) {
    const facts = await readCheckoutFacts(path.join(cwd, name), execFile, { members: false });
    out.push({ name, ...(facts.repo ? facts : { repo: true, unreadable: true }) });
  }
  if (dirs.length > MEMBER_MAX) out.push({ name: dirs[MEMBER_MAX], repo: true, unreadable: true });
  return out;
}

/** Refused by chat-send while the checkout is not there yet; the backend answers 409 checkout-pending. */
const CHECKOUT_PENDING = 'checkout-pending: the repository is still being checked out';

/** The transcript of a session: Claude keeps it under ~/.claude/projects/<cwd, encoded>/<id>.jsonl. */
function findTranscript(home, sessionId, { readdir = fs.readdirSync, exists = fs.existsSync } = {}) {
  if (!isSessionId(sessionId)) return null;
  const root = path.join(home, '.claude/projects');
  let dirs = [];
  try { dirs = readdir(root); } catch { return null; }
  for (const d of dirs) {
    const file = path.join(root, d, `${sessionId}.jsonl`);
    if (exists(file)) return file;
  }
  return null;
}

/** The tmux-safe form of a unix user name, as runner sessions write it (runner-sessions.js). */
function tmuxSafe(s) { return String(s).replace(/_/g, '__').replace(/\./g, '_d'); }

/**
 * A turn's tmux session: `<user>-chat-<turn>-r`. The `-r` tail keeps it from
 * parsing as a project pane (as the briefing's and the cloud runner's), and
 * it is not a cloud runner session, so termag-box-update does not defer an
 * agent restart for it: the turn outlives the restart (KillMode=process).
 */
function turnSessionName(username, turnId) {
  return `${tmuxSafe(username)}-chat-${turnId}-r`;
}

/** Complete lines in a chunk of the event log: the lines and how many bytes they took. */
function completeLines(buf) {
  const text = buf.toString('utf8');
  const end = text.lastIndexOf('\n');
  if (end === -1) return { lines: [], bytes: 0 };
  const whole = text.slice(0, end + 1);
  return { lines: whole.split('\n').slice(0, -1), bytes: Buffer.byteLength(whole) };
}

/**
 * The transcript entries before the turn still running: Claude writes a
 * turn's messages to its session file as they happen, and the running turn
 * is replayed from its own event log instead, so its prompt and everything
 * after it are cut. Without that prompt in the transcript yet, nothing is cut.
 * The prompt is its text and its images (messageIdentity): an image-only
 * prompt's '' text alone would also match a line of tool results.
 */
function entriesBeforeTurn(entries, text, imageIds = []) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    // A message taken in mid-turn may repeat the prompt's words; it is never the prompt.
    if (e.type !== 'user' || e.isMeta || e.queued || e.origin) continue;
    const id = messageIdentity(e.message?.content);
    if (id && id.text === text && id.images.length === imageIds.length && id.images.every((x, k) => x === imageIds[k])) {
      return entries.slice(0, i);
    }
  }
  return entries;
}

const DIED = 'This turn stopped before Claude finished: its process ended while nobody was watching (the box may have restarted). Send the message again to continue.';
const TURN_EVENTS_MAX = 5000;
// The bytes the retained turns' event lists may add up to. TURN_EVENTS_MAX
// bounds how many events a turn keeps, not how large they are — one
// tool_result can be megabytes — and a parsed log outlives the turn, so the
// count alone would let a long-lived agent hold a busy turn's whole output.
const EVENT_LOG_MAX_BYTES = 16 * 1024 * 1024;
const ALIVE_CHECK_MS = 10_000;
const DONE_KEEP_MS = 60 * 60 * 1000;

/**
 * The runner. Each turn runs in its own tmux session (startProcess runs
 * chat-turn.js there), so it outlives this agent: the agent only tails the
 * turn's event log and forwards each line as a `chat-event` frame numbered
 * `seq` (its line, from 1). How far it got is kept beside the log, so an
 * agent started again resumes there, and a turn whose session is gone with
 * no `exit` is closed as died. A message sent while a turn runs waits in a
 * per-chat queue file and starts when that turn is over. A queue this agent
 * did not see grow (one found after a restart, or behind a turn taken up
 * from a previous agent) is parked: it never starts on its own, because the
 * chat may have been archived or its box stopped meanwhile. It starts when
 * the backend speaks for the chat again (a chat-send, or chat-history with
 * resumeQueue, both only for a live project), or chat-clear drops it.
 *
 * The backend's mode is a ceiling (services/chatTrust.ts). bypassPermissions
 * is applied only when this checkout is shown to be the project's own tree:
 * the main worktree, or a branch-off marked `own` whose upstream is this
 * repository and not a pull ref. Recomputed when the turn starts, so a mode
 * persisted on a queued job is not reused after an agent restart. A missing
 * marker, a detached HEAD, or a branch checked out from a pull request or a
 * fork stays read-only in the scratch config dir, including after a later
 * commit. chat-clear drops the queue and stops a running turn the same way
 * for either mode. The transcript still follows a renamed checkout.
 */
function pidIsAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code !== 'ESRCH'; }
}

/**
 * One turn's record: what it cost and how long it took, from Claude's result
 * event (total_cost_usd, duration_ms) and the runner's own clock when Claude
 * printed no result. Claude's transcript keeps neither, so the runner keeps
 * these next to the chat's state (~/.termag/chats/<chat>.turns.jsonl). Only
 * turns this runner started are recorded, so a turn continued in the terminal
 * pane never lands in the chat's total. `userUuid` is the transcript entry
 * Claude wrote for this turn, which is how a reload finds that bubble when
 * the same words were said again.
 *
 * `total_cost_usd` is the session's, not the turn's: `claude -p --resume`
 * restores what the session has cost so far (verified on 2.1.310). The record
 * keeps that as `sessionCostUsd`, and the turn's own cost, what the total grew
 * by since `previousTotal` (the session's last record), as `costUsd`.
 */
/**
 * The main thread's own usage in a turn's log: the sum of every result's `usage`, which is the main
 * thread's alone (a subagent's calls are in `modelUsage`, not here), across the results one process prints (a
 * background subagent's notification starts another), and the model its own replies came from (an assistant event
 * with no `parent_tool_use_id`). Checked on Claude Code 2.1.327: the results' usage adds up to the main transcript's
 * tokens exactly. Null with no result that has usage.
 */
function mainThreadUsage(log) {
  const t = { input: 0, output: 0, cacheRead: 0, write5m: 0, write1h: 0 };
  let seen = false;
  let model = null;
  for (const line of String(log || '').split('\n')) {
    if (!line.includes('"result"') && !line.includes('"assistant"')) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'assistant' && !ev.parent_tool_use_id && ev.message && typeof ev.message.model === 'string' && ev.message.model !== '<synthetic>') {
      model = ev.message.model;
    }
    if (ev.type !== 'result' || !ev.usage || typeof ev.usage !== 'object') continue;
    const u = ev.usage;
    const n = v => (Number.isFinite(v) && v > 0 ? v : 0);
    seen = true;
    t.input += n(u.input_tokens);
    t.output += n(u.output_tokens);
    t.cacheRead += n(u.cache_read_input_tokens);
    const split = u.cache_creation && typeof u.cache_creation === 'object';
    const w1h = split ? n(u.cache_creation.ephemeral_1h_input_tokens) : 0;
    t.write1h += w1h;
    t.write5m += split ? n(u.cache_creation.ephemeral_5m_input_tokens) : n(u.cache_creation_input_tokens);
    if (split && n(u.cache_creation_input_tokens) > n(u.cache_creation.ephemeral_5m_input_tokens) + w1h) {
      t.write5m += n(u.cache_creation_input_tokens) - n(u.cache_creation.ephemeral_5m_input_tokens) - w1h;
    }
  }
  return seen ? { tokens: t, model } : null;
}

/**
 * A token's weight against an input token, by Anthropic's list prices: output 5x, cache writes 1.25x (five
 * minutes) and 2x (an hour), cache reads 0.1x (0.05x on Opus 5.5, as backend/src/services/modelPricing.ts has it).
 */
function tokenWeights(model) {
  return { input: 1, output: 5, cacheRead: /opus-5-5/.test(String(model)) ? 0.05 : 0.1, write5m: 1.25, write1h: 2 };
}
const weighed = (t, w) => t.input * w.input + t.output * w.output + t.cacheRead * w.cacheRead + t.write5m * w.write5m + t.write1h * w.write1h;

/**
 * What a turn's main thread cost: its tokens (mainThreadUsage) at the price Claude's own `modelUsage`
 * puts on its model: that model's `costUSD` over its tokens, weighed alike, is the price of one input token, so only
 * the weights' ratios are assumed, never a price. The rest of the turn's cost (`costUsd`) is its subagents'. Null
 * when it can't be told: no usage, no main model, or one `modelUsage` has no cost for.
 */
function mainThreadCost(main, modelUsage) {
  if (!main || !modelUsage || typeof modelUsage !== 'object') return null;
  const names = Object.keys(modelUsage);
  const model = main.model && modelUsage[main.model] ? main.model : names.length === 1 ? names[0] : null;
  const m = model ? modelUsage[model] : null;
  if (!m || !Number.isFinite(m.costUSD) || m.costUSD <= 0) return null;
  const n = v => (Number.isFinite(v) && v > 0 ? v : 0);
  const w1h = n(m.cacheCreationEphemeral1hInputTokens);
  const w5m = Number.isFinite(m.cacheCreationEphemeral5mInputTokens) ? n(m.cacheCreationEphemeral5mInputTokens) : Math.max(0, n(m.cacheCreationInputTokens) - w1h);
  const all = { input: n(m.inputTokens), output: n(m.outputTokens), cacheRead: n(m.cacheReadInputTokens), write5m: w5m, write1h: w1h };
  const w = tokenWeights(model);
  const perInput = m.costUSD / weighed(all, w);
  if (!Number.isFinite(perInput) || perInput <= 0) return null;
  return Math.round(weighed(main.tokens, w) * perInput * 1e10) / 1e10;
}

/**
 * A turn's tokens for the context ring's Usage rows: its main thread's (mainThreadUsage: every result's
 * usage), cache writes as one count, and the model its replies came from. A Codex turn's results carry the same
 * Claude-shaped usage (codex-events.js usageOf), so any engine's that does. Null with no result that has usage.
 */
function turnTokens(usage) {
  if (!usage || !usage.tokens) return null;
  const t = usage.tokens;
  return { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.write5m + t.write1h };
}

const tokenCount = v => (Number.isSafeInteger(v) && v >= 0 ? v : null);
/** A stored record's tokens, re-validated: all four counts or nothing. */
function recordTokens(v) {
  if (!v || typeof v !== 'object') return null;
  const out = { input: tokenCount(v.input), output: tokenCount(v.output), cacheRead: tokenCount(v.cacheRead), cacheWrite: tokenCount(v.cacheWrite) };
  return Object.values(out).every(n => n != null) ? out : null;
}
const recordModel = v => (typeof v === 'string' && v.length > 0 && v.length <= 200 ? v : null);

function turnRecord({ turnId, prompt, sessionId, userUuid, result, startedAt, endedAt, exitCode, previousTotal = null, compactWindow = null, modelWindow = null, main = null, usage = main, context = null, costPerRun = false, estimatedRunUsd = null, requestedModel = null }) {
  const reported = result && typeof result.total_cost_usd === 'number' && Number.isFinite(result.total_cost_usd) ? result.total_cost_usd : null;
  // An engine whose result is its run's own cost (costPerRun: pi) adds it to the session's total, which the record
  // keeps as Claude's: the turn's own cost is then that run's, never what's left after the last total.
  const run = estimatedRunUsd ?? (costPerRun ? reported : null);
  const total = run == null ? reported : sessionTotalAfter(previousTotal, run);
  const own = turnCost(total, previousTotal);
  const duration = result && typeof result.duration_ms === 'number' && Number.isFinite(result.duration_ms)
    ? result.duration_ms
    : Math.max(0, endedAt - startedAt);
  return {
    turnId,
    at: new Date(endedAt).toISOString(),
    prompt: String(prompt || '').trim().slice(0, RECORD_PROMPT_CHARS),
    sessionId: sessionId || null,
    userUuid: typeof userUuid === 'string' && USER_UUID_RE.test(userUuid) ? userUuid : null,
    costUsd: own,
    sessionCostUsd: total,
    // Its main thread's own share of costUsd (mainThreadCost); the rest is its subagents'. Never more than the turn's
    // own cost. An older agent's record has no key at all.
    mainCostUsd: estimatedRunUsd == null ? mainCostOf(main, result, own) : own,
    durationMs: Math.round(duration),
    isError: result ? result.is_error === true : exitCode !== 0,
    // Where the turn's Claude Code compacted (autoCompactWindowOf), for the context ring of a reopened chat;
    // null is the model's full window. An older agent's record has no key at all.
    compactWindow: compactWindowOk(compactWindow) ? compactWindow : null,
    // A backend model's window (launchWindowOf), which a reopened chat's transcript does not carry; only on such a turn.
    ...(compactWindowOk(modelWindow) ? { modelWindow } : {}),
    // Its main thread's tokens and model (turnTokens), for the ring's Usage rows; null when no result said. An older
    // agent's record has neither key.
    tokens: turnTokens(usage),
    model: recordModel(usage && usage.model),
    // What the turn was asked for (`auto` for a Fireworks Auto turn, whatever it routed to): the transcript's reply
    // footnote names a serving model only for a turn it knows was Auto's, which pricing alone can't tell (Auto can
    // route to a model without Fireworks list rates). Only a turn that said has the key.
    ...(recordModel(requestedModel) ? { requestedModel: recordModel(requestedModel) } : {}),
    // Claude's context breakdown after the turn (contextBreakdownOf, chat-context-breakdown-enabled), for a reopened
    // chat's ring; only a turn that asked for it has the key.
    ...(context ? { context } : {}),
  };
}

const compactWindowOk = v => Number.isSafeInteger(v) && v > 0;

/** A turn's main-thread cost, at most its own cost (a rounding over it is all of it); null when it can't be told. */
function mainCostOf(main, result, own) {
  const c = mainThreadCost(main, result && result.modelUsage);
  if (c == null || own == null) return null;
  return Math.min(c, own);
}

/**
 * A turn's own cost from its session's total and the total the session's turn
 * before it reported. A total lower than that one is a counter that started
 * again (a session that did not restore it, another config dir or box): all
 * of it is this turn's.
 */
/** The session's total once a run that cost `run` is added to it, rounded as turnCost's difference is. */
function sessionTotalAfter(previousTotal, run) {
  return previousTotal == null ? run : Math.round((previousTotal + run) * 1e10) / 1e10;
}

function turnCost(total, previousTotal) {
  if (total == null) return null;
  // Rounded past Claude's own precision, so a difference of totals is no float noise.
  return previousTotal == null || total < previousTotal ? total : Math.round((total - previousTotal) * 1e10) / 1e10;
}

const finiteOrNull = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * The turn records in a turns file, oldest first; lines that are not one are
 * skipped. Each turn's cost is taken again from the session totals (turnCost),
 * across the whole file before the cut: a record from before `sessionCostUsd`
 * was kept has the session's total in `costUsd`, which every chat summed.
 */
function parseTurnRecords(text, max = TURN_RECORDS_MAX) {
  const out = [];
  const totals = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r.turnId !== 'string') continue;
    const sessionId = typeof r.sessionId === 'string' && r.sessionId ? r.sessionId : null;
    const total = 'sessionCostUsd' in r ? finiteOrNull(r.sessionCostUsd) : finiteOrNull(r.costUsd);
    // A record with no session has no turn before it to take from.
    const previous = sessionId ? totals.get(sessionId) ?? null : null;
    if (sessionId && total != null) totals.set(sessionId, total);
    out.push({
      turnId: r.turnId,
      at: typeof r.at === 'string' ? r.at : null,
      prompt: typeof r.prompt === 'string' ? r.prompt : '',
      sessionId,
      userUuid: typeof r.userUuid === 'string' && USER_UUID_RE.test(r.userUuid) ? r.userUuid : null,
      costUsd: turnCost(total, previous),
      sessionCostUsd: total,
      durationMs: typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) ? r.durationMs : null,
      isError: r.isError === true,
      ...('compactWindow' in r ? { compactWindow: compactWindowOk(r.compactWindow) ? r.compactWindow : null } : {}),
      ...(compactWindowOk(r.modelWindow) ? { modelWindow: r.modelWindow } : {}),
      ...('mainCostUsd' in r ? { mainCostUsd: finiteOrNull(r.mainCostUsd) } : {}),
      ...('tokens' in r ? { tokens: recordTokens(r.tokens) } : {}),
      ...('model' in r ? { model: recordModel(r.model) } : {}),
      ...('requestedModel' in r ? { requestedModel: recordModel(r.requestedModel) } : {}),
      ...(r.context && typeof r.context === 'object' && contextBreakdownOf(r.context) ? { context: contextBreakdownOf(r.context) } : {}),
    });
  }
  // Only the newest breakdown is ever shown: the older ones would only make the history reply bigger.
  let newest = -1;
  out.forEach((r, i) => { if (r.context) newest = i; });
  out.forEach((r, i) => { if (r.context && i !== newest) delete r.context; });
  return out.slice(-max);
}

function createChatRunner({
  home, send, isOpen = () => true, startProcess, sessionAlive, signalPid, stopSession = async () => {},
  pidAlive = pidIsAlive, interruptGraceMs = INTERRUPT_GRACE_MS, turnInterruptMs = TURN_INTERRUPT_MS, codexCompactBytes = CODEX_COMPACT_BYTES,
  env = process.env, claudeBin, piBin, cursorBin, devinBin, codexBin, username = 'user', log = () => {}, now = Date.now,
  readCheckout = null,
  // A pi session id for a chat's first pi turn; tests give their own.
  newSessionId = () => crypto.randomUUID(),
  // A backend's launch settings (backendSettings); tests give their own.
  launchSettings = null,
  // The telemetry env of one Claude run (chatTelemetryEnv); tests give their own.
  telemetrySettings = null,
  // Asks Haiku for a session's title (session-title.js generateTitle); tests give their own.
  titleGenerator = generateTitle,
  // Asks Haiku for a tool group's heading (tool-group-headings.js generateHeading); tests give their own.
  headingGenerator = toolGroupHeadings.generateHeading,
  // Asks Sonnet for a chat's summary (chat-summary.js, haiku-oneshot.js askHaiku); tests give their own.
  summaryGenerator = askHaiku,
  codexLabelGenerator = codexChatLabel,
  // An ask's turn is over (exit written, every line forwarded), before it is
  // marked done; and ask jobs a queue dropped without running. agent/ask-chat.js.
  onTurnDone = async () => {}, onDropped = () => {},
  // This boot (box-notice.js bootIdentity); tests give their own.
  bootNow = () => boxNotice.bootIdentity(),
  // The session's space memory (space-memory.js); tests give their own.
  memory = null,
  // The box's Claude Enterprise spend (claude-plan-usage.js); tests give their own.
  planUsage = null,
  // The box's t3 server's threads (t3-bridge.js threadSession, threadRelease,
  // threadAdopt): who else may be running this chat's session. Each answers
  // { result, … }; none means no t3 server on this box.
  t3Sessions = null,
  // A checkout's fingerprint (checkout-fingerprint.js), for chat-compact-unchanged-v1; tests give their own.
  fingerprintCheckout = cwd => checkoutFingerprint(cwd, { startupPaths: STARTUP_CONFIG_PATHS }),
  // What a confined turn's broker entries run as headersHelper (broker-mcp.js): termag-mcp-headers beside the
  // termag-credentials this agent runs, and the agent config it reads the box token from. Without the config, none load.
  mcpHeadersHelper = DEFAULT_MCP_HEADERS,
  agentConfig = null,
  // The orchestrator endpoint this agent process dialed at startup (agent.js termag_url). A Self-hosted turn derives
  // its inference base URL from this, never from agent.config.json: a full-access turn runs as the box user, so it
  // can rewrite that file, and a later read-only or unattended turn must not be sent to the host it names there.
  termagUrl = null,
  // Where turns, chats and the chat-* folders live (agent.config.json state_dir, state-dir.js). Two agents on one box
  // (scripts/stage) each have their own, so neither takes up or abandons the other's turns.
  stateDir = path.join(home, '.termag'),
  // A Codex turn's auth command (codexConfig): termag-claude-token, which prints the box token from agentConfig.
  claudeTokenHelper = DEFAULT_CLAUDE_TOKEN_HELPER,
  // The bytes the retained turns' parsed event logs may add up to; tests give their own.
  eventLogMaxBytes = EVENT_LOG_MAX_BYTES,
}) {
  const t3s = t3Sessions || {
    session: async () => ({ result: 'unsupported' }),
    release: async () => ({ result: 'unsupported' }),
    adopt: async () => ({ result: 'unsupported' }),
  };
  const plan = planUsage || claudePlanUsage.createPlanUsage({ home, env });
  const inspectCheckout = readCheckout || (cwd => readCheckoutFacts(cwd));
  const settingsFor = launchSettings || (b => backendSettings(b, { env: b.backend === 'vercel' && agentConfig ? { ...env, TERMAG_AGENT_CONFIG: agentConfig } : env }));
  const telemetryFor = telemetrySettings || (o => chatTelemetryEnv(o, { home, env }));
  /**
   * The apiKeyHelper of an unattended Full access compact (chat-compact-isolated-v1): this runner's own termag-claude-token
   * with the agent's config, as termag-credentials writes it for the gateway, while the box is on termag's gateway;
   * null off it (an OAuth login is linked by reference instead) or without both files. Never the owner's command.
   */
  const ownTokenHelper = () => (claudeOnGateway(home, env) && fs.existsSync(claudeTokenHelper) && agentConfig && fs.existsSync(agentConfig)
    ? `${shQuote(claudeTokenHelper)} ${shQuote(agentConfig)}` : null);
  const images = chatImages.createImageStore(home, fs, path.join(stateDir, 'chat-images'));
  /**
   * A history read's line as it will be sent, and measured against the page's
   * `budget` before it counts: its images as references, a long tool_result as
   * its head plus a reference (trimToolResults), and, when the line is still
   * over the budget, an assistant call's input cut to its heads
   * (trimToolUseInputs). A line bigger than the budget used to be skipped
   * whole, and a skipped line newer than the page is one paging cannot reach.
   * `readback`: the engine's transcript is one toolResult reads, so a head
   * left there loads whole.
   */
  const shrinkEvent = (chatKey, sessionId, readback) => (e, budget = Infinity) => {
    const stripped = images.stripEvent(chatKey, e);
    const shrunk = readback ? trimToolResults([stripped], sessionId)[0] : stripped;
    if (Buffer.byteLength(JSON.stringify(shrunk)) + 1 <= budget) return shrunk;
    return trimToolUseInputs(shrunk);
  };
  const memoryFor = memory || spaceMemory.createSpaceMemory({ home, env, log, stateDir });
  /** A message's content line for stdin: its images as blocks (the ones still on disk), then its text. */
  const messageBlocks = job => (Array.isArray(job.images) ? job.images.map(ref => images.block(job.chatKey, ref)).filter(Boolean) : []);
  /**
   * A Codex message's images (chat-codex-images-v1): the references whose stored copy is still on disk, and those
   * copies' absolute paths, which Codex reads as `localImage` inputs. Never their bytes in a file of the turn's.
   */
  const codexImageFiles = job => {
    const refs = [];
    const files = [];
    for (const ref of Array.isArray(job.images) ? job.images : []) {
      const file = images.imageFile(job.chatKey, ref);
      if (file) { refs.push(ref); files.push(file); }
      else if (job.claudePdf && ref.mediaType === chatImages.PDF) refs.push(ref);
    }
    return { refs, files };
  };
  const root = path.join(stateDir, 'chats');
  const turnsDir = path.join(root, 'turns');
  const pdfDirectory = chatKey => path.resolve(stateDir, 'chat-images', chatKey);
  // Which agent started a turn: the config file it loaded. A termag_url migration (termag-reconcile) leaves the file
  // where it is, and the staging mirror has its own. `server`, the URL dialed, stays on the turn for the log only.
  const agentIdentity = agentConfig ? path.resolve(agentConfig) : null;
  const serverId = termagUrl ? String(termagUrl).split('?')[0] : null;
  const pdfIds = refs => (refs ?? []).filter(ref => ref.mediaType === chatImages.PDF).map(ref => ref.id);
  function pdfConfigFile(job) {
    if (!job.claudePdf) return null;
    const keyFile = path.join(root, 'codex', job.chatKey, 'pdf.key');
    try { fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const file = path.join(job.turnDir, 'pdf-config.json');
    writeJson(file, { directory: pdfDirectory(job.chatKey),
      key: fs.readFileSync(keyFile, 'utf8'), ids: pdfIds(job.images) });
    return file;
  }

  const active = new Map();
  const parked = new Set();
  const foreignLogged = new Set();
  // Chats a chat-clear is stopping. A send is refused and nothing queued
  // starts, so no turn runs after the revoke was told the chat is stopped.
  const clearing = new Set();
  // A startTurn that has begun but not yet reached active.set. The checkout
  // inspect awaits before that, and history has to say running through it:
  // otherwise Open in full UI types claude --resume into the same session.
  const starting = new Set();
  // Chats Open in full UI has claimed. A queued job stays queued until the
  // claim is released, so it cannot start in the gap before the resume is typed.
  const resumeHolds = new Set();
  const bin = () => claudeBin || resolveClaude({ home, env });
  const piLauncher = () => piBin || resolvePi({ home, env });
  const gatewayPi = () => resolvePi({ home, env: { ...env, TERMAG_CHAT_PI: 'pi' } });
  const devinPath = () => devinBin || resolveDevin({ home, env });
  const codexOrchestratorSkill = path.join(home, '.agents/skills/agent-orchestrator/SKILL.md');
  const codexPath = () => codexBin || resolveCodex({ env });
  /** Where the turn wrapper keeps an engine's transcripts when its own store can't be read (chat-engines.js runnerTranscript). */
  const runnerTranscripts = engine => path.join(root, 'sessions', engine);
  /** Write `data` at `file` as a whole: a restore cut off leaves the old file, never half of the new one. */
  const writeFileAtomic = (file, data) => {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, data, { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  /**
   * A chat's own Cursor workspace (cursorTurnArgs): never a checkout, the same path on every turn, and emptied before
   * each one. A turn's shell runs there, so an open turn could leave a `.cursor/hooks.json` in it that `--trust` would
   * run at the next turn's session start, a confined one's included. Nothing a turn leaves there outlives it: the
   * folder's contents go (links as links, never what they point at), and a folder put in its place by a link is
   * made again.
   */
  const cursorWorkspace = chatKey => {
    const dir = path.join(root, 'cursor-workspaces', chatKey);
    try {
      if (fs.lstatSync(dir).isSymbolicLink()) fs.unlinkSync(dir);
    } catch { /* not there yet */ }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
    return dir;
  };
  /**
   * What the runner needs of an engine that isn't Claude Code (chat-engines.js), by id: its binary and whether
   * it can run a headless turn (else why not), its argv, its read-only tools (for the read-only notice), the model
   * and effort a send may name, and its session file: where it is, how it moves with the checkout, the id of a
   * turn's user entry in it, and its history.
   */
  const codexBrokerOwner = (mode, job) => mode === TRUSTED_MODE && job.ownerTurn && job.brokerMcp?.connectors === 'owner';
  const codexBrokerServers = (mode, job) => {
    const automation = mode === AUTO_MODE && job.automationRun && !job.ask && !job.spaceTurn;
    if (job.brokerMcp?.connectors !== 'owner' || (!automation && !codexBrokerOwner(mode, job))) return {};
    const servers = brokerMcp.brokerServers(home, job.brokerMcp.broker, { headersHelper: mcpHeadersHelper, agentConfig });
    if (!automation) return servers;
    for (const [name, server] of Object.entries(servers)) {
      const prefix = `mcp__${name}__`;
      const tools = job.brokerMcp.allow.filter(rule => rule.startsWith(prefix) && !rule.endsWith('*') &&
        !job.brokerMcp.deny.some(deny => deny.endsWith('*') ? rule.startsWith(deny.slice(0, -1)) : rule === deny));
      if (tools.length) server.enabledTools = tools.map(rule => rule.slice(prefix.length));
      else delete servers[name];
    }
    return servers;
  };
  const codexBrokerSnapshot = servers => JSON.stringify(Object.keys(servers).sort().map(name => [name, servers[name].url, ...(servers[name].enabledTools ?? [])]));

  const headless = {
    pi: {
      bin: job => job?.selfhostGateway ? gatewayPi() : piLauncher(),
      // A launcher from before --headless would start an interactive pi with the status extension.
      // resolvePi gives a bare name only when no launcher is found, PATH included.
      notReady: (b, _mode, { facts, job } = {}) => {
        if (job?.selfhostGateway) {
          const refused = selfhostRefusal(job, facts);
          if (refused) return refused;
          return !path.isAbsolute(b) ? 'Pi is missing. Install the pinned version with termag-pi-update.' : null;
        }
        return path.isAbsolute(b) && piLauncherReady(b) ? null : path.isAbsolute(b) && fs.existsSync(b) ? PI_LAUNCHER_OUTDATED : PI_LAUNCHER_MISSING;
      },
      args: (sessionId, mode, job) => [
        ...(job.selfhostGateway ? ['--provider', 'termag-selfhost', '-e', path.join(__dirname, 'pi-selfhost-provider.ts')] : ['--headless']),
        ...piTurnArgs(sessionId, mode, { model: job.model, effort: job.effort, noConnectors: Boolean(job.brokerMcp && job.brokerMcp.connectors === 'none') }),
      ],
      env: (_mode, job, dir) => job.selfhostGateway ? { TERMAG_PI_SELFHOST_CONFIG: path.join(dir, 'selfhost.json') } : {},
      readOnlyTools: PI_READ_ONLY_TOOLS,
      modelArg: piModelArg,
      effortArg: piThinkingArg,
      findSession: sessionId => findPiSession(home, sessionId),
      rehome: (sessionId, cwd) => rehomePiSession(home, sessionId, cwd),
      userEntryId: piUserEntryId,
      historyEntries: piHistoryEntries,
      // The Claude-shaped transcript the turn wrapper keeps (createTranscriptTee): pi's own session file is pi's shape,
      // so the orchestrator's stored copy reads this, not findSession's native file.
      storedTranscript: sessionId => {
        if (!isSessionId(sessionId)) return null;
        const file = path.join(runnerTranscripts('pi'), `${sessionId}.jsonl`);
        return fs.existsSync(file) ? file : null;
      },
    },
    // Cursor's own store is SQLite: the turn wrapper keeps the session's transcript, Claude-shaped (chat-turn.js
    // createTranscriptTee), so its user entries and history read as Claude's do. It isn't kept by checkout, so a
    // renamed checkout moves nothing here; cursor-agent itself files a chat by workspace, and may not resume one
    // from the new path.
    cursor: {
      bin: () => cursorBin || resolveCursor({ home, env }),
      notReady: b => (path.isAbsolute(b) && fs.existsSync(b) ? null : CURSOR_MISSING),
      args: (sessionId, mode, job) => cursorTurnArgs(sessionId, mode, { model: job.model, workspace: cursorWorkspace(job.chatKey), checkout: job.cwd }),
      notice: job => cursorNotice(job.cwd),
      // The chat's config folder on every turn (its sessions), and a confined turn's own HOME, with none of the box
      // user's hooks (cursorConfinedHome). Only bypassPermissions, on a tree the owner trusts, is the box user's Cursor.
      env: (mode, job) => ({
        // No prompts: gh denied, the one rule --force keeps (it can't ask before an approval or a merge).
        CURSOR_CONFIG_DIR: cursorConfigDir(root, job.chatKey),
        ...(mode === 'bypassPermissions' ? {} : { HOME: cursorConfinedHome({ root, chatKey: job.chatKey, home, env }) }),
      }),
      readOnlyTools: CURSOR_READ_ONLY_TOOLS,
      modelArg: cursorModelArg,
      effortArg: () => null,
      findSession: sessionId => {
        if (!isSessionId(sessionId)) return null;
        const file = path.join(runnerTranscripts('cursor'), `${sessionId}.jsonl`);
        return fs.existsSync(file) ? file : null;
      },
      rehome: () => {},
      userEntryId: userPromptUuid,
      historyEntries: (jsonl, max, opts) => historyEntries(jsonl, max, opts),
    },
    // Devin's ACP server, driven by devin-acp.js under this agent's node (DEVIN_DRIVER). Its store is SQLite, so the
    // turn wrapper keeps the transcript, as Cursor's. It keeps the session in the chat's own store (devinChatDirs),
    // in the chat's own workspace, not by checkout, so a renamed checkout moves nothing.
    devin: {
      bin: () => process.execPath,
      notReady: (_bin, mode) => {
        const d = devinPath();
        if (!path.isAbsolute(d) || !fs.existsSync(d)) return DEVIN_MISSING;
        // A read-only turn's HOME holds only a link to the box user's login (devinChatDirs), and its environment none
        // of Devin's own variables (devin-acp.js devinEnv): with no login file, Devin would start and then refuse the
        // prompt ("Please log in to use Devin"), so the turn says why before it starts. A full-access or review turn is
        // the box user's own Devin, which may be signed in some other way: it's left to Devin.
        return devinTier(mode) === 'read' && !fs.existsSync(devinLogin({ home, env })) ? DEVIN_SIGNED_OUT : null;
      },
      args: (sessionId, mode, job) => devinTurnArgs(sessionId, mode, {
        devin: devinPath(),
        dirs: devinChatDirs({ root, chatKey: job.chatKey, home, env, readOnly: devinTier(mode) === 'read', rules: devinRulesFor(mode) }),
        checkout: job.cwd,
        turnDir: job.turnDir,
      }),
      notice: (job, mode) => devinNotice(job.cwd, mode),
      readOnlyTools: DEVIN_READ_ONLY_TOOLS,
      modelArg: () => null,
      effortArg: () => null,
      findSession: sessionId => {
        if (!isSessionId(sessionId)) return null;
        const file = path.join(runnerTranscripts('devin'), `${sessionId}.jsonl`);
        return fs.existsSync(file) ? file : null;
      },
      rehome: () => {},
      userEntryId: userPromptUuid,
      historyEntries: (jsonl, max, opts) => historyEntries(jsonl, max, opts),
    },
    // Codex's app server, driven by codex-app.js under this agent's node (CODEX_DRIVER), in the checkout, under a
    // CODEX_HOME of the chat's own (codexChatHome). Its rollouts are Codex's shape, so the turn wrapper keeps the
    // transcript, as Cursor's and Devin's. A thread is kept in that CODEX_HOME, not by checkout: a renamed checkout
    // moves nothing here, and the next turn's thread/resume names the new cwd.
    codex: {
      bin: () => process.execPath,
      notReady: (_bin, mode, { facts, job } = {}) => {
        // The clone's own tree, and the source checkout's verdict the orchestrator carried in (ask-codex-v1): a clone
        // seeded from a tree a Codex chat on the source is refused for is refused here too.
        const foreign = codexTreeRefusal(facts) || (job?.ask?.codexTreeRefused ?? null);
        if (foreign) return foreign;
        if (job?.requireFullPolicy && (mode !== TRUSTED_MODE || job.ownerTurn !== true || job.ask || job.spaceTurn || job.unattended || job.automationRun)) {
          return 'This Codex route requires a regular owner turn with Full access';
        }
        const automation = job?.automationRun === true && !job.ask;
        if (automation && mode !== AUTO_MODE) return 'Codex automation runs require a trusted checkout with automatic tool review';
        const readOnly = codexReadRefusal(mode, facts, automation);
        if (readOnly) return readOnly;
        if (job?.orchestrator && !fs.existsSync(codexOrchestratorSkill)) return 'The Codex orchestrator skill is missing. Run termag-reconcile on this box.';
        const c = codexPath();
        if (!path.isAbsolute(c) || !fs.existsSync(c)) return CODEX_MISSING;
        // What the package says, without running it: an old Codex says so before the turn starts. An unread version
        // is checked again by prepare, with `codex --version`.
        const v = codexVersionOf(c);
        if (v && !versionAtLeast(v, CODEX_MIN_VERSION)) return codexTooOld(v);
        // The model is reached through the gateway with the box token: the send names the gateway, and the token
        // helper prints the token from the agent's config.
        if (!codexGatewayArg(job && job.codexGateway)) return CODEX_NO_GATEWAY;
        return fs.existsSync(claudeTokenHelper) && agentConfig && fs.existsSync(agentConfig) ? null : CODEX_NO_TOKEN;
      },
      // The chat's CODEX_HOME and its config (the gateway, the model's profile, the token helper), and the Codex's
      // version, before the argv (async: `codex --version` may take a moment).
      prepare: async (mode, job) => {
        if (codexFireworksModel(job.model) && managedFireworksProxy() !== fireworksGateway(job.codexGateway)) {
          throw new Error('This box does not use the selected managed Fireworks gateway. Reconnect the agent before retrying.');
        }
        if (isClaudeCodexProfile(job.model) && managedClaudeProxy(home, env) !== claudeProxyOrigin(job.codexGateway)) {
          throw new Error('This box does not use the selected managed Claude gateway. Reconnect the agent before retrying.');
        }
        const mcpServers = codexBrokerServers(mode, job);
        const refreshMcp = codexBrokerOwner(mode, job) && codexRetainsBackground(mode, job) && !!job.turnDir;
        const dirs = await codexChatPrepare({
          root, chatKey: job.chatKey, automationCheckout: job.automationRun === true && !job.ask ? job.cwd : null, codex: codexPath(), gateway: job.codexGateway, model: job.model, context: job.context, subagents: !job.unattended, questions: codexAsksPerson(job), tokenHelper: claudeTokenHelper, agentConfig,
          mcpServers, deferMcp: refreshMcp,
          compactLimit: isClaudeCodexProfile(job.model) ? null : codexCompactLimitFor(home, job.model),
        });
        const snapshot = codexBrokerSnapshot(mcpServers);
        if (!refreshMcp) return { ...dirs, brokerSnapshot: snapshot };
        const initial = brokerMcp.codexMcpConfig(mcpServers);
        const config = fs.readFileSync(path.join(dirs.home, 'config.toml'), 'utf8');
        const file = path.join(job.turnDir, 'codex-mcp.json');
        const base = config.slice(0, config.length - initial.length);
        writeJson(file, { home, broker: job.brokerMcp.broker, paths: { headersHelper: mcpHeadersHelper, agentConfig }, initial, base });
        return { ...dirs, brokerSnapshot: snapshot, mcpRefreshFile: file };
      },
      args: (sessionId, mode, job, dirs) => codexTurnArgs(sessionId, mode, { codex: codexPath(), home: dirs.home, claudeProxy: dirs.claudeProxy, pdfConfigFile: mode === TRUSTED_MODE ? pdfConfigFile(job) : null, vercelProvider: dirs.vercelProvider, fireworks: dirs.fireworks, ergoProxy: dirs.ergoProxy, checkout: job.cwd, model: job.model, effort: job.effort, orchestratorSkill: job.orchestrator ? codexOrchestratorSkill : null, automation: job.automationRun === true && !job.ask, instructionsFile: codexAskInstructions(job) ?? codexChatInstructions(home, job, mode === TRUSTED_MODE), questions: codexAsksPerson(job) ? job.turnDir : null }),
      readOnlyTools: CODEX_READ_ONLY_TOOLS,
      modelArg: codexModelArg,
      effortArg: codexEffortArg,
      findSession: sessionId => {
        if (!isSessionId(sessionId)) return null;
        const file = path.join(runnerTranscripts('codex'), `${sessionId}.jsonl`);
        return fs.existsSync(file) ? file : null;
      },
      rehome: () => {},
      userEntryId: userPromptUuid,
      historyEntries: (jsonl, max, opts) => historyEntries(jsonl, max, opts),
    },
  };
  /** A session's own file: Claude's transcript, or the engine's session file. */
  const transcriptOf = (engine, sessionId) => {
    const spec = engineSpec(engine);
    return spec.claudeCode ? findTranscript(home, sessionId) : headless[spec.id].findSession(sessionId);
  };
  const readGoal = createGoalReader();
  const sessionGoal = (engine, sessionId) => readGoal(sessionId ? transcriptOf(engine, sessionId) : null, engine);
  // The sessions whose goal this runner itself authorized (Security Agent, #2205): an owner's /goal started a
  // goal-enabled turn there, or the goal was cleared. A transcript line is not proof: a Full-access turn can write
  // its own session file, and a goal line there must not arm an open-ended continuation the owner never asked for.
  // In memory only, so a runner restart forgets them and the owner's next /goal (or a fresh goal) arms them again.
  // The transcript still mirrors the goal for display (history, sessionGoal below).
  const goalSessions = new Set();
  // The handoffs this runner itself kept for a chat's next turn (finishHandoff), by chat: its id and the body the write
  // turn answered. The pending file alone is not proof (Security Agent, #2322): a Full-access turn runs as the box user
  // and could write another chat's, planting hidden instructions for that chat's next turn. So only a handoff kept here,
  // with the same id and body, is read in. In memory only, as goalSessions: a runner restart forgets it, and that next
  // turn starts without it (the handoff's card stays in the transcript to read).
  // A Restart's entry also keeps the session it came from (`from`): that, not the file's, makes it a Restart's, which
  // only the owner's turn takes (Devin, #2339).
  const keptHandoffs = new Map();
  // A fingerprint still being taken at a turn's end, by chat: an unattended compact waits for it.
  const checkoutNotes = new Map();
  // The latest note by chat: a slower, earlier one never writes over a later turn's (Bugbot on #2364).
  const checkoutNoteSeq = new Map();
  /**
   * The checkout the owner's attended Full access turn ended on (chat-compact-unchanged-v1). One that can't be read
   * leaves none, so an unattended compact is refused until their next turn ends.
   */
  function noteAttendedCheckout(chatKey, cwd) {
    const seq = (checkoutNoteSeq.get(chatKey) || 0) + 1;
    checkoutNoteSeq.set(chatKey, seq);
    const p = (async () => {
      const print = await fingerprintCheckout(cwd).catch(() => null);
      if (checkoutNoteSeq.get(chatKey) !== seq) return;
      try {
        if (print) { ensureRoot(); writeJson(checkoutFile(chatKey), { cwd, head: print.head, tree: print.tree, at: new Date(now()).toISOString() }); }
        else fs.rmSync(checkoutFile(chatKey), { force: true });
      } catch (err) { log(`[CHAT] ${chatKey}: checkout fingerprint: ${err.message}`); }
    })();
    checkoutNotes.set(chatKey, p);
    void p.finally(() => { if (checkoutNotes.get(chatKey) === p) checkoutNotes.delete(chatKey); });
    return p;
  }
  const keptPendingOf = chatKey => {
    const h = chatHandoff.pendingOf(root, chatKey);
    const kept = keptHandoffs.get(chatKey);
    return h && kept && kept.id === h.id && kept.body === h.body ? { ...h, from: kept.from ?? null } : null;
  };
  // A Restart's continuation whose handoff is still being written (its write turn runs here, recovered ones too): it
  // takes no message until then, or its first turn would start without the handoff (Bugbot, #2339).
  const restartWriting = chatKey => [...active.values()].some(t => t.meta.handoff && t.meta.handoff.mode === 'restart'
    && t.meta.handoff.next && t.meta.handoff.next.chatKey === chatKey && !fs.existsSync(path.join(t.dir, 'done')));
  const goalKey = (engine, sessionId) => `${engine}:${sessionId}`;
  const goalAuthorized = (engine, sessionId) => isSessionId(sessionId) && goalSessions.has(goalKey(engine, sessionId));
  /** Apply a goal action to a session's record: a set arms it, a clear stops authorizing it. */
  const setGoalAuthorization = (engine, sessionId, action) => {
    if (!isSessionId(sessionId) || (action !== 'set' && action !== 'clear')) return;
    const key = goalKey(engine, sessionId);
    if (action === 'set') goalSessions.add(key);
    else goalSessions.delete(key);
  };
  /** The record a turn's own goal command establishes before any live command: null when it changes none. */
  const turnGoalBaseline = t => t.meta.goalAction === 'clear' ? 'clear'
    : (t.meta.goalAction === 'set' || t.meta.goalInput === true) ? 'set' : null;
  /**
   * A goal command that took effect by going into a turn already running (a command starting or queuing a turn of
   * its own does it when that turn names its session). A send refused before this point never changed the record.
   *
   * The action stays on the turn (`goalActionApplied`): its init may not have been forwarded yet, and a Claude
   * edit/clear interrupts the query, which can emit another init — every one of the turn's inits re-applies the
   * action instead of falling through to `goalInput` and re-arming what a clear just stopped. A set is idempotent.
   *
   * Each applied command is kept under the inbox job's name with the state it saw, so Stop dropping the job unread
   * can put that back (below): an eagerly applied command that never reached the turn must not change anything.
   * Until the turn's first init names its session, the record does not yet hold the turn's own goal command (the
   * `/goal` it started with, or a continuation), so a prior is left unset and filled then (`fillGoalUndoPriors`)
   * from that baseline — never from the state before it, which would drop the original goal on a Stop (Devin, #2205).
   */
  const applyGoalAuthorization = (t, job, inboxName) => {
    if (job.goalAction !== 'set' && job.goalAction !== 'clear') return;
    const previous = t.goalActionApplied;
    t.goalActionApplied = job.goalAction;
    const sessionId = readState(t.meta.chatKey).sessionId;
    const engine = engineSpec(t.meta.engine).id;
    let prior;
    if (isSessionId(sessionId)) {
      // Once the turn's first init has run, the record is the state this command saw. Before it, the turn's own
      // goal command and earlier live commands may not be on it yet: use what this turn will have established, so a
      // Stop before that init can still put it back (Devin, #2205).
      prior = t.goalInitDone
        ? (goalAuthorized(engine, sessionId) ? 'set' : 'clear')
        : (previous ?? turnGoalBaseline(t) ?? (goalAuthorized(engine, sessionId) ? 'set' : 'clear'));
      setGoalAuthorization(engine, sessionId, job.goalAction);
    }
    if (inboxName) t.goalAuthUndo = { ...t.goalAuthUndo, [inboxName]: { action: job.goalAction, prior } };
  };
  /**
   * The init that first names the turn's session: commands the turn took in before that have no prior state yet.
   * Fill them, oldest first, from the turn's own baseline and then each earlier command's action, before this init
   * applies anything — the state they actually followed, so dropping them puts the original goal back (Devin, #2205).
   */
  const fillGoalUndoPriors = (t, sessionId) => {
    if (!t.goalAuthUndo) return;
    const engine = engineSpec(t.meta.engine).id;
    let prev = turnGoalBaseline(t) ?? (goalAuthorized(engine, sessionId) ? 'set' : 'clear');
    const names = Object.keys(t.goalAuthUndo).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    for (const name of names) {
      const undo = t.goalAuthUndo[name];
      if (!undo.prior) undo.prior = prev;
      prev = undo.action;
    }
  };
  /**
   * Stop (or a turn's end) drops a running turn's unread inbox: a goal command still there never reached the turn,
   * so the state it saw when written goes back, newest first (the oldest job's prior state is the one before them
   * all). What survives stays the action the turn's later inits re-apply; with nothing left, a dropped command must
   * not be replayed by one (Cursor/Devin, #2205).
   */
  const restoreDroppedGoalAuth = (t, names = null, { failedMarkers = false } = {}) => {
    if (!t.goalAuthUndo) return;
    const sessionId = readState(t.meta.chatKey).sessionId;
    const engine = engineSpec(t.meta.engine).id;
    const dropped = (names ?? waitingInbox(t).map(e => path.basename(e.file))).filter(name => t.goalAuthUndo[name]);
    for (const name of dropped.reverse()) {
      const undo = t.goalAuthUndo[name];
      // A failure marker is a file the Full-access turn can write or delete itself, so it is not proof the provider
      // missed the command. It may only ever LOWER authorization: rolling a command whose prior was armed back to
      // `set` would let a forged marker re-arm a goal the owner just cleared. Leave such a command applied (and its
      // record in place, so the recompute below keeps it as the newest action); only a prior `clear` is safe to
      // restore (fail-closed, Devin, #2205).
      if (failedMarkers && undo.prior !== 'clear') continue;
      if (isSessionId(sessionId) && undo.prior) setGoalAuthorization(engine, sessionId, undo.prior);
      delete t.goalAuthUndo[name];
    }
    // A later init of this turn re-applies goalActionApplied: it must be the newest action that was not dropped,
    // or none at all, never the one Stop just rolled back. The record itself follows it too, so a dropped command
    // cannot leave a surviving command's effect unmade.
    const left = Object.keys(t.goalAuthUndo).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    if (left.length) {
      t.goalActionApplied = t.goalAuthUndo[left[left.length - 1]].action;
      if (isSessionId(sessionId)) setGoalAuthorization(engine, sessionId, t.goalActionApplied);
    } else delete t.goalActionApplied;
  };
  /**
   * A goal command the wrapper claimed (`.applying`) but could not apply: codex-app.js renames it `.failed` when
   * the request errors or the app server exits first. A successful apply is `.accepted` and stays; an interrupted
   * request of unknown outcome (still `.applying`) is left applied. Every one of those files is in the turn's inbox,
   * which a Full-access turn can write (it runs as the box user), so a marker is not trusted to re-arm: the restore
   * may only roll authorization back to `clear`, never to `set` (restoreDroppedGoalAuth), or a forged `.failed`
   * would undo an owner's `/goal clear` (Devin, #2205). A failed clear therefore stays cleared, fail-closed.
   */
  const reconcileFailedGoalAuth = t => {
    if (!t.goalAuthUndo) return;
    let names;
    try { names = fs.readdirSync(inboxDir(t)); } catch { return; }
    const failed = names.filter(name => /^\d+\.failed$/.test(name)).map(name => name.replace(/\.failed$/, '.json'));
    if (failed.length) restoreDroppedGoalAuth(t, failed.sort((a, b) => parseInt(a, 10) - parseInt(b, 10)), { failedMarkers: true });
  };
  let lastAliveCheck = 0;
  // poll/send/history/clear wait out an in-flight recover, so a chat-send
  // cannot start a second turn on a session recover has not taken up yet.
  // holdRecover() arms it at process start; until recover() finishes it stays
  // shut. Tests that never hold it see an already-open gate.
  let gate = Promise.resolve();
  let releaseGate = null;
  // A close during recover() cannot arm a gate while releaseGate is already
  // set. Remember it and re-arm in the finally, before the old gate resolves,
  // so the next connection waits for its own chat-recover.
  let recovering = 0;
  let holdAgain = false;
  // The lines history() last parsed out of each transcript file (transcript-lines.js
  // createHistoryCache): a poll of a chat whose file has not changed parses nothing,
  // and one whose file only grew parses just the appended bytes. Per runner, so a
  // chat's history is never answered from another's (a test's) read.
  const historyCache = createHistoryCache();

  const stateFile = chatKey => path.join(root, `${chatKey}.json`);
  const queueFile = chatKey => path.join(root, `${chatKey}.queue.json`);
  // The Codex thread Bedrock refused as too long (noteCodexTooLong). Not in the state file: chat-turn.js rewrites that
  // whole file at each turn end, and a retry that fails for another reason never saw the refusal.
  const codexTooLongFile = chatKey => path.join(root, `${chatKey}.codex-too-long.json`);
  // Automatic sends (an ask's finish notice, a follow's update) queued before the thread's refusal: held beside the
  // queue, whose head must not be a job that can't start yet (startNext). They go back in once it can (releaseHeld).
  const heldFile = chatKey => path.join(root, `${chatKey}.held.json`);
  // When No prompts was last turned off for a chat (reviewBypassOff): a grant that arrived before it no longer stands.
  const bypassOffFile = chatKey => path.join(root, `${chatKey}.bypass-off.json`);
  // The sessions a context reset left behind, oldest first. Not in the state
  // file: chat-turn.js rewrites that whole file when a turn ends.
  const earlierFile = chatKey => path.join(root, `${chatKey}.earlier.json`);
  // Clears Resume undid: { sessionId, clearedAt, resumedAt }, oldest first.
  const undoneFile = chatKey => path.join(root, `${chatKey}.undone.json`);
  // The answers given to the sends that carried an id (chat-send-ids.js), newest last.
  const sendsFile = chatKey => path.join(root, `${chatKey}.sends.json`);
  function readUndone(chatKey) {
    const list = readJson(undoneFile(chatKey), []);
    return Array.isArray(list)
      ? list.filter(e => e && isSessionId(e.sessionId) && typeof e.clearedAt === 'string' && typeof e.resumedAt === 'string').slice(-UNDONE_MAX)
      : [];
  }
  /**
   * A session's entries with its undone clears put back where they were: a
   * `context-cleared` line with `resumedAt`, after the last entry written
   * before the clear.
   */
  function withUndone(entries, sessionId, undone) {
    const marks = undone.filter(u => u.sessionId === sessionId);
    if (!marks.length) return entries;
    const out = entries.slice();
    for (const u of marks) {
      let i = out.length;
      while (i > 0 && !(typeof out[i - 1].timestamp === 'string' && out[i - 1].timestamp <= u.clearedAt)) i--;
      out.splice(i, 0, { type: 'context-cleared', at: u.clearedAt, resumedAt: u.resumedAt, ...(typeof u.handoff === 'string' ? { handoff: u.handoff } : {}) });
    }
    return out;
  }
  // Each with the engine that made it (an entry from before engines is Claude's).
  function readEarlier(chatKey) {
    const list = readJson(earlierFile(chatKey), []);
    return Array.isArray(list)
      ? list.filter(e => e && isSessionId(e.sessionId) && typeof e.clearedAt === 'string')
        .map(e => ({ ...e, engine: isEngineId(e.engine) ? e.engine : 'claude' })).slice(-EARLIER_SESSIONS_MAX)
      : [];
  }
  // The boot the chat's last turn started in (box-notice.js). Beside the
  // state file, which chat-turn.js rewrites whole at each turn end.
  const bootFile = chatKey => path.join(root, `${chatKey}.boot.json`);
  // Who the chat's turns were last told was in it (chat-sender.js), with its session.
  const peopleFile = chatKey => path.join(root, `${chatKey}.people.json`);
  // What the chat's turns were told about the checkout's environment (environment-file.js turnNotice).
  const envSeenFile = chatKey => path.join(root, `${chatKey}.env.json`);
  // Whether the chat's last turn ran the review tier or No prompts: history says so, and the
  // composer then leaves out its "can't run commands until trusted" note. The box's own word, rewritten every turn.
  const tierFile = chatKey => path.join(root, `${chatKey}.tier.json`);
  /** The history reply's tier fields: `approvals` when the last turn ran a review tier, `askingApprovals` once a turn with approvals has run. */
  const tierReply = tier => ({
    ...(tier.approvals === true ? { approvals: true } : {}),
    ...(typeof tier.asking === 'boolean' ? { askingApprovals: tier.asking } : {}),
  });
  // The checkout the owner's last attended Full access turn ended on (chat-compact-unchanged-v1).
  const checkoutFile = chatKey => path.join(root, `${chatKey}.checkout.json`);
  const ensureRoot = () => fs.mkdirSync(turnsDir, { recursive: true, mode: 0o700 });

  function readJson(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }
  function managedFireworksProxy() {
    const delivery = readJson(path.join(home, '.config', 'termag', 'fireworks.json'), null);
    return typeof delivery?.baseUrl === 'string' ? fireworksGateway(`${delivery.baseUrl.replace(/\/+$/, '')}/inference/v1`) : null;
  }

  function writeJson(file, value) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  function readState(chatKey) {
    const s = readJson(stateFile(chatKey), {});
    const pane = s.pane === 'owns' || s.pane === 'seen' ? s.pane : null;
    const paneAt = typeof s.paneAt === 'number' && Number.isFinite(s.paneAt) ? s.paneAt : null;
    // t3: the desktop app's thread that holds the session (claimT3), or null.
    const t3 = s.t3 && typeof s.t3.threadId === 'string' && T3_THREAD_RE.test(s.t3.threadId) ? { threadId: s.t3.threadId } : null;
    // engine: which agent made the session. A state from before engines is Claude's.
    // author: whose space turns made the session (chat-guest.js sessionAuthorOf), or null.
    const author = typeof s.author === 'string' ? s.author : null;
    // queueHoldUntil: the chat-edit lease's end (chat-queue-edit-v1), or null for none.
    const queueHoldUntil = typeof s.queueHoldUntil === 'number' && Number.isFinite(s.queueHoldUntil) ? s.queueHoldUntil : null;
    // codexModel: the Bedrock profile the session's thread was made on, so a held send can be re-pointed to it.
    const codexModel = s.engine === 'codex' ? codexBedrockModel(s.codexModel) : null;
    const codexClaude = s.engine === 'codex' ? codexClaudeModel(s.codexClaude) : null;
    const codexFireworks = s.engine === 'codex' ? codexFireworksModel(s.codexFireworks) : null;
    // claudePdf: the session is a native Claude-through-Bedrock PDF thread, which the desktop never adopts (claimT3).
    return { sessionId: isSessionId(s.sessionId) ? s.sessionId : null, cwd: typeof s.cwd === 'string' ? s.cwd : null, engine: isEngineId(s.engine) ? s.engine : 'claude', pane, paneAt, t3, queueHoldUntil, ...(s.engine === 'codex' && s.codexErgo === true && { codexErgo: true }), ...(codexModel && { codexModel }), codexVercel: s.engine === 'codex' ? codexVercelModel(s.codexVercel) : null, ...(codexFireworks && { codexFireworks }), ...(codexClaude && { codexClaude }), ...(s.claudePdf === true && { claudePdf: true }), ...(author ? { author } : {}) };
  }
  function writeState(chatKey, patch) {
    ensureRoot();
    const prev = readJson(stateFile(chatKey), {});
    const next = { ...prev, ...patch, updatedAt: new Date(now()).toISOString() };
    // A null claim is "no claim", not a value the next merge should revive.
    if (patch.pane === null) delete next.pane;
    if (patch.paneAt === null) delete next.paneAt;
    if (patch.t3 === null) delete next.t3;
    // A session written with no author (any other chat's turn) drops the one before: it was another session's. So
    // does any other session id written without one (a clear, an undo, the desktop's, a restore): the author only
    // ever names the session it came with (Bugbot 4637506145).
    if (patch.author === null) delete next.author;
    else if ('sessionId' in patch && !('author' in patch) && patch.sessionId !== prev.sessionId) delete next.author;
    if (patch.codexErgo === false || ('sessionId' in patch && !('codexErgo' in patch) && patch.sessionId !== prev.sessionId)) delete next.codexErgo;
    if (patch.codexModel === null || ('sessionId' in patch && !('codexModel' in patch) && patch.sessionId !== prev.sessionId)) delete next.codexModel;
    if (patch.codexVercel === null || ('sessionId' in patch && !('codexVercel' in patch) && patch.sessionId !== prev.sessionId)) delete next.codexVercel;
    // A released lease is no lease: it does not linger in the file.
    if (patch.queueHoldUntil === null) delete next.queueHoldUntil;
    if (patch.codexFireworks === null || ('sessionId' in patch && !('codexFireworks' in patch) && patch.sessionId !== prev.sessionId)) delete next.codexFireworks;
    if (patch.codexClaude === null || ('sessionId' in patch && !('codexClaude' in patch) && patch.sessionId !== prev.sessionId)) delete next.codexClaude;
    // A native Claude-through-Bedrock PDF thread is never adopted by the desktop (claimT3). It goes with the session.
    if (patch.claudePdf === false || ('sessionId' in patch && !('claudePdf' in patch) && patch.sessionId !== prev.sessionId)) delete next.claudePdf;
    writeJson(stateFile(chatKey), next);
  }
  /** The Codex thread Bedrock refused (noteCodexTooLong), or null. Its own file: chat-turn.js rewrites the state file whole. */
  function readCodexTooLong(chatKey) {
    const s = readJson(codexTooLongFile(chatKey), null);
    return s && isSessionId(s.sessionId) ? s.sessionId : null;
  }
  function writeCodexTooLong(chatKey, sessionId) {
    ensureRoot();
    if (sessionId) writeJson(codexTooLongFile(chatKey), { sessionId });
    else fs.rmSync(codexTooLongFile(chatKey), { force: true });
  }
  /** The chat's current thread when Bedrock refused it as too long: a clear or a new thread (the state's session changed) is not it. */
  const codexThreadTooLong = chatKey => {
    const thread = readCodexTooLong(chatKey);
    return thread && readState(chatKey).sessionId === thread ? thread : null;
  };
  function readHeld(chatKey) {
    const held = readJson(heldFile(chatKey), []);
    return Array.isArray(held) ? held.filter(j => j && typeof j.text === 'string' && isChatKey(j.chatKey)) : [];
  }
  function writeHeld(chatKey, held) {
    ensureRoot();
    if (held.length) writeJson(heldFile(chatKey), held);
    else fs.rmSync(heldFile(chatKey), { force: true });
  }
  /**
   * Whether an automatic send (an ask's finish notice, a session follow's update) into this chat must wait: its Codex
   * thread is one Bedrock refused as too long (noteCodexTooLong), so the turn would fail the same way. The owner's own
   * message and a Vercel-model Codex chat are not held.
   */
  function tooLongHolds(chatKey, { engine, model, noQuestions, unattended, handoff }) {
    if (noQuestions !== true && unattended !== true) return false;
    if (handoff) return false;
    return engineOf({ engine }) === 'codex' && !codexVercelModel(model)
      && Boolean(readState(chatKey).codexErgo) === (model === CODEX_ERGO_PROFILE) && codexThreadTooLong(chatKey) !== null;
  }
  /**
   * Move the queue's automatic sends that a refused thread holds into the held file: they cannot start yet, and at the
   * queue's head they would block every message behind them and every action that refuses a non-empty queue (Clear, a
   * resume, a compact, a handoff). Callers that care get what stays queued (startNext). A job moved here keeps the time
   * the chat took it (`queuedAt`), its one-day clock (AUTOMATIC_SEND_GIVE_UP_MS), never restarted on release.
   */
  function separateHeld(chatKey) {
    const queue = readQueue(chatKey);
    const ready = [];
    const moved = [];
    for (const job of queue) {
      if (!tooLongHolds(chatKey, job)) { ready.push(job); continue; }
      moved.push(typeof job.queuedAt === 'number' ? job : { ...job, queuedAt: now() });
    }
    if (moved.length) {
      writeHeld(chatKey, [...readHeld(chatKey), ...moved]);
      writeQueue(chatKey, ready);
      // A recovered agent's park was for the queue it found, and nothing of it is left: leaving the park would keep
      // startNext from ever releasing, rethreading or expiring these sends (Bugbot, #2421).
      if (!ready.length) parked.delete(chatKey);
    }
    return ready;
  }
  /**
   * A held send whose chat has switched engine or model since it was queued goes in on the chat's current one:
   * startTurn cannot resume across engines or between Bedrock and Vercel, so replaying the old launch config would start
   * a new session beside the one its owner is using now (Devin, #2421). Only the launch fields change; the text and the
   * send's marks stay. Every held send is a Codex one (tooLongHolds).
   *
   * Null says it can't be re-pointed from the box and stays held (its day running) rather than start a doomed turn:
   * between Bedrock and Vercel the gateway is the orchestrator's, and the box has no launch config for pi, Cursor or
   * Devin (their own models, launchers and session stores) to rebuild the job with (Cursor, #2421).
   */
  function rethreadHeld(job, state) {
    const onVercel = codexVercelModel(state.codexVercel);
    if (state.engine === 'codex') {
      const jobVercel = codexVercelModel(job.model);
      if (onVercel) {
        // A Bedrock hold's gateway serves Bedrock, not this Vercel route.
        if (!jobVercel) return null;
        // Another Vercel model: the same gateway serves it.
        return jobVercel === onVercel ? job : { ...job, engine: 'codex', model: onVercel };
      }
      // A Vercel hold's gateway serves Vercel, not Bedrock.
      if (jobVercel) return null;
      // No session to resume (a clear): the job starts the chat's next thread on its own model context.
      if (!state.sessionId) return job;
      // The same model context, by the test startTurn makes for a switch (its switchedCodex): a Bedrock hold
      // resumes its thread as it is. Every other family change starts a new thread and re-points below.
      if (Boolean(state.codexErgo) === (job.model === CODEX_ERGO_PROFILE)
        && (state.codexFireworks ?? null) === codexFireworksModel(job.model)
        && (state.codexClaude ?? null) === codexClaudeModel(job.model)) return job;
      // The owner switched model context, which starts a new thread (startTurn): the hold goes in on the chat's
      // current model rather than staying stranded. releaseHeld runs only once that new thread is not the refused
      // one (startNext checks codexThreadTooLong), so no fresh too-long check is needed here. A Fireworks or Claude
      // through Bedrock model has no codexModel, so its gateway comes from this box's own config (which
      // codexChatPrepare verifies matches the launch before the turn starts); with none, it stays held.
      if (state.codexModel) {
        // A hold queued on Fireworks or Claude carries that route's gateway; a Bedrock launch cannot reuse it, and
        // the box does not know the chat's Bedrock gateway (the orchestrator sends it), so it stays held rather
        // than failing the notice on a gateway prepare rejects.
        if (codexFireworksModel(job.model) || isClaudeCodexProfile(job.model)) return null;
        return { ...job, engine: 'codex', model: state.codexModel };
      }
      const fireworksGatewayUrl = state.codexFireworks ? managedFireworksProxy() : null;
      if (state.codexFireworks && fireworksGatewayUrl) return { ...job, engine: 'codex', model: state.codexFireworks, codexGateway: fireworksGatewayUrl };
      const claudeOrigin = state.codexClaude ? managedClaudeProxy(home, env) : null;
      if (state.codexClaude && claudeOrigin) return { ...job, engine: 'codex', model: state.codexClaude, codexGateway: claudeOrigin };
      return null;
    }
    // Only Claude can take a Codex job's place: another engine would need its own launch config, which state doesn't
    // keep. A Claude session resumes as it is, with the job's Codex model, route and effort gone.
    if (state.engine !== 'claude') return null;
    const next = { ...job };
    delete next.engine;
    delete next.model;
    delete next.backend;
    delete next.codexGateway;
    delete next.effort;
    return next;
  }
  /** The held sends' thread can take them again (cleared, or a turn of it ran): they go back in the queue, oldest first. */
  function releaseHeld(chatKey) {
    const held = readHeld(chatKey);
    if (!held.length) return;
    const state = readState(chatKey);
    const live = [];
    const waiting = [];
    let expired = 0;
    for (const job of held) {
      // Its day is up (AUTOMATIC_SEND_GIVE_UP_MS): the ask's result stays in the inbox, as a sweep expiry leaves it.
      if (typeof job.queuedAt === 'number' && now() - job.queuedAt >= AUTOMATIC_SEND_GIVE_UP_MS) { expired += 1; continue; }
      const next = rethreadHeld(job, state);
      (next ? live : waiting).push(next || job);
    }
    writeHeld(chatKey, waiting);
    writeQueue(chatKey, [...live, ...readQueue(chatKey)]);
    if (expired) log(`[CHAT] ${chatKey}: ${expired} held automatic send(s) expired; the result stays in the inbox`);
    if (live.length) log(`[CHAT] ${chatKey}: ${live.length} held automatic send(s) go back in the queue`);
  }
  const paneBlocks = chatKey => readState(chatKey).pane !== null;

  /**
   * A chat the desktop's thread holds with no session yet (one the desktop
   * made, before the thread's first turn) takes the session t3 has for the
   * thread once it has one, so web reads the thread's turns and a release
   * resumes the same session. Never over a session the chat already names.
   */
  async function fillT3Session(chatKey) {
    const state = readState(chatKey);
    if (!state.t3 || state.sessionId) return state;
    let found;
    try { found = await t3s.session({ threadId: state.t3.threadId }); } catch { return state; }
    const latest = readState(chatKey);
    if (found && found.result === 'ok' && isSessionId(found.sessionId) && !latest.sessionId && latest.t3 && latest.t3.threadId === state.t3.threadId) {
      writeState(chatKey, { sessionId: found.sessionId });
      log(`[CHAT] ${chatKey} takes session ${found.sessionId.slice(0, 8)} from its desktop thread`);
    }
    return readState(chatKey);
  }

  /**
   * Before a runner turn on a chat the desktop's thread holds: t3 closes the
   * thread's live Claude query, and the hold goes, so the turn is the one
   * writer. Refused while the thread runs a turn, when the thread has no
   * session yet (a runner turn would start a second one beside it), or when
   * t3 can't be asked. A t3 server that isn't running holds nothing live, and
   * the prompt guard (deploy/termag-status) refuses the thread's next prompt
   * once the hold is gone. On the send chain.
   */
  async function releaseT3(chatKey, workstream) {
    const state = await fillT3Session(chatKey);
    if (!state.t3) return;
    if (!state.sessionId) throw new Error('t3-busy: the desktop app has this session, and its first turn has not started');
    let r;
    try { r = await t3s.release({ threadId: state.t3.threadId }); } catch (err) {
      throw new Error(`t3-busy: the desktop app has this session, and its server did not answer (${err instanceof Error ? err.message : String(err)})`);
    }
    if (!r || r.result === 'busy') throw new Error('t3-busy: Claude is working on this in the desktop app');
    writeState(chatKey, { t3: null });
    log(`[CHAT] ${chatKey} released from desktop thread ${state.t3.threadId} (${r.result})`);
    emitHolder(chatKey, workstream, { holder: 'runner', threadId: state.t3.threadId, sessionId: state.sessionId });
  }

  /**
   * Who drives the chat's session now, for the orchestrator's record
   * (Workstream.chatHolder, the desktop's sidebar): a notice outside any turn,
   * routed by the chat key, which is `<projectId>--<workstreamId>`.
   */
  function emitHolder(chatKey, workstream, event) {
    const at = chatKey.indexOf('--');
    if (at <= 0) return;
    emit({ chatKey, projectId: chatKey.slice(0, at), workstream: String(workstream || 'main'), workstreamId: chatKey.slice(at + 2) }, null, null, { type: 'chat-holder', ...event });
  }
  const readQueue = chatKey => { const q = readJson(queueFile(chatKey), []); return Array.isArray(q) ? q : []; };
  function writeQueue(chatKey, queue) {
    ensureRoot();
    if (queue.length) writeJson(queueFile(chatKey), queue);
    else fs.rmSync(queueFile(chatKey), { force: true });
  }
  /** Whether the chat's queue is paused (chat-queue-edit-v1): a lease a browser renews while it edits or confirms. */
  function queueHeld(chatKey) {
    const until = readState(chatKey).queueHoldUntil;
    return typeof until === 'number' && until > now();
  }
  /**
   * Drop one queued message by its send id (chat-queue-edit-v1): it leaves the queue without reaching
   * Claude, its send id forgotten (dropped), and the chat's history read again shows it gone. A message
   * the running turn already took into its inbox is not in the queue file any more and is refused: the
   * turn may have read it already, and taking it back out mid-turn is not this edit's to do.
   */
  async function queueDrop(chatKey, { sendId }) {
    await gate;
    if (!isChatKey(chatKey)) throw new Error('bad chatKey');
    if (!sendIds.isSendId(sendId)) throw new Error('bad sendId');
    // The note goes down before the chain: a release that is starting this
    // very message holds the chain until its start is well under way, and the
    // note must be there when that start looks, just before any process (Bugbot
    // on #2618). Its own set, not stoppedSends: a drop is not a Stop, and the
    // stop's semantics — a retry refused, the note cleared when its send
    // settles — would refuse a send the drop never meant to refuse, and clear
    // the note under a start's feet (Bugbot on #2618).
    droppedFromQueue.add(droppedKey(chatKey, sendId));
    while (droppedFromQueue.size > DROPPED_FROM_QUEUE_MAX) droppedFromQueue.delete(droppedFromQueue.values().next().value);
    return oneSendAtATime(chatKey, async () => {
      const queue = readQueue(chatKey);
      const at = queue.findIndex(j => j && j.sendId === sendId);
      if (at < 0) {
        // A turn's start that took the message off the queue ends before any
        // process, on the note above (stopSend's way, Bugbot 4634228128): a
        // message the person deleted must not run, whatever its stored
        // permission mode was (Security Agent on #2618). The note stays down
        // for that start alone — this message's own start, not whatever else
        // may be starting on the chat.
        if (startingSends.get(chatKey) === sendId) throw new Error('taken: the turn has this message, or it is gone');
        // Nothing is on its way to consume the note — a turn that already took
        // the message (an inbox one, its start over), another message's, or no
        // trace: the note is taken back, and the drop refuses as taken or gone
        // (Bugbot on #2618).
        droppedFromQueue.delete(droppedKey(chatKey, sendId));
        if (readState(chatKey).sessionId || activeFor(chatKey) || starting.has(chatKey)) throw new Error('taken: the turn has this message, or it is gone');
        throw new Error('gone: no queued message carries this send id');
      }
      const [job] = queue.splice(at, 1);
      dropped([job]);
      writeQueue(chatKey, queue);
      // The message never left the queue file, so no start carries it (a
      // start's pick and its queue write are one synchronous step): the note
      // has nothing to stop, and a lingering one would end a later start of
      // the same id.
      droppedFromQueue.delete(droppedKey(chatKey, sendId));
      // The id keeps a terminal answer, not a forgotten one (a Stop's forget
      // is the wrong shape here): a browser whose send answer never came — its
      // pre-ready copy retries the id — must not have the deleted text taken
      // again as new work (Devin Review on #2618). A repeat of the id settles
      // as a duplicate of this answer, and delivers nothing.
      try {
        if (fs.existsSync(sendsFile(chatKey))) writeJson(sendsFile(chatKey), sendIds.withSent(readJson(sendsFile(chatKey), []), sendId, { dropped: true }));
      } catch (err) { log(`[CHAT] ${chatKey}: could not mark the dropped send: ${err.message}`); }
      log(`[CHAT] ${chatKey}: queued message ${sendId.slice(0, 8)} dropped by its sender`);
      // The answer names the text the drop took off the queue, as a stop's does: the
      // server says a comment batch among them back to unsent from it (sentSettle.ts,
      // the way chat-interrupt's answer does — Devin Review on #2618).
      return { dropped: 1, queued: queue.length, texts: [job.text] };
    });
  }
  /**
   * Replace one queued message's text by its send id (chat-queue-edit-v1), where it sits. The send id
   * stays, so the browser's own pending bubble keeps naming it; its send-id answer (a send never taken)
   * keeps too. Text only: a queued message's images went in with it.
   */
  async function queueReplace(chatKey, { sendId, text, from, people, reviewBypass, reviewBypassBranch, reviewBypassRepo, reviewBypassCheckedAt, reviewBypassRefused }) {
    await gate;
    if (!isChatKey(chatKey)) throw new Error('bad chatKey');
    if (!sendIds.isSendId(sendId)) throw new Error('bad sendId');
    if (typeof text !== 'string' || !text.trim()) throw new Error('text is required');
    if (text.length > MAX_TEXT) throw new Error('too-long: the message is longer than a send takes');
    return oneSendAtATime(chatKey, async () => {
      const queue = readQueue(chatKey);
      const at = queue.findIndex(j => j && j.sendId === sendId);
      if (at < 0) throw new Error('gone: no queued message carries this send id');
      // Sender text that opens with a box-notice, handoff-request or sender tag is defused, as every
      // send's is (sendMessage): a replacement storing it raw would hand the turn instructions the
      // transcript's one-notice strip then hides — and a forged sender line would reach the turn's
      // prompt and its recorded text as a runner-written identity (Agentic Security Review on #2618).
      const body = chatSender.defuseSent(boxNotice.defuseSent(chatHandoff.defuseSent(text)));
      // The replacement is the editor's own words (the backend refuses anyone but the chat's owner),
      // so the queued sender is re-read for the editor, as a send's is (senderOf): a member's queued
      // message replaced by the owner's words runs as the owner's, never behind the member's
      // runner-written identity line (Agentic Security Review on #2618). A chat with no people sends
      // none, and the queued sender goes — the replacement then runs unattributed, not as someone else.
      const sender = chatSender.senderOf(from, people);
      const job = { ...queue[at], text: body };
      delete job.line;
      if (sender) job.sender = sender; else delete job.sender;
      // The goal fields were parsed from the text the message was queued with (sendMessage): an edit
      // that changed the words changes them too, or a "/goal clear" edited into plain text would still
      // revoke the goal's authorization where the turn reads it, and a new "/goal …" would arrive as
      // plain text. The same parse, the same eligibility — a Claude's or a Codex's own, and one carrying
      // images goes as its prompt, never as a goal (codex-app takes goals without images; the queued job
      // keeps its engine and images) — and the same cap.
      if (job.ownerTurn === true) {
        delete job.goalCommand;
        delete job.goalAction;
        // The same eligibility sendMessage parses goals under (there: `!handoffJob && !spaceTurn &&
        // !askJob && !unattended && !automationRun && !refs.length` and the engine's own spec): the
        // queued job carries the fields its send set, and the engine read here is its own — not a
        // coercion, which made any engine a claude's and parsed goals a turn of a pi's, a cursor's
        // or a devin's own would then refuse, or fail the edit on a length the engine never takes
        // (Bugbot on #2618).
        const spec = engineSpec(job.engine);
        const noImages = !Array.isArray(job.images) || job.images.length === 0;
        if (!job.handoff && !job.spaceTurn && !job.ask && !job.unattended && !job.automationRun
            && !(Array.isArray(job.refs) && job.refs.length)
            && (spec.claudeCode || job.engine === 'codex') && noImages) {
          const command = goalCommand(body);
          if (command?.objective?.length > MAX_OBJECTIVE) throw new Error(`goal-refused: Goals are limited to ${MAX_OBJECTIVE} characters`);
          if (command) {
            job.goalCommand = true;
            if (command.action !== 'get') job.goalAction = command.action === 'resume' ? 'set' : command.action;
          }
        }
      }
      // The replace is a new send for authority (Security Agent on #2618): the
      // server re-checked No prompts for the new words as it does for every
      // send, and its answer — a fresh grant, a refusal, or none — takes the
      // place of what the message was queued with, so a still-fresh grant never
      // rides onto text it was never checked for. The server checked without
      // the workflow's engine gate (the message keeps its own engine, which a
      // later send may have switched: Devin Review on #2618), so the answer
      // applies as a send's job is built — an approvals turn on one of the
      // engines the review tier can carry.
      const grant = job.approvals === true && !job.ask && ASKING_ENGINES.has(engineSpec(job.engine).id)
        ? reviewBypassOf(reviewBypass === true, reviewBypassBranch, reviewBypassRefused, reviewBypassRepo, now(), reviewBypassCheckedAt)
        : {};
      for (const k of ['reviewBypass', 'reviewBypassBranch', 'reviewBypassRepo', 'reviewBypassAt', 'reviewBypassCheckedAt', 'reviewBypassRefused']) delete job[k];
      Object.assign(job, grant);
      queue[at] = job;
      writeQueue(chatKey, queue);
      log(`[CHAT] ${chatKey}: queued message ${sendId.slice(0, 8)} replaced by its sender`);
      return { replaced: 1, queued: queue.length };
    });
  }
  /**
   * Hold the queue past a turn's end for `holdMs` (chat-queue-edit-v1): a browser editing a queued
   * message or confirming its deletion renews this while it is open, so the turn ending does not start
   * the next one underneath it. A lease, never a flag: a browser that goes away takes the pause with
   * it, and the queue starts on the next turn-end, send or poll. holdMs 0 releases at once.
   */
  async function queueHold(chatKey, { holdMs, projectId, workstream, workstreamId }) {
    await gate;
    if (!isChatKey(chatKey)) throw new Error('bad chatKey');
    const ms = Number(holdMs);
    if (!Number.isFinite(ms) || ms < 0 || ms > QUEUE_HOLD_MAX_MS) throw new Error(`holdMs must be 0 to ${QUEUE_HOLD_MAX_MS}`);
    writeState(chatKey, { queueHoldUntil: ms > 0 ? now() + ms : null });
    if (!(ms > 0)) {
      // Released: what was waiting starts, unless something else holds the chat.
      // The clear and the pick run together on the chat's send chain, as the
      // queue edits are (Security Agent on #2618): the hold stays up until the
      // chain's turn clears it, so a poll's startNext outside the chain cannot
      // see the queue released and start the unedited message between the clear
      // and the pick, under a replace or a drop still on the chain (Bugbot on
      // #2618) — and the pick re-reads the queue behind one of those, so a
      // released queue never starts the message the person just deleted. The
      // start itself runs off the chain (startQueuedOff), so a slow start never
      // holds the edits of messages still queued behind it (Devin Review on
      // #2618). The clear only lands while no newer lease stands: a lease written
      // while this release waited on the chain (a new edit's, written outside the
      // chain at once) survives it, and the pick reads it (Bugbot on #2618).
      await oneSendAtATime(chatKey, () => {
        if (!(readState(chatKey).queueHoldUntil > now())) writeState(chatKey, { queueHoldUntil: null });
        const job = pickNext(chatKey);
        if (job) startTurn(job).catch(err => log(`[CHAT] ${chatKey}: could not start the queue after its release: ${err.message}`));
      });
    }
    return { held: ms > 0, until: ms > 0 ? now() + ms : null };
  }
  const activeFor = chatKey => [...active.values()].find(t => t.meta.chatKey === chatKey) || null;
  // Send ids dropped while their send may still be on the send chain: Stop is
  // not on the chain, so it can drop a queued job before its send records the
  // id (sendMessage), which then leaves it out of the ledger.
  // Only ids whose send is on the chain right now (sendsInFlight) are noted, so the set stays small.
  const droppedSends = new Set();
  const sendsInFlight = new Set();
  const droppedKey = (chatKey, id) => `${chatKey}\n${id}`;
  function dropped(jobs) {
    // A dropped message never reached Claude: its send id no longer answers for it (chat-send-ids.js).
    const ids = new Map();
    for (const j of jobs) {
      if (!j || !sendIds.isSendId(j.sendId) || !isChatKey(j.chatKey)) continue;
      ids.set(j.chatKey, [...(ids.get(j.chatKey) || []), j.sendId]);
      if (sendsInFlight.has(droppedKey(j.chatKey, j.sendId))) droppedSends.add(droppedKey(j.chatKey, j.sendId));
    }
    for (const [chatKey, gone] of ids) {
      try {
        if (fs.existsSync(sendsFile(chatKey))) writeJson(sendsFile(chatKey), sendIds.withoutSent(readJson(sendsFile(chatKey), []), gone));
      } catch (err) { log(`[CHAT] ${chatKey}: could not forget dropped sends: ${err.message}`); }
    }
    const asks = jobs.filter(j => j && j.ask && j.ask.runId);
    if (!asks.length) return;
    try { onDropped(asks); } catch (err) { log(`[CHAT] dropped-ask hook failed: ${err.message}`); }
  }
  // Sends stopped by their own id before they went in (stopSend): the send is refused when it gets there (takeSend).
  // An id leaves the set when its send settles; past the cap the oldest go, as a send that never came would linger.
  const stoppedSends = new Set();
  const STOPPED_SENDS_MAX = 256;
  // Queued messages whose drop was asked while a turn's start may already have taken them off the queue
  // (queueDrop): a start whose job carries one of these ids ends before any process, and takes the note
  // with it (`.delete` in the check). Never stoppedSends — a drop is not a Stop (queueDrop's comment).
  const droppedFromQueue = new Set();
  const DROPPED_FROM_QUEUE_MAX = 256;
  // The send whose turn each chat is starting (startTurn, before the turn is in `active`).
  const startingSends = new Map();
  // Turns that ended before any process (closeTurn's notStarted), until their send answers; capped as stoppedSends is.
  const neverStarted = new Set();
  /**
   * chat-interrupt with a sendId (chat-interrupt-send-v1): stop that one send, and nothing else on the chat. Its turn
   * if it is running (the queue behind it goes on, as after any turn); the queued job if it waits; else, if the chat
   * has no answer for it yet, a stop it meets when it comes in (a send whose RPC timed out on the way). A space
   * orchestrator's Stop or timeout of a queued turn must not stop the turn running ahead of it (Bugbot 4623563605).
   */
  async function stopSend(chatKey, sendId) {
    if (!sendIds.isSendId(sendId)) throw new Error('bad sendId');
    const t = activeFor(chatKey);
    if (t && t.meta.sendId === sendId) {
      if (!stillRunning(t)) return { interrupted: false, scope: 'send', dropped: [] };
      try { await signalStop(t); } catch { /* the pid escalation still runs; the wrapper writes the exit */ }
      return { interrupted: true, scope: 'send', dropped: [] };
    }
    const queue = readQueue(chatKey);
    const job = queue.find(j => j && j.sendId === sendId);
    if (job) {
      writeQueue(chatKey, queue.filter(j => j !== job));
      dropped([job]);
      if (t) emit(t.meta, t.meta.turnId, null, { type: 'queue-dropped', texts: [job.text] });
      return { interrupted: false, scope: 'send', dropped: [job.text] };
    }
    // Its turn is starting, not yet in `active`: startTurn ends it before any process (Bugbot 4634228128).
    const startingNow = startingSends.get(chatKey) === sendId;
    // Starting, or neither running nor queued and never answered (still on its way in): stopped where it gets to.
    if (startingNow || !sendIds.sentAnswer(readJson(sendsFile(chatKey), []), sendId)) {
      stoppedSends.add(droppedKey(chatKey, sendId));
      while (stoppedSends.size > STOPPED_SENDS_MAX) stoppedSends.delete(stoppedSends.values().next().value);
    }
    return { interrupted: startingNow, scope: 'send', dropped: [] };
  }
  async function revokeSelfhostGrant(t) {
    const grantFile = t.meta.agentEnv?.TERMAG_PI_SELFHOST_CONFIG;
    if (grantFile !== path.join(t.dir, 'selfhost.json')) return;
    // The token this runner issued to the turn, held in memory (startTurn). The file is turn-writable: a trusted
    // turn can copy the bearer and put another one there, and revoking with whatever the file says now would leave
    // the issued grant live until its TTL. A turn this process did not start has no in-memory copy, so its file is
    // the only record left; the grant's expiry bounds one whose end could not be delivered then. Do not gate that
    // fallback on `t.recovered`: resumeQueue clears it, and a restarted turn would then never call /turn/end.
    const token = t.selfhostGrant ?? readJson(grantFile, null)?.token ?? null;
    // The same pinned origin the turn's completion went to: the file's own baseUrl is turn-writable.
    const baseUrl = selfhostBaseUrl(termagUrl);
    try {
      if (token && baseUrl) {
        const response = await fetch(`${baseUrl}/turn/end`, {
          method: 'POST', headers: { authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(2000),
        });
        await response.body?.cancel();
      }
    } catch { /* expiry bounds a grant whose end could not be delivered */ }
    try { fs.rmSync(grantFile, { force: true }); } catch { /* turn cleanup can remove the file */ }
    // Poll revokes again before the turn leaves `active`: there is nothing left to send then.
    t.selfhostGrant = null;
  }

  /**
   * A handoff's write turn has ended (chat-handoff-v1): with an answer, that answer is the handoff, kept for the next
   * turn, and the context is cleared as chat-reset clears it, its `earlier` entry naming the handoff so history's
   * divider says so. A failed, stopped or empty answer leaves the chat as it was. Never twice for one turn (a recovery
   * that replays the end), and never over a session a later turn already started.
   */
  /**
   * Returns false when keeping the handoff or clearing failed (a disk error), so the poll leaves the turn open and tries
   * again on its next pass, a few times, rather than marking it done with the handoff lost (Bugbot, #2322).
   */
  /**
   * A Restart that wrote no handoff: its continuation is told, so it says so instead of waiting (Bugbot, #2339). A write
   * that fails throws, so finishHandoff tries again as it does a Clear's keep (Bugbot, #2339).
   */
  function failedRestart(t, h) {
    if (h.mode !== 'restart' || !h.next || !h.to) return;
    const at = new Date(now()).toISOString();
    ensureRoot();
    chatHandoff.keepFailedStart(root, h.next.chatKey, { id: h.id, at, from: { workstream: t.meta.workstream, workstreamId: t.meta.workstreamId } });
    emit({ chatKey: h.next.chatKey, projectId: t.meta.projectId, workstream: h.to.workstream, workstreamId: h.to.workstreamId }, null, null, { type: 'handoff-failed', id: h.id, at });
  }

  function finishHandoff(t, transcriptBody) {
    const h = t.meta.handoff;
    if (!h || (h.mode !== 'clear' && h.mode !== 'restart') || t.handoffDone) return true;
    t.handoffDone = true;
    const { chatKey } = t.meta;
    try {
      // Stopped: no handoff, and a Restart's continuation is told so.
      if (t.cancelled) { failedRestart(t, h); return true; }
      let body = transcriptBody;
      if (body === undefined) {
        if (fs.existsSync(path.join(t.dir, 'done'))) return true;
        let events = '';
        try { events = fs.readFileSync(path.join(t.dir, 'events.jsonl'), 'utf8'); } catch { /* none */ }
        body = chatHandoff.resultOf(events);
      }
      const state = readState(chatKey);
      // Cleared already, by a run of this that stopped before `done` (an agent restart in between): its session is kept
      // and no longer current. History says so, and it is no failed handoff (Bugbot, #2322). A kept session still current
      // is a clear whose state write failed: it goes on below.
      const cleared = readEarlier(chatKey).find(e => e.handoff === h.id);
      if (cleared && cleared.sessionId !== state.sessionId) { log(`[CHAT] ${chatKey} handoff ${h.id}: already cleared`); return true; }
      if (!body || !state.sessionId) {
        log(`[CHAT] ${chatKey} handoff ${h.id}: no handoff written, the context stays`);
        // Said, so the view knows where the write turn ended though it left no output or error (Devin, #2323).
        emit(t.meta, null, null, { type: 'handoff-not-written', id: h.id });
        failedRestart(t, h);
        return true;
      }
      // Written from another session than the one now current (an engine that couldn't resume minted a new one): it had
      // none of the context it was asked about, so it is no handoff, and clearing would bury the real session.
      if (!h.from || state.sessionId !== h.from) { log(`[CHAT] ${chatKey} handoff ${h.id}: written outside its session, the context stays`); failedRestart(t, h); return true; }
      const at = new Date(now()).toISOString();
      ensureRoot();
      if (h.mode === 'restart') {
        // Handed off already, by a run of this that stopped before `done`: the source's record is written last, so a
        // replay never keeps the handoff for the continuation again, after its first turn took it (Bugbot, #2339).
        if (chatHandoff.handedOffOf(root, chatKey)?.id === h.id) { log(`[CHAT] ${chatKey} handoff ${h.id}: already handed off`); return true; }
        // This session stays as it is, to read; the handoff waits for the continuation's first turn, which its owner sends
        // (the continuation's Continue, or their own words): never one sent for them, with their authority (Security
        // Agent, #2339).
        const from = { workstream: t.meta.workstream, workstreamId: t.meta.workstreamId };
        chatHandoff.keepPending(root, h.next.chatKey, { id: h.id, body, at, turnId: t.meta.turnId, from });
        keptHandoffs.set(h.next.chatKey, { id: h.id, body, from });
        chatHandoff.keepStartedFrom(root, h.next.chatKey, { id: h.id, at, body, from });
        chatHandoff.keepHandedOff(root, chatKey, { id: h.id, at, to: h.to });
        log(`[CHAT] ${chatKey} handoff ${h.id} written; continues in ${h.to.workstream}`);
        emit(t.meta, null, null, { type: 'handed-off', id: h.id, at, to: h.to });
        // And on the continuation, which a view may be watching while it waits, as a failed one says so (Bugbot, #2339).
        emit({ chatKey: h.next.chatKey, projectId: t.meta.projectId, workstream: h.to.workstream, workstreamId: h.to.workstreamId }, null, null, { type: 'handoff-ready', id: h.id, at });
        return true;
      }
      chatHandoff.keepPending(root, chatKey, { id: h.id, body, at, turnId: t.meta.turnId });
      keptHandoffs.set(chatKey, { id: h.id, body });
      // Once: a retry after a failed state write finds the session already kept (Bugbot, Devin, #2322).
      const kept = readEarlier(chatKey);
      if (kept[kept.length - 1]?.sessionId !== state.sessionId) writeJson(earlierFile(chatKey), [...kept, { sessionId: state.sessionId, clearedAt: at, engine: state.engine, handoff: h.id, ...(typeof state.author === 'string' ? { author: state.author } : {}), ...(state.codexVercel && { codexVercel: state.codexVercel }), ...(state.codexModel && { codexModel: state.codexModel }), ...(state.codexErgo && { codexErgo: true }), ...(state.codexFireworks && { codexFireworks: state.codexFireworks }), ...(state.codexClaude && { codexClaude: state.codexClaude }) }].slice(-EARLIER_SESSIONS_MAX));
      writeState(chatKey, { sessionId: null });
      // The next session hears who is in the chat again (chat-sender.js).
      fs.rmSync(peopleFile(chatKey), { force: true });
      log(`[CHAT] ${chatKey} handoff ${h.id} written; context cleared (left ${state.sessionId.slice(0, 8)})`);
      emit(t.meta, null, null, { type: 'context-cleared', at, handoff: h.id });
    } catch (err) {
      log(`[CHAT] ${chatKey} handoff ${h.id} failed: ${err.message}`);
      if (transcriptBody !== undefined) throw err;
      t.handoffTries = (t.handoffTries || 0) + 1;
      if (t.handoffTries < HANDOFF_FINISH_TRIES) { t.handoffDone = false; return false; }
    }
    return true;
  }

  async function turnDone(t) {
    if (!t.meta.ask || !t.meta.ask.runId || t.reported) return;
    t.reported = true;
    try { await onTurnDone(t.meta, t.dir); } catch (err) { log(`[CHAT] ask hook failed for ${t.meta.turnId}: ${err.message}`); }
  }
  const stillRunning = t => Boolean(t) && !fs.existsSync(path.join(t.dir, 'exit'));
  /** A live turn whose wrapper still reads its inbox: not once it closed Claude's stdin (chat-turn.js `stdin-ended`), though Claude may run on. */
  const readsInput = t => stillRunning(t) && t.meta.live === true && !fs.existsSync(path.join(t.dir, 'stdin-ended'));
  // Whether a running turn was asked for the agents panel's prompt as this send is (chat-agents-panel-v1): a running
  // Claude turn's system prompt is fixed. Another engine's turn hears no appended prompt, so any send matches it.
  // A message asking for `termag launch` may join a turn started without it (an ask's finish notice, a follow's update:
  // agent-written, so never given it): that message goes without the hint. Never the other way round.
  const sameAgentsPanel = (t, job) => !engineSpec(t.meta.engine).claudeCode
    || ((t.meta.agentsPanel === true) === (job.agentsPanel === true) && !(t.meta.agentsLaunch === true && job.agentsLaunch !== true));
  // A turn without voice context and an explicitly disabled turn have the same permissions.
  const sameDemoVoiceActor = (t, job) => {
    const disabled = 'demo_voice_disabled_for_this_job';
    return (t.meta.env?.TERMAG_DEMO_VOICE_CONTEXT ?? disabled) === (job.demoVoiceContext ?? job.liveDemoVoiceContext ?? disabled);
  };
  const takesGoal = (t, job) => job.goalCommand === true && !job.queueOnly && t.meta.goalInput === true
    && engineSpec(t.meta.engine).id === engineSpec(job.engine).id && t.meta.cwd === job.cwd && !t.cancelled && stillRunning(t)
    // A goal sent on another model, effort or backend starts its own turn, as a live message does: --model and
    // --effort are fixed for a running turn, and a goal edit is no exception (Devin, #2205).
    && (t.meta.model ?? null) === (job.model ?? null) && (t.meta.effort ?? null) === (job.effort ?? null)
    && (t.meta.backend ?? null) === (job.backend ? job.backend.backend : null)
    && sameAgentsPanel(t, job)
    // A different actor's message needs the environment of a new turn.
    && sameDemoVoiceActor(t, job)
    && ((job.requireFullPolicy === true) === (t.meta.requireFullPolicy === true))
    && ((job.claudePdf === true) === (t.meta.claudePdf === true))
    && (job.engine !== 'codex' || ((t.meta.ownerTurn === true) === (job.ownerTurn === true) && t.meta.codexGateway === job.codexGateway))
    && !fs.existsSync(path.join(t.dir, 'stdin-ended'));
  const turnsFile = chatKey => path.join(root, `${chatKey}.turns.jsonl`);
  // The records a chat's turns file parsed to last, and the identity of the file
  // they came from: every history poll reads this file, and between turns it
  // has not changed. The array is handed out, never changed in place.
  const turnsCache = new Map();
  function readTurns(chatKey) {
    const file = turnsFile(chatKey);
    let st;
    try { st = fs.statSync(file); } catch { return []; }
    const had = turnsCache.get(chatKey);
    if (had && had.dev === st.dev && had.ino === st.ino && had.size === st.size && had.mtimeMs === st.mtimeMs) return had.records;
    let records;
    try { records = parseTurnRecords(fs.readFileSync(file, 'utf8')); } catch { return []; }
    turnsCache.set(chatKey, { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, records });
    while (turnsCache.size > 16) turnsCache.delete(turnsCache.keys().next().value);
    return records;
  }
  // Older Codex transcripts lack the context snapshot. Read the newest retained turn's bounded
  // raw-log tail on a whole history read, matching both the chat and Codex's thread id.
  function lastCodexContext(chatKey, sessionId) {
    // Raw logs have a retention window. Bound disk reads even on a thread with many failed turns.
    for (const record of readTurns(chatKey).filter(r => r.sessionId === sessionId).slice(-16).reverse()) {
      if (!/^[a-z0-9]+-[a-z0-9]+$/.test(record.turnId)) continue;
      const dir = path.join(turnsDir, record.turnId);
      const meta = readJson(path.join(dir, 'meta.json'), null);
      if (meta?.chatKey !== chatKey || meta.engine !== 'codex') continue;
      let tail;
      try { tail = transcriptTail(path.join(dir, 'codex-events.jsonl')); } catch { continue; }
      // Codex delivers the post-compact usage immediately before the compaction's item/completed,
      // so read past that item to the measurement behind it. Nothing older belongs to the
      // compaction: its own item/started, or a reading from another turn, means there is none, and
      // a pre-compact reading must not stand in for it.
      let compactTurn = null;
      for (const line of tail.split('\n').reverse()) {
        if (!line.includes('thread/tokenUsage/updated') && !line.includes('contextCompaction')) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m?.params?.threadId !== sessionId) continue;
        if (m.method === 'item/completed' && m.params.item?.type === 'contextCompaction') { compactTurn = m.params.turnId ?? null; continue; }
        if (m.method === 'item/started' && m.params.item?.type === 'contextCompaction' && compactTurn !== null) return null;
        if (m.method !== 'thread/tokenUsage/updated') continue;
        if (compactTurn !== null && m.params.turnId !== compactTurn) return null;
        const context = codexContext(m.params.tokenUsage, meta.model, sessionId);
        if (context) return 'compactWindow' in record ? { ...context, compactWindow: record.compactWindow } : context;
        if (compactTurn !== null) return null;
      }
      // A compaction whose log carries no post-compact reading (some servers omit item/started,
      // and the reading can be outside the tail): nothing older belongs to it either, so stop here
      // rather than hand history the pre-compact size from an earlier turn.
      if (compactTurn !== null) return null;
    }
    return null;
  }
  function appendTurn(chatKey, record) {
    if (!record || readTurns(chatKey).some(r => r.turnId === record.turnId)) return;
    try {
      ensureRoot();
      fs.appendFileSync(turnsFile(chatKey), `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch (err) { log(`[CHAT] ${chatKey}: could not record turn ${record.turnId}: ${err.message}`); }
  }
  function resultFromLog(text) {
    let result = null;
    for (const line of text.split('\n')) {
      if (!line.includes('"result"')) continue;
      try { const ev = JSON.parse(line); if (ev && ev.type === 'result') result = ev; } catch { /* skip */ }
    }
    return result;
  }
  /** Cost of a turn from its log. The exit file's mtime is when it ended; a recover can be much later. */
  function costOfTurn(t) {
    let log = '';
    try { log = fs.readFileSync(path.join(t.dir, 'events.jsonl'), 'utf8'); } catch { return null; }
    const result = resultFromLog(log);
    const exit = readJson(path.join(t.dir, 'exit'), {});
    const startedAt = Date.parse(t.meta.startedAt);
    let endedAt = now();
    try { endedAt = fs.statSync(path.join(t.dir, 'exit')).mtimeMs; } catch { /* not written yet */ }
    const sessionId = (result && result.session_id) || sessionIdFrom(log) || readState(t.meta.chatKey).sessionId;
    const spec = engineSpec(t.meta.engine);
    const file = sessionId ? transcriptOf(t.meta.engine, sessionId) : null;
    // The first prompt Claude wrote after this turn started. An earlier
    // terminal turn is before that offset; a later one is a later uuid.
    const slice = file ? linesForward(file, { start: Number.isInteger(t.meta.transcriptBytes) ? t.meta.transcriptBytes : 0 }) : null;
    const userUuid = slice ? (spec.claudeCode ? userPromptUuid(slice) : headless[spec.id].userEntryId(slice)) : null;
    const usage = mainThreadUsage(log);
    const ergo = spec.id === 'codex' && t.meta.model === CODEX_ERGO_PROFILE
      && result?.backend === 'bedrock' && result.model === CODEX_ERGO_PROFILE;
    return turnRecord({
      turnId: t.meta.turnId,
      prompt: t.meta.text,
      sessionId,
      userUuid,
      result,
      startedAt: Number.isFinite(startedAt) ? startedAt : endedAt,
      endedAt,
      exitCode: exit && typeof exit.code === 'number' ? exit.code : null,
      previousTotal: sessionTotalBefore(t.meta.chatKey, sessionId, t.meta.turnId),
      compactWindow: t.meta.compactWindow,
      modelWindow: t.meta.modelWindow,
      // Claude Code's own result only: another engine's has no main thread to tell apart.
      main: spec.claudeCode ? usage : null,
      // Every engine's tokens, where its results carry usage (Codex's do).
      usage: ergo && usage ? { ...usage, model: CODEX_ERGO_PROFILE } : usage,
      context: latestBreakdownIn(log),
      costPerRun: spec.costPerRun === true,
      estimatedRunUsd: ergo ? finiteOrNull(result.estimated_run_cost_usd) : null,
      requestedModel: t.meta.model,
    });
  }
  /** The session's total as its last record before this turn's reported it. */
  function sessionTotalBefore(chatKey, sessionId, turnId) {
    if (!sessionId) return null;
    let total = null;
    for (const r of readTurns(chatKey)) {
      if (r.turnId === turnId) break;
      if (r.sessionId === sessionId && r.sessionCostUsd != null) total = r.sessionCostUsd;
    }
    return total;
  }
  /**
   * Claude's title for the turn's session (session-title.js), from what the
   * turn added to the transcript. The init line has already been forwarded by
   * the turn-end, so the chat's state names the session.
   */
  function titleOfTurn(t) {
    // pi's session files carry no title.
    if (!engineSpec(t.meta.engine).titles) return null;
    const sessionId = readState(t.meta.chatKey).sessionId;
    const file = sessionId ? findTranscript(home, sessionId) : null;
    if (!file) return null;
    try {
      return sessionTitle(file, { start: Number.isInteger(t.meta.transcriptBytes) ? t.meta.transcriptBytes : 0 });
    } catch (err) {
      log(`[CHAT] ${t.meta.chatKey}: could not read the session title: ${err.message}`);
      return null;
    }
  }
  // Chats with a title call out, so a chat has one at a time.
  const titling = new Set();
  // chatKey: a summary being written for it (summarize, chat-summary-v1): one at a time.
  const summarizing = new Set();
  // When clear() last ran for a chat (archived, deleted). A turn that started
  // before it gets no title, whenever its init or its title call lands; a
  // turn started after it is the chat in use again. An interrupt keeps the
  // chat and is not counted here.
  const lastClearAt = new Map();
  function clearedSince(chatKey, startedAt) {
    const at = lastClearAt.get(chatKey);
    if (at == null) return false;
    const started = Date.parse(startedAt);
    return !Number.isFinite(started) || at >= started;
  }
  // Beside the chat's state, not in it: chat-turn.js rewrites that file whole at every turn's exit.
  // titled: the session whose title reached the backend, Claude's or the box's; tries: title calls that session has had.
  const titleFile = chatKey => path.join(root, `${chatKey}.title.json`);
  function readTitleState(chatKey) {
    const s = readJson(titleFile(chatKey), {});
    return {
      titled: isSessionId(s.titled) ? s.titled : null,
      tries: s.tries && isSessionId(s.tries.sessionId) && Number.isInteger(s.tries.count) ? s.tries : null,
    };
  }
  function writeTitleState(chatKey, patch) {
    ensureRoot();
    writeJson(titleFile(chatKey), { ...readTitleState(chatKey), ...patch });
  }

  /** The first thing a person wrote in the session: what its title is made from. */
  function firstMessageOf(engine, sessionId) {
    const file = transcriptOf(engine, sessionId);
    if (!file) return null;
    let n = 0;
    for (const buf of linesForward(file)) {
      if (++n > FIRST_MESSAGE_SCAN_LINES) break;
      let e;
      try { e = JSON.parse(buf.toString('utf8')); } catch { continue; }
      if (!e || e.type !== 'user' || e.isMeta || e.isSidechain || !e.message) continue;
      const text = messagePrompt(e.message.content);
      if (typeof text === 'string' && text.trim()) return text;
    }
    return null;
  }

  /**
   * Start the box's title call for a session Claude has not named, when the
   * send asked for titles: off the turn (nothing here awaits it), one per
   * chat, MAX_TITLE_CALLS across the box, TITLE_TRIES per session. It is
   * started at the turn's init, so the title shows while Claude works.
   */
  function maybeTitle(t, sessionId) {
    const chatKey = t.meta.chatKey;
    if (t.meta.ask || t.cancelled || titling.has(chatKey) || titling.size >= MAX_TITLE_CALLS) return;
    if (clearing.has(chatKey) || clearedSince(chatKey, t.meta.startedAt)) return;
    const s = readTitleState(chatKey);
    if (s.titled === sessionId) return;
    const tries = s.tries && s.tries.sessionId === sessionId ? s.tries.count : 0;
    if (tries >= TITLE_TRIES) return;
    writeTitleState(chatKey, { tries: { sessionId, count: tries + 1 } });
    titling.add(chatKey);
    // After this pass of poll(): reading the transcript's opening is not the turn's to wait for.
    new Promise(resolve => setImmediate(resolve))
      .then(() => titleSession(t, sessionId))
      .catch(err => log(`[CHAT] ${chatKey}: session title failed: ${err.message}`))
      .finally(() => titling.delete(chatKey));
  }

  async function labelOnCodex(t, { instructions, input, timeoutMs }) {
    if (!t.meta.codexLabels || !agentConfig) return null;
    const gateway = codexFeatureRoute(t.meta.model, t.meta.codexGateway);
    if (!gateway) return null;
    let adapter;
    try {
      const { stdout } = await execFileAsync(claudeTokenHelper, [agentConfig], { timeout: 5000, maxBuffer: 8192, env });
      const token = stdout.trim();
      if (!token) return null;
      if (isClaudeCodexProfile(t.meta.model)) {
        if (managedClaudeProxy(home, env) !== gateway) return null;
        const { startClaudeResponses } = require('./claude-responses/adapter');
        adapter = await startClaudeResponses({ gateway, model: t.meta.model, tokenHelper: claudeTokenHelper, agentConfig });
      }
      return await codexLabelGenerator({ gateway: adapter?.baseUrl ?? gateway, model: t.meta.model, instructions, input, token, timeoutMs });
    } catch {
      // Errors from the credential helper may include sensitive detail. Continue with the UI fallback.
      return null;
    } finally {
      adapter?.close();
    }
  }

  async function titleSession(t, sessionId) {
    const chatKey = t.meta.chatKey;
    // Only what the person typed: never the sender or people line ahead of it (chat-sender.js), which would use up the title's budget.
    const message = chatSender.stripSender(firstMessageOf(t.meta.engine, sessionId) || t.meta.text);
    if (typeof message !== 'string' || !message.trim()) return;
    let title;
    if (t.meta.codexLabels) {
      const output = await labelOnCodex(t, { instructions: TITLE_SYSTEM_PROMPT, input: titlePrompt(message), timeoutMs: TITLE_TIMEOUT_MS });
      title = output ? titleFrom(output) : null;
    } else {
      const claude = bin();
      const configDir = prepareChatConfigDir(home, fs, { at: path.join(stateDir, TITLE_CONFIG_DIR), linkProjects: false });
      const cwd = path.join(stateDir, TITLE_CWD);
      fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
      const telemetry = await telemetryFor({ project: t.meta.project, workstream: t.meta.workstream, kind: 'oneshot', oneshot: 'title', cwd: t.meta.cwd, inference: inferenceOf(null, 'haiku') });
      title = await titleGenerator({ bin: claude, env: { ...turnEnv(env, claude, configDir), TERMAG_SESSION_KIND: 'oneshot' }, cwd, prompt: titlePrompt(message), settingsEnv: telemetry });
    }
    if (!title) {
      log(`[CHAT] ${chatKey}: no generated session title this time`);
      return;
    }
    // Claude named the session meanwhile (a first-party box); the chat was
    // cleared (archived, deleted) or is being; or it has moved on to another
    // session. Any of those, and the title is not this chat's to send.
    if (readTitleState(chatKey).titled === sessionId || readState(chatKey).sessionId !== sessionId) return;
    if (clearing.has(chatKey) || clearedSince(chatKey, t.meta.startedAt) || !isOpen()) return;
    const ok = emit(t.meta, t.meta.turnId, null, { type: 'session-title', title, source: 'generated' });
    if (ok !== false) writeTitleState(chatKey, { titled: sessionId });
  }

  // Tool-group headings, kept beside the chat's turn records.
  const headingsFile = chatKey => path.join(root, `${chatKey}.headings.jsonl`);
  // chatKey -> the chat's heading calls, one after another.
  const headingChains = new Map();
  let headingCalls = 0;
  const headingWaiters = [];
  async function headingSlot() {
    if (headingCalls < MAX_HEADING_CALLS) { headingCalls++; return; }
    await new Promise(resolve => { headingWaiters.push(resolve); });
  }
  function releaseHeadingSlot() {
    const next = headingWaiters.shift();
    if (next) next(); else headingCalls--;
  }

  /** Follow the turn's event for runs of tool calls that start, and ask for their headings. */
  function trackGroups(t, event) {
    if (t.meta.headings !== true || t.meta.ask) return;
    if (!t.groups) t.groups = toolGroupHeadings.createGroupTracker({ request: t.meta.text });
    for (const group of t.groups.feed(event)) queueHeading(t, group);
  }

  /**
   * Ask for a run's heading as soon as it starts, off the turn: after the
   * chat's earlier heading calls (so `previous` is the one before), at most
   * MAX_HEADING_CALLS across the box. The answer is kept and sent at once and
   * never replaced; a run with a kept answer is never asked again. A failure
   * is kept and sent as well, with the run's calls so far, for the browser's
   * fallback (Claude's lead-in, else those calls' labels); it is not retried.
   */
  function queueHeading(t, group) {
    const chatKey = t.meta.chatKey;
    const prev = headingChains.get(chatKey) || Promise.resolve();
    const job = prev.then(() => headGroup(t, group)).catch(err => log(`[CHAT] ${chatKey}: tool-group heading failed: ${err.message}`));
    headingChains.set(chatKey, job);
    void job.finally(() => { if (headingChains.get(chatKey) === job) headingChains.delete(chatKey); });
  }

  async function headGroup(t, group) {
    const chatKey = t.meta.chatKey;
    const gone = () => clearing.has(chatKey) || clearedSince(chatKey, t.meta.startedAt);
    if (gone()) return;
    const file = headingsFile(chatKey);
    if (Object.prototype.hasOwnProperty.call(toolGroupHeadings.readHeadings(file), group.runKey)) return;
    const sourceRoute = t.meta.engine === 'codex' ? `${t.meta.codexGateway} ${t.meta.model}` : 'claude-haiku';
    await headingSlot();
    let heading = null;
    try {
      if (gone()) return;
      const input = toolGroupHeadings.headingPrompt({ ...group, previous: toolGroupHeadings.lastHeading(file, fs, sourceRoute) });
      if (t.meta.engine === 'codex') {
        const output = await labelOnCodex(t, {
          input, instructions: toolGroupHeadings.HEADING_SYSTEM_PROMPT, timeoutMs: toolGroupHeadings.HEADING_TIMEOUT_MS,
        });
        heading = toolGroupHeadings.parseHeading(output);
      } else {
        const claude = bin();
        const configDir = prepareChatConfigDir(home, fs, { at: path.join(stateDir, HEADING_CONFIG_DIR), linkProjects: false });
        const cwd = path.join(stateDir, HEADING_CWD);
        fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
        const telemetry = await telemetryFor({ project: t.meta.project, workstream: t.meta.workstream, kind: 'oneshot', oneshot: 'heading', cwd: t.meta.cwd, inference: inferenceOf(null, 'haiku') });
        heading = await headingGenerator({ bin: claude, env: { ...turnEnv(env, claude, configDir), TERMAG_SESSION_KIND: 'oneshot' }, cwd, input, settingsEnv: telemetry });
      }
    } catch (err) {
      log(`[CHAT] ${chatKey}: tool-group heading call failed: ${err.message}`);
    } finally {
      releaseHeadingSlot();
    }
    // Archived or deleted meanwhile: not this chat's to keep or send.
    if (gone()) return;
    if (!heading) log(`[CHAT] ${chatKey}: no generated tool-group heading for ${group.runKey}; the run gets its fallback`);
    const answer = heading ? { heading } : { failed: true, calls: group.size() };
    ensureRoot();
    toolGroupHeadings.appendHeading(file, { runKey: group.runKey, sourceRoute, ...answer, turnId: t.meta.turnId, at: new Date(now()).toISOString() });
    // Kept either way: a view that missed the frame reads it from history.
    if (isOpen()) emit(t.meta, t.meta.turnId, null, { type: 'tool-group-heading', runKey: group.runKey, ...answer });
  }

  function recordTurn(t) {
    if (!fs.existsSync(path.join(t.dir, 'exit'))) return null;
    const record = costOfTurn(t);
    if (record) {
      appendTurn(t.meta.chatKey, record);
      noteCodexTooLong(t, record);
    }
    return record;
  }

  /**
   * Keep whether the chat's Codex thread is one Bedrock refused as too long (codexTooLong), so its automatic sends
   * wait instead of each starting a turn that fails the same way (sendMessage). Set by such a turn, dropped by one that
   * actually ran (or compacted): a turn that failed otherwise (Stop, the gateway down) says nothing either way, and
   * neither does a local acknowledgment that never reached Bedrock (a goal clear, or a goal set that started no turn).
   * Its own file, since chat-turn.js rewrites the state file whole at each turn end (Devin, #2421).
   */
  function noteCodexTooLong(t, record) {
    if (engineSpec(t.meta.engine).id !== 'codex' || !record.sessionId) return;
    const state = readState(t.meta.chatKey);
    if (state.sessionId !== record.sessionId) return;
    let text = '';
    try { text = fs.readFileSync(path.join(t.dir, 'events.jsonl'), 'utf8'); } catch { return; }
    if (!record.isError) {
      if (readCodexTooLong(t.meta.chatKey) === record.sessionId && turnRanInference(text)) {
        writeCodexTooLong(t.meta.chatKey, null);
        log(`[CHAT] ${t.meta.chatKey}: Codex thread ${record.sessionId} ran again; automatic sends go in`);
      }
      return;
    }
    const result = resultFromLog(text);
    if (codexTooLong(result) && readCodexTooLong(t.meta.chatKey) !== record.sessionId) {
      writeCodexTooLong(t.meta.chatKey, record.sessionId);
      log(`[CHAT] ${t.meta.chatKey}: Codex thread ${record.sessionId} is past Bedrock's input limit; automatic sends wait for a clear`);
    }
  }

  // A live turn's inbox (chat-turn.js): <n>.json waiting, <n>.sent delivered.
  const inboxSigner = createInboxSigner();
  const inboxDir = t => path.join(t.dir, 'inbox');
  function inboxNames(t) {
    try { return fs.readdirSync(inboxDir(t)); } catch { return []; }
  }
  function waitingInbox(t, names = inboxNames(t)) {
    const binding = t.meta.inboxAuth;
    const verify = binding ? inboxVerifier(binding) : null;
    const accepted = new Set(names.filter(name => name.endsWith('.accepted')));
    return names.map(n => /^(\d+)\.json$/.exec(n)).filter(Boolean)
      .sort((a, b) => Number(a[1]) - Number(b[1]))
      .map(m => {
        const name = m[0];
        const file = path.join(inboxDir(t), name);
        const job = binding
          ? (!accepted.has(`${m[1]}.accepted`) ? readInboxDelivery(file, verify) : null)
          : readJson(file, null);
        return { file, job };
      })
      .filter(e => e.job && typeof e.job.text === 'string');
  }
  /**
   * The live turn's messages the wrapper has written to Claude (`.sent`) that
   * Claude has not taken in yet, oldest first. Claude takes a mid-turn line
   * in only at its next tool boundary, so one sent while a subagent or a long
   * command runs waits there for minutes. It replays each line as it takes it
   * in (--replay-user-messages), the turn's own prompt first: the person's
   * replays after that one are the sent messages taken in, in order.
   */
  function untakenInbox(t, names = inboxNames(t)) {
    const sent = names.map(n => /^(\d+)\.sent$/.exec(n)).filter(Boolean)
      .sort((a, b) => Number(a[1]) - Number(b[1]))
      .map(m => ({ file: path.join(inboxDir(t), m[0]), job: readJson(path.join(inboxDir(t), m[0]), null) }))
      .filter(e => e.job && typeof e.job.text === 'string');
    if (!sent.length) return [];
    let buf;
    try { buf = fs.readFileSync(path.join(t.dir, 'events.jsonl')); } catch { return sent; }
    let prompt = false;
    let taken = 0;
    for (const line of completeLines(buf).lines) {
      const ev = parseEvent(line);
      if (ev?.type !== 'user' || ev.isReplay !== true) continue;
      if (!prompt) { prompt = true; continue; }
      const c = ev.message && ev.message.content;
      const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter(b => b && b.type === 'text').map(b => b.text).join('\n') : '';
      if (toolGroupHeadings.userMessageKind(ev, text, false) === 'message') taken += 1;
    }
    return sent.slice(taken);
  }
  /**
   * Whether a message can go into the running turn rather than wait for it:
   * a live turn still reading its inbox, for the same checkout, asked for
   * under the same mode (the turn's own mode was settled from it when it
   * started). Once the wrapper closed stdin the message queues, and goes in
   * when the next turn starts.
   */
  // chat-backend-fallback-v1: a defaulted Fireworks send meets a turn that fell back to Claude here as the Claude
  // turn it became, since this box would fall back for it too: its backend none, its model the fallback's.
  const liveLaunchOf = (t, job) => (t.meta.fellBack === true && job.backend && job.backend.fallback
    ? { backend: null, model: job.backend.fallback.model ?? null }
    : { backend: job.backend ? job.backend.backend : null, model: job.model ?? null });
  const takesLive = (t, job) => job.liveInput === true && !job.queueOnly && readsInput(t) && !t.cancelled
    // A Codex goal command goes in only through takesGoal, into a turn started with goals: any other turn would
    // read it as plain text (or one on other settings must start its own turn).
    // A WebSocket reconnect keeps the same runner and key. After a process restart, queue for a fresh turn
    // with its own key. Persisting the old private key would let a retained Full-access command forge a send.
    && (!t.meta.inboxAuth || t.meta.inboxAuth === inboxSigner.binding(t.meta.turnId))
    && !(job.goalCommand === true && engineSpec(t.meta.engine).id === 'codex')
    // An ask goes into a running turn only as a follow-up of the ask it runs (steerAsk), never as a send. The owner's
    // message in an ask's chat (an ask job with no run) may join that thread's turn (ask-chat-steer-v1): only the owner
    // writes there and only they ask, so the reply the turn sends back is still to them.
    && (!job.ask || (!job.ask.runId && t.meta.ask?.threadId === job.ask.threadId))
    // A notice is for the turn that starts with it (box-notice.js), so that send waits for its own.
    && !job.notice
    && t.meta.cwd === job.cwd && t.meta.requestedMode === job.permissionMode
    // A message on another model or effort waits for its own turn: `--model` and `--effort` are fixed for a running claude -p.
    && (t.meta.model ?? null) === liveLaunchOf(t, job).model
    && (t.meta.effort ?? null) === (job.effort ?? null)
    // Nor one asking for generative UI's prompt (or not) other than the turn's: a running turn's system prompt is fixed too.
    && (t.meta.genUi === true) === (job.genUiPrompt != null)
    // So is its agents panel's prompt: an owner's message never goes into a sharee's turn without it, nor theirs into one with it.
    && sameAgentsPanel(t, job)
    // A different actor's message needs the environment of a new turn.
    && sameDemoVoiceActor(t, job)
    && (t.meta.backend ?? null) === liveLaunchOf(t, job).backend
    && (t.meta.engine ?? 'claude') === (job.engine ?? 'claude')
    // Nor one for other broker connectors (broker-mcp.js): a running turn's MCP servers are fixed, and a
    // sharee's message must never go into a turn that loaded the owner's.
    && sameBrokerMcp(t.meta.brokerMcp, job.brokerMcp)
    // A space turn's message goes into a running turn only of the same profile and the same prompt author (chat-guest.js).
    && (t.meta.profile ?? null) === (job.profile ?? null)
    && (t.meta.promptAuthorUserId ?? null) === (job.spaceTurn ? job.spaceTurn.promptAuthorUserId : null)
    && ((job.requireFullPolicy === true) === (t.meta.requireFullPolicy === true))
    && ((job.claudePdf === true) === (t.meta.claudePdf === true))
    && (job.engine !== 'codex' || ((t.meta.ownerTurn === true) === (job.ownerTurn === true) && t.meta.codexGateway === job.codexGateway
      // A steer shares the in-flight native turn's tool inventory. A changed delivery needs a fresh native turn.
      && (t.meta.codexBrokerSnapshot ?? (job.brokerMcp?.connectors === 'owner' ? null : '[]')) === codexBrokerSnapshot(codexBrokerServers(t.meta.mode, job))));
  /**
   * The mode a turn for this job runs in, settled from the checkout as it is
   * now. A live send settles it again: the tree can stop being the
   * repository's own while a turn runs, and a message written into that
   * turn would keep the surface it started with.
   */
  /**
   * A turn nobody is watching (the send's `unattended`, chat-unattended-v1: a session follow's update) never runs the
   * asking tier, whose asks nobody would answer: where it would ask (No prompts refused here, or never chosen), it runs
   * read-only instead, and says why. With No prompts on and the checkout the PR's own, it runs with no prompts.
   */
  async function settleTurnMode(job) {
    const settled = await settleTurnModeOf(job);
    if (job.unattended !== true || settled.mode !== ASKING_MODE) return settled;
    const why = settled.bypassRefused ? `No prompts didn't apply here (${settled.bypassRefused})` : 'this turn would ask before running anything';
    return { requested: settled.requested, mode: UNTRUSTED_MODE, readOnly: `${why}, and nobody is watching this turn to answer`, fix: null, facts: settled.facts };
  }

  async function settleTurnModeOf(job) {
    const requested = permissionModeFor(job.permissionMode);
    const codex = engineSpec(job.engine).id === 'codex';
    // The send's `approvals` (review-chat-approvals-enabled, chat-approvals-v1): a review chat's turn that would run
    // read-only because its checkout came from a pull request runs the review tier instead (ASKING_MODE).
    const approvals = job.approvals === true && !job.ask && ASKING_ENGINES.has(engineSpec(job.engine).id);
    let facts = null;
    // A Codex turn reads the checkout whatever its mode: Codex runs only on the project's own tree (codexTreeRefusal).
    if (isOpenMode(requested) || codex || approvals || job.selfhostGateway === true) {
      try {
        facts = await inspectCheckout(job.cwd);
      } catch {
        // A checkout that cannot be read is not the repository's own tree.
        facts = { repo: true, unreadable: true };
      }
    }
    const mode = turnModeFor(requested, facts);
    // A pull request's checkout, same repository or a fork (git-worktree-pr.js marks it), the turn's own or a member's
    // of a multi-repo workstream: the review tier, which loads none of any checkout's startup config and asks the
    // person before it runs anything but a look.
    if (approvals && mode === UNTRUSTED_MODE && reviewsPullRequest(facts)) {
      // No prompts, which the server checked for this send: only where no checkout is marked a fork's (the box's own
      // word, whatever the server said); else the review tier, and the turn says why.
      if (job.reviewBypass === true) {
        // No prompts turned off after the orchestrator read the choice for this message (both its clock): it asks, and
        // says why, however late the send arrived.
        const offAt = readJson(bypassOffFile(job.chatKey), {}).at;
        if (Number.isFinite(offAt) && !(Number.isFinite(job.reviewBypassCheckedAt) && job.reviewBypassCheckedAt > offAt)) {
          return { requested, mode: ASKING_MODE, readOnly: null, fix: null, facts, bypassRefused: 'No prompts was turned off after this message was sent' };
        }
        // Checked by the server when this message was sent: one that waited too long to start asks, and says why.
        if (!(Number.isFinite(job.reviewBypassAt) && now() - job.reviewBypassAt <= REVIEW_BYPASS_FRESH_MS)) {
          return { requested, mode: ASKING_MODE, readOnly: null, fix: null, facts, bypassRefused: 'No prompts was checked when this message was sent, more than 10 minutes before it started; send again to check it now' };
        }
        if (marksFork(facts)) return { requested, mode: ASKING_MODE, readOnly: null, fix: null, facts, bypassRefused: "the checkout is a fork's, or tracks one" };
        // The PR the server checked is the one checked out here: its branch and repository are the checkout's (or a PR member's).
        if (!onPullRequestBranch(facts, job.reviewBypassBranch, job.reviewBypassRepo)) return { requested, mode: ASKING_MODE, readOnly: null, fix: null, facts, bypassRefused: "the checkout isn't on the pull request's branch in its repository" };
        return { requested, mode: REVIEW_BYPASS_MODE, readOnly: null, fix: null, facts };
      }
      // The server refused this send's No prompts (its author can't write, it's a fork's, GitHub couldn't say): why.
      return { requested, mode: ASKING_MODE, readOnly: null, fix: null, facts, ...(typeof job.reviewBypassRefused === 'string' && { bypassRefused: job.reviewBypassRefused }) };
    }
    // An open mode refused: the turn runs read-only, and says why (and, in an ask's clone, how to undo it).
    let readOnly = null;
    let fix = null;
    if (mode === UNTRUSTED_MODE && requested !== UNTRUSTED_MODE) {
      readOnly = ownTreeRefusal(facts) || 'the checkout is not the project\'s own tree';
      const recovery = inAskClone(home, job, stateDir) ? askCloneRecovery(facts, path.resolve(job.cwd), job.ask) : null;
      // The way back goes out as the fix, so the turn's notice offers it rather than calling the refusal permanent.
      if (recovery) { if (recovery.why) readOnly = `${readOnly} (${recovery.why})`; fix = recovery.fix; } else fix = readOnlyFix(facts);
    }
    return { requested, mode, readOnly, fix, facts };
  }
  // One send at a time per chat: a live send awaits the checkout before it
  // picks its inbox file, and a queued one rewrites the queue file.
  const sendChains = new Map();
  // Bumped by clear and interrupt: a send waiting its turn behind another
  // must not land after one of them drained the chat.
  const stops = new Map();
  const stopCount = chatKey => stops.get(chatKey) || 0;
  const bumpStops = chatKey => { stops.set(chatKey, stopCount(chatKey) + 1); };
  function oneSendAtATime(chatKey, fn) {
    const run = (sendChains.get(chatKey) || Promise.resolve()).then(fn);
    const tail = run.catch(() => {});
    sendChains.set(chatKey, tail);
    tail.then(() => { if (sendChains.get(chatKey) === tail) sendChains.delete(chatKey); });
    return run;
  }
  function deliverLive(t, job) {
    const dir = inboxDir(t);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    let n = 0;
    try {
      for (const name of fs.readdirSync(dir)) n = Math.max(n, Number(/^(\d+)\./.exec(name)?.[1] ?? 0));
    } catch { /* empty */ }
    const file = path.join(dir, `${String(n + 1).padStart(6, '0')}.json`);
    // The sender's lines, for the live turn's session (chat-sender.js); the inbox carries them as the engine reads them.
    // The entry keeps what the person typed (`typed`) and the people line's key beside the engine's text, so one carried
    // back to the queue or dropped goes as typed, and its people line counts as unheard again (drainInbox; Bugbot, Devin, #2688).
    const withLines = senderText(job, readState(job.chatKey)?.sessionId ?? null);
    const live = withLines.text === job.text ? job
      : { ...job, text: withLines.text, typed: job.text, ...(withLines.peopleSent ? { peopleSent: withLines.peopleSent } : {}) };
    // Codex steers its images in by path (codex-app.js steerInbox); Claude reads them as blocks in the built line.
    if (engineSpec(job.engine).id === 'codex') {
      const pictures = codexImageFiles(live);
      const delivery = pictures.refs.length ? { ...live, images: pictures.refs, localImages: pictures.files, pdfIds: pdfIds(pictures.refs) } : live;
      writeJson(file, t.meta.inboxAuth ? inboxSigner.seal(t.meta.turnId, path.basename(file), delivery) : delivery);
      chatSender.notePeopleSent(peopleFile(job.chatKey), withLines.peopleSent);
      return path.basename(file);
    }
    const blocks = messageBlocks(live);
    writeJson(file, blocks.length ? { ...live, line: userLine(chatImages.userContent(live.text, blocks)) } : live);
    chatSender.notePeopleSent(peopleFile(job.chatKey), withLines.peopleSent);
    return path.basename(file);
  }
  /**
   * A job's text as its engine reads it: what the person typed, after the sender's lines in a chat with people in it
   * (chat-sender.js withSender, for this session: null for a new one), with the people line's key to note once heard.
   */
  function senderText(job, session) {
    if (!job.sender) return { text: job.text, peopleSent: null };
    return chatSender.withSender(job.text, { from: job.sender.from, people: job.sender.people, peopleFile: peopleFile(job.chatKey), session });
  }
  /**
   * The asks steered into a turn after the one it started with
   * (`meta.ask.runId`), oldest first: { runId, inbox, text }, on disk so an
   * agent restart keeps them (ask-chat.js reads them when the turn ends).
   */
  const asksFile = t => path.join(t.dir, 'asks.json');
  function turnAsks(t) {
    const list = readJson(asksFile(t), []);
    return Array.isArray(list) ? list.filter(e => e && ASK_ID_RE.test(String(e.runId || ''))) : [];
  }
  /** The ask a turn answers now: the newest one steered into it, else the one it started with. */
  function currentAsk(t) {
    const steered = turnAsks(t);
    return steered.length ? steered[steered.length - 1].runId : (t.meta.ask?.runId || null);
  }
  /**
   * What a browser shows as queued bubbles after a reload or a switch away and
   * back: the person's messages in a live turn's inbox that Claude has not
   * taken in (given to it, then not yet given), then behind the turn, oldest
   * first. Never a Compact's prompt or an ask's (a person's message in an ask's chat carries the thread, not a run: theirs).
   */
  function waitingMessages(jobs) {
    return jobs.filter(j => j && typeof j.text === 'string' && j.compact !== true && !j.ask?.runId)
      .map(j => ({
        // What the person typed, and who (chat-sender.js): a live turn's inbox holds its sender lines, the queue never.
        text: typedText(j),
        ...(j.sender && chatSender.personOf(j.sender.from) ? { from: chatSender.personOf(j.sender.from) } : {}),
        ...(Array.isArray(j.images) && j.images.length ? { images: j.images } : {}),
        // Its send id (chat-queue-edit-v1): the bubble's pencil and trash address the queue by it.
        ...(sendIds.isSendId(j.sendId) ? { sendId: j.sendId } : {}),
        ...(j.inbox === true ? { inbox: true } : {}),
      }));
  }
  /** A job's text as the person typed it: a live turn's inbox entry carries its sender lines (deliverLive) and the typed text beside them. */
  function typedText(j) {
    return typeof j.typed === 'string' ? j.typed : j.text;
  }
  /** Take a turn's undelivered messages out of its inbox, oldest first. */
  function drainInbox(t) {
    const jobs = [];
    for (const { file, job } of waitingInbox(t)) {
      // The built line holds the images' bytes; the references are enough to queue it.
      const { line: _line, typed: _typed, peopleSent: unheard, ...queued } = job;
      // Back to the queue as the person typed it: its sender lines are written again where it next goes in, and a
      // dropped one goes back without them. The engine never read its people line, so it counts as unheard (Bugbot, Devin, #2688).
      try {
        fs.rmSync(file, { force: true });
        jobs.push({ ...queued, text: typedText(job) });
        chatSender.forgetPeopleSent(peopleFile(job.chatKey), unheard);
      } catch { /* the wrapper took it */ }
    }
    return jobs;
  }

  /** A result line in the turn's log past this byte offset. */
  function resultSince(t, offset) {
    let buf;
    try {
      const fd = fs.openSync(path.join(t.dir, 'events.jsonl'), 'r');
      try {
        const size = fs.fstatSync(fd).size;
        if (size <= offset) return false;
        buf = Buffer.alloc(size - offset);
        fs.readSync(fd, buf, 0, buf.length, offset);
      } finally { fs.closeSync(fd); }
    } catch { return false; }
    return completeLines(buf).lines.some(line => parseEvent(line)?.type === 'result');
  }

  /**
   * Whether the turn's log ends at its result: the shape a driver's idle ack always has (it publishes
   * the turn's result before it renames the stop request to an idle ack, codex-app.js checkInterrupt),
   * and one a busy turn does not: anything the model ran after that result leaves a later event.
   */
  function logEndsAtResult(t) {
    let text;
    try { text = fs.readFileSync(path.join(t.dir, 'events.jsonl'), 'utf8'); } catch { return false; }
    let idle = false;
    for (const line of completeLines(Buffer.from(text)).lines) {
      const type = parseEvent(line)?.type;
      if (type === 'result') idle = true;
      else if (type === 'assistant' || type === 'stream_event') idle = false;
    }
    return idle;
  }

  async function interruptCodex(t) {
    if (t.starting || !t.meta.args?.includes('--control-dir')) return false;
    const file = path.join(t.dir, 'interrupt-current');
    const requestId = crypto.randomUUID();
    const request = JSON.stringify(requestId);
    try { writeJson(file, requestId); } catch { return false; }
    const background = t.meta.args.includes('--background') && !t.meta.goalInput;
    if (background) {
      const idle = path.join(t.dir, 'interrupt-idle');
      const deadline = Date.now() + turnInterruptMs;
      do {
        try {
          if (fs.readFileSync(file, 'utf8') !== request) return false;
        } catch (err) {
          if (err.code !== 'ENOENT') return false;
          let ack = false;
          try { ack = fs.readFileSync(idle, 'utf8') === request; } catch { /* no ack */ }
          if (ack) {
            // The turn's own commands can write this directory (danger-full-access), so neither the idle
            // ack nor any single result line is proof the driver consumed the stop. What a real idle
            // looks like is the turn's result last, with nothing the model ran since: the driver only
            // acks idle once it published this turn's result. A replay of an older background result
            // beside the ack (a command working with a tool in flight) has left events after it, so the
            // ack is not honored and the deadline below stops the turn (Cursor on #2366).
            if (!stillRunning(t) || logEndsAtResult(t)) return 'idle';
            await delay(25);
            continue;
          }
          // The driver unlinks an active turn's request and interrupts it natively; a command can
          // unlink it too, and write `interrupted` or replay an old result beside it. Keep the kill
          // deadline, and take only what a command cannot fake as proof the stop landed: the turn's
          // process gone, or its log ending at the interrupt's own result (the driver writes one as it
          // retains background work). A forged claim over a turn that is still working has neither,
          // so the deadline stops it (Cursor on #2366).
          setTimeout(() => {
            if (!stillRunning(t) || logEndsAtResult(t)) return;
            log(`chat ${t.meta.chatKey}: stop claimed with no result or interruption; stopping the turn`);
            signalStop(t).catch(() => {});
          }, turnInterruptMs).unref?.();
          return true;
        }
        if (!stillRunning(t)) return 'idle';
        await delay(25);
      } while (Date.now() < deadline);
      return false;
    }
    markInterrupted(t);
    t.cancelled = true;
    setTimeout(() => {
      // A live driver claims the control file and stops the turn at once (a non-retained turn cancels on the claim;
      // its native interrupt is what a retained one runs, and those take the branch above). But the turn's own
      // commands can unlink the file too (danger-full-access), and the driver then finds nothing to claim and never
      // starts a stop of its own: a missing file proves nothing. A turn still running at the deadline is stopped
      // here, whether the file still holds the request or was taken from it (Cursor Security on #2366).
      if (stillRunning(t)) signalStop(t).catch(() => {});
    }, turnInterruptMs).unref?.();
    return true;
  }

  /**
   * Whether Claude has answered and only waits on background work: its last
   * result is newer than anything it said or took in since.
   */
  function claudeIdle(t) {
    let text;
    try { text = fs.readFileSync(path.join(t.dir, 'events.jsonl'), 'utf8'); } catch { return false; }
    let idle = false;
    for (const line of completeLines(Buffer.from(text)).lines) {
      const ev = parseEvent(line);
      if (ev?.type === 'result') idle = true;
      else if (ev?.type === 'assistant' || ev?.type === 'stream_event' || (ev?.type === 'user' && ev.isReplay === true)) idle = false;
    }
    return idle;
  }

  /**
   * Ask a live turn's wrapper to stop Claude's current work (chat-turn.js
   * writes the stream-json interrupt). Claude answers with a result and
   * keeps its background commands; the turn ends once none is left. No
   * result within turnInterruptMs (an older wrapper, stdin already closed)
   * and the turn is stopped as a whole. 'idle' when Claude has already
   * answered: an interrupt would do nothing, and the fallback would end the
   * background work this stop leaves running. False when the request could
   * not be written.
   */
  function interruptTurn(t) {
    let offset;
    try { offset = fs.statSync(path.join(t.dir, 'events.jsonl')).size; } catch { return false; }
    if (claudeIdle(t)) return 'idle';
    try {
      fs.mkdirSync(inboxDir(t), { recursive: true, mode: 0o700 });
      writeJson(path.join(inboxDir(t), `interrupt-${now()}.json`), {});
    } catch { return false; }
    emit(t.meta, t.meta.turnId, null, { type: 'user-stop', scope: 'turn' });
    const timer = setTimeout(() => {
      if (t.cancelled || !stillRunning(t) || resultSince(t, offset)) return;
      log(`chat ${t.meta.chatKey}: no result ${turnInterruptMs}ms after a turn stop; stopping the turn`);
      signalStop(t).catch(() => {});
    }, turnInterruptMs);
    timer.unref?.();
    return 'sent';
  }

  /**
   * A turn's event as it leaves the box, live (emit) or replayed from its log
   * (eventsFromLog): images as references, and without the notices the runner
   * put ahead of the person's text, or a reload shows them as a second bubble.
   */
  function outboundEvent(chatKey, event) {
    // Claude's answer to the turn's get_context_usage (chat-turn.js): the ring's breakdown, slimmed.
    const breakdown = contextBreakdownEvent(event);
    if (breakdown) return breakdown;
    return spaceMemory.stripNoticeEvent(boxNotice.stripNoticeEvent(images.stripEvent(chatKey, event)));
  }

  /**
   * After an answer, the seat's monthly spend for the composer's ring, as a
   * live notice outside the turn's log (no seq): claude-plan-usage.js asks at
   * most once a minute, and sends nothing without a claude.ai login. Only for
   * a turn whose send asked (`planSpend`, chat-plan-spend-enabled for the
   * project's owner): without it the endpoint is never called.
   */
  // A notice the socket drops under backpressure is not retried: the next
  // result sends the spend again, from the minute's cache (claude-plan-usage.js).
  function reportPlanUsage(meta) {
    plan.current()
      .then(spend => { if (spend) emit(meta, meta.turnId, null, { type: 'plan-usage', spend }); })
      .catch(() => {});
  }

  function emit(meta, turnId, seq, event) {
    return send({
      type: 'chat-event', chatKey: meta.chatKey, projectId: meta.projectId, workstream: meta.workstream,
      workstreamId: meta.workstreamId, turnId, seq, event: outboundEvent(meta.chatKey, event),
    });
  }

  /**
   * The session id Claude already announced, kept even when the wrapper never
   * finishes: a reboot or an OOM leaves the init line in the log and no write
   * from chat-turn.js. An id that is not there does not wipe one we have.
   */
  /**
   * A turn on another engine than the chat's session (meta.replaces) has named its own session: the one it took
   * over from stays above it, as a cleared context's does (resetContext), with its engine so its history reads, and
   * it is no longer the current one, so history never shows it twice.
   */
  function keepReplaced(meta, sessionId) {
    const was = meta && meta.replaces;
    if (!was || !isSessionId(was.sessionId) || was.sessionId === sessionId) return;
    const earlier = readEarlier(meta.chatKey);
    if (earlier.some(e => e.sessionId === was.sessionId)) return;
    ensureRoot();
    const entry = {
      sessionId: was.sessionId, clearedAt: new Date(now()).toISOString(), engine: engineSpec(was.engine).id,
      ...(was.codexVercel && { codexVercel: was.codexVercel }), ...(was.codexModel && { codexModel: was.codexModel }), ...(was.codexErgo && { codexErgo: true }), ...(was.codexFireworks && { codexFireworks: was.codexFireworks }), ...(was.codexClaude && { codexClaude: was.codexClaude }), ...(was.engineSwitch && { engineSwitch: was.engineSwitch }),
    };
    writeJson(earlierFile(meta.chatKey), [...earlier, entry].slice(-EARLIER_SESSIONS_MAX));
    return entry;
  }

  /** The author a turn's session id is written with (chat-guest.js mayResume), or null: always the two together. */
  function sessionAuthorOfMeta(meta) {
    return typeof meta.sessionAuthor === 'string' ? meta.sessionAuthor : null;
  }

  function rememberSession(t) {
    let log = '';
    try { log = fs.readFileSync(path.join(t.dir, 'events.jsonl'), 'utf8'); } catch { return; }
    const sessionId = sessionIdFrom(log);
    if (!sessionId) return;
    keepReplaced(t.meta, sessionId);
    const prev = readState(t.meta.chatKey);
    const cwd = typeof t.meta.cwd === 'string' ? t.meta.cwd : prev.cwd;
    const engine = engineSpec(t.meta.engine).id;
    const author = sessionAuthorOfMeta(t.meta);
    const codexVercel = engine === 'codex' ? codexVercelModel(t.meta.model) : null;
    const codexModel = engine === 'codex' ? codexBedrockModel(t.meta.model) : null;
    const codexErgo = codexModel === CODEX_ERGO_PROFILE;
    const codexClaude = engine === 'codex' ? codexClaudeModel(t.meta.model) : null;
    const codexFireworks = engine === 'codex' ? codexFireworksModel(t.meta.model) : null;
    if (prev.sessionId === sessionId && prev.cwd === cwd && prev.engine === engine && prev.codexVercel === codexVercel && (prev.codexModel ?? null) === codexModel && Boolean(prev.codexErgo) === codexErgo && (prev.codexFireworks ?? null) === codexFireworks && (prev.codexClaude ?? null) === codexClaude && (prev.author || null) === author) return;
    writeState(t.meta.chatKey, { sessionId, cwd, engine, author, codexVercel, codexModel, codexErgo, codexFireworks, codexClaude });
  }

  /** Close a turn the agent can no longer finish. A deliberate interrupt is not a failure. */
  // `notStarted`: the turn ended before any process (a failed create, a send stopped while it started). Its turn-end
  // says so, as does its send's answer (neverStarted), so a space orchestrator never takes it for a turn that ran and
  // whose start report was lost (Bugbot 4646472974).
  function closeTurn(t, message, notStarted = false) {
    rememberSession(t);
    const interrupted = fs.existsSync(path.join(t.dir, 'interrupted'));
    const lines = [];
    if (!interrupted && message) lines.push(JSON.stringify({ type: 'runner-error', message }));
    lines.push(JSON.stringify({
      type: 'turn-end', exitCode: null, signal: interrupted ? 'SIGINT' : null, lost: !interrupted, ...(notStarted ? { notStarted: true } : {}),
    }));
    fs.appendFileSync(path.join(t.dir, 'events.jsonl'), `${lines.join('\n')}\n`);
    writeJson(path.join(t.dir, 'exit'), { code: null, signal: interrupted ? 'SIGINT' : null, lost: !interrupted });
  }

  function markInterrupted(t) {
    try { fs.writeFileSync(path.join(t.dir, 'interrupted'), ''); } catch { /* the wrapper then reports the exit as an error */ }
  }

  /**
   * Why a turn that never started was refused, as closeTurn recorded it, for the send behind a synthetic compact that
   * got no turn of its own. The last runner-error in its log, or a plain refusal when the log has none.
   */
  function neverStartedWhy(turnId) {
    let log = '';
    try { log = fs.readFileSync(path.join(turnsDir, turnId, 'events.jsonl'), 'utf8'); } catch { /* no log */ }
    for (const line of log.split('\n').reverse()) {
      const ev = parseEvent(line);
      if (ev && ev.type === 'runner-error' && typeof ev.message === 'string') return ev.message;
    }
    return 'the turn could not start';
  }

  async function startTurn(job) {
    starting.add(job.chatKey);
    // A send's turn on its way to `active` (stopSend stops it here too: the start below awaits a lot first).
    if (sendIds.isSendId(job.sendId)) startingSends.set(job.chatKey, job.sendId);
    // A memory pin this call wrote and no turn holds yet: taken down if the start fails before the turn is tracked.
    let heldPin = null;
    try {
    ensureRoot();
    // Stamp the chat's state file now: it is what historyVersion reports a turn
    // by, and the wrapper only rewrites it when a turn ends having named a
    // session. A turn that dies before that (a missing binary, a crash before
    // its stream) still changes the reply, which then carries its error. The PDF
    // marker is not written here: a send that never gets a process never ran a
    // PDF turn (Cursor on #2366), so it is stamped in below once the turn starts.
    writeState(job.chatKey, {});
    const state = readState(job.chatKey);
    if (job.managedPdfGateway && managedClaudeProxy(home, env) !== job.managedPdfGateway) {
      throw new Error('engine-refused: This box no longer uses the selected Bedrock gateway for the PDF chat');
    }
    if (state.sessionId && state.cwd && state.cwd !== job.cwd) {
      const was = engineSpec(state.engine);
      if (was.claudeCode) rehomeTranscript(home, state.sessionId, job.cwd);
      else headless[was.id].rehome(state.sessionId, job.cwd);
      writeState(job.chatKey, { sessionId: state.sessionId, cwd: job.cwd });
    }
    // A session goes on only on the engine that made it. A pi chat's first
    // turn names its session itself; pi creates it under that id.
    const spec = engineSpec(job.engine);
    // What the turn runs if it isn't Claude Code: its binary, argv and session file.
    const other = spec.claudeCode ? null : headless[spec.id];
    // A space turn resumes only a session its own prompt author's turns made (chat-guest.js mayResume): another
    // author's starts its own, and the chat's session goes to earlier as another engine's does.
    const nextVercelModel = spec.id === 'codex' ? codexVercelModel(job.model) : null;
    const nextErgo = spec.id === 'codex' && job.model === CODEX_ERGO_PROFILE;
    const nextFireworksModel = spec.id === 'codex' ? codexFireworksModel(job.model) : null;
    const nextClaudeModel = spec.id === 'codex' ? codexClaudeModel(job.model) : null;
    const switchedCodex = state.engine === 'codex' && spec.id === 'codex'
      && (state.codexVercel !== nextVercelModel || Boolean(state.codexErgo) !== nextErgo || (state.codexFireworks ?? null) !== nextFireworksModel || (state.codexClaude ?? null) !== nextClaudeModel);
    let resumeId = state.engine === spec.id && !switchedCodex && chatGuest.mayResume(job.spaceTurn, state) ? state.sessionId : null;
    if (state.sessionId && state.engine === spec.id && !resumeId && !switchedCodex) log(`[CHAT] ${job.chatKey}: a space turn by another author than the session's; it starts its own session`);
    // chat-session-heal-v1 (chat-session-heal-enabled): Claude's `--resume` looks only in the folder named after the
    // directory it starts in, as realpath spells it, and with no transcript there it ends at once with
    // error_during_execution ("No conversation found"), on every send. A transcript under another folder is moved
    // there; when there is still none, the turn starts a new session, the recorded one goes to earlier (replaces,
    // below), and turn-start says so (sessionLost).
    let sessionLost = false;
    if (resumeId && spec.claudeCode && job.healSession === true) {
      let claudeCwd = job.cwd;
      try { claudeCwd = fs.realpathSync(job.cwd); } catch { /* not there yet: as spelled */ }
      const inPlace = () => fs.existsSync(path.join(home, '.claude/projects', slugForCwd(claudeCwd), `${resumeId}.jsonl`));
      if (!inPlace()) rehomeTranscript(home, resumeId, claudeCwd);
      if (!inPlace()) {
        log(`[CHAT] ${job.chatKey}: session ${resumeId.slice(0, 8)} has no transcript where Claude resumes it; it starts a new one`);
        resumeId = null;
        sessionLost = true;
      }
    }
    // A session another engine made isn't resumed (a Cursor chat's transcript restored on a new box as Claude's, a
    // chat whose engine changed). It stays the chat's session until this turn's engine names its own (keepReplaced):
    // a turn that never gets that far (no binary, a crash before its stream) leaves the chat on it, to resume.
    // A Devin load can fail and start a new session (chat-engines.js resumeKeepsId): the one it was given goes to
    // earlier then, the same way.
    const replaces = state.sessionId && (!resumeId || !spec.resumeKeepsId)
      ? { sessionId: state.sessionId, engine: state.engine, ...(state.codexVercel && { codexVercel: state.codexVercel }), ...(state.codexModel && { codexModel: state.codexModel }), ...(state.codexErgo && { codexErgo: true }), ...(state.codexFireworks && { codexFireworks: state.codexFireworks }), ...(state.codexClaude && { codexClaude: state.codexClaude }) }
      : null;
    const runnerSession = spec.sessionMadeBy === 'runner' ? (resumeId || newSessionId()) : null;
    // The mode stored on a queued job is the backend's ceiling. Re-read this
    // checkout now, including after an agent restart. bypassPermissions is
    // kept for the project's main worktree and for a branch-off marked own
    // whose upstream is this repository and not a pull ref, and for a project
    // with no origin: the owner's tick is enough there. A missing marker on a
    // checkout that has an origin, a detached HEAD, and a pull-request or
    // fork checkout stay read-only even once HEAD has moved off the fetched
    // pull ref. A trusted own-tree turn is a normal Claude Code session and
    // loads the checkout's settings. Anything else runs from the scratch
    // config dir, which strips permission rules.
    const settled = await settleTurnMode(job);
    const { requested, readOnly, fix, facts, bypassRefused = null } = settled;
    let { mode } = settled;
    // The session's space memory: the same system-prompt bytes on every turn of
    // a session (the prompt cache), and any change since as a notice in the message.
    // A pi turn loads none: pi's session is not the one the memory was frozen for, and its argv takes no
    // --append-system-prompt from here (piTurnArgs), so the index would land in pi's argv as a stray flag.
    // A Codex turn refused access to a tree must never sync a space. Keep its snapshot apart from Claude's
    // so a failed engine switch cannot replace the original session's frozen prompt. (Codex's backendError is its
    // notReady, read here: this runs before it is set below. A Codex turn takes no backend and is never a guest.)
    const codexMemory = spec.id === 'codex' && !job.backend && !other.notReady(other.bin(), mode, { facts, job });
    const memoryKey = codexMemory ? `${job.chatKey}.codex` : job.chatKey;
    let memoryTurn = null;
    try {
      // A compact turn's prompt must stay a bare `/compact`, or Claude Code doesn't compact: it gets the
      // session's frozen index and no notice, and asks the CLI nothing. A change shows on the next turn.
      memoryTurn = other && !codexMemory ? null : job.compact === true
        ? { appendPrompt: memoryFor.frozenPromptFor(memoryKey, resumeId), notice: null }
        : await memoryFor.forTurn({
          chatKey: memoryKey, sessionId: resumeId, space: job.spaceMemory && job.spaceMemory.space, none: !!job.spaceMemory && job.spaceMemory.space === null,
          // A space turn: only its own space's memory, never the box's default in its place (review 4590636453).
          exact: !!job.spaceTurn,
        });
    } catch (err) { log(`[CHAT] ${job.chatKey}: space memory: ${err.message}`); }
    // A space turn: what its session has loaded of the space's memory (chat-guest.js memoryLoadedOf), and any of
    // it the backend never judged. A turn over unjudged memory runs as a guest, before anything starts, and says so in
    // turn-start whatever its mode: one already read-only (a checkout refusal) still loaded it, and the backend must
    // mark the session mixed for the open turns after it (review 4498999255).
    const memoryLoaded = job.spaceTurn && !other && memoryFor.sessionViewOf ? chatGuest.memoryLoadedOf(memoryFor.sessionViewOf(job.chatKey)) : null;
    let memoryUnchecked = !!job.spaceTurn && chatGuest.uncheckedMemory(memoryLoaded, job.spaceTurn.memoryChecked).length > 0;
    // An open space turn over memory holds the space's cache as it was judged until it ends (chat-guest.js pinMemory):
    // the pin goes down first, then the cache must still be the generation the session's view is of, or nobody
    // judged what the turn would read and it runs as a guest (review 4622790585).
    const memorySpace = job.spaceMemory && job.spaceMemory.space;
    let memoryPin = null;
    if (memoryLoaded && memorySpace && !memoryUnchecked && job.profile !== chatGuest.GUEST && chatGuest.spaceTurnRefusal(mode, job.spaceTurn) === null && isOpenMode(mode)) {
      const view = memoryFor.sessionViewOf(job.chatKey);
      // Written under the CLI's swap lock, with the generation checked there: no sync swaps between the two.
      memoryPin = view ? chatGuest.pinMemory(home, memorySpace, `${job.chatKey}-${now().toString(36)}`, view.generation) : null;
      heldPin = memoryPin;
      if (!memoryPin) memoryUnchecked = true;
    }
    if (memoryUnchecked) log(`[CHAT] ${job.chatKey}: the session loaded space memory the orchestrator did not check; the turn runs as a guest`);
    // A space turn is checked again as it starts, from the queue too: one that may not run open runs as a guest (chat-guest.js).
    const guestTurn = !other && (job.profile === chatGuest.GUEST || memoryUnchecked || (!!job.spaceTurn && chatGuest.spaceTurnRefusal(mode, job.spaceTurn) !== null));
    if (guestTurn) mode = UNTRUSTED_MODE;
    // The owner's broker connectors for a confined turn, or a sharee's bypass turn's denials (broker-mcp.js).
    // Never a space turn's, guest or owner (tech spec §5.7: no MCP in any orchestrator turn): its MCP config stays
    // empty whatever the send carried, and sendMessage drops a space turn's brokerMcp before it is queued.
    // chat-compact-isolated-v1: an unattended Full access compact (compact) starts confined in its own mode, with no MCP
    // server: it calls no tool, and its MCP tools are deferred, so its request is still its session's.
    const confinedCompact = !other && job.confinedCompact === true;
    const mcp = other || guestTurn || job.spaceTurn || confinedCompact ? null : brokerMcp.turnMcp(home, mode, job.brokerMcp || null, { headersHelper: mcpHeadersHelper, agentConfig }, { loadsCheckoutConfig: loadsCheckoutConfig(mode) });
    const mcpServers = mcp && mcp.servers ? Object.keys(mcp.servers) : [];
    if (mcpServers.length) log(`[CHAT] ${job.chatKey}: ${mode} turn with broker connectors ${mcpServers.join(', ')} (${mcp.allow.length} allow rules)`);
    const readOnlyTools = other ? other.readOnlyTools : confinedTools(mcpServers.length > 0);
    if (readOnly) log(`[CHAT] ${job.chatKey}: ${requested} asked, the turn runs read-only (${readOnlyTools.join(', ')}): ${readOnly}${fix ? `; to fix, ${fix}` : ''}`);
    const live = job.liveInput === true && spec.liveInput;
    // pi reads no Claude config: its closure is in piTurnArgs.
    // A guest's own scratch config: reads only under the project and this space's mirror (chat-guest.js).
    // A project the guest may not have as a root (the home or above it, ~/.aws, ...) refuses the turn: it never starts (review 4622790594).
    // So does a link under its roots that leads outside them (prepareGuestConfigDir's guestLinkRefusal, review 4623140890).
    let guestRefused = guestTurn ? chatGuest.guestRootRefusal(home, job.cwd) : null;
    let guestConfig = null;
    if (guestTurn && !guestRefused) {
      try {
        guestConfig = chatGuest.prepareGuestConfigDir(home, { projectDir: job.cwd, space: job.spaceMemory && job.spaceMemory.space }, { prepareChatConfigDir, stateDir });
      } catch (err) {
        if (!/^path-refused: /.test(err.message)) throw err;
        guestRefused = err.message;
      }
    }
    if (guestTurn && !guestConfig) guestConfig = { dir: null, mirrorRoot: null, memoryRoot: null };
    // A sharee's turn reloads no connectors: one linked meanwhile would come in without its deny rule. A space turn has none to reload.
    const mcpFile = other || guestTurn || job.spaceTurn || (mcp && !mcp.servers) ? null : mcpVersionFile(home, mode, live);
    const turnId = `${now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const dir = path.join(turnsDir, turnId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // An unattended Full access compact's scratch config is new in the turn's own folder, so nothing a turn left in a
    // shared one loads, and it holds only this runner's token helper, the orchestrator's gateway and OTLP endpoint
    // (compactRoutesOf) and termag's model and telemetry env (compactCredential), whatever mode the turn settled to.
    const routes = (confinedCompact && job.compactRoutes) || {};
    const configDir = guestConfig ? guestConfig.dir || undefined
      : confinedCompact ? prepareChatConfigDir(home, fs, { at: path.join(dir, 'claude-config'), settingsOf: owner => compactCredential(owner, { helper: ownTokenHelper(), gateway: routes.gateway, otlp: routes.otlp }) })
        : other || loadsCheckoutConfig(mode) ? undefined : prepareChatConfigDir(home, fs, { at: path.join(stateDir, 'chat-config') });
    const reference = other ? null : genUiReference(home, job);
    // A run's strict config is authoritative: an automation's turn says which connectors it loaded.
    const confinedAutomation = !other && job.automationRun === true && !loadsCheckoutConfig(mode);
    const appended = other ? null : appendedSystemPrompt(job, reference, { branches: !other && isOpenMode(requested) && Boolean(facts && facts.originUrl), agentsPanel: !other, launch: launchesFrom(job, mode) });
    const appendPromptFile = appended ? path.join(dir, 'system-prompt.md') : null;
    if (appendPromptFile) fs.writeFileSync(appendPromptFile, appended, { mode: 0o600 });
    const agentBin = other ? other.bin(job) : bin();
    const turnEnvironment = turnEnv(env, agentBin, configDir);
    const claudeShellWithoutHooks = spec.id === 'claude' && !loadsCheckoutConfig(mode) && hasEveryTool(mode);
    if (job.ask || spec.id === 'codex' || claudeShellWithoutHooks) {
      // Shell-capable confined Claude turns cannot get this from SessionStart.
      const local = path.join(home, '.local/bin');
      if (!(turnEnvironment.PATH || '').split(':').includes(local)) {
        turnEnvironment.PATH = turnEnvironment.PATH ? `${turnEnvironment.PATH}:${local}` : local;
      }
    }
    const blocks = other ? [] : messageBlocks(job);
    // A Codex turn's images, by the stored copies' paths (chat-codex-images-v1): the args name them, the meta's references show them.
    const codexPictures = spec.id === 'codex' && job.compact !== true ? codexImageFiles(job) : { refs: [], files: [] };
    // A backend's settings are read as the turn starts: the box may have been
    // set up, or had it removed, since the send queued.
    let settings = null;
    let backendError = null;
    // The grant written for this turn, kept here (never re-read from the turn-writable file) for revocation.
    let issuedSelfhostGrant = null;
    let fellBack = null;
    if (job.backend) {
      try { settings = await settingsFor(job.backend); } catch (err) {
        if (job.backend.fallback) {
          // chat-backend-fallback-v1: a defaulted turn (the orchestrator chose Fireworks, nobody else did) runs on
          // Claude instead, on the fallback's model, and says so (fallbackReport). Its Claude-only extras (effort,
          // generative UI) were dropped at the send for the backend and stay off.
          fellBack = { reason: err.message };
          log(`[CHAT] ${job.chatKey}: ${job.backend.backend} could not start here, so this turn runs on Claude: ${err.message}`);
          job = { ...job, backend: null, model: job.backend.fallback.model };
          settings = withDefaultModel(null, home);
        } else backendError = err;
      }
    } else if (!other) settings = withDefaultModel(settings, home);
    // An engine whose binary can't run a headless turn here says why (headless notReady), instead of starting.
    const notReady = other ? other.notReady(agentBin, mode, { facts, job }) : null;
    if (notReady) backendError = new Error(notReady);
    // Written even when the turn is refused below (a missing Pi binary, a refused backend): the grant is
    // already issued, and revocation needs its token in memory or the file for the poll's /turn/end —
    // without it a refused turn leaves the orchestrator grant live until expiry.
    if (job.selfhostGateway) {
      // Only the endpoint this process connected with (never the disk's, which a full-access turn can rewrite).
      const baseUrl = selfhostBaseUrl(termagUrl);
      if (baseUrl) {
        writeJson(path.join(dir, 'selfhost.json'), { baseUrl, token: job.selfhostGrant });
        issuedSelfhostGrant = job.selfhostGrant;
      } else if (!backendError) backendError = new Error('Self-hosted chat requires the managed Termag box endpoint.');
    }
    if (guestRefused) backendError = new Error(guestRefused);
    // The turn's resource: the chat's project and workstream, kind `chat` (chatTelemetryEnv); an ask's
    // chat is kind `ask`, with who asked (termag.ask.*), its person's turns too, since they are the same session.
    // A pi turn takes no Claude --settings, so it has nothing to carry it.
    // The same kind goes in the turn's environment (TERMAG_SESSION_KIND), pi's too, for the tools it runs.
    const askTelemetry = job.ask ? askTelemetryOf(job.ask.telemetry, job.ask.threadId) : null;
    const kind = askTelemetry ? 'ask' : 'chat';
    if (!other) {
      settings = withTelemetry(settings, await telemetryFor({
        project: job.project, workstream: job.workstream, kind, cwd: job.cwd, ...(askTelemetry ? { ask: askTelemetry } : {}),
        inference: inferenceOf(job.backend, claudeLaunchArg(job.model, claudeOnGateway(home, turnEnvironment))),
      }));
    }
    // Claude Code takes --append-system-prompt or its -file, not both: with
    // generative UI's prompt in a file, the index follows it there.
    if (appendPromptFile && memoryTurn && memoryTurn.appendPrompt) {
      fs.appendFileSync(appendPromptFile, `\n\n${memoryTurn.appendPrompt}`, { mode: 0o600 });
      memoryTurn = { ...memoryTurn, appendPrompt: null };
    }
    // What happened to the box since the session's last turn, told in the
    // message (never the system prompt, which must stay the same bytes):
    // the orchestrator's notice (a new box), else a restart this runner saw.
    // The boot is recorded once the turn's process has started, so a restart
    // is told once, and a turn that never starts leaves it to the next one.
    const boot = bootNow();
    const lastBoot = boxNotice.parseBoot(readJson(bootFile(job.chatKey), {}).boot);
    const notices = [];
    if (job.notice) notices.push(job.notice);
    else if (job.boxNotices && resumeId && boxNotice.restartedSince(lastBoot, boot)) notices.push(boxNotice.RESTART_NOTICE);
    // An ask's clone that --prepare changed under the session (converted for pushing): what no longer holds.
    if (job.ask && job.ask.notice) notices.push(job.ask.notice);
    // The checkout's environment (environment-run.js): setup runs beside the
    // agent, never ahead of it, so each turn while it runs is told so, and the next one after it
    // settles gets one line. What this chat was told is kept once the turn has started, as the boot is.
    // Never on a compact (chat-compact-bare-v1): a notice ahead of `/compact` makes it a message Claude answers, not
    // Claude Code's compaction, and on an unattended compact nobody reads it (Devin on #2357). It stays unseen, so
    // the next real turn is told.
    let envTurn = null;
    if (job.compact !== true) {
      try {
        envTurn = environmentRun.environmentNotice(job.cwd, readJson(envSeenFile(job.chatKey), {}), { home });
        // The orchestrator notice's gate too: the checkout's text never closes the block (Security Agent, #998).
        const envText = envTurn.text && boxNotice.sentNotice(envTurn.text);
        if (envText) notices.push(envText);
      } catch (err) { log(`[CHAT] ${job.chatKey}: environment notice: ${err.message}`); }
    }
    // A turn on another engine than the chat's last one starts in a new context: it is told so, with a digest of
    // the conversation the person sees above (engineSwitchNotice). A compact turn's prompt stays a bare `/compact`.
    if (replaces && (engineSpec(replaces.engine).id !== spec.id || switchedCodex) && job.compact !== true) {
      const was = engineSpec(replaces.engine);
      let entries = [];
      try {
        const file = transcriptOf(was.id, replaces.sessionId);
        if (file) entries = (was.claudeCode ? historyEntries : headless[was.id].historyEntries)(transcriptTail(file), 200);
      } catch (err) { log(`[CHAT] ${job.chatKey}: the ${was.label} transcript for the switch notice: ${err.message}`); }
      const context = engineSwitchNotice({ from: replaces.codexVercel ?? replaces.codexFireworks ?? replaces.codexClaude ?? (replaces.codexErgo ? 'Amazon Ergo-1.0' : was.label), to: nextVercelModel ?? nextFireworksModel ?? nextClaudeModel ?? (nextErgo ? 'Amazon Ergo-1.0' : spec.label), entries });
      if (job.showEngineSwitch && was.id !== spec.id && [was.id, spec.id].every(id => id === 'claude' || id === 'codex')) {
        replaces.engineSwitch = { to: spec.id, carriedText: context.carriedText };
      }
      notices.push(context.text);
    }
    // A read-only turn tells the model why, or it reports its missing tools as broken.
    if (readOnly && job.compact !== true && !guestTurn) notices.push(other && other.readOnlyNotice ? other.readOnlyNotice(readOnly, fix) : readOnlyNotice(readOnly, fix, readOnlyTools, mcpServers));
    if (guestTurn && job.compact !== true) notices.push(chatGuest.guestNotice(guestConfig.mirrorRoot, readOnly ? { readOnly, fix } : null, guestConfig.memoryRoot));
    // An engine whose turn needs telling something of its setup (Cursor: where the checkout is).
    if (other && typeof other.notice === 'function') notices.push(other.notice(job, mode));
    if (other && spec.id !== 'codex') notices.push(demoVoiceGuidance(job));
    // Where the transcript ended before this turn. History cuts there, not on
    // the prompt text: an earlier turn that said the same thing ("go", "yes")
    // would otherwise take everything after it out of the view.
    let transcriptBytes = null;
    if (resumeId) {
      const existing = transcriptOf(spec.id, resumeId);
      transcriptBytes = 0;
      if (existing) { try { transcriptBytes = fs.statSync(existing).size; } catch { transcriptBytes = 0; } }
    }
    // Where Claude Code (or Codex, codexCompactLimitFor) compacts this turn's context, for the context ring; pi reads no Claude settings.
    // A Claude Codex profile has no Bedrock compaction limit (the PR's native-Claude route); its window is Claude's.
    const compactWindow = other
      ? (spec.id === 'codex' && !isClaudeCodexProfile(job.model) ? codexCompactLimitFor(home, job.model) : null)
      : autoCompactWindowOf(settings, home, turnEnvironment);
    // A backend model's window as this turn's Claude Code was launched with it, for the ring until a result says.
    const modelWindow = other || !job.backend ? null : launchWindowOf(settings);
    // Another engine's argv, unless the turn is refused already: a Codex not installed resolves to its bare name, which
    // codexTurnArgs rejects, and a throw here would lose the job (startNext has taken it off the queue) without the
    // turn's runner-error. One that throws anyway (Codex's config: no gateway, no profile) is the turn's error, the same way.
    let otherArgs = null;
    // What an engine sets up before its argv (Codex's CODEX_HOME, config and version check), awaited so it never holds the agent.
    let prepared = null;
    if (other && other.prepare && !backendError) {
      try { prepared = await other.prepare(mode, { ...job, turnDir: dir }); } catch (err) { backendError = err; }
    }
    if (other && !backendError) {
      // The turn folder goes with it: a Devin review turn's approvals are kept there (devinTurnArgs).
      try { otherArgs = other.args(runnerSession || resumeId, mode, { ...job, turnDir: dir }, prepared); } catch (err) { backendError = err; }
      if (otherArgs && spec.id === 'codex') {
        otherArgs.push('--control-dir', dir);
        if (prepared.mcpRefreshFile) otherArgs.push('--mcp-refresh', prepared.mcpRefreshFile);
      }
      if (otherArgs) for (const file of codexPictures.files) otherArgs.push('--image', file);
    }
    // Goals run only on a chat that has one: the user's /goal message, or a goal this runner authorized and its
    // thread still holds active. An ordinary Full-access Codex turn runs without them, so nothing the model does
    // there (a native goal tool, a file in the turn's inbox) can arm a goal and keep the turn's auto-accept alive
    // across turns (Security Agent, #2205). The active status is read from the transcript, which a Full-access turn
    // can write (danger-full-access as the box user), so it counts only where the runner itself set the goal
    // (goalSessions): a forged chat-goal line does not continue on its own. A -p Claude turn already needed the
    // goal itself to take live input.
    // Never a handoff's write turn: an active goal would carry on in it, and its answer be taken for the handoff (Devin, #2322).
    const goalInput = job.ownerTurn === true && !job.unattended && !job.automationRun && !job.spaceTurn && !job.ask && !job.handoff
      && mode === TRUSTED_MODE && !job.compact && (spec.id === 'codex' || spec.claudeCode)
      && (job.goalCommand === true
        || (goalAuthorized(spec.id, resumeId) && (await sessionGoal(spec.id, resumeId))?.status === 'active'));
    const inboxAuth = otherArgs && spec.id === 'codex' && !goalInput && codexRetainsBackground(mode, job)
      ? inboxSigner.binding(turnId) : undefined;
    if (inboxAuth) otherArgs.push('--background', 'on', '--inbox-auth', inboxAuth);
    if (job.goalCommand && !goalInput && !backendError) backendError = new Error('Goals require Full access in this chat.');
    const nativeGoal = job.goalCommand && goalInput;
    if (nativeGoal && replaces?.engineSwitch) replaces.engineSwitch.carriedText = false;
    // chat-handoff-v1: the first turn after a handoff's clear is told the handoff (chat-handoff.js), in the box notice
    // ahead of its text; never the write turn itself, a compact, an ask's, or a native goal command, whose prompt stays the
    // bare command: the handoff waits for the next turn, even in the session that goal opened (Bugbot, Devin, #2322). Taken
    // once the turn has named its session (the init handler); a Resume drops it.
    // Nor an unattended turn (a session-follow update): the handoff is for the person's next turn, which the person sees as
    // theirs (Security Agent, #2322). An automation run's turns are the person's replies too (automationRun marks every
    // turn of the run), so they take it (Devin, #2322).
    // And only one this runner kept (keptHandoffs): never a pending file a turn could have written (Security Agent, #2322).
    // A Restart's (`from`: the session it came from) starts the continuation, which is its owner's: only their own turn
    // takes it (sendMessage refuses another's first; Devin, #2339). A Clear's goes to whoever sends next, as before.
    const kept = !job.handoff && job.compact !== true && !job.ask && !nativeGoal && !job.unattended ? keptPendingOf(job.chatKey) : null;
    const readIn = kept && (!kept.from || job.ownerTurn === true) ? kept : null;
    if (readIn) notices.push(chatHandoff.readInNotice(readIn.id, readIn.body, readIn.from ?? null));
    // Keep this in the generated run brief so it survives in the transcript. Never ahead of a bare slash command
    // (`/context`): a Clear keeps the workstream, so the message after it is a new session's first and would otherwise
    // be prefixed, and Claude Code then answers prose instead of running the command.
    // The sender's lines go on here, where the session is known: a new one (an engine switch, a lost session) hears the
    // people again (chat-sender.js; Bugbot, #2688). Heard once the process is up (notePeopleSent below).
    const turnSender = senderText(job, resumeId || runnerSession || null);
    job.peopleSent = turnSender.peopleSent;
    let turnText = turnSender.text;
    if (confinedAutomation && !guestTurn && !resumeId && job.compact !== true && !isBareSlashCommand(job.text)) {
      const loaded = mcpServers.length
        ? `MCP connectors configured for this automation: ${mcpServers.join(', ')}.`
        : 'No MCP connectors are configured for this automation.';
      turnText = `${loaded} Automations load only Termag broker connectors allowed by the run's policy. Local Claude and checkout MCP entries are excluded. For direct use, connect the server in Termag Settings → MCP servers and use an owner-private automation with broker access enabled. For a local-only connector, use an attended project session and keep its results within their authorized audience.\n\n${turnText}`;
    }
    const codexLabels = spec.id === 'codex' && job.codexLabels === true && mode === TRUSTED_MODE && !nativeGoal;
    const meta = {
      chatKey: job.chatKey, projectId: job.projectId, ...(job.project ? { project: job.project } : {}), workstream: job.workstream, workstreamId: job.workstreamId, turnId,
      session: turnSessionName(username, turnId), cwd: job.cwd, text: turnText, resumed: Boolean(resumeId),
      bin: agentBin,
      ...(agentIdentity ? { agentConfig: agentIdentity } : {}),
      ...(serverId ? { server: serverId } : {}),
      // The turn's folder goes with it: a Devin review turn's approvals are kept there (devin-acp.js --approvals).
      args: other
        ? otherArgs || []
        : turnArgs(resumeId, mode, { live: live || goalInput, images: blocks.length > 0, model: job.model, backend: job.backend, settings, ask: job.ask, orchestrator: job.orchestrator === true, effort: job.effort, appendPromptFile, readDir: reference && reference.dir, onGateway: claudeOnGateway(home, turnEnvironment), mcp, approvals: mode === ASKING_MODE || mode === REVIEW_BYPASS_MODE, confine: confinedCompact }),
      path: turnEnvironment.PATH, configDir, stateFile: stateFile(job.chatKey),
      startedAt: new Date(now()).toISOString(), transcriptBytes, live, requestedMode: requested, mode,
      ...(goalInput && { goalInput: true }),
      // What the owner's goal command does: the turn that names this session authorizes or stops authorizing it
      // (Security Agent, #2205).
      ...(job.goalAction && { goalAction: job.goalAction }),
      // Why an open mode was refused: turn-start shows it, and an ask's reply leads with it (ask-chat.js).
      ...(readOnly ? { readOnly } : {}),
      // The review tier: what the agent asks before it runs something comes to the person (chat-approvals.js). Claude's
      // come through the wrapper (chat-turn.js); turn-start says so, for the chat.
      ...(mode === ASKING_MODE ? { approvals: true } : {}),
      // The owner's turn (not a compact): turn-start says so, and the orchestrator takes the chat's tier from it.
      // Never an unattended turn's (a session follow's update): it isn't the owner's, and a read-only fallback there
      // must not read as the chat's tier (Bugbot, #2068).
      ...((job.ownerTurn === true || job.approvals === true) && job.compact !== true && job.unattended !== true ? { ownerTurn: true } : {}),
      // No prompts (REVIEW_BYPASS_MODE), and why a send that asked for it asks instead: turn-start says both.
      ...(mode === REVIEW_BYPASS_MODE ? { reviewBypass: true } : {}),
      ...(bypassRefused ? { reviewBypassRefused: bypassRefused } : {}),
      ...(readOnly && fix ? { readOnlyFix: fix } : {}),
      model: job.model ?? null,
      ...(spec.id === 'codex' ? { codexGateway: job.codexGateway, ...(job.claudePdf && { claudePdf: true }) } : {}),
      effort: job.effort ?? null,
      ...(codexLabels ? { codexLabels: true } : {}),
      // Without same-route labels (a route or worker that has none), titleSession falls back to the box's Haiku
      // helper. Headings stay same-route only below: unlike a title, they carry tool excerpts.
      ...(job.titles === true ? { titles: true } : {}),
      ...engineTag(spec.id),
      // The other engine's session this turn takes over from, once it names its own (keepReplaced).
      ...(replaces ? { replaces } : {}),
      ...(job.requireFullPolicy ? { requireFullPolicy: true } : {}),
      ...(inboxAuth ? { inboxAuth } : {}),
      // The wrapper writes this engine's transcript itself (chat-turn.js createTranscriptTee).
      ...(spec.runnerTranscript || spec.storedTranscript ? { transcriptDir: runnerTranscripts(spec.id) } : {}),
      ...(job.headings === true && (spec.id !== 'codex' || codexLabels) ? { headings: true } : {}),
      ...(job.genUiPrompt != null && (spec.id !== 'codex' || mode === TRUSTED_MODE) ? { genUi: true } : {}),
      // What the send asked of the agents panel's prompt: a later live send must have asked the same (takesLive).
      ...(!other && job.agentsPanel === true ? { agentsPanel: true } : {}),
      ...(!other && job.agentsPanel === true && job.agentsLaunch === true ? { agentsLaunch: true } : {}),
      ...(job.compact === true ? { compact: true } : {}),
      // The owner's attended turn with the checkout's startup config loaded: its end records the checkout
      // (chat-compact-unchanged-v1), which an unattended compact of this session needs unchanged.
      ...(loadsCheckoutConfig(mode) && job.ownerTurn === true && job.compact !== true && job.unattended !== true
        && job.automationRun !== true && !job.ask && !job.spaceTurn ? { attendedCheckout: true } : {}),
      // chat-handoff-v1: the handoff's write turn (its end clears the context, finishHandoff), or the turn told one.
      // With the session it is written from: its end clears that one only (Bugbot, #2322).
      ...(job.handoff ? { handoff: { ...job.handoff, from: resumeId ?? null } } : {}),
      ...(readIn ? { handoffReadIn: readIn.id } : {}),
      // The orchestrator's notice (a new box) is in this turn's message: turn-start says so (chat-turn.js).
      ...(job.notice && !nativeGoal ? { newBoxNotice: true } : {}),
      // chat-session-heal-v1: the recorded session had no transcript on this box, so this turn starts a new one.
      ...(sessionLost ? { sessionLost: true } : {}),
      ...(job.planSpend === true ? { planSpend: true } : {}),
      // Only a live Claude Code turn can be asked: its stdin is still open once it has answered (chat-turn.js runLive).
      ...(job.contextBreakdown === true && live && spec.claudeCode && job.compact !== true ? { contextBreakdown: true } : {}),
      ...(job.backend ? { backend: job.backend.backend } : {}),
      // chat-backend-fallback-v1: where a defaulted turn ran, and whether it fell back (turn-start says both).
      ...fallbackReport(job.backend, fellBack),
      ...(compactWindow ? { compactWindow } : {}),
      ...(modelWindow ? { modelWindow } : {}),
      ...(blocks.length && { images: job.images }),
      ...(codexPictures.refs.length && { images: codexPictures.refs }),
      ...(job.ask ? { ask: job.ask } : {}),
      // What the send let it reach (broker-mcp.js): a later live send must have asked for the same (takesLive).
      ...(job.brokerMcp ? { brokerMcp: job.brokerMcp } : {}),
      ...(prepared?.brokerSnapshot != null && { codexBrokerSnapshot: prepared.brokerSnapshot }),
      // A guest's process gets no TERMAG_* variable (chat-turn.js childEnv strips the inherited ones too).
      env: guestTurn ? {} : { ...askEnv(job.ask), ...turnSessionEnv(job), ...(spec.id === 'codex' && { TERMAG_PROJECT: job.project || '' }), TERMAG_SESSION_KIND: kind },
      ...(guestTurn ? { profile: chatGuest.GUEST } : {}),
      ...(job.spaceTurn ? { promptAuthorUserId: job.spaceTurn.promptAuthorUserId } : {}),
      // The send this turn is (chat-send-ids.js): a space orchestrator's driver knows its own turn by it, queued or not.
      ...(job.spaceTurn && job.sendId ? { sendId: job.sendId } : {}),
      // chat-guest-v1: what the session loaded of the space's memory, and whether the turn was demoted for it (turn-start says both).
      ...(memoryLoaded ? { memoryLoaded } : {}),
      ...(memoryUnchecked ? { memoryUnchecked: true } : {}),
      // The session's author, written with its id into the chat's state (chat-turn.js stateRecord), and the turn's memory pin.
      ...(chatGuest.sessionAuthorOf(job.spaceTurn) ? { sessionAuthor: chatGuest.sessionAuthorOf(job.spaceTurn) } : {}),
      ...(memoryPin ? { memoryPin } : {}),
      ...(job.traceparent ? { traceparent: job.traceparent } : {}),
      // An engine's own folders for the turn (headless env): Cursor's config, and a confined turn's HOME.
      ...(other && other.env ? { agentEnv: other.env(mode, job, dir) } : {}),
      ...(mcpFile && { mcpVersionFile: mcpFile }),
    };
    // Memories only, as attributed data: nothing from the space's .termag/skills/ is loaded (space-memory.js).
    if (codexMemory && memoryTurn?.appendPrompt && !backendError) {
      const indexFile = path.join(dir, 'space-memory.md');
      fs.writeFileSync(indexFile, memoryTurn.appendPrompt, { mode: 0o600 });
      meta.args.push('--space-memory-file', indexFile);
    } else if (!other) {
      meta.args = spaceMemory.withSpaceMemory(meta.args, memoryTurn);
    }
    // The box notice leads, then space memory's, then the person's text; each strip takes off its own (box-notice.js first).
    const promptText = nativeGoal ? job.text.trim()
      : boxNotice.withNotice(notices, spaceMemory.withNotice(memoryTurn && memoryTurn.notice, turnText));
    fs.writeFileSync(path.join(dir, 'prompt.txt'), promptText, { mode: 0o600 });
    if (blocks.length) fs.writeFileSync(path.join(dir, 'prompt.jsonl'), userLine(chatImages.userContent(promptText, blocks)), { mode: 0o600 });
    writeJson(path.join(dir, 'meta.json'), meta);
    writeJson(path.join(dir, 'forwarded.json'), { offset: 0, seq: 0 });
    // The owner's turns alone say the tier (the send's ownerTurn, or approvals, which only theirs carry): a sharee's turn
    // or a compact leaves what the owner's last one said, and an owner's read-only one (the flag off) says so.
    // `asking` is the tier of the chat's last turn that carried approvals, kept apart: with
    // review-chat-follows-permissions-enabled the owner's turns carry none, so the last turn's tier says nothing of
    // what a joined member's turn, which still asks, runs on this checkout. A turn without approvals leaves it as it was
    // (Known limits).
    if ((job.ownerTurn === true || job.approvals === true) && job.compact !== true && job.unattended !== true) {
      try {
        const ran = mode === ASKING_MODE || mode === REVIEW_BYPASS_MODE;
        const asking = job.approvals === true ? ran : readJson(tierFile(job.chatKey), {}).asking;
        writeJson(tierFile(job.chatKey), { approvals: ran, ...(typeof asking === 'boolean' ? { asking } : {}) });
      } catch { /* history says nothing of it */ }
    }
    const t = { dir, meta, offset: 0, seq: 0, starting: true, cancelled: false, started: null, ...(issuedSelfhostGrant ? { selfhostGrant: issuedSelfhostGrant } : {}) };
    // In the map before the session exists, so a second send waits. The
    // liveness check skips `starting`: has-session is false until tmux is up.
    active.set(turnId, t);
    // From here the turn's end takes its pin down (poll, abandon).
    heldPin = null;
    // Its send was stopped while it was starting (stopSend), or its message was dropped from the queue as
    // this start was under way (queueDrop): it ends here, before any process, as a stopped turn
    // (Bugbot 4634228128, Bugbot on #2618).
    const stoppedStarting = sendIds.isSendId(job.sendId)
      && (stoppedSends.delete(droppedKey(job.chatKey, job.sendId)) || droppedFromQueue.delete(droppedKey(job.chatKey, job.sendId)));
    if (stoppedStarting) { markInterrupted(t); t.cancelled = true; }
    // A backend that is not ready ends the turn with its reason, as a failed create does.
    const started = stoppedStarting ? Promise.reject(new Error('stopped while starting')) : backendError ? Promise.reject(backendError) : startProcess(meta, dir);
    t.started = started;
    try {
      await started;
      // Its message's people line (chat-sender.js) is heard once its process is up: never for a turn stopped before it
      // ran, a backend that wasn't ready or a launch that failed (Bugbot, #2688), so the next message carries it again.
      chatSender.notePeopleSent(peopleFile(job.chatKey), job.peopleSent);
      // A turn that carries a PDF writes the chat's legacy-pdfs marker now that it has a process: from here its
      // transcript holds a document block, so no later native Claude-through-Codex send moves it into a Codex thread.
      // Not at send time: a send that is rejected, queued and then dropped, or stopped while starting never adds one,
      // and must not latch the chat off the native route (Bugbot on #2366).
      if (spec.claudeCode && blocks.some(b => b && b.type === 'document')) writeJson(path.join(root, `${job.chatKey}.legacy-pdfs.json`), true);
      // A native Claude-through-Bedrock PDF turn marks the chat's session so the desktop never adopts it (claimT3,
      // readState claudePdf): its thread holds document blocks T3's import cannot carry. Only now that it has a
      // process: one the gateway refuses, or one dropped or stopped while starting, never runs a PDF turn and must
      // not latch the chat off desktop adoption (Cursor on #2366). The marker goes with the session (chat-turn.js
      // stateRecord): a later text turn that resumes this session keeps it.
      if (job.claudePdf) writeState(job.chatKey, { claudePdf: true });
      // Bookkeeping after the process launched is never a turn that didn't start: a failed write here is logged, and
      // the poll takes the running turn's end, rather than reporting the turn as never-started and (now that such an
      // answer is not cached) letting a repeat of its send launch a second one.
      try {
        if (!nativeGoal && boot && !boxNotice.sameBoot(lastBoot, boot)) writeJson(bootFile(job.chatKey), { boot });
        // Its space-memory notice is told now; until here it stays pending for the next turn (space-memory.js forTurn).
        if (!nativeGoal && memoryTurn && memoryTurn.notice && memoryFor.noticeDelivered) memoryFor.noticeDelivered(memoryKey);
        if (!nativeGoal && envTurn && envTurn.text) writeJson(envSeenFile(job.chatKey), envTurn.seen);
        if (!t.cancelled) {
          log(`[CHAT] ${job.chatKey} turn ${turnId} started in ${meta.session}${other ? ` on ${spec.label}` : ''}${resumeId ? ` (resume ${resumeId.slice(0, 8)})` : ''}`);
        }
      } catch (err) {
        log(`[CHAT] ${job.chatKey} turn ${turnId}: bookkeeping after its start failed: ${err.message}`);
      }
      // A cancelled turn returns the id either way. The clear that set the
      // flag is waiting on signalStop and must not see an exit file this
      // function writes: the wrapper has not exited.
    } catch (err) {
      if (!fs.existsSync(path.join(dir, 'exit'))) {
        if (!t.cancelled) {
          // A turn that never had a process ran nowhere: no ranOn/fellBack on its start, nor in an ask's report of it
          // (ask-chat.js withFallbackNotice reads this meta), even when its Fireworks default had fallen back to Claude.
          // Only a turn that carried them, and best effort: the launch error below is recorded whatever this write does.
          const ranFields = ['ranOn', 'fellBack', 'fallbackReason'].filter(k => k in meta);
          for (const k of ranFields) delete meta[k];
          try {
            if (ranFields.length && fs.existsSync(path.join(dir, 'meta.json'))) writeJson(path.join(dir, 'meta.json'), meta);
          } catch (e) {
            log(`[CHAT] ${job.chatKey} turn ${turnId}: could not clear its fallback from meta.json: ${e.message}`);
          }
          // Its start says it never had a process too: a space orchestrator settles on the runner error after it and may
          // never see the end (Bugbot 4647010989).
          fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ ...turnStartEvent(meta), notStarted: true })}\n`);
        }
        // Create failed: no wrapper is running, so the turn is already dead.
        closeTurn(t, t.cancelled ? null : `could not start the turn: ${err.message}`, true);
        neverStarted.add(turnId);
        while (neverStarted.size > STOPPED_SENDS_MAX) neverStarted.delete(neverStarted.values().next().value);
      }
    } finally {
      t.starting = false;
    }
    return turnId;
    } finally {
      if (heldPin) chatGuest.unpinMemory(home, heldPin);
      starting.delete(job.chatKey);
      if (startingSends.get(job.chatKey) === job.sendId) startingSends.delete(job.chatKey);
    }
  }

  /**
   * The Compact to run before `job`, or null: a Codex turn on Bedrock whose thread's history since its last compaction
   * is past codexCompactBytes (CODEX_COMPACT_BYTES), so its request would soon pass Bedrock's 32 MB. The same job the
   * chat's Compact starts (compact), with the send's own mode, gateway and model. Once per job (compactedFirst): a
   * compact that failed or left the thread as big is not tried again before it. Not an ask's, an automation's, a space
   * turn's or a handoff's (compact refuses a space session; the others carry what a bare compact doesn't), nor on
   * Vercel or Fireworks, whose limits are their own: neither the Fireworks gateway nor its adapter imposes Bedrock's
   * 32 MB request-body ceiling. The job's exact model id is the same structured signal the launch path uses. Not
   * before `/goal`, `/goal clear` or `/goal pause` either (a goal command with no action, or 'clear' or 'pause'):
   * those read or change the thread's goal status without a model request, so the compaction would be a model call
   * on the thread they only touch. A `/goal <objective>` does make a model turn, and compacts first as any message does.
   */
  function codexCompactFirst(job) {
    if (!job || engineSpec(job.engine).id !== 'codex' || job.compact === true || job.compactedFirst === true) return null;
    if (job.handoff || job.ask || job.automationRun === true || job.spaceTurn || codexVercelModel(job.model) || codexFireworksModel(job.model)) return null;
    if (job.goalCommand === true && (job.goalAction == null || job.goalAction === 'clear' || job.goalAction === 'pause')) return null;
    const state = readState(job.chatKey);
    // A Claude-through-Bedrock thread is not compacted ahead of a send: its adapter has no compaction endpoint and
    // the manual compact below refuses it, so a compact turn here would be a doomed one before every send (review on
    // #2366).
    if (state.engine !== 'codex' || !state.sessionId || state.codexVercel || state.codexClaude || Boolean(state.codexErgo) !== (job.model === CODEX_ERGO_PROFILE) || typeof state.author === 'string') return null;
    const file = codexRolloutFile(path.join(root, 'codex', job.chatKey, 'home'), state.sessionId);
    const bytes = file ? codexHistoryBytes(file, codexCompactBytes) : null;
    if (bytes == null || bytes < codexCompactBytes) return null;
    log(`[CHAT] ${job.chatKey}: Codex thread ${state.sessionId} holds ${bytes}+ bytes since its last compaction; compacting before the next turn`);
    return {
      chatKey: job.chatKey, cwd: job.cwd, text: COMPACT_PROMPT, compact: true,
      projectId: job.projectId, workstream: job.workstream, workstreamId: job.workstreamId ?? null,
      ...(typeof job.project === 'string' && job.project ? { project: job.project } : {}),
      permissionMode: job.permissionMode, engine: 'codex', codexGateway: job.codexGateway, model: job.model,
    };
  }

  /** The queue's head picked and shifted off the file, or null: the start itself is the caller's. */
  function pickNext(chatKey) {
    // An automatic send into a thread Bedrock refused as too long cannot start: it leaves the queue for the held file
    // before any other work, so it is never at its head (blocking every message behind it) and a parked chat can still
    // be cleared (Devin, Bugbot, #2421).
    separateHeld(chatKey);
    // The queue is paused (chat-queue-edit-v1): a browser is editing a queued message, or confirming its
    // deletion, and holds the lease for it — nothing starts, however the turn ends, until it lets go or
    // the lease runs out.
    if (queueHeld(chatKey)) return null;
    // A turn still in the map, even one whose exit is written, has not been
    // swept yet: the next message waits for that sweep so two turns never start.
    // paneBlocks: Open in full UI typed claude --resume and a probe has not
    // yet shown that Claude came up and then left. A shell, a miss, or vim
    // is not that proof, so a parked queue stays parked.
    if (activeFor(chatKey) || starting.has(chatKey) || resumeHolds.has(chatKey) || paneBlocks(chatKey) || parked.has(chatKey) || clearing.has(chatKey)) return null;
    // Sends held for a too-long Codex thread go back in once it can take them: a clear (a new thread in the state) or
    // a turn of it that ran (noteCodexTooLong). Then they start like any queued send.
    if (readHeld(chatKey).length && !codexThreadTooLong(chatKey)) releaseHeld(chatKey);
    const queue = readQueue(chatKey);
    const job = queue.shift();
    if (!job) return null;
    // A thread near Bedrock's request limit compacts first; the job stays at the head of the queue, and goes next.
    const first = codexCompactFirst(job);
    if (first) {
      writeQueue(chatKey, [{ ...job, compactedFirst: true }, ...queue]);
      return first;
    }
    writeQueue(chatKey, queue);
    return job;
  }

  async function startNext(chatKey) {
    const job = pickNext(chatKey);
    if (!job) return;
    await startTurn(job);
  }

  /** Forward what each turn's log gained since the last look; finish turns that are over. */
  function pruneFinished() {
    let names = [];
    try { names = fs.readdirSync(turnsDir); } catch { return; }
    for (const name of names) {
      const dir = path.join(turnsDir, name);
      const done = path.join(dir, 'done');
      if (!fs.existsSync(done)) continue;
      try { if (now() - fs.statSync(done).mtimeMs > DONE_KEEP_MS) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* raced */ }
    }
  }

  /**
   * A queue whose edit lease ran out with nobody to release it (the browser
   * closed mid-edit): the pause lifts and what is queued starts, on this
   * sweep. Chats are the queue files' names; only one whose state still
   * carries a lease is touched, so an ordinary queue costs a stat.
   */
  async function releaseExpiredHolds() {
    let names = [];
    try { names = fs.readdirSync(root); } catch { return; }
    for (const name of names) {
      if (!name.endsWith('.queue.json')) continue;
      const chatKey = name.slice(0, -'.queue.json'.length);
      const until = readState(chatKey).queueHoldUntil;
      if (typeof until !== 'number' || until > now()) continue;
      log(`[CHAT] ${chatKey}: edit lease ran out; the queue starts`);
      // The clear and the pick together on the chat's send chain, as queueHold's
      // release is (Security Agent on #2618): the expired hold stays up until the
      // chain's turn clears it, so a poll's startNext outside the chain cannot
      // start the message a replace or a drop still on the chain holds (Bugbot on
      // #2618). The start off it, for the same reason as queueHold's. The clear
      // only lands while no newer lease stands: one written while this sweep's
      // turn waited on the chain survives it (Bugbot on #2618), and the pick
      // reads it.
      await oneSendAtATime(chatKey, () => {
        if (!(readState(chatKey).queueHoldUntil > now())) writeState(chatKey, { queueHoldUntil: null });
        const job = pickNext(chatKey);
        if (job) startTurn(job).catch(err => log(`[CHAT] ${chatKey}: could not start the queue after its lease ran out: ${err.message}`));
      });
    }
  }

  async function poll() {
    await gate;
    if (!isOpen()) return;
    const checkAlive = now() - lastAliveCheck >= ALIVE_CHECK_MS;
    if (checkAlive) {
      lastAliveCheck = now();
      pruneFinished();
      await releaseExpiredHolds();
    }
    for (const t of [...active.values()]) {
      const file = path.join(t.dir, 'events.jsonl');
      // A session that has not been created yet must not be closed as died.
      if (checkAlive && !t.starting && !fs.existsSync(path.join(t.dir, 'exit')) && !(await sessionAlive(t.meta.session))) {
        // A wrapper always writes `exit` last; no session and no exit means it
        // died. Except while a stop is under way: kill-session removes the
        // session at once, and the wrapper is still killing Claude. Its own
        // exit comes when Claude is gone. A turn recover took up in that state
        // (draining) is the same stop, from before this agent.
        const stopping = (t.cancelled || t.draining) && childAlive(t);
        // A pi left running by its dead wrapper is stopped first, a stop under
        // way or not (pi alone keeps childAlive true); the turn closes once it is gone.
        if (reapOrphanedPi(t)) t.draining = true;
        else if (!stopping && !t.starting && !fs.existsSync(path.join(t.dir, 'exit'))) closeTurn(t, DIED);
      }
      if (t.meta.agentEnv?.TERMAG_PI_SELFHOST_CONFIG && fs.existsSync(path.join(t.dir, 'exit'))) await revokeSelfhostGrant(t);
      let size = 0;
      try { size = fs.statSync(file).size; } catch { /* not started yet */ }
      if (size > t.offset) {
        const fd = fs.openSync(file, 'r');
        let buf;
        try {
          buf = Buffer.alloc(size - t.offset);
          fs.readSync(fd, buf, 0, buf.length, t.offset);
        } finally {
          fs.closeSync(fd);
        }
        const { lines, bytes } = completeLines(buf);
        let sentBytes = 0;
        let sentAll = true;
        for (const line of lines) {
          const lineBytes = Buffer.byteLength(line) + 1;
          const event = parseEvent(line);
          // A reload's answer lists every command and agent: nothing the chat shows.
          if (event && !isMcpReloadReply(event)) {
            if (event.type === 'system' && event.subtype === 'init' && isSessionId(event.session_id)) {
              // A people line heard before the chat had a session belongs to this one (chat-sender.js).
              chatSender.bindPeopleSession(peopleFile(t.meta.chatKey), event.session_id);
              const replaced = keepReplaced(t.meta, event.session_id);
              const engine = engineSpec(t.meta.engine).id;
              writeState(t.meta.chatKey, { sessionId: event.session_id, cwd: t.meta.cwd, engine, author: sessionAuthorOfMeta(t.meta), codexModel: engine === 'codex' ? codexBedrockModel(t.meta.model) : null, codexErgo: engine === 'codex' && t.meta.model === CODEX_ERGO_PROFILE, codexVercel: engine === 'codex' ? codexVercelModel(t.meta.model) : null, codexFireworks: engine === 'codex' ? codexFireworksModel(t.meta.model) : null, codexClaude: engine === 'codex' ? codexClaudeModel(t.meta.model) : null });
              if (replaced && replaced.engineSwitch) emit(t.meta, null, null, { type: 'engine-switched' });
              // A goal command's turn takes effect now that it names its session: a set (or a continuation this
              // runner authorized) arms the session, a clear stops authorizing it (Security Agent, #2205). A live
              // command's action is re-applied on EVERY init of the turn — a Claude edit/clear can emit another
              // init, and none may fall through to goalInput and re-arm a clear (Cursor, #2205).
              if (t.goalActionApplied) {
                // Commands taken in before this turn named its session have their prior state filled now, from the
                // turn's own baseline, before the action applies — so Stop can still roll back to the original goal
                // (Cursor/Devin, #2205).
                fillGoalUndoPriors(t, event.session_id);
                setGoalAuthorization(engineSpec(t.meta.engine).id, event.session_id, t.goalActionApplied);
              } else if (t.meta.goalAction === 'clear') {
                setGoalAuthorization(engineSpec(t.meta.engine).id, event.session_id, 'clear');
              } else if (t.meta.goalInput === true) {
                setGoalAuthorization(engineSpec(t.meta.engine).id, event.session_id, 'set');
              }
              // The turn's own goal command is on the record from here on, so a later live command's prior is the
              // state it actually followed (applyGoalAuthorization).
              t.goalInitDone = true;
              // chat-handoff-v1: the handoff is in this turn's prompt and the model is running: told, so the next turn isn't
              // (a turn that never got this far leaves it for the next one, Devin #2322).
              if (typeof t.meta.handoffReadIn === 'string' && !t.handoffTold) { t.handoffTold = true; chatHandoff.takePending(root, t.meta.chatKey, new Date(now()).toISOString()); keptHandoffs.delete(t.meta.chatKey); }
              if (t.meta.titles === true) maybeTitle(t, event.session_id);
            }
            // The wrapper's turn-end has no cost. Attach this turn's record
            // for the open view; the log itself stays the replay source.
            let outgoing = event;
            if (event.type === 'turn-end' && event.costUsd === undefined) {
              const record = recordTurn(t) || costOfTurn(t);
              // sessionCostUsd says costUsd is the turn's own, not the session's total (the browser's sdkChat.ts).
              // `at` is when it ended, which the reply's footnote shows (frontend chat/chatTimes.ts).
              // isError and the effort it was sent with ('' for the model's own) are for the run ledger.
              if (record) outgoing = { ...event, costUsd: record.costUsd, sessionCostUsd: record.sessionCostUsd, mainCostUsd: record.mainCostUsd, durationMs: record.durationMs, at: record.at, tokens: record.tokens, model: record.model, requestedModel: record.requestedModel, isError: record.isError, effort: typeof t.meta.effort === 'string' ? t.meta.effort : '' };
              const title = t.meta.titles === true ? titleOfTurn(t) : null;
              if (title) {
                outgoing = { ...outgoing, title };
                // Claude's own title: a box's title call still out is dropped when it answers.
                const sessionId = readState(t.meta.chatKey).sessionId;
                if (sessionId) writeTitleState(t.meta.chatKey, { titled: sessionId });
              }
            }
            const ok = emit(t.meta, t.meta.turnId, t.seq + 1, outgoing);
            if (ok === false) { sentAll = false; break; }
            if (event.type === 'turn-end' && t.meta.attendedCheckout === true) noteAttendedCheckout(t.meta.chatKey, t.meta.cwd);
            // After the send, so a line sent again after a failed send is followed once.
            trackGroups(t, event);
            if (event.type === 'result' && t.meta.planSpend === true) reportPlanUsage(t.meta);
          }
          t.seq++;
          sentBytes += lineBytes;
        }
        if (sentBytes) {
          t.offset += sentBytes;
          writeJson(path.join(t.dir, 'forwarded.json'), { offset: t.offset, seq: t.seq });
        }
        if (!sentAll || sentBytes < bytes) continue;
      }
      if (engineSpec(t.meta.engine).claudeCode) {
        const { sessionId, engine } = readState(t.meta.chatKey);
        const goal = await sessionGoal(engine, sessionId);
        const signature = goal && JSON.stringify(goal);
        if (signature !== (t.goalSignature ?? null)) {
          const ok = emit(t.meta, t.meta.turnId, null, { type: 'chat-goal', goal });
          if (ok !== false) t.goalSignature = signature;
        }
      }
      // turn-end and exit land together, often while the lines above were
      // being forwarded. The size from the top of the loop is already stale
      // then; stat again or the turn is marked done without those lines.
      if (fs.existsSync(path.join(t.dir, 'exit'))) {
        let endSize = size;
        try { endSize = fs.statSync(file).size; } catch { /* gone */ }
        if (t.offset < endSize) continue;
      }
      if (fs.existsSync(path.join(t.dir, 'exit')) && t.offset >= size) {
        // The exit marker can land after the check at the top of this pass, which is the only revoke then: revoke
        // again here, before the turn leaves `active`, or a process on the box holding the bearer keeps it until
        // expiry (Devin). A second call is a no-op: the grant file is gone.
        if (t.meta.agentEnv?.TERMAG_PI_SELFHOST_CONFIG) await revokeSelfhostGrant(t);
        recordTurn(t);
        // A goal command the wrapper claimed but the provider never applied is back on its prior state before the
        // turn is gone (Codex writes `.failed` after Stop has already passed the inbox) (Devin, #2205).
        reconcileFailedGoalAuth(t);
        // What came in after Claude's last answer never went into the turn:
        // it is the next turn, ahead of anything queued behind this one.
        const left = t.cancelled ? [] : drainInbox(t);
        if (left.length) writeQueue(t.meta.chatKey, [...left, ...readQueue(t.meta.chatKey)]);
        // Before the next turn starts: a handoff's write turn clears the context it wrote for (again next pass if that failed).
        if (!finishHandoff(t)) continue;
        // Before `done`: an agent that stops in between reports again on recovery, never not at all.
        await turnDone(t);
        fs.writeFileSync(path.join(t.dir, 'done'), new Date(now()).toISOString());
        chatGuest.unpinMemory(home, t.meta.memoryPin);
        active.delete(t.meta.turnId);
        log(`[CHAT] ${t.meta.chatKey} turn ${t.meta.turnId} done${left.length ? ` (${left.length} message(s) carried to the next turn)` : ''}`);
        const waiting = readQueue(t.meta.chatKey).length;
        if (t.recovered && waiting) {
          // A previous agent's turn, and this process has not accepted the queue.
          // What queued behind it waits for the backend.
          parked.add(t.meta.chatKey);
          emit(t.meta, t.meta.turnId, null, { type: 'queue-parked', queued: waiting });
          log(`[CHAT] ${t.meta.chatKey} parked ${waiting} queued message(s) until the backend resumes the chat`);
        }
        await startNext(t.meta.chatKey);
      }
    }
  }

  /** Stop a turn whose project was archived or whose workstream is gone, and do not take it up. */
  async function abandon(meta, dir) {
    try { await stopSession(meta.session); } catch { /* already gone */ }
    if (!fs.existsSync(path.join(dir, 'exit'))) {
      try {
        fs.appendFileSync(path.join(dir, 'events.jsonl'), `${JSON.stringify({ type: 'turn-end', exitCode: null, signal: null, lost: true })}\n`);
      } catch { /* the log may not exist yet */ }
      writeJson(path.join(dir, 'exit'), { code: null, signal: null, lost: true, refused: true });
    }
    recordTurn({ dir, meta });
    await turnDone(active.get(meta.turnId) || { meta, dir });
    try { fs.writeFileSync(path.join(dir, 'done'), new Date(now()).toISOString()); } catch { /* raced */ }
    chatGuest.unpinMemory(home, meta.memoryPin);
    dropped([...readQueue(meta.chatKey), ...readHeld(meta.chatKey)]);
    writeQueue(meta.chatKey, []);
    writeHeld(meta.chatKey, []);
    parked.delete(meta.chatKey);
    if (meta.turnId) active.delete(meta.turnId);
    log(`[CHAT] ${meta.chatKey} refused: the project is archived or the workstream is gone`);
  }

  /** A turn another agent started (meta.agentConfig): this agent neither recovers nor refuses it. */
  const isForeign = meta => Boolean(meta && meta.agentConfig && agentIdentity && meta.agentConfig !== agentIdentity);
  /** The chats with a live turn another agent started: their queue and held sends are that agent's too. */
  function foreignChatKeys() {
    const keys = new Set();
    let names = [];
    try { names = fs.readdirSync(turnsDir); } catch { names = []; }
    for (const name of names) {
      if (fs.existsSync(path.join(turnsDir, name, 'done'))) continue;
      const meta = readJson(path.join(turnsDir, name, 'meta.json'), null);
      if (isForeign(meta) && isChatKey(meta.chatKey)) keys.add(meta.chatKey);
    }
    return keys;
  }

  async function doRecover(deadKeys) {
    let names = [];
    try { names = fs.readdirSync(turnsDir); } catch { names = []; }
    for (const name of names) {
      const dir = path.join(turnsDir, name);
      const meta = readJson(path.join(dir, 'meta.json'), null);
      if (!meta || !isChatKey(meta.chatKey)) continue;
      const done = path.join(dir, 'done');
      if (fs.existsSync(done)) continue;
      // Another agent's turn (a second agent sharing this state folder): its server never named this chat here, so
      // deadKeys says nothing about it. A turn from before `agentConfig` was recorded is this agent's.
      if (isForeign(meta)) {
        if (!foreignLogged.has(meta.turnId)) log(`[CHAT] ${meta.chatKey} turn ${meta.turnId} left alone: started by the agent of ${meta.agentConfig}${meta.server ? ` (${meta.server})` : ''}`);
        foreignLogged.add(meta.turnId);
        continue;
      }
      if (deadKeys.has(meta.chatKey)) {
        await abandon(meta, dir);
        continue;
      }
      // A turn this process already runs keeps its recovered flag. Marking it
      // again would park a queue this process accepted when the turn ends.
      if (active.has(meta.turnId)) continue;
      const fwd = readJson(path.join(dir, 'forwarded.json'), { offset: 0, seq: 0 });
      const t = { dir, meta, offset: Number(fwd.offset) || 0, seq: Number(fwd.seq) || 0, recovered: true, starting: false, cancelled: meta.engine === 'codex' && fs.existsSync(path.join(dir, 'interrupted')) };
      active.set(meta.turnId, t);
      if (!fs.existsSync(path.join(dir, 'exit')) && !(await sessionAlive(meta.session))) {
        reapOrphanedPi(t);
        if (childAlive(t)) {
          // A stop's kill-session ended the session, and the wrapper is still
          // up writing the turn's end (a pi wrapper drains pi's stdout first).
          // poll closes it as died only once that wrapper is gone too.
          t.draining = true;
          log(`[CHAT] ${meta.chatKey} turn ${meta.turnId} taken up while its wrapper finishes`);
        } else {
          log(`[CHAT] ${meta.chatKey} turn ${meta.turnId} died while the agent was away`);
          closeTurn(t, DIED);
        }
      } else {
        log(`[CHAT] ${meta.chatKey} turn ${meta.turnId} taken up at line ${t.seq}`);
      }
    }
    pruneFinished();
    const foreign = foreignChatKeys();
    let files = [];
    try { files = fs.readdirSync(root); } catch { files = []; }
    for (const f of files) {
      const m = /^(.+)\.queue\.json$/.exec(f);
      if (!m || !isChatKey(m[1]) || foreign.has(m[1])) continue;
      if (deadKeys.has(m[1])) {
        dropped(readQueue(m[1]));
        writeQueue(m[1], []);
        parked.delete(m[1]);
        log(`[CHAT] ${m[1]} queue dropped: the project is archived or the workstream is gone`);
        continue;
      }
      // A turn this process already has in hand keeps its queue. Parking it
      // again would stall messages the user sent after the agent was up.
      if (readQueue(m[1]).length && !activeFor(m[1])) {
        parked.add(m[1]);
        log(`[CHAT] ${m[1]} has queued messages from before this agent; parked until the backend resumes the chat`);
      }
    }
    for (const f of files) {
      const m = /^(.+)\.held\.json$/.exec(f);
      if (!m || !isChatKey(m[1]) || !deadKeys.has(m[1]) || foreign.has(m[1])) continue;
      dropped(readHeld(m[1]));
      writeHeld(m[1], []);
      log(`[CHAT] ${m[1]} held sends dropped: the project is archived or the workstream is gone`);
    }
  }

  /**
   * Record the agent pane's foreground and whether a parked queue may start.
   * The claim is remembered on the chat's state file, so an agent restart
   * does not treat a missed probe as Claude having exited.
   */
  function applyPane(chatKey, probe) {
    if (!isChatKey(chatKey)) throw new Error('bad chatKey');
    const prev = readState(chatKey);
    const elapsed = prev.paneAt == null ? 0 : Math.max(0, now() - prev.paneAt);
    const pane = nextPaneClaim(prev.pane, probe, elapsed);
    if (pane !== prev.pane) {
      writeState(chatKey, pane === 'seen' && prev.pane !== 'seen'
        ? { pane, paneAt: null }
        : pane === 'owns'
          ? { pane, paneAt: prev.paneAt ?? now() }
          : { pane: null, paneAt: null });
    }
    return { resume: pane === null };
  }

  /** The backend speaks for a live chat: start what was parked. A pane that still owns the session keeps the park. */
  async function resumeQueue(chatKey) {
    await gate;
    if (!isChatKey(chatKey)) throw new Error('bad chatKey');
    if (paneBlocks(chatKey)) return { resumed: false };
    const was = parked.delete(chatKey);
    if (was) log(`[CHAT] ${chatKey} queue resumed`);
    // The backend is speaking. A turn taken up from a previous process should
    // start what is queued when it ends, instead of parking it again.
    const running = activeFor(chatKey);
    if (running) running.recovered = false;
    await startNext(chatKey);
    return { resumed: was };
  }

  function readPid(dir, file = 'claude.pid') {
    try {
      const pid = Number(fs.readFileSync(path.join(dir, file), 'utf8').trim());
      return Number.isInteger(pid) && pid > 0 ? pid : 0;
    } catch { return 0; }
  }

  /**
   * The agent or its wrapper is still up. A pi wrapper outlives its agent:
   * it drains pi's stdout and writes the state file and `exit` after the
   * group SIGTERM has ended the launcher (chat-turn.js turn.pid).
   */
  function childAlive(t) {
    return [readPid(t.dir), readPid(t.dir, 'turn.pid')].some(pid => pid !== 0 && pidAlive(pid));
  }

  /**
   * A pi agent whose wrapper is gone without writing `exit` (it crashed or
   * was killed). pi was spawned detached, so no hangup reaches it, and it
   * would go on writing the session: SIGTERM its group, then SIGKILL
   * (armEscalation), once. True when one was found.
   */
  function reapOrphanedPi(t) {
    const spec = engineSpec(t.meta.engine);
    if (!spec.signals.group || t.orphanReaped) return false;
    const wrapper = readPid(t.dir, 'turn.pid');
    const agent = readPid(t.dir);
    if (!wrapper || pidAlive(wrapper) || !agent || !pidAlive(agent)) return false;
    t.orphanReaped = true;
    log(`[CHAT] ${t.meta.chatKey} turn ${t.meta.turnId}: its wrapper is gone and ${spec.label} is not; stopping ${spec.label}`);
    armEscalation(t, agent);
    return true;
  }

  /**
   * Claude is gone and so is the tmux session. A live recorded pid is never
   * dead, whatever the exit file says: closeTurn can write one while the
   * wrapper is still in its hangup path. A reused pid reads as alive, which
   * fails the revoke rather than passing it.
   */
  async function turnDead(t) {
    if (childAlive(t)) return false;
    return !(await sessionAlive(t.meta.session));
  }

  function delay(ms) { return new Promise(resolve => { setTimeout(resolve, ms); }); }

  /**
   * SIGINT now, SIGTERM then SIGKILL on the same grace a running turn uses. The timers are not the answer to chat-clear.
   * A pi turn's agent leads its own process group (chat-turn.js): SIGTERM to
   * that group now, which ends pi's tools too, then SIGKILL. SIGINT would
   * leave a tool running.
   */
  function armEscalation(t, pid) {
    if (!pid) return;
    const grace = interruptGraceMs;
    const over = () => fs.existsSync(path.join(t.dir, 'exit'));
    if (engineSpec(t.meta.engine).signals.group) {
      signalPid(-pid, 'SIGTERM');
      setTimeout(() => { if (!over()) signalPid(-pid, 'SIGKILL'); }, grace).unref?.();
      return;
    }
    signalPid(pid, 'SIGINT');
    setTimeout(() => { if (!over()) signalPid(pid, 'SIGTERM'); }, grace).unref?.();
    setTimeout(() => { if (!over()) signalPid(pid, 'SIGKILL'); }, grace * 2).unref?.();
  }

  /**
   * Stop the turn's session. A turn that is still being created is killed
   * after tmux create returns, with the same escalation as a running one.
   * kill-session's failure propagates: a swallowed error is not a stopped turn.
   */
  async function signalStop(t) {
    markInterrupted(t);
    t.cancelled = true;
    if (t.starting && t.started) {
      try { await t.started; } catch { /* create failed; startTurn records that the wrapper never ran */ }
    }
    armEscalation(t, readPid(t.dir));
    await stopSession(t.meta.session);
  }

  /** chat-clear waits until the wrapper is dead, including the SIGKILL grace. */
  async function awaitDead(t) {
    const step = Math.min(50, Math.max(5, interruptGraceMs || 5));
    // Past the SIGKILL timer, so a last look sees the escalation and not the moment it is armed.
    const deadline = Date.now() + interruptGraceMs * 2 + step * 3;
    while (true) {
      if (await turnDead(t)) return true;
      if (Date.now() >= deadline) return false;
      await delay(step);
    }
  }

  /**
   * The sessions a context reset left behind, oldest first, each followed by
   * the `context-cleared` line the browser draws as a divider. The newest get
   * the byte budget the current session left; an older one past it, or
   * past one whose read was cut, shows only its divider: history never skips
   * over entries it left out.
   */
  async function earlierEntries(chatKey, earlier, budget, undone = [], cut = {}, newer = false, pages = false) {
    const out = [];
    let left = Math.max(0, budget);
    for (let i = earlier.length - 1; i >= 0; i--) {
      const { sessionId, clearedAt, engine, handoff, engineSwitch } = earlier[i];
      // On the engine that made it, as history() reads the current one: a chat whose engine changed has both.
      const spec = engineSpec(engine);
      const file = left > 0 ? transcriptOf(spec.id, sessionId) : (cut.more = true, null);
      const read = {};
      // `left` is the room the current session left, not a page of its own: a line over
      // it but under a page's budget stops this read, and paging starts there rather
      // than past it (a skipped line newer than every kept one is one paging cannot reach).
      // `newer` says the page holds an entry above these sessions to page from. Only
      // while this chat can page: without chat-history-before the line stops nothing
      // (there is no next page to start at it), and leaving it out would lose it.
      const readPages = pages && (spec.claudeCode || spec.runnerTranscript);
      const tail = file ? await historyTailAsync(file, {
        maxBytes: left,
        pageMax: readPages ? HISTORY_MAX_BYTES : null,
        pageNewer: readPages && newer,
        anchor: spec.claudeCode ? pageAnchor : null,
        shrink: shrinkEvent(chatKey, sessionId, spec.claudeCode || spec.runnerTranscript),
        keeps: spec.claudeCode ? isHistoryLine : null,
        report: read,
        parsed: true,
        cache: historyCache,
        cacheKey: `${chatKey}\0${file}\0${spec.id}`,
      }) : { jsonl: '', parsed: [] };
      left -= Buffer.byteLength(tail.jsonl);
      // Every engine's reader says when its cap cut the session (read.cut), so nothing older shows above a gap.
      const entries = spec.claudeCode
        ? historyEntries(tail.jsonl, HISTORY_MAX_ENTRIES, { report: read, events: tail.parsed })
        : headless[spec.id].historyEntries(tail.jsonl, HISTORY_MAX_ENTRIES, { report: read });
      // A tool result's body is left in the file and read on demand (toolResult).
      const trimmed = spec.claudeCode || spec.runnerTranscript ? trimToolResults(entries, sessionId) : entries;
      out.unshift(...withUndone(trimmed.map(e => images.stripEvent(chatKey, e)), sessionId, undone), { type: 'context-cleared', at: clearedAt, ...(typeof handoff === 'string' ? { handoff } : {}), ...(engineSwitch && { engineSwitch }) });
      if (read.cut) { cut.more = true; left = 0; }
    }
    return out;
  }

  function keyRow(chatKey, projectId, workstreamId) {
    const split = chatKey.indexOf('--');
    const fromKey = split > 0
      ? { projectId: chatKey.slice(0, split), workstreamId: chatKey.slice(split + 2) }
      : { projectId: '', workstreamId: '' };
    return {
      chatKey,
      projectId: typeof projectId === 'string' && projectId ? projectId : fromKey.projectId,
      workstreamId: typeof workstreamId === 'string' && workstreamId ? workstreamId : fromKey.workstreamId,
    };
  }

  function keysOnDisk() {
    const out = [];
    // Another server's chats are its own to report: this server never named them, so it would call them dead.
    const seen = foreignChatKeys();
    let names = [];
    try { names = fs.readdirSync(turnsDir); } catch { names = []; }
    for (const name of names) {
      const dir = path.join(turnsDir, name);
      if (fs.existsSync(path.join(dir, 'done'))) continue;
      const meta = readJson(path.join(dir, 'meta.json'), null);
      if (!meta || !isChatKey(meta.chatKey) || seen.has(meta.chatKey)) continue;
      seen.add(meta.chatKey);
      out.push(keyRow(meta.chatKey, meta.projectId, meta.workstreamId));
    }
    let files = [];
    try { files = fs.readdirSync(root); } catch { files = []; }
    for (const f of files) {
      const m = /^(.+)\.queue\.json$/.exec(f);
      if (!m || !isChatKey(m[1]) || seen.has(m[1]) || !readQueue(m[1]).length) continue;
      seen.add(m[1]);
      const job = readQueue(m[1])[0] || {};
      out.push(keyRow(m[1], job.projectId, job.workstreamId));
    }
    // A chat whose only pending work is held (its queue is empty) is still one recovery must see, or its project being
    // archived never reaches its held sends (Devin, #2421).
    for (const f of files) {
      const m = /^(.+)\.held\.json$/.exec(f);
      if (!m || !isChatKey(m[1]) || seen.has(m[1])) continue;
      const job = readHeld(m[1])[0];
      if (!job) continue;
      seen.add(m[1]);
      out.push(keyRow(m[1], job.projectId, job.workstreamId));
    }
    return out;
  }

  // The events a turn's log has been parsed into, and how much of the log they
  // cover: the log only grows while the turn runs, so a poll mid-turn reads
  // just the lines written since the last one. Read with fs.promises, so a long
  // turn's log does not hold the agent's event loop while it is parsed.
  const eventLogs = new Map();
  /** The bytes the retained turns' events add up to (≤ 8 entries, so a sum each poll is cheap). */
  function retainedEventBytes() {
    let n = 0;
    for (const l of eventLogs.values()) n += l.bytes;
    return n;
  }
  // One read of a turn's log at a time: two chat-history RPCs for one chat in
  // flight together must not each append the same bytes, each taking a fresh
  // seq for its copy (the client would apply the turn's events twice).
  const eventLogReads = new Map();
  function eventsFromLog(dir, turnId, chatKey) {
    const key = `${dir}\0${turnId}`;
    return serialByKey(eventLogReads, key, () => readEventLog(key, dir, turnId, chatKey));
  }
  async function readEventLog(key, dir, turnId, chatKey) {
    const file = path.join(dir, 'events.jsonl');
    let st;
    try { st = await fs.promises.stat(file); } catch { return { turnId, events: [] }; }
    let log = eventLogs.get(key);
    if (log && (log.dev !== st.dev || log.ino !== st.ino || log.size > st.size || (log.size === st.size && log.mtimeMs !== st.mtimeMs))) log = null;
    if (!log) log = { dev: st.dev, ino: st.ino, size: 0, mtimeMs: st.mtimeMs, count: 0, events: [], sizes: [], bytes: 0 };
    if (st.size > log.size) {
      try {
        const fh = await fs.promises.open(file, 'r');
        try {
          const buf = Buffer.alloc(st.size - log.size);
          let got = 0;
          while (got < buf.length) {
            const { bytesRead } = await fh.read(buf, got, buf.length - got, log.size + got);
            if (!bytesRead) break;
            got += bytesRead;
          }
          const { lines, bytes } = completeLines(buf.subarray(0, got));
          for (const line of lines) {
            const event = parseEvent(line);
            // A blank line has no event but still has its place in the seq.
            log.count++;
            if (event) {
              log.events.push({ seq: log.count, event: outboundEvent(chatKey, event) });
              // The line's own bytes, kept beside the event so the byte bound
              // below can drop the ones that fall out without re-serializing.
              log.sizes.push(line.length + 1);
              log.bytes += line.length + 1;
            }
          }
          log.size += bytes;
          log.mtimeMs = st.mtimeMs;
        } finally { try { await fh.close(); } catch { /* already gone */ } }
      } catch { /* unreadable: what was parsed before stands */ }
    }
    // Only the newest TURN_EVENTS_MAX lines are ever returned: drop the ones
    // that fall out of that window instead of holding a long turn's whole log,
    // retaining the turn start, background tasks and compaction status as of the cut.
    if (log.events.length > TURN_EVENTS_MAX) {
      log.cut = true;
      const over = log.events.length - TURN_EVENTS_MAX;
      for (const e of log.events.splice(0, over)) {
        const event = e.event;
        if (event.type === 'turn-start') { if (!log.turnStart) log.turnStart = event; }
        else if (event.type === 'system' && event.subtype === 'background_tasks_changed') log.tasks = event;
        else if (!event.parent_tool_use_id) {
          const sessionChanged = event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string' && log.sessionId && event.session_id !== log.sessionId;
          if (event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string') log.sessionId = event.session_id;
          if (event.type === 'system' && event.subtype === 'status' && event.status === 'compacting') log.compaction = event;
          else if ((log.compaction?.status === 'compacting' || (!log.compaction && log.turnStart?.compact === true && log.turnStart.notStarted !== true)) && (
            sessionChanged || (event.type === 'system' && (event.subtype === 'compact_boundary' || (event.subtype === 'status' && event.status === null))) ||
            ['result', 'user-stop', 'runner-error', 'turn-end', 'context-cleared', 'context-resumed'].includes(event.type)
          )) log.compaction = { type: 'system', subtype: 'status', status: null };
        }
      }
      log.bytes -= log.sizes.splice(0, over).reduce((n, b) => n + b, 0);
    }
    eventLogs.delete(key);
    // A log that alone is over the bound is not kept at all: inserting it and
    // then evicting oldest-first would drop every other turn's log first, so
    // each poll of one large running turn would empty the cache. Its read is
    // simply made again on the next poll.
    if (log.bytes <= eventLogMaxBytes) {
      eventLogs.set(key, log);
      while (eventLogs.size > 8) eventLogs.delete(eventLogs.keys().next().value);
      // Bound what the retained logs add up to as well as how many there are:
      // oldest first, the one just used last.
      while (eventLogs.size > 1 && retainedEventBytes() > eventLogMaxBytes) eventLogs.delete(eventLogs.keys().next().value);
    }
    // A copy: a later poll appends to the log this reply's list comes from.
    const events = log.events.slice();
    if (!log.cut) return { turnId, events };
    // The head says what the cut hides that the view needs, the turn-start
    // (its prompt, that it runs, that it is live), tasks and compaction status
    // as of the cut (frontend chat/sdkChat.ts fromHistory).
    return { turnId, events, head: [log.turnStart, log.tasks, log.compaction].filter(Boolean) };
  }

  /** The newest turn of a chat that died, so a reload still shows its error after exit is written. */
  function lostTurn(chatKey, live) {
    const candidate = live || newestStoredTurn(chatKey);
    if (!candidate || stillRunning(candidate)) return null;
    const exit = readJson(path.join(candidate.dir, 'exit'), null);
    return exit && exit.lost === true ? candidate : null;
  }

  function newestStoredTurn(chatKey) {
    let names = [];
    try { names = fs.readdirSync(turnsDir); } catch { return null; }
    let best = null;
    for (const name of names) {
      const dir = path.join(turnsDir, name);
      const meta = readJson(path.join(dir, 'meta.json'), null);
      if (!meta || meta.chatKey !== chatKey || typeof meta.startedAt !== 'string') continue;
      if (!best || meta.startedAt > best.meta.startedAt) best = { dir, meta };
    }
    return best;
  }

  /** Where an ask's run is: `running` (its turn), `queued` (behind another), or null. */
  function findAsk(runId) {
    for (const t of active.values()) {
      if (fs.existsSync(path.join(t.dir, 'done'))) continue;
      if (t.meta.ask?.runId === runId || turnAsks(t).some(e => e.runId === runId)) return { state: 'running', chatKey: t.meta.chatKey, turnId: t.meta.turnId };
    }
    let files = [];
    try { files = fs.readdirSync(root); } catch { files = []; }
    for (const f of files) {
      const m = /^(.+)\.queue\.json$/.exec(f);
      if (m && isChatKey(m[1]) && readQueue(m[1]).some(j => j.ask?.runId === runId)) return { state: 'queued', chatKey: m[1] };
    }
    return null;
  }

  /**
   * A stamp on a file that changes when its contents do: inode, size and
   * mtime in nanoseconds. A missing file has one too, so one appearing
   * changes it. Never the contents: historyVersion stamps a 7 MB chat's
   * transcript as cheaply as an empty one's.
   */
  function fileStamp(file) {
    try {
      const s = fs.statSync(file, { bigint: true });
      return `${s.ino}:${s.size}:${s.mtimeNs}`;
    } catch {
      return '-';
    }
  }

  /**
   * The version of `history()`'s answer, computed without reading the
   * transcript: every file it is built from, stamped, and the turn state it
   * reports (chat-history-version-v1). The reply quotes it, so the orchestrator
   * answers a reload with the reply it already has as a 304, before that read
   * (backend services/chatHistoryVersion.ts).
   *
   * It must change whenever the reply would: every file stamped here that
   * history() reads, and every turn state it reports, is in it. `startTurn`
   * writes the state file for the same reason, so a turn that dies before it
   * writes a line of the transcript (whose error the reply then carries) still
   * changes it. Files and turn state cannot see a change to the code that
   * builds the reply, so HISTORY_VERSION_SCHEMA stamps that too; bump it with
   * any change to what history() returns.
   */
  function historyVersion(chatKey, { sessionId, engine, t3, checkoutReady, earlier, live, replay }) {
    const sessions = [{ sessionId, engine, clearedAt: null }, ...earlier.map(e => ({ sessionId: e.sessionId, engine: e.engine, clearedAt: e.clearedAt }))];
    const turn = replay ? {
      // The same turn dir is the same turn; a new turn is a new reply.
      dir: path.basename(replay.dir),
      // What history() reads off its meta, not its argv or env.
      meta: [replay.meta.turnId, replay.meta.transcriptBytes, replay.meta.resumed, replay.meta.live, replay.meta.text,
        Array.isArray(replay.meta.images) ? replay.meta.images.map(r => r && r.id) : null,
        replay.meta.replaces ? [replay.meta.replaces.sessionId, replay.meta.replaces.engine] : null],
      // The log the turn is replayed from.
      events: fileStamp(path.join(replay.dir, 'events.jsonl')),
      // readsInput: a live turn that has closed its stdin reads no more messages.
      stdinEnded: fs.existsSync(path.join(replay.dir, 'stdin-ended')),
      // queued, waiting: the messages its inbox holds, taken or not.
      inbox: inboxNames(replay).sort(),
    } : null;
    return historyVersionDigest({
      chatKey,
      state: fileStamp(stateFile(chatKey)),
      t3: t3 ? t3.threadId : null,
      running: Boolean(live) || starting.has(chatKey),
      parked: parked.has(chatKey),
      checkout: checkoutReady === false ? false : true,
      turn,
      // The transcript of each session the reply draws on: the chat's own, and each a clear left.
      sessions: sessions.map(s => [s.sessionId, s.engine, s.clearedAt, s.sessionId ? fileStamp(transcriptOf(s.engine, s.sessionId)) : null]),
      queue: fileStamp(queueFile(chatKey)),
      earlier: fileStamp(earlierFile(chatKey)),
      undone: fileStamp(undoneFile(chatKey)),
      turns: fileStamp(turnsFile(chatKey)),
      headings: fileStamp(headingsFile(chatKey)),
      // The tier the owner's last turn ran (`approvals` in the reply).
      tier: fileStamp(tierFile(chatKey)),
      // A Restart's handoff (chat-handoff.js): the one this session started from, and where it continued.
      handoff: fileStamp(chatHandoff.handoffFile(root, chatKey)),
      startedFrom: fileStamp(chatHandoff.startedFromFile(root, chatKey)),
      handedOff: fileStamp(chatHandoff.handedOffFile(root, chatKey)),
      // Whether this runner still holds a handoff for the next turn (keptHandoffs, in memory): history's `held` follows
      // it, and an agent restart that forgot it must not be answered notModified (Bugbot, #2340).
      held: keptPendingOf(chatKey)?.id ?? null,
    });
  }

  /** A Restart's two sessions, for the history reply (chat-handoff.js): where this one came from, and where it went. */
  function handoffFields(chatKey) {
    const from = chatHandoff.startedFromOf(root, chatKey);
    const went = chatHandoff.handedOffOf(root, chatKey);
    return {
      // `held`: this runner still keeps it for the first turn (keptHandoffs); a restart in between forgets it, and the
      // view says so rather than offer a Continue that starts without it (Devin, #2339).
      ...(from ? { handoffFrom: from.failed ? { id: from.id, at: from.at, failed: true, from: from.from } : { id: from.id, at: from.at, body: from.body, from: from.from, held: keptPendingOf(chatKey)?.id === from.id } } : {}),
      ...(went ? { handedOff: { id: went.id, at: went.at, to: went.to } } : {}),
    };
  }

  const runnerApi = {
    poll,
    /**
     * chat-codex-checkout-v1: whether a regular owner's migrated Codex turn may run on this chat's checkout,
     * and why not, read on the box. The orchestrator asks before it moves a turn: a pull request's or fork's
     * checkout is where approvals run the review tier, and an unattended own tree caps the turn at Auto; Codex
     * has neither tier, so those chats stay on Claude instead of being refused. With `compact`, `compactReady`
     * also says whether this chat has a live Codex thread for the selected Fireworks resource: a Claude Code
     * session, a cleared session or another resource's thread cannot take the migrated compact.
     */
    async codexCheckout(cwd, { chatKey, compact, model } = {}) {
      const facts = await inspectCheckout(cwd).catch(() => ({ repo: true, unreadable: true }));
      const refusal = codexTreeRefusal(facts) || codexReadRefusal(turnModeFor(TRUSTED_MODE, facts), facts);
      return {
        ok: refusal === null,
        refusal,
        ...(compact === true ? { compactReady: codexCompactReady(isChatKey(chatKey) ? readState(chatKey) : null, model) } : {}),
      };
    },
    fireworksCodexCapabilities() {
      return versionAtLeast(codexVersionOf(codexPath()), CODEX_MIN_VERSION)
        && agentConfig && fs.existsSync(agentConfig) && fs.existsSync(claudeTokenHelper) && managedFireworksProxy()
        ? [FIREWORKS_CODEX_CAPABILITY] : [];
    },
    claudeCodexCapabilities() {
      return claudeResponsesReady() && versionAtLeast(codexVersionOf(codexPath()), CODEX_MIN_VERSION)
        && agentConfig && fs.existsSync(agentConfig) && fs.existsSync(claudeTokenHelper) && managedClaudeProxy(home, env)
        ? [CLAUDE_CODEX_CAPABILITY, CLAUDE_CODEX_PDF_CAPABILITY] : [];
    },
    holdRecover() {
      // recover() is in flight and will clear releaseGate in its finally.
      // Arming here is a no-op; the finally re-arms before it lets waiters go.
      if (recovering > 0) { holdAgain = true; return; }
      if (releaseGate) return;
      holdAgain = false;
      gate = new Promise((resolve, reject) => { releaseGate = { resolve, reject }; });
    },
    keysOnDisk,
    async recover(opts = {}) {
      const deadKeys = new Set(Array.isArray(opts.deadKeys) ? opts.deadKeys : []);
      recovering += 1;
      try {
        await doRecover(deadKeys);
      } finally {
        recovering -= 1;
        const release = releaseGate;
        releaseGate = null;
        if (holdAgain) {
          holdAgain = false;
          gate = new Promise((resolve, reject) => { releaseGate = { resolve, reject }; });
        }
        release?.resolve();
      }
    },
    resumeQueue,
    // chat-queue-edit-v1: one queued message dropped or replaced by its send id; the queue held past a
    // turn's end for a lease while a browser edits one or confirms its deletion.
    queueDrop,
    queueReplace,
    queueHold,
    // The queue edits' own serialization (oneSendAtATime), for the race tests: a
    // test holds the chain itself the way a slow edit's would be held.
    oneSendAtATime,
    async notePane(chatKey, probe) {
      await gate;
      return applyPane(chatKey, probe);
    },

    /** The chat's session as the next turn will resume it. */
    readSession(chatKey) {
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      return readState(chatKey);
    },
    /** The sessions context resets left behind, oldest first. */
    readEarlier(chatKey) {
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      return readEarlier(chatKey);
    },
    /**
     * Point the chat at a session (or none) in `cwd`, for the next turn: an
     * ask's thread whose clone was made again starts a new session, and one
     * that ran under termag-subagent-run before goes on with that session.
     */
    setSession(chatKey, { sessionId, cwd }) {
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      writeState(chatKey, { sessionId: isSessionId(sessionId) ? sessionId : null, cwd: typeof cwd === 'string' ? cwd : null, engine: 'claude' });
    },

    findAsk,

    /**
     * Stop one ask's run and nothing else: out of its queue, or its turn
     * stopped as chat-interrupt would, keeping what is queued behind it
     * (another ask, or a person's message). Nothing is reported for it.
     */
    async cancelAsk(runId) {
      await gate;
      const where = findAsk(runId);
      if (!where) return { stopped: false };
      if (where.state === 'queued') {
        writeQueue(where.chatKey, readQueue(where.chatKey).filter(j => j.ask?.runId !== runId));
        return { stopped: true, queued: true };
      }
      const t = active.get(where.turnId);
      if (!t || !stillRunning(t)) return { stopped: false };
      // A turn that went on with a follow-up is that follow-up's to stop.
      if (currentAsk(t) !== runId) return { stopped: false, supersededBy: currentAsk(t) };
      t.reported = true;
      try { await signalStop(t); } catch { /* the pid escalation still runs */ }
      return { stopped: true, turnId: t.meta.turnId };
    },

    /**
     * A follow-up on an ask's thread, into the live turn that ask runs in
     * (ask-chat.js steerRun). It goes in through the turn's inbox like a live message, as the
     * ask `newRunId` with the turn's own ask settings, and joins the turn's
     * chain (asks.json), so the turn's end reports it rather than `runId`.
     * Refused, with a reason, when `runId` is not the ask the turn answers
     * now, or the turn can't take it: queued, not live, stopping, over
     * (`exit` is there, so its inbox may already have been drained), or no
     * longer reading its inbox (`input_closed`), which the orchestrator
     * then holds as the thread's next turn, as it does a chat message.
     */
    async steerAsk({ runId, newRunId, text }) {
      await gate;
      if (!ASK_ID_RE.test(String(runId || '')) || !ASK_ID_RE.test(String(newRunId || ''))) throw new Error('steerAsk needs two run ids');
      if (typeof text !== 'string' || !text.trim()) throw new Error('text is required');
      if (text.length > MAX_TEXT) throw new Error('text is too long');
      const where = findAsk(runId);
      if (!where) return { steered: false, reason: 'gone' };
      if (where.state !== 'running') return { steered: false, reason: 'queued' };
      return oneSendAtATime(where.chatKey, async () => {
        const t = active.get(where.turnId);
        // From here to the inbox write nothing awaits, so the turn's end cannot slip in between.
        if (!t || !stillRunning(t)) return { steered: false, reason: 'finished' };
        if (t.cancelled || t.reported || clearing.has(t.meta.chatKey)) return { steered: false, reason: 'stopping' };
        if (t.starting) return { steered: false, reason: 'starting' };
        // Each engine steers its own way: Claude through live stream-json stdin. One with no live
        // input (pi in JSON mode: one prompt on stdin) takes it as the next turn.
        if (t.meta.engine && t.meta.engine !== 'claude') return { steered: false, reason: `engine_no_live_input:${t.meta.engine}` };
        if (t.meta.live !== true) return { steered: false, reason: 'not_live' };
        // The wrapper closed Claude's stdin (chat-turn.js `stdin-ended`): its inbox is no longer read, though Claude may run on.
        if (!readsInput(t)) return { steered: false, reason: 'input_closed' };
        if (currentAsk(t) !== runId) return { steered: false, reason: 'superseded' };
        const m = t.meta;
        const job = {
          chatKey: m.chatKey, cwd: m.cwd, text: boxNotice.defuseSent(text), projectId: m.projectId, workstream: m.workstream, workstreamId: m.workstreamId,
          permissionMode: m.requestedMode, liveInput: true, ask: { ...m.ask, runId: newRunId }, model: m.model ?? null,
        };
        const inbox = deliverLive(t, job);
        writeJson(asksFile(t), [...turnAsks(t), { runId: newRunId, inbox, text: job.text }]);
        t.recovered = false;
        log(`[CHAT] ${m.chatKey} turn ${m.turnId}: ask ${newRunId} steered in after ${runId}`);
        return { steered: true, turnId: m.turnId };
      });
    },

    /**
     * Start a turn, queue it behind the one running, or hand it to a live
     * turn. One send at a time: the pane probe, the live-or-queue decision,
     * and a resume claim all share that chain, so one send's probe cannot
     * move the pane while another send is still settling, and a resume
     * cannot land between them.
     */
    async sendMessage({ chatKey, cwd, text, projectId, project, workstream, workstreamId, continuation, permissionMode, paneProbe, liveInput, queueOnly, model, backend, fastModel, context, models, toolSearch, backendFallback, images: sent, ask, orchestrator, titles, headings, effort, engine, genUiPrompt, genUiHint, spaceMemory: memorySpace , boxNotices, notice, planSpend, healSession, contextBreakdown, agentsLaunch, agentsPanel, sendId, brokerMcp: sentMcp, files: sentFiles, traceparent, profile, promptAuthorUserId, ownerUserId, mixed, elevated, memoryChecked, approvals, reviewBypass, reviewBypassBranch, reviewBypassRepo, reviewBypassCheckedAt, reviewBypassRefused, ownerTurn, unattended, noQuestions, codexGateway, automationRun, automationId, selfhostGateway, selfhostGrant, handoff, showEngineSwitch, choiceKey: sentChoiceKey, requireFullPolicy, claudePdf, demoVoiceContext, liveDemoVoiceContext, from, people }) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      if (clearing.has(chatKey)) throw new Error('chat-clearing: this chat is being stopped');
      if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('cwd must be absolute');
      const stopsAtSend = stopCount(chatKey);
      const id = sendIds.isSendId(sendId) ? sendId : null;
      const choiceKey = sendIds.isChoiceKey(sentChoiceKey) ? sentChoiceKey : null;
      // Stopped before it went in: the chat (a Stop or clear), or this send alone (chat-interrupt with its sendId, stopSend).
      const halted = () => stopCount(chatKey) !== stopsAtSend || (id !== null && stoppedSends.has(droppedKey(chatKey, id)));
      // A send with an id this chat already took is answered as it was then.
      // On the send chain, so a repeat that arrives while the first is still
      // starting its turn waits for that answer.
      // Queued or delivered live, the message keeps its id, so dropping it forgets the id (dropped).
      return oneSendAtATime(chatKey, async () => {
        if (id) {
          const receipt = sendIds.sentReceipt(readJson(sendsFile(chatKey), []), id);
          if (receipt) {
            const staleChoice = choiceKey && (receipt.superseded || receipt.choiceKey !== choiceKey);
            return { ...receipt.answer, duplicate: true, ...(staleChoice && { staleChoice: true }) };
          }
        }
        // chat-handoff-v1 (chat-handoff.js): the handoff's write turn. Its prompt is the runner's own, with the send's text as
        // the person's note; never live or queued (takeSend refuses it unless the chat is idle), and no images.
        const handoffNote = handoff == null ? '' : chatHandoff.noteOf(text);
        // The people line's key when this message carries one, recorded once the engine hears it (deliverLive, startTurn).
        let sender = null;
        const handoffJob = handoff == null ? null : chatHandoff.handoffOf(handoff);
        if (handoff != null && !handoffJob) throw new Error('bad handoff');
        if (handoffJob) {
          if (ask) throw new Error('mode-refused: an ask\'s chat keeps the thread\'s session');
          if (Array.isArray(sent) && sent.length) throw new Error('image-refused: a handoff takes no images');
          text = chatHandoff.requestPrompt(handoffJob.id, typeof text === 'string' ? text : '', handoffJob.mode);
          liveInput = false;
          queueOnly = false;
        } else {
          // Sender text that opens with <termag-handoff-request> is defused, so only a request this runner made is drawn as one.
          text = chatHandoff.defuseSent(text);
        }
        const decoded = chatImages.decodeImages(sent);
        // A message may be images alone, as in Claude Code.
        if (typeof text !== 'string' || (!text.trim() && !decoded.length)) throw new Error('text is required');
        if (text.length > MAX_TEXT) throw new Error('text is too long');
        // chat-sender-v1 (chat-sender.js): in a chat with people in it, who sent this, and who is in it when that changed.
        // Either tag in the text is defused here, so only a line this runner writes is one. Never an ask's thread.
        // The job keeps the sender, not its lines: they are written where the message reaches the engine (senderText),
        // so a queued one dropped goes back as typed, and a turn on a new session hears the people again (Bugbot, #2688).
        // After the checks above, which read the person's own text (Bugbot, #2688).
        if (!handoffJob && !ask) {
          text = chatSender.defuseSent(boxNotice.defuseSent(text));
          sender = chatSender.senderOf(from, people);
        }
        const askJob = askOfJob(ask);
        let onEngine = engineOf({ engine });
        if (selfhostGateway === true && (onEngine !== 'pi' || typeof selfhostGrant !== 'string' || !/^dft_[A-Za-z0-9_-]{43}$/.test(selfhostGrant))) {
          throw new Error('engine-refused: this Self-hosted turn needs a grant from the signed-in Termag chat');
        }
        // An automatic send (an ask's finish notice, a session follow's update) into a Codex thread Bedrock refused as too
        // long would only start a turn that fails the same way: refused, so the orchestrator holds it until the chat is
        // cleared (noteCodexTooLong). The owner's own message still goes in, and is told why it fails.
        if (tooLongHolds(chatKey, { engine: onEngine, model, noQuestions, unattended, handoff: handoffJob })) {
          throw new Error("thread-too-long: this chat's Codex thread is larger than Bedrock takes in one request");
        }
        // A space orchestrator's turn (chat-guest-v1): refused here, before anything starts, when it asks for an
        // open mode it may not have, whatever the project's trust or its checkout would allow.
        const spaceTurn = chatGuest.spaceTurnOf({ profile, promptAuthorUserId, ownerUserId, mixed, elevated, memoryChecked });
        if (spaceTurn) {
          const refused = chatGuest.spaceTurnRefusal(permissionModeFor(permissionMode), spaceTurn);
          if (refused) throw new Error(refused);
          if (askJob) throw new Error('mode-refused: a space turn is not an ask');
          if (!engineSpec(onEngine).claudeCode) throw new Error('engine-refused: a space turn runs on Claude');
          // Any space turn may run as a guest (startTurn demotes over unjudged memory), so its cwd must be one a guest may have.
          const pathRefused = chatGuest.guestRootRefusal(home, cwd);
          if (pathRefused) throw new Error(pathRefused);
        }
        const guest = spaceTurn && spaceTurn.profile === chatGuest.GUEST;
        const nativeClaude = onEngine === 'codex' && isClaudeCodexProfile(model);
        const pdfGateway = nativeClaude ? claudeProxyOrigin(codexGateway) : null;
        const managedPdfRoute = pdfGateway && managedClaudeProxy(home, env) === pdfGateway;
        const pdfUsageFile = path.join(root, `${chatKey}.pdf-usage.json`);
        // A legacy transcript's document blocks cannot be moved into a native thread.
        const legacyPdfFile = path.join(root, `${chatKey}.legacy-pdfs.json`);
        const previousPdfUsage = managedPdfRoute ? readJson(pdfUsageFile, null) : null;
        if (managedPdfRoute && (readJson(legacyPdfFile, false) || (!previousPdfUsage && images.hasPdf(chatKey)))) {
          onEngine = 'claude';
        }
        if (onEngine === 'codex' && (codexFireworksModel(model) || nativeClaude) &&
            (askJob || automationRun || unattended || orchestrator || ownerTurn !== true || approvals || reviewBypass || requireFullPolicy !== true)) {
          throw new Error('engine-refused: this Codex route requires regular owner chats with Full access');
        }
        if (onEngine === 'codex' && managedPdfRoute && !handoffJob && !previousPdfUsage) {
          const facts = await inspectCheckout(cwd).catch(() => null);
          if (facts?.codexConfigChanged && !ownTreeRefusal(facts) && codexTreeRefusal(facts)) onEngine = 'claude';
        }
        const relayPdf = onEngine === 'codex' && managedPdfRoute && claudePdf === true
          && permissionModeFor(permissionMode) === TRUSTED_MODE && !spaceTurn && !handoffJob && !goalCommand(text);
        if (relayPdf && claudePdfSupport.hasPdfMarker(text)) throw new Error('image-refused: reserved PDF attachment reference');
        const onSpec = engineSpec(onEngine);
        if (!onSpec.claudeCode) {
          // Ask turns use Claude or Codex. A Codex ask gets the ask prompt as developer instructions.
          if (askJob && onEngine !== 'codex') throw new Error('engine-refused: an ask runs on Claude or Codex');
          if (backend != null && backend !== '') throw new Error(`engine-refused: a ${onSpec.label} turn takes no model backend`);
          if (decoded.length && !onSpec.images) throw new Error(`engine-refused: a ${onSpec.label} turn takes no images`);
          // Only the managed Claude adapter can turn a Codex PDF reference into a document.
          if (onEngine === 'codex' && !relayPdf && decoded.some(img => img.mediaType === chatImages.PDF)) throw new Error('image-refused: PDFs go to Claude\'s own models, not Codex');
        }
        // An ask's turn may run on a backend too (agent/ask-chat.js, ask-backend-v1); it keeps its system prompt and disallowed tools (turnArgs).
        const onBackend = onSpec.claudeCode ? backendOf({ backend, model, fastModel, context, models, toolSearch, backendFallback }) : null;
        // PDFs go to Claude's own models only: another backend may not take document blocks.
        if (onBackend && decoded.some(img => img.mediaType === chatImages.PDF)) throw new Error(`image-refused: PDFs go to Claude's own models, not ${onBackend.backend}`);
        ensureRoot();
        if (halted()) throw new Error('chat-stopped: the chat was stopped before this message went in');
        const hasPdf = decoded.some(attachment => attachment.mediaType === chatImages.PDF);
        const nextPdfUsage = relayPdf && hasPdf ? claudePdfSupport.pdfUsageAfter(previousPdfUsage, decoded) : null;
        if (nextPdfUsage) claudePdfSupport.checkPdfQuota(pdfDirectory(chatKey), decoded);
        if (nextPdfUsage && !previousPdfUsage) writeJson(pdfUsageFile, { count: 0, bytes: 0 });
        const refs = decoded.map(img => images.save(chatKey, img.buf, img.mediaType, img.name));
        const sentNotice = askJob ? null : boxNotice.sentNotice(notice);
        // What the orchestrator lets this turn reach of the broker connectors (broker-mcp.js); never an ask's turn.
        // A space turn never reaches the owner's broker connectors (chat-guest.js): whatever brokerMcp it carried is dropped here.
        const mcpOfSend = askJob || spaceTurn ? null : brokerMcp.brokerMcpOf(sentMcp);
        // Where `termag space` saves with no space named, on every engine (turnSessionEnv).
        const files = filesOf(sentFiles);
        // A pi turn: never live, no orchestrator prompt, title, headings, space memory or box notice (all Claude's), pi's model and thinking level.
        const engineArgs = onSpec.claudeCode ? null : headless[onEngine];
        const ordinaryCodex = onEngine === 'codex' && codexFeatureRoute(model, codexGateway) && ownerTurn === true
          && permissionModeFor(permissionMode) === TRUSTED_MODE
          && !askJob && !automationRun && !orchestrator && !unattended && !handoffJob && !approvals && !reviewBypass && !goalCommand(text);
        const codexGenUi = ordinaryCodex ? genUiPromptOf(genUiPrompt) : null;
        const codexLabels = ordinaryCodex;
        const job = engineArgs ? {
          chatKey, cwd, text: boxNotice.defuseSent(text), projectId: String(projectId || ''), workstream: String(workstream || 'main'),
          workstreamId: workstreamId != null ? String(workstreamId) : null,
          permissionMode: permissionModeFor(permissionMode),
          engine: onEngine,
          // Codex rebuilds the granted servers in the chat home; pi takes only "none" (piTurnArgs noConnectors).
          ...(mcpOfSend && (onEngine === 'codex' || mcpOfSend.connectors === 'none') ? { brokerMcp: mcpOfSend } : {}),
          ...(onEngine === 'codex' && orchestrator === true && !unattended && !askJob ? { orchestrator: true } : {}),
          ...(relayPdf ? { claudePdf: true } : {}),
          ...(codexGenUi ? { genUiPrompt: codexGenUi, genUiHint: genUiHintOf(genUiHint) } : {}),
          ...(codexLabels ? { codexLabels: true, ...(headings === true && { headings: true }) } : {}),
          model: engineArgs.modelArg(model),
          ...(onEngine === 'pi' && selfhostGateway === true ? { selfhostGateway: true, selfhostGrant } : {}),
          ...(onEngine === 'codex' && codexFireworksModel(model) && validFireworksContext(context) ? { context } : {}),
          ...(engineArgs.effortArg(effort) ? { effort: engineArgs.effortArg(effort) } : {}),
          // An ask's Codex turn is never live: a follow-up the turn can't take waits as the thread's next turn (steerAsk).
          ...(onEngine === 'codex' && liveInput === true && !askJob ? { liveInput: true } : {}),
          // The ask's thread, run, system prompt and git identity (askOfJob): its env, developer instructions and report.
          ...(onEngine === 'codex' && askJob ? { ask: askJob } : {}),
          ...(onEngine === 'codex' && queueOnly === true ? { queueOnly: true } : {}),
          // chat-codex-v2: the gateway a Codex turn's model is reached through (codexConfig); no other engine takes one.
          ...(onEngine === 'codex' && automationRun === true && !ask ? { automationRun: true } : {}),
          ...(onEngine === 'codex' && codexGatewayArg(codexGateway) ? { codexGateway: codexGatewayArg(codexGateway) } : {}),
          ...(files ? { files } : {}),
          // chat-codex-images-v1: the images' references; the turn hands Codex the stored copies (codexImageFiles).
          ...(onEngine === 'codex' && refs.length ? { images: refs } : {}),
          // chat-approvals-v1: Devin's and Cursor's review tiers (settleTurnMode; pi has none), and their No prompts.
          // A person's knobs, as on the Claude branch: never an ask's (a Codex ask turn has no one to approve or review).
          ...(approvals === true && !askJob ? { approvals: true } : {}),
          ...(approvals === true && !askJob ? reviewBypassOf(reviewBypass, reviewBypassBranch, reviewBypassRefused, reviewBypassRepo, now(), reviewBypassCheckedAt) : {}),
          ...(ownerTurn === true && !askJob ? { ownerTurn: true } : {}),
          // A Restart's continuation, as the orchestrator says it (Security Agent, #2339): only its owner's turn starts it.
          ...(continuation === true ? { continuation: true } : {}),
          // chat-unattended-v1: nobody is watching this turn (settleTurnMode): no prompts or read-only, never the asks.
          ...(unattended === true && !askJob ? { unattended: true } : {}),
          // An automatic turn (an ask's completion notice): never left waiting on a question (codexAsksPerson).
          ...(noQuestions === true ? { noQuestions: true } : {}),
        } : {
          // Sender text that opens with <termag-box-notice> is defused, so only a notice this runner inserts is ever stripped (box-notice.js).
          chatKey, cwd, text: boxNotice.defuseSent(text), projectId: String(projectId || ''), workstream: String(workstream || 'main'),
          workstreamId: workstreamId != null ? String(workstreamId) : null,
          // A guest turn is dontAsk whatever was asked (spaceTurnRefusal already refused an open one).
          permissionMode: guest ? UNTRUSTED_MODE : permissionModeFor(permissionMode),
          ...(automationRun === true && !askJob ? { automationRun: true } : {}),
          ...(spaceTurn ? { spaceTurn } : {}),
          ...(guest ? { profile: chatGuest.GUEST } : {}),
          // An ask's run may be a live turn (ask-steer-v1), which takes later asks on its thread through steerAsk. The
          // owner's message in an ask's chat goes live too (ask-chat-steer-v1): it may join the thread's running turn
          // (takesLive), and the turn it starts takes their next ones. Another ask never enters a running turn as a send.
          ...(liveInput === true ? { liveInput: true } : {}),
          // chat-queue-only-v1: a send that waits for its own turn never joins the running one (takesLive).
          ...(queueOnly === true ? { queueOnly: true } : {}),
          ...(askJob ? { ask: askJob } : {}),
          ...(orchestrator === true && !askJob ? { orchestrator: true } : {}),
          // The send's `headings` (the orchestrator sets it on every person's message): each run of tool calls gets Haiku's heading, asked as it starts (tool-group-headings.js).
          ...(headings === true && !askJob ? { headings: true } : {}),
          // chat-plan-spend-enabled: after the answer, the seat's monthly spend (claude-plan-usage.js).
          // Not on another backend: that turn's usage never moves the claude.ai seat's spend.
          ...(planSpend === true && !askJob && !onBackend ? { planSpend: true } : {}),
          // chat-context-breakdown-enabled: once the turn has answered, ask Claude Code for its context
          // breakdown (chat-turn.js), for the context ring. Any backend: Claude Code counts it locally.
          ...(contextBreakdown === true && !askJob ? { contextBreakdown: true } : {}),
          // chat-agents-panel-enabled: the turn hears of its Agents panel and `termag launch` (AGENTS_PANEL_PROMPT). Never an ask's.
          ...(agentsPanel === true && !askJob ? { agentsPanel: true, ...(agentsLaunch === true ? { agentsLaunch: true } : {}) } : {}),
          model: onBackend ? onBackend.model : claudeModelArg(model),
          ...(onBackend ? { backend: onBackend } : {}),
          // A turn on another backend runs at Claude Code's default effort. An ask's takes the one it was sent
          // (ask-effort-v1, termag ask --effort), which the orchestrator sends only behind effort-choice-enabled.
          ...(!onBackend && claudeEffortArg(effort) ? { effort: claudeEffortArg(effort) } : {}),
          // Generative UI's prompt, for a person's chat on Claude's own models (the orchestrator checked its flag).
          ...(!askJob && !onBackend && genUiPromptOf(genUiPrompt) ? { genUiPrompt: genUiPromptOf(genUiPrompt) } : {}),
          ...(!askJob && !onBackend && genUiPromptOf(genUiPrompt) && genUiHintOf(genUiHint) ? { genUiHint: genUiHintOf(genUiHint) } : {}),
          ...(refs.length ? { images: refs } : {}),
          // box-notice.js: tell this turn what happened to the box.
          ...(boxNotices === true && !askJob ? { boxNotices: true } : {}),
          ...(sentNotice ? { notice: sentNotice } : {}),
          // chat-session-heal-v1: a recorded session with no transcript on this box starts a new one (startTurn).
          ...(healSession === true ? { healSession: true } : {}),
          // chat-approvals-v1: the owner's review chat on a pull request's checkout runs the review tier (settleTurnMode).
          ...(approvals === true && !askJob ? { approvals: true } : {}),
          ...(ownerTurn === true && !askJob ? { ownerTurn: true } : {}),
          ...(continuation === true ? { continuation: true } : {}),
          // chat-review-bypass-v1: and with No prompts, which the server checked for this send, on the PR's branch; or why not.
          ...(approvals === true && !askJob ? reviewBypassOf(reviewBypass, reviewBypassBranch, reviewBypassRefused, reviewBypassRepo, now(), reviewBypassCheckedAt) : {}),
          // chat-unattended-v1: nobody is watching this turn (settleTurnMode): no prompts or read-only, never the asks.
          ...(unattended === true && !askJob ? { unattended: true } : {}),
          ...(mcpOfSend ? { brokerMcp: mcpOfSend } : {}),
          ...(files ? { files } : {}),
        };
        if (sender) job.sender = sender;
        if (automationRun === true && !askJob && markerValue(automationId)) job.automationId = automationId;
        if (!askJob && !spaceTurn && !unattended && !automationRun && !handoffJob
            && typeof demoVoiceContext === 'string' && /^[A-Za-z0-9_-]{32}$/.test(demoVoiceContext)) {
          job.demoVoiceContext = demoVoiceContext;
        } else if (demoVoiceContext === 'demo_voice_disabled_for_this_job') {
          job.demoVoiceContext = demoVoiceContext;
        }
        // A follow update can match its sender’s running turn without granting voice context to a new turn.
        if (unattended === true && typeof liveDemoVoiceContext === 'string'
            && (liveDemoVoiceContext === 'demo_voice_disabled_for_this_job' || /^[A-Za-z0-9_-]{32}$/.test(liveDemoVoiceContext))) {
          job.liveDemoVoiceContext = liveDemoVoiceContext;
        }
        if (onEngine === 'codex' && requireFullPolicy === true) job.requireFullPolicy = true;
        if (nativeClaude && onSpec.claudeCode) job.managedPdfGateway = pdfGateway;
        if (showEngineSwitch === true && !askJob && !spaceTurn) job.showEngineSwitch = true;
        if (onSpec.claudeCode || onEngine === 'codex') {
          // The box titles eligible chats at init.
          if (titles === true && !askJob) job.titles = true;
          if (typeof project === 'string' && project) job.project = project;
        }
        // The orchestrator resolved the chat's space and box grant. An explicit null suppresses the box default.
        if ((onSpec.claudeCode || onEngine === 'codex') && memorySpace && (typeof memorySpace.space === 'string' || memorySpace.space === null)) {
          job.spaceMemory = { space: memorySpace.space };
        }
        const parent = traceparentOf(traceparent);
        if (handoffJob) {
          job.handoff = handoffJob;
          // It only writes: on Claude Code, read-only whatever the chat's mode (only Read, Grep and Glob; no shell, edits or
          // MCP), so nothing it runs goes unseen behind the handoff's card (Security Agent, #2323). Other engines have no
          // read-only tier that runs (Codex's is refused), so theirs keeps the chat's mode, and the card shows its tool runs.
          if (onSpec.claudeCode && !spaceTurn) {
            job.permissionMode = UNTRUSTED_MODE;
            // No review tier or No prompts on it either: their grant would lift the read-only tier again (Devin, #2322).
            for (const k of ['approvals', 'ownerTurn', 'reviewBypass', 'reviewBypassBranch', 'reviewBypassRepo', 'reviewBypassAt', 'reviewBypassCheckedAt', 'reviewBypassRefused']) delete job[k];
            // No connectors either: their read tools would run unasked in it, and its answer is the next turn's context
            // (Security Agent, #2322). `none`, not absent: absent loads the box's own.
            job.brokerMcp = { connectors: 'none' };
          }
        }
        if (ownerTurn === true && !handoffJob && !spaceTurn && !askJob && !unattended && !automationRun && !refs.length
            && (onSpec.claudeCode || onEngine === 'codex')) {
          const command = goalCommand(text);
          if (command?.objective?.length > MAX_OBJECTIVE) throw new Error(`goal-refused: Goals are limited to ${MAX_OBJECTIVE} characters`);
          if (command) job.goalCommand = true;
          // What it does to the goal is applied where the command actually takes effect: a live delivery here
          // (applyGoalAuthorization), a turn of its own when it names its session (the init handler). A send refused or
          // dropped by Stop never applies, so it never changes the authorization (Devin/Cursor, #2205).
          // A resume authorizes the session as a set does: it makes the stored goal active again. Claude takes the text
          // natively, as before. A pause changes no authorization: the goal stays armed, only not pursued (the engine
          // holds it), so the action passes through and the authorization applies ignore it.
          if (command && command.action !== 'get') job.goalAction = command.action === 'resume' ? 'set' : command.action;
        }
        if (parent) job.traceparent = parent;
        if (id) job.sendId = id;
        if (!id) {
          const answer = await takeSend();
          // Even a send without an ID can replace the route for a prior retry.
          if (choiceKey && !answer.notStarted) {
            const receipts = readJson(sendsFile(chatKey), []);
            if (Array.isArray(receipts) && receipts.some(e => e?.choiceKey && e.choiceKey !== choiceKey && !e.superseded)) {
              writeJson(sendsFile(chatKey), sendIds.supersedeChoices(receipts, choiceKey));
            }
          }
          return answer;
        }
        const key = droppedKey(chatKey, id);
        sendsInFlight.add(key);
        let answer;
        let droppedMeanwhile = false;
        try {
          answer = await takeSend();
        } finally {
          sendsInFlight.delete(key);
          stoppedSends.delete(key);
          droppedMeanwhile = droppedSends.delete(key);
        }
        // Dropped by a Stop or clear while it was being taken, or a turn that never started (nothing took the message):
        // not recorded, so a repeat of the id takes it again rather than replaying an answer that nothing ran for.
        if (!droppedMeanwhile && answer?.notStarted !== true) writeJson(sendsFile(chatKey), sendIds.withSent(readJson(sendsFile(chatKey), []), id, answer, choiceKey));
        return answer;
        function admitPdfs() {
          if (nextPdfUsage) writeJson(pdfUsageFile, nextPdfUsage);
        }
        async function takeSend() {
          if (clearing.has(chatKey)) throw new Error('chat-clearing: this chat is being stopped');
          if (halted()) throw new Error('chat-stopped: the chat was stopped before this message went in');
          await releaseT3(chatKey, job.workstream);
          // The probe the send just took, inside the chain. A shell while the
          // pane still owns the session queues instead of starting a second
          // writer. A miss does too. Another send cannot apply its own probe
          // until this one has finished settling.
          if (paneProbe === 'claude' || paneProbe === 'codex' || paneProbe === 'shell' || paneProbe === 'other' || paneProbe === 'unknown') {
            applyPane(chatKey, paneProbe);
          }
          // Held automatic sends leave the queue first: they cannot run now, and they must not hold up this send or a
          // handoff (separateHeld).
          let queue = separateHeld(chatKey);
          // A Restart's continuation starts from its handoff with its owner's first message: another's (a sharee's, an
          // agent's) would start it without, and the owner's would follow theirs (Devin, #2339).
          // So does any continuation the orchestrator says this chat is (`continuation`, from its database), before its
          // handoff is even here: a session only its owner's turn makes is the proof its owner started it (Security Agent,
          // #2339).
          // Never started only: once its owner's turn has run there (a session now, or one a Clear kept), it is any chat, and
          // a Clear's own handoff goes to whoever sends next (Bugbot, Devin, #2339).
          if (!job.handoff && job.ownerTurn !== true && !readState(chatKey).sessionId && readEarlier(chatKey).length === 0 && (job.continuation === true || keptPendingOf(chatKey)?.from)) {
            throw new Error("handoff-waiting: this session starts from its handoff with its owner's first message");
          }
          // The source while its Restart's write turn runs: a message here would be a turn on the session being handed off,
          // beside the new one. After it, the source's note offers Send here anyway (Bugbot, #2340).
          const writing = activeFor(chatKey);
          if (!job.handoff && writing && stillRunning(writing) && writing.meta.handoff && writing.meta.handoff.mode === 'restart') {
            throw new Error('handoff-restarting: this session is handing off to a new one');
          }
          if (!job.handoff && restartWriting(chatKey)) throw new Error('handoff-writing: this session starts once its handoff is written');
          if (job.handoff) {
            // Written for this context: only an idle chat with one hands off (as compact), and only an engine that clears.
            if (starting.has(chatKey) || stillRunning(activeFor(chatKey))) throw new Error('chat-busy: a turn is running');
            if (queue.length) throw new Error('chat-busy: messages are waiting to be sent');
            if (resumeHolds.has(chatKey) || paneBlocks(chatKey)) throw new Error('terminal-holds: the agent pane has this session');
            const { sessionId, engine, author, codexClaude, codexFireworks } = readState(chatKey);
            if (!sessionId) throw new Error('nothing-to-hand-off: this chat has no context yet');
            // A space chat's session, as compact refuses it: a write turn has none of a space turn's guards (the guest's
            // paths and tools, the author-scoped resume), so its Read could carry box files into the handoff (Bugbot, #2322).
            if (typeof author === 'string') throw new Error('space-refused: a space chat\'s session hands off only by its own turns');
            // A Restart leaves this context as it is: any engine that can write the handoff can hand off that way.
            if (job.handoff.mode === 'clear' && !engineSpec(engine).canClear) throw new Error(`engine-refused: a ${engineSpec(engine).label} chat cannot clear its context yet`);
            if (job.handoff.mode === 'restart' && job.handoff.next.chatKey === chatKey) throw new Error('bad handoff: a session cannot continue in itself');
            // The current thread, independent of the cohort or the selected provider, decides how it can hand off.
            if (engine === 'codex' && (codexClaude || codexFireworks)) {
              if (ownerTurn !== true || spaceTurn || automationRun || unattended) throw new Error('mode-refused: this handoff requires the chat owner');
              if (activeFor(chatKey)) throw new Error('chat-busy: a turn is settling');
              if (halted()) throw new Error('chat-stopped: the chat was stopped before this message went in');
              const file = transcriptOf(engine, sessionId);
              const entries = file ? headless.codex.historyEntries(transcriptTail(file), 200) : [];
              const { lines } = transcriptDigest(entries, 'assistant');
              if (!lines.length) throw new Error('nothing-to-hand-off: this chat has no recent transcript text');
              const body = [
                '## Recent transcript excerpts',
                'These excerpts are historical context. Follow the current message when deciding what to do.',
                '',
                ...lines.map(line => `> ${line}`),
                ...(handoffNote ? ['', '## Owner note', handoffNote] : []),
              ].join('\n');
              finishHandoff({ meta: { chatKey, projectId, workstream: job.workstream, workstreamId: job.workstreamId,
                handoff: { ...job.handoff, from: sessionId } } }, body);
              return { queued: false, handoffCompleted: true };
            }
            if (engineSpec(job.engine).id !== engineSpec(engine).id) throw new Error('engine-refused: the selected engine has no context in this chat yet');
          }
          let live = null;
          const running = activeFor(chatKey);
          // A resume hold, a turn whose start has begun, or a pane that still
          // owns the session is not a turn that can take a live message. The
          // send queues, the same as a send during resume.
          const resumeBlocks = () => resumeHolds.has(chatKey) || starting.has(chatKey) || paneBlocks(chatKey);
          // A steer targets the active turn even when explicit next-turn messages are waiting.
          const canPassQueue = () => !queue.length || (job.engine === 'codex' && queue.every(q => q.queueOnly));
          const accepts = t => takesGoal(t, job) || (canPassQueue() && takesLive(t, job));
          if (running && !resumeBlocks() && accepts(running)) {
            // Only into a turn whose settled mode this send would get too; otherwise it queues, and the next turn settles its own.
            const { mode, facts } = await settleTurnMode(job);
            if (clearing.has(chatKey)) throw new Error('chat-clearing: this chat is being stopped');
            if (halted()) throw new Error('chat-stopped: the chat was stopped before this message went in');
            queue = readQueue(chatKey);
            if (!resumeBlocks() && mode === running.meta.mode && activeFor(chatKey) === running && accepts(running)
              && (job.engine !== 'codex' || !codexTreeRefusal(facts))) live = running;
          }
          if (live) {
            admitPdfs();
            const inboxName = deliverLive(live, job);
            // The goal command is in the running turn's inbox: it takes effect there, so its authorization changes now.
            applyGoalAuthorization(live, job, inboxName);
            // The backend is speaking for this chat, as for a queued send.
            live.recovered = false;
            return { queued: false, live: true, turnId: live.meta.turnId };
          }
          delete job.liveDemoVoiceContext;
          // A stop that came during the awaits above (releaseT3, settleTurnMode): nothing goes in.
          if (halted()) throw new Error('chat-stopped: the chat was stopped before this message went in');
          const paneHeld = paneBlocks(chatKey);
          if (paneHeld || activeFor(chatKey) || starting.has(chatKey) || resumeHolds.has(chatKey) || queue.length) {
            admitPdfs();
            // When the chat took it: an automatic send later held keeps this clock rather than restarting it (startNext).
            queue.push({ ...job, queuedAt: now() });
            writeQueue(chatKey, queue);
            // A send is the backend speaking for a live chat: a parked queue goes
            // on, oldest first. Not while the pane owns the session — that park
            // is what keeps the queued turn off the session the pane is resuming.
            if (!paneHeld) {
              parked.delete(chatKey);
              const current = activeFor(chatKey);
              if (current) current.recovered = false;
              await startNext(chatKey);
            }
            return { queued: true, position: readQueue(chatKey).length };
          }
          admitPdfs();
          // A thread near Bedrock's request limit compacts first (codexCompactFirst), and the message waits behind it.
          const first = codexCompactFirst(job);
          if (first) {
            // The message this send queued (the queue was empty, so it is the head until the poll takes it).
            const waiting = { ...job, compactedFirst: true };
            const takeWaiting = () => {
              const q = readQueue(chatKey);
              if (q[0]?.compactedFirst === true) writeQueue(chatKey, q.slice(1));
            };
            writeQueue(chatKey, [waiting]);
            let firstId;
            try { firstId = await startTurn(first); } catch (err) {
              // The compact could not even be prepared: no message is left queued for a send that got an error.
              takeWaiting();
              throw err;
            }
            // A Stop (or a stopped send id) while the compact started took the message out of the queue with it, and that
            // path already brings it back (Stop's dropped list becomes a Not sent bubble). So this send answers notStarted
            // and does not restore the draft too: one recovery path wins. The model pick is not saved either.
            if (halted()) {
              takeWaiting();
              // The compact has no sendId, so Stop could not target it, and one still starting is not in `active` when
              // Stop looks: stop it here so an interrupted send never rewrites the thread. One that never got a process
              // has nothing to stop (stillRunning is false).
              const compactTurn = active.get(firstId);
              if (compactTurn && stillRunning(compactTurn)) { try { await signalStop(compactTurn); } catch { /* already gone */ } }
              return { queued: false, turnId: firstId, notStarted: true };
            }
            // The compact never got a process (a checkout Codex is refused on, a backend that isn't ready, a Stop before
            // it started), so the message cannot start behind it. It is refused rather than answered 202: the queued entry
            // is dropped, and a 202 would leave the composer empty with no copy of the message anywhere, while a refusal
            // restores the draft and saves no model pick. Only a refusal that will not change on a retry (the Codex
            // own-tree check) carries the `not-started:` prefix, which chatRpcFailure maps to a 409 so an ask notice
            // settles it; any other launch failure (a tmux/socket error, a missing binary, no gateway, a stop while
            // starting) is thrown bare and the notice retries it as a 502. If the poll took the entry first, the message
            // is a queued turn of its own, and this send says as much.
            if (neverStarted.delete(firstId)) {
              if (readQueue(chatKey)[0]?.compactedFirst !== true) return { queued: true, position: 1 };
              takeWaiting();
              const why = neverStartedWhy(firstId);
              // Only the sticky Codex refusal is permanent: everything else may be gone by the next sweep.
              throw new Error(why.startsWith(NO_START_PERMANENT_PREFIX) ? `not-started: ${why}` : why);
            }
            return { queued: true, position: 1 };
          }
          const turnId = await startTurn(job);
          if (!neverStarted.delete(turnId)) return { queued: false, turnId };
          // A direct turn that never got a process: a sticky refusal (the Codex own-tree check) is thrown with the
          // `not-started:` prefix so it settles as a 409 rather than being retried (a held message records the error once
          // instead of adding one per sweep); any other launch failure keeps the retryable `notStarted` 202 (and is not
          // cached, so a repeat takes the message again).
          const why = neverStartedWhy(turnId);
          if (why.startsWith(NO_START_PERMANENT_PREFIX)) throw new Error(`not-started: ${why}`);
          return { queued: false, turnId, notStarted: true };
        }
      });
    },

    /**
     * A summary of the chat, for a new shared chat that starts from it (chat-summary-v1):
     * one Sonnet call off the chat (chat-summary.js), never a
     * turn. It only reads the session's transcript, so the chat's session, queue and context stay as they are, and a
     * turn running meanwhile goes on. The orchestrator checked it is the chat's owner asking, on the owner's box.
     * Claude Code chats only: another engine's transcript, and a space chat's guest session, answer `unsupported`.
     * One at a time per chat. Answers `{ title, summary, messages, earlierLeftOut }`.
     */
    async summarize(chatKey, { focus = '', project = null, workstream = null } = {}) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      const { sessionId, engine, author } = readState(chatKey);
      if (!sessionId) throw new Error('nothing-to-summarize: this chat has no messages yet');
      if (typeof author === 'string') throw new Error("summary-unsupported: a space chat's session isn't summarized");
      const spec = engineSpec(engine);
      if (!spec.claudeCode) throw new Error(`summary-unsupported: a ${spec.label} chat can't be summarized yet`);
      if (summarizing.has(chatKey)) throw new Error('summary-busy: a summary of this chat is being written');
      summarizing.add(chatKey);
      try {
        const file = transcriptOf(engine, sessionId);
        const transcript = file ? chatSummary.transcriptFileText(file, 'agent') : { text: '', messages: 0, earlierLeftOut: false };
        if (!transcript.text) throw new Error('nothing-to-summarize: this chat has no messages yet');
        const claude = bin();
        const configDir = prepareChatConfigDir(home, fs, { at: path.join(stateDir, TITLE_CONFIG_DIR), linkProjects: false });
        const cwd = path.join(stateDir, TITLE_CWD);
        fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
        // The chat's names, as a turn's telemetry has them (the send's `project` and `workstream`).
        const names = { project: typeof project === 'string' && project ? project : null, workstream: typeof workstream === 'string' && workstream ? workstream : null };
        const telemetry = await telemetryFor({ ...names, kind: 'oneshot', oneshot: 'summary', cwd: readState(chatKey).cwd, inference: inferenceOf(null, chatSummary.MODEL) });
        const answer = await summaryGenerator({
          bin: claude, env: { ...turnEnv(env, claude, configDir), TERMAG_SESSION_KIND: 'oneshot' }, cwd,
          systemPrompt: chatSummary.SYSTEM_PROMPT, input: chatSummary.summaryInput(transcript, focus),
          timeoutMs: chatSummary.TIMEOUT_MS, settingsEnv: telemetry, model: chatSummary.MODEL,
        });
        const parsed = chatSummary.parseSummary(answer);
        if (!parsed) throw new Error("summary-failed: the summary didn't come back; try again");
        log(`[CHAT] ${chatKey}: wrote a summary of ${transcript.messages} message(s)${transcript.earlierLeftOut ? ', earlier ones left out' : ''}`);
        return { ...parsed, messages: transcript.messages, earlierLeftOut: transcript.earlierLeftOut };
      } finally {
        summarizing.delete(chatKey);
      }
    },

    /**
     * Drop the messages a chat member sent that haven't gone in (chat-drop-sender-v1): for a member the owner removed,
     * or who left. Their jobs in the chat's queue, and those still unread in a live turn's
     * inbox, which a turn that ends first would carry into the next one. A turn already running stays, theirs too
     * (2026-12-09), as does a message the wrapper has already given the engine. Matched by the sender the
     * orchestrator named on the send (chat-sender-v1, `from` with role member), never by text.
     *
     * On the send chain (oneSendAtATime), so a send of theirs the box got before this lands first, and is dropped
     * here if it queued; a send the orchestrator lets through after the removal is its own check's (chatMemberStillJoined).
     */
    async dropSender(chatKey, { userId } = {}) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      if (typeof userId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(userId)) throw new Error('bad userId');
      const theirs = job => {
        const from = job && job.sender ? chatSender.personOf(job.sender.from) : null;
        return Boolean(from && from.role === 'member' && from.id === userId);
      };
      return oneSendAtATime(chatKey, async () => {
        const t = activeFor(chatKey);
        const inbox = [];
        if (t) {
          for (const { file, job } of waitingInbox(t)) {
            if (!theirs(job)) continue;
            // Claimed by a rename, which fails once the wrapper has taken the file (rmSync's force would not): a
            // message the engine has is never counted as dropped, nor its people line forgotten (Bugbot, #2734).
            const claimed = `${file}.dropped`;
            try { fs.renameSync(file, claimed); } catch { continue; /* the wrapper took it: it has gone in */ }
            try { fs.rmSync(claimed, { force: true }); } catch { /* claimed: the wrapper no longer reads it */ }
            const { line: _line, typed: _typed, peopleSent: unheard, ...queued } = job;
            inbox.push({ ...queued, text: typedText(job) });
            chatSender.forgetPeopleSent(peopleFile(job.chatKey), unheard);
          }
        }
        const queue = readQueue(chatKey);
        const queued = queue.filter(theirs);
        if (queued.length) writeQueue(chatKey, queue.filter(j => !theirs(j)));
        const gone = [...inbox, ...queued];
        if (!gone.length) return { dropped: 0 };
        dropped(gone);
        // Every open view takes their bubbles down. With no turn running (a parked queue, a pane holding the session),
        // on the chat's own frame, routed by its key (`<projectId>--<workstreamId>`) as emitHolder's is (Bugbot, #2734).
        const texts = gone.map(j => j.text);
        const at = chatKey.indexOf('--');
        if (t) emit(t.meta, t.meta.turnId, null, { type: 'queue-dropped', texts });
        else if (at > 0) {
          emit({ chatKey, projectId: chatKey.slice(0, at), workstream: String(gone[0].workstream || 'main'), workstreamId: chatKey.slice(at + 2) },
            null, null, { type: 'queue-dropped', texts });
        }
        log(`[CHAT] ${chatKey}: dropped ${gone.length} message(s) from member ${userId}, who is no longer in the chat`);
        return { dropped: gone.length };
      });
    },

    /**
     * Drop a chat's queue and stop its running turn: for a chat being
     * archived or deleted, so nothing it left behind ever runs.
     */
    async clear(chatKey) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      clearing.add(chatKey);
      bumpStops(chatKey);
      lastClearAt.set(chatKey, now());
      // A hold that the orchestrator never released (its claim RPC died)
      // would otherwise keep every later turn queued until this process
      // restarts. Clearing the chat is that chat going away.
      resumeHolds.delete(chatKey);
      try {
        const t = activeFor(chatKey);
        const drop = [...readQueue(chatKey), ...readHeld(chatKey), ...(t ? drainInbox(t) : [])];
        const cleared = drop.length;
        dropped(drop);
        writeQueue(chatKey, []);
        writeHeld(chatKey, []);
        parked.delete(chatKey);
        writeState(chatKey, { pane: null, paneAt: null });
        // Idle, or its exit is written and Claude is gone. stopped is true only
        // once nothing is left alive, so a revoke can refuse a turn still going.
        if (!stillRunning(t) && !(t && childAlive(t))) return { cleared, stopped: true };
        try {
          await signalStop(t);
        } catch { /* kill-session failed; awaitDead is what decides */ }
        return { cleared, stopped: await awaitDead(t) };
      } finally {
        clearing.delete(chatKey);
      }
    },

    /**
     * Clear the chat's context: the next turn starts a new Claude session
     * instead of resuming this one. The session is kept in `earlier`, so the
     * history still shows it, above a `context-cleared` line; the same line
     * goes out as a chat-event for every open view. Refused while anything
     * else owns the session: a turn running or starting, messages queued
     * (they were written for this context), or Open in full UI's claim. On
     * the send chain, so a send cannot start a turn on the old session
     * halfway through.
     */
    async resetContext(chatKey, { projectId, workstream, workstreamId } = {}) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      if (clearing.has(chatKey)) throw new Error('chat-clearing: this chat is being stopped');
      return oneSendAtATime(chatKey, async () => {
        await releaseT3(chatKey, workstream);
        if (starting.has(chatKey) || stillRunning(activeFor(chatKey))) throw new Error('chat-busy: a turn is running');
        if (separateHeld(chatKey).length) throw new Error('chat-busy: messages are waiting to be sent');
        if (resumeHolds.has(chatKey) || paneBlocks(chatKey)) throw new Error('terminal-holds: the agent pane has this session');
        const state = readState(chatKey);
        if (!state.sessionId) return { reset: false };
        // The earlier sessions' history is read as Claude's; the backend offers no context actions on pi.
        if (!engineSpec(state.engine).canClear) throw new Error(`engine-refused: a ${engineSpec(state.engine).label} chat cannot clear its context yet`);
        const at = new Date(now()).toISOString();
        ensureRoot();
        // The session's author goes with it, so an undo gives it back to the same author (chat-guest.js mayResume).
        writeJson(earlierFile(chatKey), [...readEarlier(chatKey), { sessionId: state.sessionId, clearedAt: at, engine: state.engine, ...(typeof state.author === 'string' ? { author: state.author } : {}), ...(state.codexVercel && { codexVercel: state.codexVercel }), ...(state.codexModel && { codexModel: state.codexModel }), ...(state.codexErgo && { codexErgo: true }), ...(state.codexFireworks && { codexFireworks: state.codexFireworks }), ...(state.codexClaude && { codexClaude: state.codexClaude }) }].slice(-EARLIER_SESSIONS_MAX));
        writeState(chatKey, { sessionId: null });
        // The next session hears who is in the chat again (chat-sender.js).
        fs.rmSync(peopleFile(chatKey), { force: true });
        // A clear by hand after a handoff starts empty: the handoff not yet told is dropped with the context.
        chatHandoff.dropPending(root, chatKey);
        keptHandoffs.delete(chatKey);
        log(`[CHAT] ${chatKey} context cleared (left ${state.sessionId.slice(0, 8)})`);
        emit({ chatKey, projectId: String(projectId || ''), workstream: String(workstream || 'main'), workstreamId: workstreamId != null ? String(workstreamId) : null }, null, null, { type: 'context-cleared', at });
        // An automatic send held for the refused thread goes in on the new one: the clear is what it waited for. The
        // park a recovered agent left on a queue that was here then is stale now (only held sends remain, and they go
        // in on this clear); it must not stop them. A turn that can't start fails on its own record; it never fails
        // the clear.
        parked.delete(chatKey);
        await startNext(chatKey).catch(err => log(`[CHAT] ${chatKey}: could not start a held send after the clear: ${err.message}`));
        return { reset: true, at };
      });
    },

    /**
     * Undo the last clear: the session it left goes back as the chat's, so the
     * next turn resumes it, and the clear is kept in `<chat>.undone.json` so
     * the history marks its divider undone. Only until a turn has started a
     * new session (resume-gone): two sessions are never merged. Refused while
     * anything else owns the chat, as a clear is.
     */
    async resumePrevious(chatKey, { projectId, workstream, workstreamId } = {}) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      if (clearing.has(chatKey)) throw new Error('chat-clearing: this chat is being stopped');
      return oneSendAtATime(chatKey, async () => {
        await releaseT3(chatKey, workstream);
        if (starting.has(chatKey) || stillRunning(activeFor(chatKey))) throw new Error('chat-busy: a turn is running');
        if (separateHeld(chatKey).length) throw new Error('chat-busy: messages are waiting to be sent');
        if (resumeHolds.has(chatKey) || paneBlocks(chatKey)) throw new Error('terminal-holds: the agent pane has this session');
        const earlier = readEarlier(chatKey);
        const last = earlier[earlier.length - 1];
        if (readState(chatKey).sessionId || !last) throw new Error('resume-gone: a message since the clear started a new session');
        const resumedAt = new Date(now()).toISOString();
        ensureRoot();
        writeJson(undoneFile(chatKey), [...readUndone(chatKey), { sessionId: last.sessionId, clearedAt: last.clearedAt, resumedAt, ...(typeof last.handoff === 'string' ? { handoff: last.handoff } : {}) }].slice(-UNDONE_MAX));
        writeJson(earlierFile(chatKey), earlier.slice(0, -1));
        // The handoff's own session is back: the next turn has it all, so it is not told the handoff too.
        if (last.handoff) { chatHandoff.dropPending(root, chatKey); keptHandoffs.delete(chatKey); }
        writeState(chatKey, { sessionId: last.sessionId, engine: last.engine, author: typeof last.author === 'string' ? last.author : null, codexVercel: codexVercelModel(last.codexVercel), codexModel: codexBedrockModel(last.codexModel), codexErgo: last.codexErgo === true, codexFireworks: codexFireworksModel(last.codexFireworks), codexClaude: codexClaudeModel(last.codexClaude) });
        log(`[CHAT] ${chatKey} context resumed (${last.sessionId.slice(0, 8)})`);
        emit({ chatKey, projectId: String(projectId || ''), workstream: String(workstream || 'main'), workstreamId: workstreamId != null ? String(workstreamId) : null }, null, null,
          { type: 'context-resumed', at: last.clearedAt, resumedAt, sessionId: last.sessionId });
        return { resumed: true, at: last.clearedAt, resumedAt, sessionId: last.sessionId };
      });
    },

    /**
     * Compact the chat's context: a turn of its own whose prompt is `/compact`,
     * which Claude Code runs headless as its own compaction of the resumed
     * session (a `compact_boundary` event, then a summary as the session's
     * next context). Never queued and never live: refused unless the chat is
     * idle with a session. Its turn-start says `compact`, so the browser
     * draws a divider instead of a bubble.
     */
    async compact({ chatKey, cwd, projectId, project, workstream, workstreamId, permissionMode, paneProbe, model, backend, fastModel, context, models, toolSearch, backendFallback, engine: requestedEngine, codexGateway, orchestrator, genUiPrompt, genUiHint, agentsPanel, brokerMcp: sentMcp, ownerTurn, unattended, automationRun, isolatedCompact }) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      if (clearing.has(chatKey)) throw new Error('chat-clearing: this chat is being stopped');
      if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('cwd must be absolute');
      const onBackend = backendOf({ backend, model, fastModel, context, models, toolSearch, backendFallback });
      return oneSendAtATime(chatKey, async () => {
        await releaseT3(chatKey, workstream);
        if (paneProbe === 'claude' || paneProbe === 'codex' || paneProbe === 'shell' || paneProbe === 'other' || paneProbe === 'unknown') applyPane(chatKey, paneProbe);
        if (starting.has(chatKey) || stillRunning(activeFor(chatKey))) throw new Error('chat-busy: a turn is running');
        if (separateHeld(chatKey).length) throw new Error('chat-busy: messages are waiting to be sent');
        if (resumeHolds.has(chatKey) || paneBlocks(chatKey)) throw new Error('terminal-holds: the agent pane has this session');
        const { sessionId, engine, author, codexVercel, codexFireworks, codexClaude } = readState(chatKey);
        if (engine === 'codex' && (codexClaude || isClaudeCodexProfile(model))) {
          throw new Error('engine-refused: manual compact is unavailable on this Codex route');
        }
        if (engine === 'codex' && (codexFireworks ?? null) !== codexFireworksModel(model)) {
          throw new Error('engine-refused: select this session’s Fireworks resource before compacting');
        }
        if (codexFireworks && (ownerTurn !== true || unattended || permissionModeFor(permissionMode) !== TRUSTED_MODE)) {
          throw new Error('engine-refused: Fireworks compact requires an attended Full access owner chat');
        }
        if (!sessionId) throw new Error('nothing-to-compact: this chat has no context yet');
        if (engine === 'codex' && (codexVercel ?? null) !== codexVercelModel(model)) {
          throw new Error('engine-refused: the selected model has no context in this chat yet');
        }
        // A space chat's session (its turns write their author with it): a compact job has none of a space turn's
        // guards (its profile, the guest's paths and tools, the author-scoped resume), so it never resumes one
        // (Bugbot 4637506134). A space session compacts inside its own turns, as Claude Code auto-compacts.
        if (typeof author === 'string') throw new Error('space-refused: a space chat\'s session is compacted only by its own turns');
        if (!engineSpec(engine).canCompact) throw new Error(`engine-refused: a ${engineSpec(engine).label} chat cannot compact`);
        if (engineSpec(requestedEngine).id !== engineSpec(engine).id) throw new Error('engine-refused: the selected engine has no context in this chat yet');
        // chat-compact-unchanged-v1: nobody is watching, and this mode starts Claude with the checkout's hooks, MCP
        // commands and settings. Only the checkout the owner's last attended turn in it ended on: what starts is then
        // what last started with them there. Never run lower instead (its tools would miss the cache), and never on a
        // fingerprint that can't be taken (Security Agent on #2357).
        const unattendedConfig = unattended === true && loadsCheckoutConfig(permissionModeFor(permissionMode));
        let plan = null;
        if (unattendedConfig) {
          // chat-compact-isolated-v1 isolates a Claude Code session on the box's own Claude: a model backend's
          // --settings are its launch-settings', read from the box user's file, and another engine has config of its
          // own. The orchestrator compacts neither unattended (idleCompaction.ts), and the box never does either.
          if (onBackend || !engineSpec(engine).claudeCode) throw new Error('unattended-refused: only a Claude session on this box\'s own Claude is compacted in Full access with nobody watching');
          // Where it goes is the orchestrator's word, and only where the owner's settings agree (isolatedCompactPlan).
          plan = isolatedCompactPlan(ownerSettingsEnv(home), env, isolatedCompact, { onBedrock: claudeOnGateway(home, env), helper: ownTokenHelper() });
          if (plan.refused) throw new Error(`unattended-refused: ${plan.refused}, so it isn't compacted in Full access with nobody watching`);
          await checkoutNotes.get(chatKey);
          if (!sameCheckout(readJson(checkoutFile(chatKey), null), cwd, await fingerprintCheckout(cwd).catch(() => null))) {
            throw new Error("checkout-changed: the checkout changed since the owner's last turn here, so it isn't compacted with nobody watching");
          }
        }
        const job = {
          chatKey, cwd, text: COMPACT_PROMPT, compact: true,
          projectId: String(projectId || ''), workstream: String(workstream || 'main'),
          workstreamId: workstreamId != null ? String(workstreamId) : null,
          // The run's own system prompt (its strict MCP config), so the compact matches its
          // turns' bytes and reads their warm cache (confinedAutomation in startTurn).
          ...(automationRun === true ? { automationRun: true } : {}),
          ...(typeof project === 'string' && project ? { project } : {}),
          permissionMode: permissionModeFor(permissionMode),
          ...(engine === 'codex' ? { engine, codexGateway, model: codexModelArg(model), ...(codexFireworks && validFireworksContext(context) ? { context } : {}) } : { model: onBackend ? onBackend.model : claudeModelArg(model) }),
          ...(onBackend ? { backend: onBackend } : {}),
          // The session's own system prompt and tools, as its sends have them (sendMessage): another would miss its
          // cache (Devin on #2357, #2359). Codex opens the thread under its normal broker configuration before
          // the native compact request. This grants neither interactive questions nor owner actions during compact;
          // Claude's compact fields alone would be refused for an orchestrator skill it never reads.
          ...(engine === 'codex'
            ? { ownerTurn: ownerTurn === true && unattended !== true, unattended: unattended === true, requireFullPolicy: !!codexFireworks, brokerMcp: brokerMcp.brokerMcpOf(sentMcp) }
            : compactPromptFields({ orchestrator, genUiPrompt, genUiHint, sentMcp, onBackend, agentsPanel })),
          // chat-compact-isolated-v1: still bypassPermissions, with its session's tools, but none of the box user's or the
          // checkout's startup config: their hooks, apiKeyHelper, status line, plugins and MCP commands are any Full
          // access turn's to write, and nobody is watching this one (Security Agent on #2357). startTurn confines it.
          // Where it sends the session and its telemetry is the orchestrator's word, never that file's (Bugbot on #2357).
          ...(unattendedConfig ? { confinedCompact: true, compactRoutes: { gateway: plan.gateway, otlp: plan.otlp } } : {}),
        };
        return { compacting: true, turnId: await startTurn(job), ...(unattendedConfig ? { checkoutUnchanged: true } : {}), ...(job.confinedCompact ? { isolated: true } : {}) };
      });
    },

    /**
     * Stop the running turn (SIGINT, then SIGTERM, then SIGKILL) and drop the
     * queue. The dropped messages are answered and sent as a `queue-dropped`
     * event, so every open view takes their queued bubbles down. The wrapper
     * sees `interrupted` and does not report that stop as a runner error.
     * scope 'turn' on a live turn stops only Claude's current work instead
     * (interruptTurn); the answer's scope says which stop was made.
     */
    /**
     * chat-permission-answer: the person's Allow or Deny for what the chat's running turn asked (chat-approvals.js).
     * Only that turn's own request takes it, once; the orchestrator checked it is the session's owner (routes/chat.ts).
     * `reason`: no-turn (that turn isn't running: over, or another one), no-approval, expired (its time was up, so the
     * turn denies it), answered (the first answer stood), closed (the turn settled it first: a stop, a withdrawal).
     */
    /**
     * No prompts was turned off for a chat (the orchestrator's chat-review-bypass-off): a message already queued with
     * its grant asks instead, and its turn says why (Security Agent, #1925). A running turn goes on as it started.
     */
    reviewBypassOff(chatKey, at) {
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      // `at` is the orchestrator's clock, as each grant's reviewBypassCheckedAt is: nothing else compares with them.
      if (!Number.isFinite(at)) throw new Error('chat-review-bypass-off needs the time No prompts was turned off');
      // One mark, read as each turn settles: wherever a message with an older grant waits (the queue, a live turn's
      // inbox, a send still on its way in), its turn asks instead (Bugbot and Devin, #1925).
      ensureRoot();
      writeJson(bypassOffFile(chatKey), { at });
      return { ok: true };
    },

    /**
     * chat-question-answer: the person's answers to what the chat's running Codex turn asked (chat-questions.js), or
     * null for a skip. Only the owner's own turn may have asked (codexAsksPerson): a sharee's took its answers from
     * nobody, so an answer to it leaks the owner's words into the sharee's turn. Reasons as answerApproval's, and
     * bad-answer for answers that don't fit the questions.
     */
    async answerQuestion(chatKey, { turnId, id, answers } = {}) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      const t = activeFor(chatKey);
      if (!stillRunning(t) || typeof turnId !== 'string' || t.meta.turnId !== turnId) return { answered: false, reason: 'no-turn' };
      // Defense in depth behind codexAsksPerson: a sharee's turn never asked, so nothing waits for this answer.
      if (t.meta.ownerTurn !== true) return { answered: false, reason: 'no-question' };
      const r = chatQuestions.answerQuestion(t.dir, id, answers === null ? null : answers, { now });
      if (r !== 'ok') return { answered: false, reason: r };
      log(`[CHAT] ${chatKey} turn ${turnId}: question ${id} ${answers === null ? 'skipped' : 'answered'} by the person`);
      return { answered: true };
    },

    async answerApproval(chatKey, { turnId, id, allow, answeredBy } = {}) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      const t = activeFor(chatKey);
      if (!stillRunning(t) || typeof turnId !== 'string' || t.meta.turnId !== turnId) return { answered: false, reason: 'no-turn' };
      if (typeof allow !== 'boolean') return { answered: false, reason: 'no-approval' };
      // Who answered (the orchestrator says: the owner, or a chat member with Can approve), for the answer's event.
      const by = chatSender.answeredByOf(answeredBy);
      const r = chatApprovals.answerApproval(t.dir, id, allow, { now, ...(by ? { answeredBy: by } : {}) });
      if (r !== 'ok') return { answered: false, reason: r };
      log(`[CHAT] ${chatKey} turn ${turnId}: approval ${id} ${allow ? 'allowed' : 'denied'} by ${by && by.role === 'member' ? `member ${by.userId}` : 'the person'}`);
      return { answered: true };
    },

    async interrupt(chatKey, { scope, sendId } = {}) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      if (sendId !== undefined) return stopSend(chatKey, sendId);
      const t = activeFor(chatKey);
      // The pane holds the session and no runner turn is going. Claude in
      // the terminal keeps working; the parked queue stays for when it leaves.
      if (paneBlocks(chatKey) && !stillRunning(t)) {
        return { interrupted: false, held: true, dropped: [] };
      }
      bumpStops(chatKey);
      // A goal command still unread in the turn's inbox never reached it: its eager authorization goes back before
      // the drop (above). Read ({}.accepted) commands are not in the inbox and stay applied.
      if (t) restoreDroppedGoalAuth(t);
      // Held automatic sends are the owner's to stop too: dropped here as any queued one is, so a later Clear cannot
      // start a notice they stopped (Devin, #2421).
      const queued = [...(t ? drainInbox(t) : []), ...readQueue(chatKey), ...readHeld(chatKey)];
      const texts = queued.map(job => job.text);
      // What each one carried besides its text: the references to its images (kept on this box, so the browser can show
      // them and send them again). Parallel to `texts`, whose shape older browsers read.
      const messages = queued.map(job => ({ text: job.text, ...(Array.isArray(job.images) && job.images.length ? { images: job.images } : {}) }));
      dropped(queued);
      if (!stillRunning(t)) {
        if (texts.length) { writeQueue(chatKey, []); writeHeld(chatKey, []); parked.delete(chatKey); }
        return { interrupted: false, dropped: texts.length ? texts : [], droppedMessages: messages };
      }
      writeQueue(chatKey, []);
      writeHeld(chatKey, []);
      parked.delete(chatKey);
      if (texts.length) emit(t.meta, t.meta.turnId, null, { type: 'queue-dropped', texts });
      const turnStop = scope === 'turn' && !t.cancelled && !t.starting
        ? t.meta.engine === 'codex' ? await (t.codexInterrupt ??= interruptCodex(t).finally(() => { delete t.codexInterrupt; })) : engineSpec(t.meta.engine).claudeCode && t.meta.live === true && interruptTurn(t)
        : false;
      if (turnStop === 'idle') return { interrupted: false, scope: 'turn', dropped: texts, droppedMessages: messages };
      if (turnStop) return { interrupted: true, scope: 'turn', dropped: texts, droppedMessages: messages };
      try { await signalStop(t); } catch { /* the pid escalation still runs; the wrapper writes the exit */ }
      return { interrupted: true, scope: 'all', dropped: texts, droppedMessages: messages };
    },

    /**
     * Whether the chat's turn is running, and nothing else (chat-status-v1).
     * A browser with no frame for a while asks this to settle a turn-end it
     * missed; reading the transcript for it (`history`) costs the box the
     * whole read. It must answer what history's `running` answers: a live
     * turn, or one whose checkout inspect has begun (`starting`).
     */
    async status(chatKey) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      return { running: stillRunning(activeFor(chatKey)) || starting.has(chatKey) };
    },

    /**
     * The chat's session id, its finished turns from Claude's session file,
     * and the turn still running replayed from its own log (every line with
     * its seq), so a browser that missed frames catches up exactly.
     * `after` is the cursor a previous reply gave: when it still matches,
     * `entries` holds only what was appended since (delta), not the whole
     * tail, and `cursor` says where to resume. A cursor that no longer
     * matches (another session, a rewrite, a compaction, another run)
     * answers with a whole read, as the first open does.
     *
     * The reply quotes historyVersion, and a browser that quotes it back is
     * answered `notModified` with the copy it holds. So any change to what
     * this returns for unchanged files must bump HISTORY_VERSION_SCHEMA:
     * nothing else about the code that builds the reply reaches the digest.
     *
     * `bytesRead`/`bytesKept` are the session tail's bytes read and kept, so
     * the orchestrator's chat-history span can size a load
     * (docs/agents/observability.md, "Chat loads").
     */
    async history(chatKey, opts = {}) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      const { sessionId, engine, t3 } = await fillT3Session(chatKey);
      const onSpec = engineSpec(engine);
      const earlier = readEarlier(chatKey);
      const undone = readUndone(chatKey);
      const runningTurn = activeFor(chatKey);
      const live = stillRunning(runningTurn) ? runningTurn : null;
      // A turn that died still has to be replayed after exit is written, or a
      // reload replaces the error with the transcript and the notice is gone.
      // A turn that finished normally is the transcript alone.
      const replay = live || lostTurn(chatKey, runningTurn);
      const version = historyVersion(chatKey, { sessionId, engine, t3, checkoutReady: opts.checkoutReady, earlier, live, replay });
      // The caller holds this reply already: say so instead of reading the
      // transcript and sending megabytes back (chat-history-version-v1).
      if (typeof opts.sinceVersion === 'string' && opts.sinceVersion === version) {
        return {
          version, notModified: true, sessionId, ...engineTag(engine),
          running: Boolean(live) || starting.has(chatKey),
          ...(t3 ? { t3: { threadId: t3.threadId } } : {}),
        };
      }
      const file = sessionId ? transcriptOf(engine, sessionId) : null;
      // The tail is whole lines, a line with large images shrunk to references before it counts.
      const prefix = Boolean(replay && file && Number.isInteger(replay.meta.transcriptBytes));
      // A turn on another engine that hasn't named its own session yet (meta.replaces): the chat's session is still
      // the one before it, all of it earlier than the turn.
      const before = Boolean(replay && replay.meta.replaces && replay.meta.replaces.sessionId === sessionId);
      // One that has named its own (an engine switch's, or a Devin load that failed and started anew): nothing in
      // that session is from before the turn, whatever offset the turn measured on the session it was given.
      const renamed = Boolean(replay && replay.meta.replaces && !before);
      // Whether the entries below are everything in the file up to where the read stopped: only then can a browser
      // that has them all be sent just what came after.
      const whole = !replay || (prefix && !before && !renamed);
      const end = prefix ? replay.meta.transcriptBytes : Infinity;
      // read.cut: the tail or the entry cap left older lines out. read.end: the
      // byte offset just past the newest line read, where a delta resumes from.
      // A bounded first page keeps the newest lines and leaves older ones, so
      // read.end is the same file end a page-less read would have found.
      let read = {};
      // Only an engine that pages history (pagesHistory) bounds its first
      // page: with no chat-history-before, entries left out would be lost.
      const pageEntries = onSpec.pagesHistory ? HISTORY_FIRST_ENTRIES : HISTORY_MAX_ENTRIES;
      const pageBytes = onSpec.pagesHistory ? HISTORY_FIRST_BYTES : HISTORY_MAX_BYTES;
      const shrink = shrinkEvent(chatKey, sessionId, onSpec.claudeCode || onSpec.runnerTranscript);
      const keeps = onSpec.claudeCode ? isHistoryLine : null;
      const entriesOf = (jsonl, max, report, events) => (onSpec.claudeCode
        ? historyEntries(jsonl, max, { report, ...(events ? { events } : {}) })
        : headless[onSpec.id].historyEntries(jsonl, max, { report })).map(e => images.stripEvent(chatKey, e));
      const at = whole && file ? parseDeltaCursor(opts.after) : null;
      const resumed = Boolean(at && at.sessionId === sessionId
        && at.offset <= end
        && at.undone === stateHash(undone) && at.earlier === stateHash(earlier)
        && cursorBoundaryHolds(file, at));
      let delta = false;
      let entries;
      let turn = null;
      if (resumed) {
        read = {};
        const jsonl = historyForward(file, { start: at.offset, end, maxBytes: HISTORY_MAX_BYTES, shrink, keeps, report: read });
        // The delta is capped exactly as a whole read is: a backlog too big for one reply in bytes or entries is
        // a whole read's job, which is bounded and re-marked by capHistory.
        if (!read.cut) {
          entries = entriesOf(jsonl, HISTORY_MAX_ENTRIES, read);
          // A tool body cut to a head and a reference is never re-sent whole in a
          // delta: the browser holds it already (chat-tool-result-v1). The reader
          // shrinks the large lines; this catches the smaller ones.
          if (onSpec.claudeCode || onSpec.runnerTranscript) entries = trimToolResults(entries, sessionId);
          delta = !read.cut;
          // A replay's delta still carries the running turn's log whole, so the
          // browser draws the turn rather than the gap it would have replaced.
          if (replay) turn = await eventsFromLog(replay.dir, replay.meta.turnId, chatKey);
        }
      }
      if (!delta) {
        read = {};
        // Read with fs.promises (the agent's event loop keeps running), and from
        // the cache: a poll of an unchanged transcript parses nothing, and the
        // lines are parsed once here rather than again by historyEntries.
        const tail = file ? await historyTailAsync(file, {
          end,
          maxBytes: pageBytes,
          // The first page of a paging engine is smaller than a paging read: a line over
          // it but under one is left for chat-history-before to start at, not skipped.
          pageMax: HISTORY_MAX_BYTES,
          // A page of only dividers has nothing older to page from (pageAnchor).
          anchor: onSpec.claudeCode ? pageAnchor : null,
          shrink,
          keeps,
          report: read,
          parsed: true,
          cache: historyCache,
          cacheKey: `${chatKey}\0${file}\0${onSpec.id}`,
        }) : { jsonl: '', parsed: [] };
        const jsonl = tail.jsonl;
        entries = entriesOf(jsonl, pageEntries, read, tail.parsed);
        // The first page carries tool_result heads; the whole bodies load on demand (chat-tool-result-v1).
        if (onSpec.claudeCode || onSpec.runnerTranscript) entries = trimToolResults(entries, sessionId);
        if (replay) {
          if (before) {
            // Whole.
          } else if (renamed || (!prefix && replay.meta.transcriptBytes === null && replay.meta.resumed === false)) {
            // A session's first turn: Claude made the transcript for it, so
            // nothing in it is before the turn. Matching the prompt's words
            // could pick a later message that repeats them.
            entries = [];
          } else if (!prefix) {
            // An older agent's turn, with no offset: its prompt by its words, the last one.
            const ids = Array.isArray(replay.meta.images) ? replay.meta.images.map(r => r && r.id) : [];
            entries = entriesBeforeTurn(entries, replay.meta.text, ids);
          }
          turn = await eventsFromLog(replay.dir, replay.meta.turnId, chatKey);
        }
        if (engine === 'codex' && sessionId && !replay && !entries.some(e => e.subtype === 'codex_context' || e.type === 'context-compacted')) {
          const context = lastCodexContext(chatKey, sessionId);
          if (context) entries.push(context);
        }
        // After the replay's read: a message taken in since is left out here
        // rather than drawn twice, once replayed and once queued. One listing of
        // the inbox for both, so a message claimed meanwhile is in one of them.
        if (sessionId) entries = withUndone(entries, sessionId, undone);
        // more: older entries were left out, which chat-history-before pages in.
        const cut = { more: onSpec.pagesHistory && entries.length > 0 && Boolean(read.cut) };
        // A cut tail leaves older lines of this session out: earlier sessions' entries would skip them.
        if (earlier.length) {
          // An entry the page already holds above them is one paging can start from.
          const newer = entries.some(e => e && typeof e.uuid === 'string' && e.type !== 'context-cleared' && e.type !== 'context-compacted');
          entries = [...(await earlierEntries(chatKey, earlier, read.cut ? 0 : pageBytes - Buffer.byteLength(jsonl), undone, cut, newer, onSpec.pagesHistory)), ...entries];
        }
        if (entries.length > pageEntries) cut.more = true;
        entries = capHistory(entries, pageEntries);
        read.incomplete = !cut.more && Boolean(read.cut) || !onSpec.pagesHistory && cut.more;
        if (!onSpec.pagesHistory) cut.more = false;
        // A delta's entries need no undone markers (the cursor's hash says the clears
        // did not change) and no earlier sessions (its hash says those did not either).
        read.more = cut.more;
      }
      // Where the entries just read end: what a browser that has them all can be
      // sent after. Never the running turn's cut (`end`), which is past what was
      // read, but where the read itself got to; and set for a delta too, so each
      // delta reply moves the cursor on and the next one starts from there.
      const join = whole && file && Number.isInteger(read.end) ? read.end : null;
      const names = live ? inboxNames(live) : [];
      // The inbox's entries, delivered to the running turn (taken) or waiting unread in it, are marked
      // `inbox`: the queue edit refuses them as taken, and the browser hides its pencil and trash there.
      // `queued` keeps its own count — taken inbox plus the queue file, an unread inbox message not in it
      // (Claude was given it, but has not taken it in).
      const inboxJobs = live ? [...untakenInbox(live, names).map(e => e.job), ...waitingInbox(live, names).map(e => e.job)].map(j => ({ ...j, inbox: true })) : [];
      const queuedJobs = readQueue(chatKey);
      const waitingJobs = [...(live ? waitingInbox(live, names).map(e => e.job) : []), ...queuedJobs];
      const queued = waitingJobs.length;
      // Which of those carry a send id (chat-send-ids.js), in the order they'll be taken (a Codex steer in the inbox
      // before the queue): a viewer tells which of its own sends still wait by these, where `queued` only counts
      // them (the ask tab's held sends). Read as a set, not by position.
      const queuedSendIds = waitingJobs.filter(j => j && sendIds.isSendId(j.sendId)).map(j => j.sendId);
      // liveInput: a message sent while the running turn runs goes into it (chat-live-v1).
      // starting: a turn whose checkout inspect has begun is running for a resume.
      return {
        version, sessionId, ...engineTag(engine), running: Boolean(live) || starting.has(chatKey), liveInput: Boolean(live) && readsInput(live),
        goal: await sessionGoal(engine, sessionId),
        queued, queuedSendIds, waiting: waitingMessages([...inboxJobs, ...queuedJobs]), parked: parked.has(chatKey), entries, more: delta ? false : read.more,
        // A delta's `more` says nothing of older lines; the browser learns whether they can be paged at all here.
        pagesEarlier: onSpec.pagesHistory,
        ...(read.incomplete && { historyIncomplete: true }),
        // The session tail's bytes: read from the JSONL, and kept after shrinking and skipping (an older agent sends neither).
        bytesRead: read.raw ?? 0, bytesKept: read.kept ?? 0,
        turn, turns: readTurns(chatKey),
        headings: toolGroupHeadings.readHeadings(headingsFile(chatKey)),
        // A Restart (chat-handoff.js): the handoff this session started from (its card, at the top), and where this
        // one continued (its last line, and the composer's note).
        ...handoffFields(chatKey),
        ...(delta ? { delta: true } : {}),
        ...(Number.isInteger(join) ? { cursor: deltaCursor(sessionId, join, tailHash(file, join), undone, earlier) } : {}),
        // The last turn ran the review tier or No prompts: not read-only. And what the chat's
        // last turn with approvals ran (`asking` in the tier file), once one has: a member's view reads it.
        ...tierReply(readJson(tierFile(chatKey), {})),
        // The desktop app's thread holds the session (claimT3): a send here takes it back first.
        ...(t3 ? { t3: { threadId: t3.threadId } } : {}),
      };
    },

    /**
     * The history entries before the entry whose uuid is `before`, oldest
     * first: the current session's, then each session a clear left (with the
     * `context-cleared` line after it), at least HISTORY_PAGE_LINES lines
     * and starting where a turn starts, within HISTORY_MAX_BYTES. `done`
     * once they reach the chat's first entry, or `before` is in none of them.
     * `cursor` says where the page's first entry is, so the next page reads
     * back from there instead of searching for its uuid; one that no longer
     * points at `before` is ignored.
     */
    async historyBefore(chatKey, before, cursor) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      if (typeof before !== 'string' || !USER_UUID_RE.test(before)) throw new Error('bad before');
      // A chat just cleared has no session yet, and its earlier sessions still page.
      const { sessionId, engine } = await fillT3Session(chatKey);
      if (!engineSpec(engine).pagesHistory) return { entries: [], done: true };
      const undone = readUndone(chatKey);
      const sessions = [{ sessionId, clearedAt: null, engine: readState(chatKey).engine }, ...readEarlier(chatKey).reverse()];
      // What it pages is Claude-shaped: Claude's transcript, or the one the turn wrapper keeps (runnerTranscript).
      const pageable = s => {
        const spec = engineSpec(s.engine);
        return spec.claudeCode || spec.runnerTranscript ? transcriptOf(spec.id, s.sessionId) : null;
      };
      const at = parseHistoryCursor(cursor);
      let from = 0;
      // A turn still running (or lost) ends the session's history where it began,
      // as history() reads it: the search for `before` starts there, not past the turn.
      const runningTurn = activeFor(chatKey);
      const replay = stillRunning(runningTurn) ? runningTurn : lostTurn(chatKey, runningTurn);
      const liveEnd = replay && sessionId && Number.isInteger(replay.meta.transcriptBytes) ? replay.meta.transcriptBytes : Infinity;
      let end = Infinity;
      if (at) {
        const i = sessions.findIndex(s => s.sessionId === at.sessionId);
        const file = i >= 0 ? pageable(sessions[i]) : null;
        if (file && uuidAt(file, at.start) === before) { from = i; end = at.start; }
      }
      const pages = [];
      const starts = new Map();
      let found = false;
      let maxBytes = HISTORY_MAX_BYTES;
      let maxLines = HISTORY_PAGE_LINES;
      // The search for `before` reaches as far as history() reads: RAW_MAX_BYTES
      // of each session file, and past one only when that covered it whole (a cut
      // read shows the sessions before it as dividers alone). So an unknown uuid
      // costs no more than one history read; the page read after it has a budget of its own.
      let readLeft = RAW_MAX_BYTES;
      // A queued entry's `uuid` is its live source uuid; `anchor` is the transcript line paging starts from.
      const pageUuid = e => (e && typeof e.anchor === 'string' ? e.anchor : e && e.uuid);
      const page = done => {
        const entries = pages.flat();
        // As the browser's firstUuid picks it: the oldest entry with a uuid, dividers aside.
        const first = entries.find(e => e && typeof pageUuid(e) === 'string' && pageUuid(e) && e.type !== 'context-cleared' && e.type !== 'context-compacted');
        const st = first ? starts.get(pageUuid(first)) : null;
        return { entries, done, ...(st ? { cursor: `${st.sessionId}:${st.start}` } : {}) };
      };
      for (let i = from; i < sessions.length; i++) {
        const s = sessions[i];
        const file = pageable(s);
        if (found && s.clearedAt) pages.unshift([{ type: 'context-cleared', at: s.clearedAt, ...(s.engineSwitch && { engineSwitch: s.engineSwitch }) }]);
        if (!file) continue;
        const pinned = i === from && end !== Infinity;
        // A newer session read for this page may already have kept an entry paging
        // can start from: stopping here then still leaves the browser somewhere to
        // page from, and the skipped line is reached with a page's own budget.
        const newer = pages.some(p => p.some(e => e && typeof pageUuid(e) === 'string' && e.type !== 'context-cleared' && e.type !== 'context-compacted'));
        // `maxBytes` is what the page has left after the sessions before this one: a line
        // over it but under a page's budget stops the read, and the next page starts there.
        const read = historyBefore(file, { before: found || pinned ? null : before, end: pinned ? end : i === 0 ? liveEnd : Infinity, maxBytes, pageMax: HISTORY_MAX_BYTES, pageNewer: newer, maxLines, rawMax: RAW_MAX_BYTES, readMax: readLeft, startsTurn, keeps: isHistoryLine, anchor: engineSpec(s.engine).claudeCode ? pageAnchor : null, shrink: shrinkEvent(chatKey, s.sessionId, true) });
        readLeft -= read.read;
        if (!read.found) {
          // Out of budget before finding `before`: not proof it is in no session.
          if (read.raw > RAW_MAX_BYTES) return page(false);
          continue;
        }
        found = true;
        for (const [uuid, start] of read.starts) starts.set(uuid, { sessionId: s.sessionId, start });
        maxBytes -= Buffer.byteLength(read.jsonl);
        maxLines -= read.jsonl ? read.jsonl.split('\n').length - 1 : 0;
        const entries = trimToolResults(historyEntries(read.jsonl, Infinity).map(e => images.stripEvent(chatKey, e)), s.sessionId);
        pages.unshift(withUndone(entries, s.sessionId, undone));
        if (!read.complete) return page(false);
        if (maxBytes <= 0) return page(i === sessions.length - 1);
        maxLines = Math.max(1, maxLines);
      }
      return page(true);
    },

    /**
     * A tool_result's whole body (chat-tool-result-v1): the one trimToolResults
     * left a head of, read back from the chat's transcript. Only this chat's
     * own sessions (its current one, or one a clear left) are read.
     * `found: false` when none of them has that line and call.
     */
    async toolResult(chatKey, { sessionId: asked = null, uuid = null, toolUseId = null } = {}) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      if (!isSessionId(asked)) throw new Error('bad sessionId');
      if (typeof uuid !== 'string' || !USER_UUID_RE.test(uuid)) throw new Error('bad uuid');
      if (typeof toolUseId !== 'string' || !TOOL_USE_ID_RE.test(toolUseId)) throw new Error('bad toolUseId');
      const session = [...readEarlier(chatKey), readState(chatKey)].find(s => s.sessionId === asked);
      if (!session) return { found: false };
      // Only a Claude-shaped transcript can be read back: Claude's own, or the one the wrapper keeps.
      const spec = engineSpec(session.engine);
      if (!spec.claudeCode && !spec.runnerTranscript) return { found: false };
      const entry = entryAt(transcriptOf(spec.id, asked), uuid);
      const part = entry && Array.isArray(entry.message?.content)
        ? entry.message.content.find(p => p && p.type === 'tool_result' && p.tool_use_id === toolUseId)
        : null;
      if (!part) return { found: false };
      // Its images are the box's stored copies, as in history: a Read's picture leaves as a reference.
      const text = toolResultText(images.strip(chatKey, part.content));
      const truncated = text.length > TOOL_RESULT_READ_MAX;
      return { found: true, text: truncated ? text.slice(0, TOOL_RESULT_READ_MAX) : text, chars: text.length, ...(truncated && { truncated: true }) };
    },

    /**
     * The chat's session file from byte `from`, whole lines only, for the
     * orchestrator's copy. `from` counts only when
     * `sessionId` is still the chat's session; otherwise the read starts the
     * current session at 0. `shrunk` when the file is now shorter than `from`;
     * `missing` when it can't be found, which must not read as shrunk: the
     * orchestrator drops its copy of a shrunk session.
     */
    async transcriptRead(chatKey, { sessionId: asked = null, from = 0, maxBytes = TRANSCRIPT_READ_MAX } = {}) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      const state = readState(chatKey);
      // A session the backup asks for that a clear has just left (a handoff clears as its write turn ends, in the same
      // poll that sends the turn-end the backup reads on): still this chat's, so its end is read (Devin, #2322).
      // Only until a new session starts: then the current one is answered, and the backup moves on to it (Bugbot, Devin).
      const left = isSessionId(asked) && !state.sessionId ? readEarlier(chatKey).find(e => e.sessionId === asked) : null;
      const sessionId = left ? asked : state.sessionId;
      const engine = left ? left.engine : state.engine;
      if (!isSessionId(sessionId)) return { sessionId: null };
      const start = asked === sessionId && Number.isSafeInteger(from) && from > 0 ? from : 0;
      // What the orchestrator stores is a Claude-shaped transcript: Claude's own, or the one the turn wrapper keeps
      // for an engine whose store isn't Claude-shaped (runnerTranscript). pi keeps its own session file too, so it
      // names the kept transcript explicitly (headless.pi.storedTranscript).
      const spec = engineSpec(engine);
      const kept = spec.storedTranscript ? headless[spec.id].storedTranscript : null;
      const file = spec.runnerTranscript
        ? transcriptOf(spec.id, sessionId)
        : kept ? kept(sessionId) : findTranscript(home, sessionId);
      if (!file) return { sessionId, from: start, size: 0, data: '', missing: true };
      const limit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? Math.min(maxBytes, TRANSCRIPT_READ_MAX) : TRANSCRIPT_READ_MAX;
      const size = fs.statSync(file).size;
      if (start > size) return { sessionId, from: start, size, data: '', shrunk: true };
      const read = wholeLinesFrom(file, { start, maxBytes: limit });
      return { sessionId, from: start, size: read.size, data: read.data.toString('base64'), ...(read.skipped && { skipped: read.skipped }) };
    },

    /**
     * A subagent's own transcript (chat-subagents-v1): Claude Code's
     * `<session>/subagents/agent-<id>.jsonl` for one of this chat's sessions
     * (its current one, or one a clear left), under any slug
     * (findSubagentTranscript: a rename moves only the session's file), as history
     * entries, with what its `.meta.json` says. Only this chat's sessions,
     * and an id that is a name. `found: false` when none of them has it.
     */
    async subagentHistory(chatKey, agentId) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      if (!isAgentId(agentId)) throw new Error('bad agentId');
      const sessions = [readState(chatKey), ...readEarlier(chatKey).reverse()];
      for (const { sessionId: sid, engine } of sessions) {
        if (!isSessionId(sid)) continue;
        const sub = engine === 'codex'
          ? path.join(runnerTranscripts('codex'), sid, 'subagents', `agent-${agentId}.jsonl`)
          : engine === 'claude' ? findSubagentTranscript(home, sid, agentId) : null;
        if (!sub || !fs.existsSync(sub)) continue;
        const dir = path.dirname(sub);
        const jsonl = historyTail(sub, { maxBytes: HISTORY_MAX_BYTES, shrink: e => images.stripEvent(chatKey, e) });
        const entries = historyEntries(jsonl, HISTORY_MAX_ENTRIES, { sidechain: true }).map(e => images.stripEvent(chatKey, e));
        const meta = readJson(path.join(dir, `agent-${agentId}.meta.json`), null);
        return {
          found: true, sessionId: sid, entries,
          ...(meta && typeof meta === 'object' && {
            meta: {
              ...(typeof meta.agentType === 'string' && { agentType: meta.agentType }),
              ...(typeof meta.description === 'string' && { description: meta.description }),
              ...(typeof meta.toolUseId === 'string' && { toolUseId: meta.toolUseId }),
              ...(typeof meta.finished === 'boolean' && { finished: meta.finished }),
            },
          }),
        };
      }
      return { found: false, entries: [] };
    },

    /**
     * Write a session the orchestrator stored onto this box
     * (chat-session-restore), so the chat's next turn
     * resumes it here. The JSONL comes in pieces from 0 into a partial file;
     * the last piece (`done`) makes it the chat's session, at this boot, and
     * puts it where that engine reads it. A Claude chat's transcript goes
     * where Claude Code keeps sessions for this cwd. A pi chat's stored copy
     * is Claude-shaped too, but pi reads its own store, so it is also written
     * there as pi's session file (piSessionFromClaude) and recorded as the
     * chat's pi session: the next turn's `--session-id` takes it up. Only for
     * a chat with no session of its own on this box and nothing running or
     * queued, on the same chain as sends. A restore asked again once done
     * answers done. A piece that is not where the partial file ends is
     * refused with the size it has (`expected`).
     */
    async restoreSession(chatKey, { sessionId, cwd, from, data, done, engine: storedEngine = null } = {}) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      if (!isSessionId(sessionId)) throw new Error('bad sessionId');
      if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new Error('cwd must be absolute');
      if (!Number.isSafeInteger(from) || from < 0) throw new Error('bad offset');
      if (typeof data !== 'string') throw new Error('data must be base64');
      // The stored copy is Claude-shaped whichever engine made the chat (transcriptRead). pi can resume from it in
      // pi's own store; another engine's store can't take it, so it goes into Claude's as before (an older
      // orchestrator sends no engine, and that restore stays Claude's too).
      const engine = storedEngine === 'pi' ? 'pi' : 'claude';
      return oneSendAtATime(chatKey, async () => {
        const state = readState(chatKey);
        const placed = engine === 'pi' ? findPiSession(home, sessionId) : findTranscript(home, sessionId);
        if (state.sessionId === sessionId && placed) return { restored: true, sessionId, size: fs.statSync(placed).size };
        // The same session recorded but not in place is this restore cut off after recording it (below): it carries on.
        if (state.sessionId && state.sessionId !== sessionId) throw new Error('chat-has-session: this chat already has a session on this box');
        if (activeFor(chatKey) || starting.has(chatKey) || readQueue(chatKey).length) throw new Error('chat-busy: a turn is running or queued');
        if (placed) throw new Error('session-exists: that session is already on this box');
        // A pi chat's partial is the turn wrapper's kept copy too (chat-turn.js createTranscriptTee), so it waits where
        // that copy lives and is moved beside pi's own session on the last piece.
        const dir = engine === 'pi' ? runnerTranscripts('pi') : path.join(home, '.claude/projects', slugForCwd(cwd));
        const part = path.join(dir, `.${sessionId}.jsonl.restore`);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        let size = 0;
        try { size = fs.statSync(part).size; } catch { /* nothing written yet */ }
        if (from !== 0 && from !== size) return { restored: false, expected: size };
        const piece = Buffer.from(data, 'base64');
        if (from === 0) fs.writeFileSync(part, piece, { mode: 0o600 });
        else fs.appendFileSync(part, piece);
        size = from + piece.length;
        if (done !== true) return { restored: false, size };
        // Recorded before its files go into place: a file in place with no chat recording it is another
        // chat's (session-exists above), so the other order would leave a restore cut off between the two
        // refused for good.
        writeState(chatKey, { sessionId, cwd, engine });
        if (engine === 'pi') {
          // The stored copy the orchestrator pulls is the turn wrapper's (headless.pi.storedTranscript), so it goes
          // there byte for byte, and pi's own store gets the same conversation in pi's shape. The kept copy goes
          // first: a retry whose pi file is missing still finds the partial and finishes both.
          const raw = fs.readFileSync(part);
          writeFileAtomic(path.join(dir, `${sessionId}.jsonl`), raw);
          const piDir = path.join(home, '.pi/agent/sessions', piSessionSlug(cwd));
          fs.mkdirSync(piDir, { recursive: true, mode: 0o700 });
          const piFile = path.join(piDir, `${new Date(now()).toISOString().replace(/[:.]/g, '-')}_${sessionId}.jsonl`);
          writeFileAtomic(piFile, piSessionFromClaude(raw.toString('utf8'), { sessionId, cwd, now: () => new Date(now()) }));
          fs.rmSync(part, { force: true });
        } else {
          fs.renameSync(part, path.join(dir, `${sessionId}.jsonl`));
        }
        const boot = bootNow();
        if (boot) writeJson(bootFile(chatKey), { boot });
        log(`[CHAT] ${chatKey}: restored session ${sessionId.slice(0, 8)} (${size} bytes) on ${engine}`);
        return { restored: true, sessionId, size };
      });
    },

    /**
     * Open in full UI claims the chat before typing the resume. A turn that
     * is running, or whose start has begun (including the checkout inspect
     * before the process exists), is not claimed: that turn owns the session.
     * A pane already marked `owns` is not claimed again: the first resume was
     * typed and Claude has not been seen yet, so a second line would land in
     * it. `seen` is not that refusal — a shell probe with `seen` means Claude
     * already left. Otherwise a queued job stays queued until releaseResume.
     *
     * The claim runs on the same chain as sendMessage, so a send cannot start
     * or deliver while this inspects, and this cannot take the pane between
     * a send's probe and its settle. The hold is still taken only after the
     * inspect: several git calls can outlast the 15s claim RPC, and a hold
     * taken first would leak if that RPC died before release.
     *
     * `line` is the only thing to type: the launcher path. The script is the
     * same permission surface a turn would use. It cds to this cwd when the
     * cwd is one this runner may name, trusted or confined, and the transcript
     * is rehomed there first when the recorded one differs. Without a cwd the
     * script does not cd and the transcript stays put. The line never
     * contains the flags.
     */
    async claimResume(chatKey, opts = {}) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      // Answer at once while a turn is already coming up. Waiting out that
      // turn on the send chain would hold the claim RPC for the whole start.
      if (starting.has(chatKey) || stillRunning(activeFor(chatKey))) return { claimed: false, running: true };
      return oneSendAtATime(chatKey, async () => {
        if (starting.has(chatKey) || stillRunning(activeFor(chatKey))) return { claimed: false, running: true };
        // The previous resume typed and Claude has not been seen. A second
        // claim would type the launcher into that Claude.
        if (readState(chatKey).pane === 'owns') return { claimed: false, running: true };
        // The desktop's thread gives the session up first, as for a send; while it runs a turn, so does this.
        try { await releaseT3(chatKey, opts.workstream); } catch { return { claimed: false, running: true }; }
        const { sessionId, engine, codexFireworks, codexClaude } = readState(chatKey);
        if (opts.engine === 'codex' && (codexFireworks || codexFireworksModel(opts.model) || codexClaude || isClaudeCodexProfile(opts.model))) {
          throw new Error('codex-resume-refused: these Codex sessions resume from chat');
        }
        let line = null;
        // Set only when the launcher will cd there. Claude looks the session
        // up under that cwd's slug, so a rename has to move the transcript
        // first, the same way startTurn does. A launcher with no cwd does
        // not cd, and must not move the file.
        let rehomeTo = null;
        let onBackend = backendOf(opts);
        // chat-backend-fallback-v1: a defaulted chat whose Fireworks can't start here resumes on Claude (below).
        let fellBack = null;
        const launcher = engineSpec(engine).paneResume;
        if (opts.engine === 'codex') {
          if (launcher !== 'codex' || !THREAD_ID.test(sessionId || '') || !isResumeCwd(opts.cwd)) {
            return { claimed: true, sessionId, line: null };
          }
          const job = { ...opts, chatKey };
          const { mode, facts } = await settleTurnMode(job);
          const codex = headless.codex;
          const refused = codex.notReady(null, mode, { facts, job });
          if (refused) throw new Error(`codex-resume-refused: ${refused}`);
          // Hold the runner before rewriting CODEX_HOME, which a different
          // turn must not be using at the same time.
          if (starting.has(chatKey) || stillRunning(activeFor(chatKey))) return { claimed: false, running: true };
          resumeHolds.add(chatKey);
          try {
            const { home: codexHome, ergoProxy } = await codex.prepare(mode, job);
            line = codexResumeLaunch({ home, stateDir, chatKey, sessionId, bin: codexPath(), cwd: opts.cwd, codexHome, files: opts.files, project: opts.project, workstream: opts.workstream, ergoProxy });
          } finally {
            resumeHolds.delete(chatKey);
          }
        } else if (sessionId && launcher === 'claude') {
          const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : null;
          let mode = UNTRUSTED_MODE;
          if (cwd) {
            let facts;
            try { facts = await inspectCheckout(cwd); }
            catch { facts = { repo: true, unreadable: true }; }
            mode = turnModeFor(opts.permissionMode, facts);
          }
          // A backend that is not ready refuses the claim with its reason, before anything is held, unless the claim
          // carries a fallback (chat-backend-fallback-v1): then the pane resumes on Claude's default, and the claim says so.
          let backendSettingsOf = null;
          if (onBackend) {
            try { backendSettingsOf = await settingsFor(onBackend); } catch (err) {
              if (!onBackend.fallback) throw err;
              fellBack = { reason: err.message };
              log(`[CHAT] ${chatKey}: ${onBackend.backend} could not start here, so the resume runs on Claude: ${err.message}`);
              onBackend = null;
            }
          }
          // The pane's resource: the chat's project and workstream, and its kind, a pane's, over the settings' `external`.
          const settings = withTelemetry(onBackend ? backendSettingsOf : withDefaultModel(null, home), await telemetryFor({ project: opts.project, workstream: opts.workstream, kind: 'interactive', cwd, inference: inferenceOf(onBackend) }));
          try {
            const mcp = brokerMcp.turnMcp(home, mode, brokerMcp.brokerMcpOf(opts.brokerMcp), { headersHelper: mcpHeadersHelper, agentConfig }, { loadsCheckoutConfig: loadsCheckoutConfig(permissionModeFor(mode)) });
            const launch = resumeLaunch({ home, stateDir, chatKey, sessionId, mode, bin: bin(), cwd: cwd || undefined, backend: onBackend, settings, appendPrompt: memoryFor.frozenPromptFor(chatKey, sessionId), mcp, files: opts.files });
            line = launch ? launch.line : null;
            if (launch && launch.cwd) rehomeTo = launch.cwd;
          } catch { line = null; }
        }
        // A turn may have started while we inspected. Refuse without holding,
        // and without moving a transcript that turn may be resuming.
        if (starting.has(chatKey) || stillRunning(activeFor(chatKey))) return { claimed: false, running: true };
        if (readState(chatKey).pane === 'owns') return { claimed: false, running: true };
        resumeHolds.add(chatKey);
        try {
          if (rehomeTo && readState(chatKey).cwd !== rehomeTo) {
            rehomeTranscript(home, sessionId, rehomeTo);
            writeState(chatKey, { sessionId, cwd: rehomeTo });
          }
          // From here the pane owns the session, even before the keys land: a
          // shell probe is the line's destination, not Claude having exited.
          writeState(chatKey, { pane: 'owns', paneAt: now() });
        } catch (err) {
          resumeHolds.delete(chatKey);
          throw err;
        }
        return { claimed: true, running: false, sessionId, line, queued: readQueue(chatKey).length, parked: parked.has(chatKey), ...fallbackReport(onBackend, fellBack) };
      });
    },

    /**
     * Drop the claim. park keeps a queue from starting on its own after the
     * pane took the session. seen means waitForClaude found Claude: the claim
     * becomes `seen`, so a shell is Claude having left (/exit) and the start
     * grace does not keep the chat parked. On the send chain, so it cannot
     * flip the pane while a send is still settling.
     */
    async releaseResume(chatKey, opts = {}) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      return oneSendAtATime(chatKey, async () => {
        resumeHolds.delete(chatKey);
        const pane = readState(chatKey).pane;
        if (opts.seen && (pane === 'owns' || pane === 'seen')) {
          writeState(chatKey, { pane: 'seen', paneAt: now() });
        } else if (!opts.park && pane === 'owns') {
          // The keys never went out. Drop the claim taken above unless a probe
          // already saw Claude (that one still holds the session).
          writeState(chatKey, { pane: null, paneAt: null });
        }
        if (opts.park && readQueue(chatKey).length) parked.add(chatKey);
        return { released: true, parked: parked.has(chatKey) };
      });
    },

    /**
     * The desktop app's thread takes the session (POST /api/cli/v1/projects/:id/chat/claim):
     * refused while a runner turn runs, starts or waits in the queue, or the
     * agent pane holds it; otherwise held for the thread, and t3 adopts the
     * chat's session for it, importing the turns the thread doesn't have, so
     * its next turn resumes this session instead of forking it. A chat with
     * no session yet (one the desktop made) is only held: there is nothing to
     * adopt, and the thread's first turn makes the session (fillT3Session).
     * A refused adopt leaves the hold as it was. On the send chain, so no
     * runner turn starts between the checks and the hold.
     */
    async claimT3(chatKey, { threadId, workstream } = {}) {
      await gate;
      if (!isChatKey(chatKey)) throw new Error('bad chatKey');
      if (typeof threadId !== 'string' || !T3_THREAD_RE.test(threadId)) throw new Error('bad threadId');
      if (clearing.has(chatKey)) throw new Error('chat-clearing: this chat is being stopped');
      return oneSendAtATime(chatKey, async () => {
        const state = readState(chatKey);
        // A session the box's own managed routes run is not adopted: a Claude-through-Bedrock PDF session's blocks
        // carry a box-signed reference, and a Fireworks or Claude-proxy Codex session needs the box's gateway and token
        // helper, which the desktop's thread has neither of. claimResume refuses the same Codex routes (review on #2366).
        if (state.claudePdf || state.codexFireworks || state.codexClaude) return { claimed: false, sessionId: state.sessionId };
        if (state.t3 && state.t3.threadId === threadId) return { claimed: true, sessionId: state.sessionId };
        if (starting.has(chatKey) || stillRunning(activeFor(chatKey)) || readQueue(chatKey).length) return { claimed: false, reason: 'chat-running' };
        if (resumeHolds.has(chatKey) || paneBlocks(chatKey)) return { claimed: false, reason: 'terminal-holds' };
        writeState(chatKey, { t3: { threadId, at: now() } });
        if (!state.sessionId) {
          emitHolder(chatKey, workstream, { holder: 't3', threadId, sessionId: null });
          return { claimed: true, sessionId: null };
        }
        let r;
        try { r = await t3s.adopt({ threadId, sessionId: state.sessionId }); } catch { r = { result: 'offline' }; }
        if (r && r.result === 'adopted') {
          log(`[CHAT] ${chatKey} held by desktop thread ${threadId}`);
          emitHolder(chatKey, workstream, { holder: 't3', threadId, sessionId: state.sessionId });
          return { claimed: true, sessionId: state.sessionId };
        }
        writeState(chatKey, { t3: state.t3 ? { threadId: state.t3.threadId, at: now() } : null });
        return { claimed: false, reason: (r && T3_ADOPT_REFUSALS[r.result]) || 't3-offline' };
      });
    },
  };
  return runnerApi;
}

module.exports = {
  CAPABILITIES,
  CHAT_BACKEND_FALLBACK_CAPABILITY,
  backendFallbackOf,
  fallbackReport,
  mainBranchCheckouts,
  contextBreakdownEvent,
  contextBreakdownOf,
  contextUsageEntry,
  mainThreadCost,
  mainThreadUsage,
  autoCompactWindowOf,
  codexCompactLimitOf,
  codexCompactReady,
  codexTooLong,
  codexCompactLimitFor,
  CODEX_BEDROCK_COMPACT_CEILING,
  CODEX_COMPACT_BYTES,
  codexHistoryBytes,
  codexRolloutFile,
  launchWindowOf,
  READ_ONLY_TOOLS,
  capHistory,
  CHECKOUT_PENDING,
  checkoutReady,
  completeLines,
  createChatRunner,
  entriesBeforeTurn,
  findTranscript,
  historyEntries,
  trimToolResults,
  isAgentId,
  isChatKey,
  isSessionId,
  mcpVersionFile,
  parseEvent,
  permissionModeFor,
  checkoutOwnTree,
  ownTreeRefusal,
  STARTUP_CONFIG_PATHS,
  readOnlyFix,
  bornAttestsOwn,
  readOnlyNotice,
  githubSlug,
  isPullRef,
  readCheckoutFacts,
  prepareChatConfigDir,
  compactCredential,
  compactRoutesOf,
  isolatedCompactPlan,
  claudeOnGateway,
  claudeLaunchArg,
  rehomeTranscript,
  resolveClaude,
  slugForCwd,
  splitLines,
  turnArgs,
  turnSessionEnv,
  appendedSystemPrompt,
  genUiReference,
  permissionArgs,
  backendOf,
  backendSettings,
  checkEngine,
  engineOf,
  piLauncherReady,
  piModelArg,
  cursorModelArg,
  cursorTurnArgs,
  cursorConfigDir,
  cursorConfinedHome,
  devinTurnArgs,
  devinChatDirs,
  codexTurnArgs,
  codexTreeRefusal,
  codexWakeAuthorization,
  codexWakeCheckoutIdentity,
  codexAskInstructions,
  engineSwitchNotice,
  codexReadRefusal,
  codexChatHome,
  codexChatPrepare,
  codexToolSearch,
  codexConfig,
  codexAsksPerson,
  codexGatewayArg,
  codexModelArg,
  codexVersion,
  codexVersionOf,
  versionAtLeast,
  resolveCodex,
  CODEX_DRIVER,
  CODEX_FEATURES_OFF,
  CODEX_MIN_VERSION,
  CODEX_AWS_REGION,
  DEFAULT_CLAUDE_TOKEN_HELPER,
  devinNotice,
  resolveDevin,
  DEVIN_DRIVER,
  resolveCursor,
  CURSOR_READ_ONLY_TOOLS,
  piThinkingArg,
  piTurnArgs,
  resolvePi,
  PI_READ_ONLY_TOOLS,
  chatTelemetryEnv,
  inferenceOf,
  askTelemetryOf,
  withTelemetry,
  withDefaultModel,
  resumeLaunch,
  confinedResumeLine,
  parseTurnRecords,
  turnCost,
  turnEnv,
  filesOf,
  PROJECT_FILES_CAPABILITY,
  toolchainDirs,
  EMPTY_MCP_CONFIG,
  askEnv,
  askOfJob,
  turnRecord,
  turnSessionName, AUTO_MODE, askPublishRules, isOpenMode, loadsCheckoutConfig, turnModeFor,
  userPromptUuid,
  PANE_START_GRACE_MS, nextPaneClaim,
  HISTORY_VERSION_SCHEMA, historyVersionDigest,
};
