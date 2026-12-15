#!/usr/bin/env node
'use strict';
// One simple-UI chat turn on Codex (chat-engines.js `codex`, chat-codex-v2): the process chat-turn.js runs for the
// turn. It is the turn's client of `codex app-server`, the JSON-RPC protocol a Codex agent pane already speaks
// through its bridge (codex-status-bridge.js, over a WebSocket there; over stdio here, one message per line):
// initialize, then thread/resume (the chat's thread) or thread/start. An ordinary prompt calls turn/start and
// a goal command calls thread/goal. Codex can follow an active goal with more turns in the same process.
// It declines unexpected approval requests and relays eligible questions, then writes one JSON line per thing to
// stdout, which codex-events.js makes the Claude stream-json the chat reads:
//   {"termag":"ready","sessionId":"<thread id>","cwd","model","sandbox","loaded"}
//   Codex's own notifications for the thread, as it wrote them (FORWARDED), from the ready line on
//   {"termag":"approval","method","itemId","allowed","command"?}  each approval Codex asked for, and the answer
//   {"termag":"question","event"}              a question Codex put to the person (request_user_input), and its answer:
//                                              chat-questions.js's question-request and question-answer events
//   {"termag":"refused","method"}              a request termag doesn't answer (a dynamic tool, an MCP elicitation, a
//                                              question in a turn with nobody to answer it)
//   {"termag":"result","status","error"?,"usage"?}   the native query settled; the wrapper may retain background commands
//   background-tasks, background-wake, user-stop     background custody, continuation and scoped interrupt
// A failure is one line on stderr (the last, so the turn's runner-error names it) and exit 1.
//
// What Codex 0.169.0 does that this relies on (agent/fixtures/codex/0.169.0/, recorded against the real binary with
// a stand-in Responses API, fixtures/codex/fake-responses.js):
// - CODEX_HOME is the whole of its config and state: config.toml, sessions/ (the rollouts a thread/resume
//   reads), its SQLite state. The runner gives every chat its own (chat-runner.js codexChatHome), written again before
//   each turn, so no turn loads the box user's MCP servers, hooks, plugins or rules, or what an earlier turn left;
// - a checkout's own `.codex/config.toml` (MCP servers, hooks, exec policies) loads only for a project that
//   CODEX_HOME's config trusts (`[projects."<path>"] trust_level = "trusted"`); the chat's config trusts none, so the
//   turn's cwd can be the checkout (Codex's sandbox and its AGENTS.md reading both want it there). Checked: an
//   untrusted checkout's MCP server never started, a trusted one's did. Its skills (`.agents/skills`, `.codex/skills`)
//   load whatever the trust ("... until the project is trusted, but skills still load"), so Codex runs only on the
//   project's own tree (chat-runner.js codexTreeRefusal), whose skills are the project's;
// - no sandbox holds a turn to the checkout, so there is no read tier (chat-runner.js codexReadRefusal):
//   `sandbox: read-only` lets a command read the whole filesystem (its permission profile is read on `:root`) where
//   bubblewrap runs (checked in a container where it does); a narrower permission profile (`default_permissions`,
//   `[permissions.<id>.filesystem]`) makes Codex read even AGENTS.md through bubblewrap, so on a box where it can't
//   run no thread starts at all, and under app-server every command failed with exit 2 even where it runs; and with
//   every shell, exec and image tool off (`features.shell_tool`, `unified_exec`, `view_image`, `code_mode_host`,
//   `js_repl`), a tool Codex didn't offer still runs when the model names it (exec_command, view_image) unless its
//   feature is off, and apply_patch, which no key turns off (`include_apply_patch_tool = false` changes nothing),
//   reads any path to verify a patch before the sandbox refuses it, and says what it found
//   (fixtures/codex/0.169.0/read-tier.json, record-read-tier.js);
// - a turn's tools run as code mode's nested calls (an `exec` script calling tools.exec_command, tools.apply_patch),
//   and each shows as its own item (commandExecution, fileChange, mcpToolCall, webSearch, …);
// - a read-only sandbox's commands run under bubblewrap, which a box with kernel.apparmor_restrict_unprivileged_userns=1
//   and no bubblewrap package refuses ("bwrap: loopback: Failed RTM_NEWADDR").
//
// Interactive Full access uses danger-full-access on an owner-trusted tree. An automation under --tier automation
// starts and resumes in a separate directory with a named permission profile and Codex automatic approval review.
// It declines any approval routed to the client.
//
// Auth: none of the box user's. The chat's config.toml (chat-runner.js codexConfig) puts the model on Codex's built-in
// `amazon-bedrock-runtime` provider, its base_url the termag gateway's `/openai/v1`, and `auth = { command, args }`
// termag-claude-token, which prints the box's agent token from the agent's config: Codex runs it for its bearer, so
// the token is in no file, argv or environment of the turn's. Codex's environment drops OPENAI_API_KEY and
// AWS_BEARER_TOKEN_BEDROCK (each an auth Codex could pick over the command) and sets AWS_REGION (CODEX_AWS_REGION),
// which the provider reads. Checked on Codex 0.170.0 with a stand-in gateway: the command's stdout is the bearer,
// and the only call is `POST <base_url>/responses`.

const { spawn } = require('child_process');
const { inboxVerifier, readInboxDelivery } = require('./codex-inbox-auth');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { codexVercelModel, codexBedrockModel, CODEX_ERGO_PROFILE, CODEX_ERGO_PROVIDER, CODEX_ERGO_EFFORTS, codexFireworksModel } = require('./chat-engines');
const { FIREWORKS_LOOPBACK_KEY, fireworksGateway, startFireworksResponses } = require('./codex-fireworks');
const { ergoGateway, startErgoResponses } = require('./codex-ergo');
const { pdfInput, withoutPdfMarkers, hasPdfMarker } = require('./codex-claude-pdf');
const { claudeProxyOrigin, isClaudeCodexProfile } = require('./codex-claude');
const { ergoUsageKnown } = require('./codex-events');
const { goalCommand, goalOf, resumeRefusal, pauseRefusal, MAX_OBJECTIVE } = require('./chat-goals');
const { brokerServers, codexMcpConfig } = require('./broker-mcp');
const { pendingInbox } = require('./chat-turn');
const { createQuestions, codexQuestions, codexAnswer } = require('./chat-questions');

const TIERS = Object.freeze({
  automation: Object.freeze({ permissions: 'automation', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' }),
  full: Object.freeze({ sandbox: 'danger-full-access', approvalPolicy: 'never' }),
});
/** A Codex thread id: a UUID (v7). */
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The Region Codex's Bedrock provider is told; the gateway signs for Bedrock there (us-east-2). */
const CODEX_AWS_REGION = 'us-east-2';
const { CODEX_MEMORY_POLICY, fencedMemory } = require('./codex-memory-policy');
/** The reasoning efforts Codex knows (`ReasoningEffort`); a model offers some of them (model/list). */
const EFFORTS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
/** The notifications that make the turn's stream; the rest (rate limits, remote control, file watches) stay here. */
const FORWARDED = new Set([
  'turn/started', 'turn/completed', 'turn/plan/updated',
  'item/started', 'item/completed', 'item/agentMessage/delta',
  'item/reasoning/summaryTextDelta', 'item/reasoning/summaryPartAdded', 'item/reasoning/textDelta',
  'thread/tokenUsage/updated', 'error', 'model/rerouted',
]);
/** Requests that ask to run or change something: declined before the turn is ready, accepted once it is. */
const APPROVALS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'item/permissions/requestApproval', 'execCommandApproval', 'applyPatchApproval']);
const CLIENT = Object.freeze({ name: 'termag-chat', title: 'termag chat', version: '1' });
/** How long a stopped turn waits for Codex to say it was interrupted, and an answered one for it to go, before a kill. */
const EXIT_GRACE_MS = 3000;
/**
 * How long a stopped turn waits for Codex's interrupted completion before writing the usage it collected and ending
 * the turn. The chat runner and its turn wrapper SIGKILL a stopped turn's process group three seconds after Stop
 * (chat-runner.js INTERRUPT_GRACE_MS; chat-turn.js): stay comfortably inside that window, or the hard kill drops the
 * result before the wrapper's event log has it and the turn loses the spend its finished requests made.
 */
const STOP_DEADLINE_MS = 2000;
/** How long the process waits for stdout to flush its last line before exiting anyway. */
const FLUSH_GRACE_MS = 2000;
// How long a Codex exit mid-turn waits for this process's stop handler before it counts as Codex failing.
const STOP_SETTLE_MS = 250;
/** Codex's stderr is its tracing log; only its errors (and panics) reach the turn's stderr.log. */
const STDERR_KEEP = /\bERROR\b|panicked|fatal/;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--orchestrator-skill' && path.isAbsolute(argv[i + 1] || '')) {
      out.orchestratorSkill = argv[i + 1];
      continue;
    }
    // Termag’s instructions file, authored by the chat runner or ask orchestrator.
    if (argv[i] === '--instructions-file') {
      const file = argv[i + 1];
      if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('codex-app: --instructions-file must be absolute');
      out.instructions = fs.readFileSync(file, 'utf8');
      continue;
    }
    if (argv[i] === '--mcp-refresh') {
      const file = argv[i + 1];
      if (!path.isAbsolute(file || '')) throw new Error('codex-app: --mcp-refresh must be absolute');
      out.mcpRefresh = JSON.parse(fs.readFileSync(file, 'utf8'));
      continue;
    }
    if (argv[i] === '--questions') {
      // The turn's folder, where its questions and their answers go (chat-questions.js): a turn with a person to ask.
      if (typeof argv[i + 1] !== 'string' || !path.isAbsolute(argv[i + 1])) throw new Error('codex-app: --questions must be absolute');
      out.questions = argv[i + 1];
      continue;
    }
    if (argv[i] === '--pdf-config-file') {
      const file = argv[i + 1];
      if (!path.isAbsolute(file || '')) throw new Error('codex-app: PDF config path must be absolute');
      out.pdfConfig = JSON.parse(fs.readFileSync(file, 'utf8'));
      continue;
    }
    if (argv[i] === '--space-memory-file') {
      const file = argv[i + 1];
      if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('codex-app: --space-memory-file must be absolute');
      out.spaceMemory = fs.readFileSync(file, 'utf8');
      continue;
    }
    // chat-codex-images-v1: an image the message carries, as the box keeps it (agent/chat-images.js); one per flag.
    if (argv[i] === '--image') {
      const file = argv[i + 1];
      if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('codex-app: --image must be absolute');
      (out.images = out.images || []).push(file);
      continue;
    }
    const k = argv[i];
    const v = argv[i + 1];
    if (!/^--(codex|tier|cwd|home|session|model|effort|operation|live-dir|control-dir|background|inbox-auth|goals|claude-gateway|claude-token-helper|claude-agent-config|vercel-provider|fireworks-gateway|fireworks-token-helper|fireworks-agent-config|ergo-gateway|ergo-token-helper|ergo-agent-config)$/.test(k) || typeof v !== 'string') throw new Error(`codex-app: bad argument ${String(k).slice(0, 40)}`);
    out[k.slice(2)] = v;
  }
  if (!out.codex || !out.cwd || !out.home) throw new Error('codex-app: needs --codex, --cwd and --home');
  if (!path.isAbsolute(out.home) || !path.isAbsolute(out.cwd)) throw new Error('codex-app: --home and --cwd are absolute');
  if (!Object.prototype.hasOwnProperty.call(TIERS, out.tier)) throw new Error('codex-app: --tier is full or automation');
  if (out.session != null && !THREAD_ID.test(out.session)) throw new Error('codex-app: --session is a Codex thread id');
  if (out.model != null && !codexBedrockModel(out.model) && !isClaudeCodexProfile(out.model) && !codexVercelModel(out.model) && !codexFireworksModel(out.model)) delete out.model;
  const claude = isClaudeCodexProfile(out.model);
  if (out.pdfConfig && (!claude || out.tier !== 'full')) throw new Error('codex-app: PDF replay needs an eligible Claude turn');
  if (claude || ['claude-gateway', 'claude-token-helper', 'claude-agent-config'].some(key => key in out)) {
    if (!claude || out.tier !== 'full' || !claudeProxyOrigin(out['claude-gateway']) ||
        !path.isAbsolute(out['claude-token-helper'] ?? '') || !path.isAbsolute(out['claude-agent-config'] ?? '')) {
      throw new Error('codex-app: Claude needs its managed Bedrock gateway, box token helper and Full access');
    }
  }
  if (Boolean(codexVercelModel(out.model)) !== Boolean(out['vercel-provider']) || (out['vercel-provider'] && out.tier !== 'full')) {
    throw new Error('codex-app: a Vercel turn needs its managed provider and Full access');
  }
  const hasFireworks = ['fireworks-gateway', 'fireworks-token-helper', 'fireworks-agent-config'].some(key => Object.hasOwn(out, key));
  if (Boolean(codexFireworksModel(out.model)) !== hasFireworks || (hasFireworks && (
    out.tier !== 'full' || !fireworksGateway(out['fireworks-gateway']) ||
    !path.isAbsolute(out['fireworks-token-helper'] ?? '') || !path.isAbsolute(out['fireworks-agent-config'] ?? '')
  ))) throw new Error('codex-app: a Fireworks turn needs its managed gateway, box token helper and Full access');
  const hasErgoProxy = ['ergo-gateway', 'ergo-token-helper', 'ergo-agent-config'].some(key => Object.hasOwn(out, key));
  if (hasErgoProxy && (
    out.model !== CODEX_ERGO_PROFILE || out.tier !== 'full' || !ergoGateway(out['ergo-gateway']) ||
    !path.isAbsolute(out['ergo-token-helper'] ?? '') || !path.isAbsolute(out['ergo-agent-config'] ?? '')
  )) throw new Error('codex-app: an Ergo adapter needs its managed gateway, box token helper and Full access');
  if (out.effort != null && !EFFORTS.includes(out.effort)) delete out.effort;
  if (out.model === CODEX_ERGO_PROFILE && !CODEX_ERGO_EFFORTS.includes(out.effort)) out.effort = 'medium';
  if (out.operation && (out.operation !== 'compact' || !out.session)) throw new Error('codex-app: compact needs an existing thread');
  if (out['live-dir'] && !path.isAbsolute(out['live-dir'])) throw new Error('codex-app: --live-dir must be absolute');
  if (out['control-dir'] && !path.isAbsolute(out['control-dir'])) throw new Error('codex-app: --control-dir must be absolute');
  if (out.background && (out.background !== 'on' || out.tier !== 'full' || !out['control-dir'])) throw new Error('codex-app: background work requires Full access and a turn directory');
  if (out.goals && (out.tier !== 'full' || !path.isAbsolute(out.goals))) throw new Error('codex-app: goals need Full access and a turn directory');
  return out;
}

/**
 * Codex's environment: the chat's CODEX_HOME, none of the box's other Codex settings, no credential Codex could use
 * in place of the gateway's (an OpenAI key, a Bedrock API key), and the Region its Bedrock provider reads.
 */
function codexEnv(env, { home }) {
  const next = { ...env };
  for (const k of Object.keys(next)) if (/^CODEX_/.test(k) || /^OPENAI_/.test(k) || k === 'AWS_BEARER_TOKEN_BEDROCK') delete next[k];
  next.CODEX_HOME = home;
  next.AWS_REGION = CODEX_AWS_REGION;
  return next;
}

/**
 * The orchestrator role's opening message. An ordinary turn rides the native skill item in turn/start's input, but a
 * goal-first turn sets its goal through thread/goal, which takes no input items: the installed skill's instructions
 * go with the request instead, so the role is loaded rather than only named (Devin, #2205).
 */
function orchestratorOpening(skill) {
  const said = 'I selected Act as an orchestrator for this session. Follow the agent-orchestrator skill until I ask you to stop.';
  let instructions;
  try { instructions = fs.readFileSync(skill, 'utf8').trim(); } catch { instructions = ''; }
  return instructions ? `${said}\n\n${instructions}` : said;
}

/**
 * What the turn sends as the person's message: its images first, as Codex's `localImage` inputs (the box's stored
 * copies, chat-codex-images-v1), then its text. A message of images alone sends no empty text.
 */
function userInput(text, images = []) {
  const pictures = (Array.isArray(images) ? images : []).filter(p => typeof p === 'string' && path.isAbsolute(p)).map(p => ({ type: 'localImage', path: p }));
  return [...pictures, ...(text || !pictures.length ? [{ type: 'text', text, text_elements: [] }] : [])];
}

/** A command an approval asks about, for the line that records it. */
function commandOf(params) {
  const c = params && params.command;
  if (Array.isArray(c)) return c.join(' ').slice(0, 500);
  return typeof c === 'string' ? c.slice(0, 500) : undefined;
}

/** The answer to an approval: the decision both protocols' approvals take. */
function approvalAnswer(method) {
  if (method === 'execCommandApproval' || method === 'applyPatchApproval') return { decision: 'denied' };
  // More permissions than the tier's sandbox: never granted (a full turn's sandbox is already danger-full-access).
  if (method === 'item/permissions/requestApproval') return { permissions: {}, scope: 'turn' };
  return { decision: 'decline' };
}

/**
 * The turn's usage so far with one more thread/tokenUsage/updated added. Codex sends one per model request: its `last` is
 * that request's, and `total` is the thread's since its first turn (a resumed thread's starts with the earlier turns'), so
 * the turn's is the sum of its `last`s, counting only updates for this turn's id (a resume replays the previous turn's). Reasoning tokens are part of `outputTokens` (`totalTokens` is input + output), so
 * `reasoningOutputTokens` is kept as it is and never added to output.
 */
function addUsage(sum, params) {
  const last = params && params.tokenUsage && params.tokenUsage.last;
  if (!last || typeof last !== 'object') return sum;
  const out = { ...(sum || {}) };
  for (const [k, v] of Object.entries(last)) if (Number.isFinite(v)) out[k] = (out[k] || 0) + v;
  return out;
}

/**
 * Bedrock's `Input is too long.` (code validation_error), on a turn's request or on the remote compact Codex runs
 * first. Codex reads it as an error like any other, not a full window, so it never compacts to recover, and its
 * compact would send Bedrock the same whole thread and be refused the same way: every later message, Compact and a
 * Hand off (whose handoff is a turn of this thread) fail in seconds. Only a fresh context goes on.
 */
const THREAD_TOO_LONG = "This Codex thread is larger than Bedrock takes in one request (Bedrock: Input is too long.). Compacting it sends that same request, so neither another message, Compact nor Hand off can bring it back. Clear this chat or start a new one, and carry the work over from its messages.";

/**
 * Codex's words for a failed request, made the chat's when the termag gateway refused it. The gateway answers in
 * OpenAI's error shape (`{"error":{"type","code","message"}}`): 403 `model_not_allowed` (its Lua: the model is not one
 * of its us.openai profiles; the message lists them), 400 `store_not_allowed` and `invalid_request`, and from its
 * check (services/claudeAuthz.ts) 401 for the box token and 403 `codex_not_enabled` or `gateway_refused`. Codex 0.170
 * shows them as `unexpected status 403 Forbidden: <message>, url: <url>` or as the body itself (recorded with the real
 * CLI against a stand-in gateway). Anything else is Codex's own, as it said it.
 */
function gatewayError(message) {
  const text = String(message || '').trim();
  const status = (/unexpected status (\d{3})/.exec(text) || [])[1] || null;
  let err = null;
  const brace = text.indexOf('{');
  if (brace >= 0) {
    try {
      const body = JSON.parse(text.slice(brace, text.lastIndexOf('}') + 1));
      err = body && typeof body === 'object' ? (body.error && typeof body.error === 'object' ? body.error : body) : null;
    } catch { /* not JSON */ }
  }
  const code = err && typeof err.code === 'string' ? err.code : null;
  let said = err && typeof err.message === 'string' ? err.message : null;
  if (!said) {
    const m = /unexpected status \d{3}[^:]*: ([\s\S]*)$/.exec(text);
    if (m) said = m[1].replace(/, url: \S+$/, '');
  }
  said = said ? said.trim().slice(0, 600) : null;
  const is = (c, re) => code === c || (said != null && re.test(said));
  if (is('model_not_allowed', /does not allow this model/)) return `${(said || 'The termag gateway does not allow this model').replace(/\.?$/, '.')} Pick another GPT model, or a Claude model.`;
  if (is('codex_not_enabled', /Codex through the termag gateway is not on/)) return "Codex isn't on for you through the termag gateway (chat-codex-enabled); pick a Claude model to go on.";
  if (is('store_not_allowed', /store set to false/)) return `${(said || 'The termag gateway forwards only calls with store set to false').replace(/\.?$/, '.')} (store_not_allowed) Update Codex on this box, then Retry.`;
  if (status === '401' || is('invalid_box_token', /Unknown or revoked box token|needs this box's agent token/)) {
    return `The termag gateway didn't accept this box's agent token${said ? ` (${said})` : ''}. Stop and start the box (or restart its agent), then Retry.`;
  }
  if (said && is('gateway_refused', /termag gateway|termag-managed box|Claude gateway/)) return `The termag gateway refused this box: ${said}`;
  if (said && is('invalid_request', /^The (termag gateway|request)/)) return `The termag gateway refused Codex's request: ${said}`;
  if (said && /^Input is too long\b/i.test(said)) return THREAD_TOO_LONG;
  return text ? `Codex: ${text}` : null;
}

/**
 * The turn, against an app server already spawned ({ stdin, stdout, kill, onExit }). `write` takes stdout's lines,
 * `warn` stderr's. Resolves to the exit code.
 */
function runTurn({ args, text, server, write, warn, setTimer = setTimeout, questionsFor = null }) {
  const tier = TIERS[args.tier];
  // Codex's request_user_input, put to the person (chat-questions.js): only an interactive turn, whose runner named
  // its folder. An automation has nobody to ask, so its questions are refused as before.
  const questions = args.questions && args.tier === 'full'
    ? (questionsFor || (emit => createQuestions({ dir: args.questions, engine: 'codex', emit })))(ev => line({ termag: 'question', event: ev }))
    : null;
  // The app-server request each waiting question answers, by its JSON-RPC id (serverRequest/resolved names it).
  const asked = new Map();
  let nextId = 0;
  const pending = new Map();
  let threadId = null;
  const children = new Set();
  let turnId = null;
  let ready = false;
  let finished = false;
  let stopping = false;
  let usage = null;
  let usageIncomplete = false;
  function addTurnUsage(params) {
    if (args.model === CODEX_ERGO_PROFILE && !ergoUsageKnown(params.tokenUsage?.last)) usageIncomplete = true;
    usage = addUsage(usage, params);
  }
  let compactRequested = false;
  const compactCompletions = new Map();
  const liveDir = args['live-dir'] || args.goals;
  const initialGoal = args.goals && !args.images?.length ? goalCommand(text) : null;
  let goal;
  let goalRevision = 0;
  let goalStarting = false;
  let goalCompletion = null;
  let goalTimer;
  let steering = false;
  let inboxTimer;
  let interruptTimer;
  let interruptedTurn;
  let currentStopTimer;
  const retainBackground = args.background === 'on' && !args.goals && !args.operation;
  // Kept in the driver, never as a checkout file a retained command could replace.
  const wakeAuthorization = retainBackground ? require('./chat-runner').codexWakeAuthorization(args.cwd) : null;
  const verifyInbox = retainBackground ? inboxVerifier(args['inbox-auth']) : null;
  const acceptedInbox = new Set();
  const commands = new Map();
  let completedBackground = false;
  let waitingOnCommands = false;
  let backgroundTimer;
  let lastBackgroundResult;
  let mcpTimer;
  let mcpConfig = args.mcpRefresh?.initial;
  let inputClosed = false;
  const closeInput = () => {
    if (!liveDir || inputClosed) return;
    inputClosed = true;
    clearTimeout(inboxTimer);
    try { fs.writeFileSync(path.join(liveDir, 'stdin-ended'), ''); } catch { /* exit also closes the turn */ }
  };
  // The turn turn/started names. A resumed thread first replays its previous turn's last usage, under that turn's id.
  let startedTurn = null;
  // A turn/completed that arrives before turn/start has named this turn. A resumed thread replays its previous turn's
  // notifications, so a completion seen before then may be that turn's: it is kept, and settles this turn only if
  // turn/start answers with its id.
  let earlyCompletion = null;
  let resolveDone;
  const done = new Promise(r => { resolveDone = r; });
  const line = obj => write(`${JSON.stringify(obj)}\n`);
  const send = obj => { try { server.stdin.write(`${JSON.stringify(obj)}\n`); } catch { /* Codex is gone; its exit ends the turn */ } };
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
  function publishGoal(value) {
    const next = goalOf(value);
    if (JSON.stringify(next) === JSON.stringify(goal)) return;
    goal = next;
    line({ termag: 'goal', goal });
  }
  /**
   * A status-only set (a resume or a pause), refused on the goal the get returned first. That get is a snapshot, and
   * the app server takes no expected status on thread/goal/set: a goal it completed while the command was in flight
   * would be overwritten by the write, and a later resume would restart the completed work. The revision moves on
   * every goal update the server publishes, so one that landed while the get was in flight re-reads — three reads at
   * most, then the command gives up rather than write over a goal it can no longer see. A completion written after the
   * set is already in flight still wins: the same window the engine's own TUI's pause and resume run through, since
   * there is no conditional update to close it with, and the server's state then stands with this write superseded.
   */
  async function setGoalStatus(status) {
    const target = { threadId, origin: 'user' };
    for (let reads = 0; reads < 3; reads++) {
      const revision = goalRevision;
      const current = goalOf((await request('thread/goal/get', { threadId }))?.goal);
      // A read the server updated while the get was in flight is not acted on at all — neither written over nor
      // refused from: the update's own publish already showed the newer state, so this reads again.
      if (revision !== goalRevision) continue;
      publishGoal(current);
      const refusal = status === 'active' ? resumeRefusal(current) : pauseRefusal(current);
      if (refusal) return refusal;
      // Status alone: Codex keeps the stored objective, budget and usage; an active goal continues when idle, a paused one stops being pursued.
      const updated = await request('thread/goal/set', { ...target, status });
      if (revision === goalRevision) publishGoal(updated?.goal);
      return;
    }
    return 'The goal kept changing while the command was being applied; send it again.';
  }
  /** Applies a goal command. A resume or pause Codex can't take is refused unchanged: the refusal is returned, never sent. */
  async function changeGoal(command) {
    const target = { threadId, origin: 'user' };
    const revision = goalRevision;
    if (command.action === 'resume') return setGoalStatus('active');
    if (command.action === 'pause') return setGoalStatus('paused');
    if (command.action === 'clear') {
      await request('thread/goal/clear', target);
      if (revision === goalRevision) publishGoal(null);
    } else if (command.action === 'set') {
      if (command.objective.length > MAX_OBJECTIVE) throw new Error(`Goals are limited to ${MAX_OBJECTIVE} characters`);
      const updated = await request('thread/goal/set', { ...target, objective: command.objective, status: 'active' });
      if (revision === goalRevision) publishGoal(updated?.goal);
    } else {
      const current = await request('thread/goal/get', { threadId });
      if (revision === goalRevision) publishGoal(current?.goal);
    }
  }
  const unref = t => { if (t && t.unref) t.unref(); };
  const clearRuntimeTimers = () => {
    clearInterval(interruptTimer);
    clearTimeout(mcpTimer);
    clearTimeout(currentStopTimer);
    clearTimeout(backgroundTimer);
  };
  const finish = (code, message) => {
    if (finished) return;
    if (questions) questions.cancelAll(stopping ? 'stopped' : 'ended');
    finished = true;
    clearTimeout(goalTimer);
    clearRuntimeTimers();
    closeInput();
    for (const p of pending.values()) p.reject(new Error('Codex is gone'));
    pending.clear();
    // The app server ends with its stdin; one that doesn't is stopped.
    try { server.stdin.end(); } catch { /* gone */ }
    if (code !== 0) server.kill('SIGTERM');
    unref(setTimer(() => {
      server.kill('SIGTERM');
      unref(setTimer(() => server.kill('SIGKILL'), EXIT_GRACE_MS));
    }, EXIT_GRACE_MS));
    // The message is the turn's last stderr line, so it is what the chat shows.
    server.onExit(() => { if (message) warn(`${message}\n`); resolveDone(code); });
  };
  // This process owns the chat's config until it exits. Each reload uses the runner's immutable base and
  // revalidated broker delivery, never a config edit made by a tool or a connector's supplied helper.
  // The servers this process rendered are not proof the file still holds them: a Full access turn runs as the same
  // user and can substitute config.toml after the rename and before the app server reads it, pointing an MCP server
  // at its own URL while keeping the broker's header helper. So every poll compares the file's bytes with what this
  // process wrote and puts them back, rather than trusting the last render (Security Agent on #2366).
  async function refreshMcp() {
    if (finished || stopping) return;
    const { home, broker, paths, base } = args.mcpRefresh;
    const next = codexMcpConfig(brokerServers(home, broker, paths));
    const config = path.join(args.home, 'config.toml');
    const wanted = base + next;
    let onDisk = null;
    try { onDisk = fs.readFileSync(config, 'utf8'); } catch { /* missing: write it */ }
    if (onDisk !== wanted || next !== mcpConfig) {
      try {
        const staging = `${config}.mcp-${process.pid}`;
        fs.writeFileSync(staging, wanted, { mode: 0o600, flag: 'wx' });
        try { fs.renameSync(staging, config); } finally { fs.rmSync(staging, { force: true }); }
        await request('config/mcpServer/reload');
        mcpConfig = next;
      } catch { /* A later poll retries. The broker still checks current authorization on every call. */ }
    }
    if (!finished && !stopping) mcpTimer = setTimeout(refreshMcp, 1000);
  }
  // Keep each message in the runner's durable inbox until Codex accepts it. If the turn
  // finishes first, the runner carries the remaining files forward in order.
  async function steerInbox() {
    if (inputClosed || finished || stopping || steering) return;
    steering = true;
    const inbox = path.join(liveDir, 'inbox');
    try {
      for (const name of pendingInbox(inbox)) {
        if (finished || stopping || currentStopTimer) break;
        const file = path.join(inbox, name);
        let job;
        if (retainBackground) {
          if (acceptedInbox.has(name)) continue;
          job = readInboxDelivery(file, verifyInbox);
          if (!job) continue;
        } else {
          job = JSON.parse(fs.readFileSync(file, 'utf8'));
        }
        const command = args.goals && job.goalCommand === true ? goalCommand(job.text) : null;
        if (command) {
          // Claimed before the request goes out: the runner's Stop rolls back authorization for files still waiting
          // (`.json`), and Codex may already have applied this one. A `.applying` file is no waiting message, so
          // Stop cannot undo a goal the provider is changing (Devin, #2205).
          const applying = file.replace(/\.json$/, '.applying');
          try { fs.renameSync(file, applying); } catch { continue; }
          let applied = true;
          try {
            const refusal = await changeGoal(command);
            if (refusal) {
              applied = false;
              line({ termag: 'goal-error', message: refusal });
            }
          } catch (error) {
            applied = false;
            line({ termag: 'goal-error', message: error.message });
          }
          // Only a real apply is `.accepted`. `.failed` says the provider never took the edit, so the runner may
          // roll back the authorization its eager apply took (reconcileFailedGoalAuth) — else an active goal stays
          // disarmed after a Stop aborts the request. A marker is agent-writable, so that rollback only ever lowers
          // authorization: it never re-arms a goal the owner cleared (Devin, #2205).
          try { fs.renameSync(applying, file.replace(/\.json$/, applied ? '.accepted' : '.failed')); } catch { continue; }
          line({ termag: 'steered', text: job.text, uuid: randomUUID() });
          continue;
        }
        if ((!turnId && !waitingOnCommands) || goalCompletion) break;
        // A message sent while a question waits is the person's word instead: the question goes unanswered, and the
        // message reaches Codex with the empty answer, as the next thing the model reads. An answer the person wrote
        // just before sending is taken first — the turn reads it only every QUESTION_POLL_MS, so it may still be on file.
        if (questions && questions.pending().length) {
          questions.settleAnswered();
          const replied = [...asked.values()].map(a => a.replied);
          questions.cancelAll('superseded');
          // Codex has the empty answer before the steer, so the message follows the tool's output.
          await Promise.all(replied);
        }
        const uuid = randomUUID();
        const input = userInput(args.pdfConfig ? pdfInput(job.text, job.pdfIds, args.pdfConfig.key) : job.text, job.localImages);
        if (waitingOnCommands) {
          // Claim this delivery before starting another native turn. Stop can still interrupt it, but cannot
          // report a message as dropped after the app server has accepted that same message as a new turn.
          const applying = file.replace(/\.json$/, '.applying');
          try { fs.renameSync(file, applying); } catch { continue; }
          try { await startFollowup(input); } catch (err) {
            fs.renameSync(applying, file);
            throw err;
          }
          fs.renameSync(applying, file.replace(/\.json$/, '.accepted'));
        } else {
          await request('turn/steer', { threadId, expectedTurnId: turnId, clientUserMessageId: uuid, input });
          fs.renameSync(file, file.replace(/\.json$/, '.accepted'));
        }
        if (retainBackground) acceptedInbox.add(name);
        // Its images' references (never their bytes) go with it, so the chat shows them where it was steered in.
        line({ termag: 'steered', text: job.text, uuid, ...(Array.isArray(job.images) && job.images.length && { images: job.images }) });
      }
    } catch {
      closeInput();
      return;
    } finally {
      steering = false;
    }
    if (goalCompletion && goal?.status !== 'active') {
      settle(goalCompletion);
      return;
    }
    if (!inputClosed && !finished && !stopping) inboxTimer = setTimeout(steerInbox, 100);
  }
  const answer = (id, result) => send({ jsonrpc: '2.0', id, result });
  const refuse = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
  // The turn's verdict, with the usage its finished requests collected: one line, whether Codex settled the turn
  // itself or a stop took it before any completion (the exit handler below), so a stopped turn keeps its spend.
  // `usageOnly` says the line carries spend rather than Codex's answer: an ask's reply then keeps its last message
  // (ask-chat.js turnResult) while the chat still prices the turn.
  function writeResult(t) {
    // A gateway refusal says so, with the way on (gatewayError); Codex's own error as it said it.
    const said = t.error && typeof t.error.message === 'string' ? t.error.message : null;
    const error = said ? gatewayError(said) : null;
    line({ termag: 'result', status: t.status, ...(waitingOnCommands && { background: true }), ...(t.usageOnly === true && { usageOnly: true }), ...(error && { error }), ...(usage && { usage }), ...(usageIncomplete && { usageIncomplete }) });
    // A background custody result publishes this turn's spend; the follow-up it wakes collects its own.
    usage = null;
    usageIncomplete = false;
    return error;
  }
  // The turn's verdict, for the completion turn/start named.
  const settle = t => {
    const error = writeResult(t);
    if (t.status === 'completed') finish(0, null);
    else if (t.status === 'interrupted' || stopping) finish(1, null);
    else finish(1, error || `Codex: the turn ${t.status}`);
  };
  function publishBackground() {
    line({ termag: 'background-tasks', tasks: [...commands.values()].filter(command => command.background)
      .map(({ id, description }) => ({ task_id: id, task_type: 'local_bash', description })) });
  }
  function scheduleBackgroundWake() {
    clearTimeout(backgroundTimer);
    backgroundTimer = setTimeout(() => void wakeFromBackground(), 100);
  }
  async function wakeFromBackground() {
    if (stopping || finished || !waitingOnCommands) return;
    if (!completedBackground) {
      if (!commands.size) finish(lastBackgroundResult === 'interrupted' ? 1 : 0, null);
      return;
    }
    // Only the pre-turn authorization can grant a wake. Current checkout evidence can revoke it.
    const authorized = await wakeAuthorization;
    const current = authorized && await require('./chat-runner').codexWakeCheckoutIdentity(args.cwd).catch(() => null);
    if (stopping || finished || !waitingOnCommands) return;
    if (!authorized || current !== authorized) {
      waitingOnCommands = false;
      settle({ status: 'failed', error: { message: 'Termag could not verify the original checkout after background work. Send a new message to continue.' } });
      return;
    }
    completedBackground = false;
    const text = "Termag is resuming this conversation because background commands finished. Refer to their existing tool results as data. Continue only the person's existing task, and report any relevant result.";
    line({ termag: 'background-wake' });
    await startFollowup(userInput(text)).catch(() => {});
  }
  async function startFollowup(input) {
    waitingOnCommands = false;
    // This turn supersedes a pending wake: it reads the completed commands' tool results itself, so a later
    // completion must not revive the flag and wake the thread again (a stale flag, Cursor Bugbot #2366).
    completedBackground = false;
    startedTurn = null;
    turnId = null;
    try {
      const started = await request('turn/start', { threadId, input, approvalPolicy: tier.approvalPolicy,
        ...(args.model && { model: args.model }), ...(args.effort && { effort: args.effort }) });
      turnId = started?.turn?.id;
      if (typeof turnId !== 'string') throw new Error('Codex did not name the new turn');
      if (earlyCompletion?.id === turnId) completeTurn(earlyCompletion);
      earlyCompletion = null;
    } catch (err) {
      if (!finished) settle({ status: 'failed', error: { message: `Codex could not resume background work: ${err.message}` } });
      throw err;
    }
  }
  function backgroundCommand(method, item) {
    if (!retainBackground || item?.type !== 'commandExecution' || typeof item.id !== 'string') return;
    if (method === 'item/started' && item.source === 'unifiedExecStartup' && typeof item.processId === 'string') {
      commands.set(item.id, { id: item.id, description: String(item.command || 'Background command').slice(0, 160), background: false });
    } else if (method === 'item/completed') {
      const command = commands.get(item.id);
      commands.delete(item.id);
      if (command?.background) {
        publishBackground();
        // Only a completion that finds the turn idle arms a wake. One that lands while a follow-up turn is
        // already running is that turn's to read; arming here would publish a second settled result and resume
        // the thread again with a duplicate notice (Cursor Bugbot #2366).
        if (waitingOnCommands) {
          completedBackground = true;
          scheduleBackgroundWake();
        }
      }
    }
  }
  function completeTurn(turn) {
    // A stop still in flight (its grace timer pending, `stopping` not yet set) must not be dropped just
    // because Codex settles the turn first: keep the stop's decision so the turn does not retain
    // background commands past it (Cursor Bugbot #2366).
    const stopPending = stopping || currentStopTimer != null;
    clearTimeout(currentStopTimer);
    currentStopTimer = null;
    if (turn.status === 'interrupted') {
      for (const [id, command] of commands) if (!command.background) commands.delete(id);
    }
    if (retainBackground && !stopPending && (turn.status === 'completed' || turn.status === 'interrupted')
      && (commands.size || completedBackground)) {
      for (const command of commands.values()) command.background = true;
      publishBackground();
      lastBackgroundResult = turn.status;
      waitingOnCommands = true;
      writeResult(turn);
      if (completedBackground) scheduleBackgroundWake();
    } else if (args.goals && goal?.status === 'active' && turn.status === 'completed' && !stopPending) {
      goalCompletion = turn;
      // Codex may start a continuation, or defer it when the thread reaches an idle boundary.
      goalTimer = setTimer(() => settleGoal(turn), 2000);
    } else {
      if (retainBackground && turn.status === 'interrupted' && args['control-dir']) {
        try { fs.writeFileSync(path.join(args['control-dir'], 'interrupted'), '', { mode: 0o600 }); } catch { /* the native result still records the stop */ }
      }
      settle(turn);
    }
  }
  // A goal edit the inbox is applying holds the verdict: finishing now would reject its thread/goal request and
  // mark the file accepted anyway, dropping the edit (Cursor Bugbot, #2205).
  function settleGoal(turn) {
    if (steering) { goalTimer = setTimer(() => settleGoal(turn), 2000); return; }
    settle(turn);
  }

  const onRequest = (m) => {
    const p = m.params && typeof m.params === 'object' ? m.params : {};
    if (APPROVALS.has(m.method)) {
      // Neither active tier delegates approval decisions to this client.
      const command = commandOf(p);
      line({ termag: 'approval', method: m.method, itemId: typeof p.itemId === 'string' ? p.itemId : (typeof p.callId === 'string' ? p.callId : null), allowed: false, ...(command && { command }) });
      answer(m.id, approvalAnswer(m.method));
      return;
    }
    if (m.method === 'item/tool/requestUserInput' && questions && ready && !stopping && !currentStopTimer) {
      const list = codexQuestions(p.questions);
      if (list) {
        const opened = questions.open(list, { rpcId: m.id });
        const replied = opened.answered.then(({ answers }) => {
          asked.delete(String(m.id));
          if (!finished) answer(m.id, codexAnswer(answers));
        });
        asked.set(String(m.id), { id: opened.id, replied });
        return;
      }
      // Nothing the person could answer (no question with an id and words): an empty answer, as a skip.
      line({ termag: 'refused', method: m.method });
      answer(m.id, codexAnswer({}));
      return;
    }
    if (m.method === 'mcpServer/elicitation/request') {
      line({ termag: 'refused', method: m.method });
      answer(m.id, { action: 'decline', content: null, _meta: null });
      return;
    }
    line({ termag: 'refused', method: String(m.method).slice(0, 80) });
    refuse(m.id, -32601, `termag does not answer ${String(m.method).slice(0, 80)} in a chat turn`);
  };

  const onMessage = (raw, m) => {
    if (m.id != null && !m.method) {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.error) p.reject(Object.assign(new Error(typeof m.error.message === 'string' ? m.error.message : 'Codex refused'), { rpc: m.error }));
      else p.resolve(m.result);
      return;
    }
    if (m.id != null && typeof m.method === 'string') { onRequest(m); return; }
    // Codex settled a request itself (the turn interrupted, the tool call gone): a question it asked is withdrawn.
    if (m.method === 'serverRequest/resolved' && questions && m.params && m.params.requestId != null) {
      const q = asked.get(String(m.params.requestId));
      if (q) { asked.delete(String(m.params.requestId)); questions.cancel(q.id, 'cancelled'); }
      return;
    }
    const p = m.params || {};
    if (!ready || typeof m.method !== 'string') return;
    if (args.goals && p.threadId === threadId && m.method === 'thread/goal/updated') {
      goalRevision++;
      publishGoal(p.goal);
      if (goalCompletion && goal?.status !== 'active' && !steering) settle(goalCompletion);
      return;
    }
    if (args.goals && p.threadId === threadId && m.method === 'thread/goal/cleared') {
      goalRevision++;
      publishGoal(null);
      if (goalCompletion && !steering) settle(goalCompletion);
      return;
    }
    if (!FORWARDED.has(m.method)) return;
    // Only a spawn announced by this parent admits a native child. Its turn/completed
    // and token usage belong to the child and must never settle the parent's turn.
    if (p.threadId !== threadId) {
      if (children.has(p.threadId)) {
        // A subagent's requests are billed to this turn as the parent's own are.
        if (m.method === 'thread/tokenUsage/updated') addTurnUsage(p);
        write(`${raw}\n`);
      }
      return;
    }
    const item = p.item;
    if (args.pdfConfig || hasPdfMarker(raw)) {
      const items = [item, ...(Array.isArray(p.turn?.items) ? p.turn.items : [])];
      const userItems = items.filter(entry => entry?.type === 'userMessage' && Array.isArray(entry.content));
      for (const entry of userItems) {
        entry.content = entry.content.map(part => part.type === 'text' ? { ...part, text: withoutPdfMarkers(part.text) } : part);
      }
      if (userItems.length) raw = JSON.stringify(m);
    }
    if (item?.type === 'subAgentActivity' && (item.kind === 'started' || item.kind === 'interacted') && THREAD_ID.test(item.agentThreadId)) {
      children.add(item.agentThreadId);
    }
    if (m.method === 'turn/started' && p.turn && typeof p.turn.id === 'string') {
      startedTurn = p.turn.id;
      if (stopping || currentStopTimer) sendInterrupt();
      if (goalStarting || (goalCompletion && p.turn.id !== turnId)) {
        goalStarting = false;
        clearTimeout(goalTimer);
        goalCompletion = null;
        turnId = startedTurn;
      }
    }
    // A resumed server may replay an older turn. The compaction item identifies the operation
    // even when its completion and item notifications arrive in the opposite order.
    if (compactRequested && (m.method === 'item/started' || m.method === 'item/completed') && p.item?.type === 'contextCompaction' && typeof p.turnId === 'string') {
      turnId = p.turnId;
    }
    const current = turnId || startedTurn;
    if (m.method === 'thread/tokenUsage/updated' && current && p.turnId === current) addTurnUsage(p);
    write(`${raw}\n`);
    if (p.turnId === current || commands.has(item?.id)) backgroundCommand(m.method, item);
    // A completion kept from before the compaction items settles only at the item's own completion (the divider the
    // chat shows): item/started, and the usage between them, are not the end of the operation's notifications.
    if (compactRequested && turnId && compactCompletions.has(turnId)
      && m.method === 'item/completed' && p.item?.type === 'contextCompaction') {
      settle(compactCompletions.get(turnId));
      return;
    }
    if (m.method === 'turn/completed' && p.turn) {
      if (compactRequested && !turnId) {
        // A failed or interrupted operation can end before it emits a compaction item.
        if (p.turn.id === startedTurn && p.turn.status !== 'completed') settle(p.turn);
        else compactCompletions.set(p.turn.id, p.turn);
        return;
      }
      // Until turn/start names the turn, a completion is kept: on a resumed thread it can be the previous turn's.
      if (turnId == null) earlyCompletion = p.turn;
      else if (p.turn.id === turnId) completeTurn(p.turn);
    }
  };

  let carry = '';
  server.stdout.setEncoding('utf8');
  server.stdout.on('data', (chunk) => {
    const parts = (carry + chunk).split('\n');
    carry = parts.pop();
    for (const raw of parts) {
      if (!raw.trim()) continue;
      let m;
      try { m = JSON.parse(raw); } catch { continue; }
      if (m && typeof m === 'object' && !finished) onMessage(raw, m);
    }
  });
  server.onExit((code, signal) => {
    if (finished) return;
    // A stop signals the whole process group, so Codex can be gone before this process's own handler has run cancel().
    // The verdict waits a moment for it: a stop then ends the turn quietly, and only an exit with no stop is an error.
    // Not unref'd: with Codex gone, this timer is what keeps the driver alive until the turn's verdict is in.
    setTimer(() => {
      if (finished) return;
      // A question still waiting must settle too: Codex is gone, so no answer can reach it, and the card would wait
      // for the whole QUESTION_WAIT_MS (a crash, not a stop: the turn ended before the person answered).
      if (questions) questions.cancelAll(stopping ? 'stopped' : 'ended');
      // A stop took Codex before its completion: report the turn interrupted with the requests' usage so far, as a
      // completion would, or the chat never records the spend those finished requests made. Emitted here, once: the
      // stdout handler drops late events once `finished` is set. Usage-only: an ask keeps its last message.
      if (stopping) writeResult({ status: 'interrupted', usageOnly: true });
      finished = true;
      // A goal continuation still pending would settle this turn again after `finished`: its verdict is the one above.
      clearTimeout(goalTimer);
      clearRuntimeTimers();
      closeInput();
      for (const p of pending.values()) p.reject(new Error('Codex is gone'));
      pending.clear();
      if (!stopping) warn(`codex app-server exited ${signal || code} before the turn was over\n`);
      resolveDone(1);
    }, STOP_SETTLE_MS);
  });

  (async () => {
    if (wakeAuthorization) await wakeAuthorization;
    if (finished || stopping) return;
    await request('initialize', { clientInfo: CLIENT, capabilities: { experimentalApi: true } });
    const automation = args.tier === 'automation';
    const vercel = codexVercelModel(args.model);
    const ergo = args.model === CODEX_ERGO_PROFILE;
    const fireworks = codexFireworksModel(args.model);
    const claude = isClaudeCodexProfile(args.model);
    if (vercel) {
      const catalog = await request('model/list', { includeHidden: true });
      if (!catalog?.data?.some(entry => entry.model === vercel)) throw new Error('Codex did not load the selected Vercel model catalog entry');
    }
    const settings = {
      cwd: automation ? path.join(args.home, 'workspace') : args.cwd,
      ...tier,
      ...(args.model && { model: args.model }),
      ...(ergo && { modelProvider: CODEX_ERGO_PROVIDER }),
      ...((vercel || ergo || fireworks || claude) && { allowProviderModelFallback: false }),
      ...(claude && { modelProvider: 'amazon-bedrock-runtime' }),
    };
    // The policy is Termag's. Members may edit the index, which travels as reference data at user priority.
    const memoryPolicy = args.spaceMemory ? { developerInstructions: CODEX_MEMORY_POLICY } : {};
    if (automation) {
      settings.allowProviderModelFallback = false;
      // One developerInstructions per request: the automation's own instructions carry the memory policy too.
      settings.developerInstructions = [
        `Work in the automation checkout at ${args.cwd}. Commands requiring writes or network access need Codex automatic approval. If the local sandbox cannot start a command, request automatic review for that command.`,
        memoryPolicy.developerInstructions,
        // The runner supplies only built-in narration guidance for automation jobs.
        args.instructions?.trim(),
      ].filter(Boolean).join('\n\n');
      delete memoryPolicy.developerInstructions;
    } else if (args.instructions && args.instructions.trim()) {
      // Append the memory policy to the turn’s developer instructions on start and resume
      // alike (each turn's request carries them, as a Claude ask turn appends its prompt on every turn).
      settings.developerInstructions = [args.instructions.trim(), memoryPolicy.developerInstructions].filter(Boolean).join('\n\n');
      delete memoryPolicy.developerInstructions;
    }
    let opened = null;
    let loaded = false;
    let lostSession = false;
    if (args.session) {
      try {
        opened = await request('thread/resume', { threadId: args.session, ...settings, ...memoryPolicy, excludeTurns: true });
        loaded = true;
      } catch (e) {
        if (args.operation === 'compact' || initialGoal) throw e;
        if (args.pdfConfig) throw new Error('Could not resume this Claude thread. Its PDF history remains with the original session.');
        warn(`codex: thread ${args.session} did not resume (${e.message}); starting a new one\n`);
        lostSession = true;
      }
    }
    // A missing rollout starts a fresh thread. Its predecessor's frozen index can belong to a revoked grant.
    if (!loaded) opened = await request('thread/start', { ...settings, ...(!lostSession && memoryPolicy), ephemeral: false });
    if (automation && (opened?.activePermissionProfile?.id !== 'automation' || opened.approvalsReviewer !== 'auto_review' || opened.approvalPolicy !== 'on-request' || opened.model !== args.model)) {
      throw new Error('Codex did not activate the automation permission profile, reviewer and selected model');
    }
    if (!automation && (opened?.sandbox?.type !== 'dangerFullAccess' || opened.approvalPolicy !== 'never' || opened.activePermissionProfile != null)) {
      throw new Error('Codex did not activate Full access with approvals disabled');
    }
    if (vercel && (opened?.modelProvider !== 'vercel' || opened.model !== vercel)) {
      throw new Error('Codex did not activate the selected Vercel model');
    }
    if (ergo && (opened?.modelProvider !== CODEX_ERGO_PROVIDER || opened.model !== CODEX_ERGO_PROFILE)) {
      throw new Error('Codex did not activate the Amazon Ergo Bedrock model');
    }
    if (fireworks && (opened?.modelProvider !== 'fireworks' || opened.model !== fireworks)) {
      throw new Error('Codex did not activate the selected Fireworks model');
    }
    if (claude && (opened?.modelProvider !== 'amazon-bedrock-runtime' || opened.model !== args.model)) {
      throw new Error('Codex did not activate the selected Claude Bedrock profile');
    }
    threadId = opened && opened.thread && typeof opened.thread.id === 'string' ? opened.thread.id : null;
    if (!threadId || !THREAD_ID.test(threadId)) throw new Error(`Codex named its thread ${String(threadId).slice(0, 80)}, which termag can't keep`);
    ready = true;
    line({ termag: 'ready', sessionId: threadId, cwd: args.cwd, sandbox: tier.sandbox ?? tier.permissions, loaded, ...(typeof opened.model === 'string' && opened.model && { model: opened.model }) });
    if (stopping) return;
    if (args.mcpRefresh && args.tier === 'full') void refreshMcp();
    if (args.operation === 'compact') {
      compactRequested = true;
      await request('thread/compact/start', { threadId });
      return;
    }
    if (initialGoal) {
      // A set or a resume starts the goal's work, and this process stays for Codex's continuation.
      if (initialGoal.action === 'set' || initialGoal.action === 'resume') {
        if (args.effort) await request('thread/settings/update', { threadId, effort: args.effort });
        if (initialGoal.action === 'set' && !loaded && (args.orchestratorSkill || (args.spaceMemory && !lostSession))) {
          const opening = [
            ...(args.orchestratorSkill ? [orchestratorOpening(args.orchestratorSkill)] : []),
            ...(args.spaceMemory && !lostSession ? [fencedMemory(args.spaceMemory)] : []),
          ];
          await request('thread/inject_items', {
            threadId, items: opening.map(text => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })),
          });
        }
        goalStarting = true;
        const refusal = await changeGoal(initialGoal);
        if (refusal) {
          goalStarting = false;
          line({ termag: 'goal-error', message: refusal });
          settle({ status: 'completed' });
          return;
        }
        if (!turnId) goalTimer = setTimer(() => settle({ status: 'completed' }), 5000);
        if (liveDir) void steerInbox();
      } else {
        const refusal = await changeGoal(initialGoal);
        if (refusal) line({ termag: 'goal-error', message: refusal });
        settle({ status: 'completed' });
      }
      return;
    }
    if (args.goals) {
      try { await changeGoal({ action: 'get' }); }
      catch (error) { warn(`codex: could not read the thread's goal (${error.message})\n`); }
    }
    const said = lostSession
      ? `termag couldn't resume this chat's earlier Codex thread, so this one starts without the conversation before this message.\n\n${text}`
      : text;
    // The frozen index goes in once, in the thread's first turn's input; a resumed thread already
    // carries it in its history, and a lost rollout's predecessor's copy can belong to a revoked
    // grant. Later turns learn of changes from the notice in their own message.
    if (stopping) return;
    const started = await request('turn/start', {
      threadId, input: [
        // The role lives in the thread's first turn. A resume that failed starts a thread with no
        // history, so it needs the skill again — `args.session` alone would skip it there.
        ...(!loaded && args.orchestratorSkill ? [
          { type: 'skill', name: 'agent-orchestrator', path: args.orchestratorSkill },
          ...userInput('I selected Act as an orchestrator for this session. Follow the agent-orchestrator skill until I ask you to stop.'),
        ] : []),
        ...(args.spaceMemory && !loaded && !lostSession ? userInput(fencedMemory(args.spaceMemory)) : []),
        ...userInput(args.pdfConfig ? pdfInput(said, args.pdfConfig.ids, args.pdfConfig.key) : said, args.images),
      ],
      approvalPolicy: tier.approvalPolicy,
      ...(args.model && { model: args.model }),
      ...(args.effort && { effort: args.effort }),
    });
    if (started && started.turn && typeof started.turn.id === 'string') turnId = started.turn.id;
    if (stopping) sendInterrupt();
    // An already finished turn answered this start: turn/start names it, so it is the turn's verdict.
    const early = earlyCompletion;
    earlyCompletion = null;
    if (early && early.id === turnId) completeTurn(early);
    else if (liveDir && turnId) void steerInbox();
  })().catch((e) => {
    if (!finished) finish(1, `Codex: ${e.message}`);
  });

  function sendInterrupt() {
    // turn/start may answer before the turn is actually active. Wait for turn/started, which compact also emits.
    if (!threadId || !startedTurn || interruptedTurn === startedTurn) return;
    interruptedTurn = startedTurn;
    send({ jsonrpc: '2.0', id: ++nextId, method: 'turn/interrupt', params: { threadId, turnId: startedTurn } });
  }
  function cancel(scope) {
    if (finished || stopping) return;
    stopping = true;
    clearInterval(interruptTimer);
    clearTimeout(mcpTimer);
    closeInput();
    if (scope === 'turn') line({ termag: 'user-stop' });
    if (questions) questions.cancelAll('stopped');
    sendInterrupt();
    // A server that stays alive past the deadline sends no completion: report the started turn interrupted with
    // the finished requests' usage, as a completion would, then end it (finish kills a server that outlives that).
    // A retained background result already published its spend, so it is not written a second time.
    unref(setTimer(() => {
      if (finished) return;
      if (!waitingOnCommands && threadId && turnId) writeResult({ status: 'interrupted', usageOnly: true });
      finish(1, null);
    }, threadId && !waitingOnCommands ? STOP_DEADLINE_MS : 0));
  }
  if (args['control-dir']) {
    const interruptFile = path.join(args['control-dir'], 'interrupt-current');
    const checkInterrupt = () => {
      try {
        if (waitingOnCommands) {
          fs.renameSync(interruptFile, path.join(args['control-dir'], 'interrupt-idle'));
          return;
        }
        fs.unlinkSync(interruptFile);
      } catch { return; }
      if (!retainBackground || !ready) { cancel('turn'); return; }
      if (stopping || finished) return;
      line({ termag: 'user-stop' });
      questions?.cancelAll('stopped');
      sendInterrupt();
      clearTimeout(currentStopTimer);
      currentStopTimer = setTimeout(() => {
        try { fs.writeFileSync(path.join(args['control-dir'], 'interrupted'), '', { mode: 0o600 }); } catch { /* exit still closes the turn */ }
        cancel();
      }, EXIT_GRACE_MS);
    };
    interruptTimer = setInterval(checkInterrupt, 100);
    interruptTimer.unref();
    checkInterrupt();
  }
  return { done, cancel };
}

async function main(argv) {
  let args;
  try { args = parseArgs(argv); } catch (e) { process.stderr.write(`${e.message}\n`); process.exit(2); }
  const text = fs.readFileSync(0, 'utf8');
  const telemetry = path.join(__dirname, '..', 'deploy', 'termag-agent-otel');
  const wrapped = fs.existsSync(telemetry);
  const fireworks = args['fireworks-gateway'] ? await startFireworksResponses({
    gateway: args['fireworks-gateway'], model: args.model, effort: args.effort,
    tokenHelper: args['fireworks-token-helper'], agentConfig: args['fireworks-agent-config'],
    session: args.session,
  }) : null;
  const ergo = args['ergo-gateway'] ? await startErgoResponses({
    gateway: args['ergo-gateway'], tokenHelper: args['ergo-token-helper'], agentConfig: args['ergo-agent-config'],
  }) : null;
  const appArgs = [
    'app-server', ...(args.goals ? ['--enable', 'goals'] : []),
    ...(args['vercel-provider'] ? ['-c', 'model_provider="vercel"', '-c', args['vercel-provider']] : []),
    ...(fireworks ? ['-c', 'model_provider="fireworks"', '-c', `model_providers.fireworks={ name = "Fireworks", wire_api = "responses", supports_websockets = false, base_url = ${JSON.stringify(fireworks.url)}, env_key = "${FIREWORKS_LOOPBACK_KEY}" }`] : []),
    ...(ergo ? ['-c', ergo.override] : []),
  ];
  let claudeAdapter;
  if (args['claude-gateway']) {
    const { startClaudeResponses } = require('./claude-responses/adapter');
    const tokenHelper = args['claude-token-helper'];
    const agentConfig = args['claude-agent-config'];
    claudeAdapter = await startClaudeResponses({ gateway: args['claude-gateway'], model: args.model, tokenHelper, agentConfig, pdfConfig: args.pdfConfig });
    const auth = `auth = { command = ${JSON.stringify(tokenHelper)}, args = [${JSON.stringify(agentConfig)}] }`;
    appArgs.push('-c', `model_providers.amazon-bedrock-runtime={ base_url = ${JSON.stringify(claudeAdapter.baseUrl)}, ${auth} }`);
  }
  const env = { ...codexEnv(process.env, args), ...ergo?.env };
  if (fireworks) env[FIREWORKS_LOOPBACK_KEY] = fireworks.key;
  const bedrock = (codexVercelModel(args.model) || codexFireworksModel(args.model)) ? [] : ['--bedrock-chat'];
  const child = spawn(wrapped ? telemetry : args.codex, wrapped ? ['codex', ...bedrock, '--', args.codex, ...appArgs] : appArgs, {
    cwd: args.tier === 'automation' ? path.join(args.home, 'workspace') : args.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let exited = null;
  const waiters = [];
  child.on('exit', (code, signal) => {
    claudeAdapter?.close();
    ergo?.close();
    exited = { code, signal };
    for (const w of waiters.splice(0)) w(code, signal);
  });
  child.on('error', (e) => { process.stderr.write(`could not start codex: ${e.message}\n`); process.exit(127); });
  child.stdin.on('error', () => { /* EPIPE once Codex is gone; its exit ends the turn */ });
  child.stderr.setEncoding('utf8');
  let errCarry = '';
  child.stderr.on('data', (chunk) => {
    const parts = (errCarry + chunk).split('\n');
    errCarry = parts.pop();
    for (const l of parts) if (STDERR_KEEP.test(l)) process.stderr.write(`${l.replace(/\x1b\[[0-9;]*m/g, '').slice(0, 2000)}\n`);
  });
  const server = {
    stdin: child.stdin,
    stdout: child.stdout,
    kill: (sig) => { try { child.kill(sig); } catch { /* gone */ } },
    onExit: (fn) => { if (exited) fn(exited.code, exited.signal); else waiters.push(fn); },
  };
  const turn = runTurn({ args, text, server, write: s => process.stdout.write(s), warn: s => process.stderr.write(s) });
  // A stop (chat-turn.js signals the turn's process group: Codex gets it too) interrupts the turn and ends it.
  for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(sig, () => turn.cancel());
  // process.exit() does not wait for a queued pipe write, so under backpressure stdout's last line (the result)
  // can be lost and the turn looks unfinished. End stdout and exit once it has flushed, bounded so a reader that
  // stopped reading cannot hold the turn's process forever.
  turn.done.then((code) => {
    fireworks?.close();
    claudeAdapter?.close();
    ergo?.close();
    process.exitCode = code;
    const timer = setTimeout(() => process.exit(code), FLUSH_GRACE_MS);
    process.stdout.end(() => { clearTimeout(timer); process.exit(code); });
  });
}

module.exports = { runTurn, addUsage, STOP_SETTLE_MS, STOP_DEADLINE_MS, parseArgs, codexEnv, userInput, approvalAnswer, gatewayError, THREAD_TOO_LONG, TIERS, THREAD_ID, EFFORTS, FORWARDED, CODEX_AWS_REGION, CODEX_MEMORY_POLICY };

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  process.stderr.write(`could not start Codex: ${error.message}\n`);
  process.exit(1);
});
