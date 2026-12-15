'use strict';
// The agents a chat-runner turn can run (chat-runner.js starts the turn,
// chat-turn.js runs it), one entry each: what the runner and the turn wrapper
// ask of an engine, read from here instead of an `engine === 'pi'` at every
// turn. A new engine is an entry here, its launch in chat-runner.js
// (`headless`: its binary, argv, session file and history), and, when its
// stdout isn't Claude's stream-json, a normaliser that makes it so.
//
// claude: Claude Code (`claude -p`, stream-json), the default and what a turn,
//   state or meta from before engines is. Only it has live input, images,
//   MCP, model backends, telemetry, space memory and appended system prompts.
// pi: pi (`termag-pi-headless --headless -p --mode json`,
//   chat-pi-v1), its stream through pi-events.js. The runner names its
//   session; it leads its own process group, and every stop is SIGTERM to it
//   (the gotcha "A pi chat turn never loads the pi status extension, and is
//   stopped with SIGTERM to its process group"). Its own session file is
//   pi's own shape, not Claude's, so the turn wrapper keeps a Claude-shaped
//   transcript beside it (storedTranscript) for the orchestrator's stored copy.
// cursor: Cursor's agent CLI (`cursor-agent -p --output-format stream-json`,
//   chat-cursor-v1), its stream through cursor-events.js. Cursor names the
//   session (`--resume <id>` keeps it), and its own store is SQLite, so the
//   turn wrapper keeps the chat's transcript itself (runnerTranscript). Its
//   shell tools run under it, so it is stopped as pi is: SIGTERM to its group.
// devin: the Devin CLI's ACP server (`devin acp`, chat-devin-v1), which
//   devin-acp.js drives for the turn (its process is the turn's agent) and
//   devin-events.js reads. Devin names the session and session/load goes on
//   with it, but a load can fail and start a new one (resumeKeepsId false).
//   Its store is SQLite too (runnerTranscript), and it is stopped as Cursor is.
// codex: OpenAI's Codex CLI as an app server (`codex app-server`, chat-codex-v2), which codex-app.js drives
//   for the turn (the protocol a Codex pane's bridge speaks) and codex-events.js reads. Codex names the thread
//   and thread/resume goes on with it, but a resume can fail and start a new one (resumeKeepsId false). Its
//   rollouts are Codex's own shape, so the turn wrapper keeps the chat's transcript (runnerTranscript), and it is
//   stopped as Devin is: SIGTERM to its group, which codex-app.js turns into turn/interrupt.
//
// Each entry:
//   label                  what messages call the agent ("pi exited 1")
//   claudeCode             it is Claude Code: everything above that only Claude has
//   liveInput, images      a live turn's stdin, and a prompt.jsonl with image blocks
//   approvals              chat-turn.js answers its can_use_tool requests on stdin (meta.approvals, chat-approvals.js);
//                          Devin's driver answers its own (devin-acp.js `approve` tier)
//   sessionMadeBy          'engine' (the init line's session_id) or 'runner' (a uuid it passes in)
//   signals                { group, stop, interrupt }: whether the agent leads its own
//                          process group (spawned detached, signalled as a group), and
//                          the signal a stop and an interrupt send
//   stopReadsAsInterrupt   a stopped turn's own exit (143) reads as SIGINT downstream
//   canClear, canCompact   chat-reset and chat-compact
//   pagesHistory           chat-history says `more`, and chat-history-before pages
//   subagents, titles      Claude Code's subagent transcripts and session titles
//   paneResume             The launcher Open in Lab uses to resume the session, or false
//   createNormalizer       for a stream that isn't Claude's: () => { push(line) -> events[], end(exit) -> events[] }
//   rawLog                 the turn dir's file for that stream as the agent wrote it
//   runnerTranscript       the agent's own session store can't be read (SQLite): chat-turn.js writes the
//                          session's transcript, Claude-shaped, to <chats>/sessions/<engine>/<session>.jsonl,
//                          and history reads it
//   storedTranscript       the agent's own store is readable but not Claude-shaped (pi's): chat-turn.js writes
//                          the same Claude-shaped transcript for the orchestrator's stored copy, but history
//                          and resume keep reading the agent's own file
//   resumeKeepsId          a resumed turn always goes on in the session it was given; false: it may name a new one
//                          (a load that failed), so the session it was given goes to earlier, as an engine switch's does
//   costPerRun             its result's total_cost_usd is that run's own cost (pi, one process a turn), not the
//                          session's running total as Claude's `--resume` restores it (gotcha chat-turn-cost-session-total)

const ENGINE_SPECS = Object.freeze({
  claude: Object.freeze({
    id: 'claude',
    label: 'Claude',
    claudeCode: true,
    liveInput: true,
    images: true,
    approvals: true,
    sessionMadeBy: 'engine',
    signals: Object.freeze({ group: false, stop: 'SIGTERM', interrupt: 'SIGINT' }),
    stopReadsAsInterrupt: false,
    canClear: true,
    canCompact: true,
    pagesHistory: true,
    subagents: true,
    titles: true,
    paneResume: 'claude',
    createNormalizer: null,
    rawLog: null,
    runnerTranscript: false,
    storedTranscript: false,
    resumeKeepsId: true,
    costPerRun: false,
  }),
  pi: Object.freeze({
    id: 'pi',
    label: 'pi',
    claudeCode: false,
    liveInput: false,
    images: false,
    approvals: false,
    sessionMadeBy: 'runner',
    signals: Object.freeze({ group: true, stop: 'SIGTERM', interrupt: 'SIGTERM' }),
    stopReadsAsInterrupt: true,
    canClear: false,
    canCompact: false,
    pagesHistory: false,
    subagents: false,
    titles: false,
    paneResume: false,
    createNormalizer: () => require('./pi-events').createPiNormalizer(),
    rawLog: 'pi-events.jsonl',
    runnerTranscript: false,
    // pi's session file is pi's own shape (pi-session.js); the orchestrator's stored copy is Claude-shaped, so the
    // turn wrapper keeps one too. History and resume keep reading pi's own file, which a new box's restore writes
    // the stored copy into (pi-session.js piSessionFromClaude).
    storedTranscript: true,
    resumeKeepsId: true,
    costPerRun: true,
  }),
  cursor: Object.freeze({
    id: 'cursor',
    label: 'Cursor',
    claudeCode: false,
    liveInput: false,
    images: false,
    approvals: false,
    sessionMadeBy: 'engine',
    signals: Object.freeze({ group: true, stop: 'SIGTERM', interrupt: 'SIGTERM' }),
    stopReadsAsInterrupt: true,
    canClear: false,
    canCompact: false,
    pagesHistory: false,
    subagents: false,
    titles: false,
    paneResume: false,
    createNormalizer: () => require('./cursor-events').createCursorNormalizer(),
    rawLog: 'cursor-events.jsonl',
    runnerTranscript: true,
    storedTranscript: false,
    resumeKeepsId: true,
    costPerRun: false,
  }),
  devin: Object.freeze({
    id: 'devin',
    label: 'Devin',
    claudeCode: false,
    liveInput: false,
    images: false,
    approvals: false,
    sessionMadeBy: 'engine',
    signals: Object.freeze({ group: true, stop: 'SIGTERM', interrupt: 'SIGTERM' }),
    stopReadsAsInterrupt: true,
    canClear: false,
    canCompact: false,
    pagesHistory: false,
    subagents: false,
    titles: false,
    paneResume: false,
    createNormalizer: () => require('./devin-events').createDevinNormalizer(),
    rawLog: 'devin-events.jsonl',
    runnerTranscript: true,
    storedTranscript: false,
    resumeKeepsId: false,
    costPerRun: false,
  }),
  codex: Object.freeze({
    id: 'codex',
    label: 'Codex',
    claudeCode: false,
    liveInput: true,
    // chat-codex-images-v1: images, as Codex's localImage inputs (codex-app.js); no PDFs (chat-runner.js sendMessage).
    images: true,
    // codex-app.js answers Codex's own requests (accepted at the full tier, its only one), as Devin's driver does.
    approvals: false,
    sessionMadeBy: 'engine',
    signals: Object.freeze({ group: true, stop: 'SIGTERM', interrupt: 'SIGTERM' }),
    stopReadsAsInterrupt: true,
    canClear: true,
    canCompact: true,
    pagesHistory: false,
    subagents: true,
    titles: false,
    paneResume: 'codex',
    createNormalizer: () => require('./codex-events').createCodexNormalizer(),
    rawLog: 'codex-events.jsonl',
    runnerTranscript: true,
    storedTranscript: false,
    resumeKeepsId: false,
    costPerRun: false,
  }),
});

/** Every engine this runner can start, in the table's order (Claude first). */
const ENGINE_IDS = Object.freeze(Object.keys(ENGINE_SPECS));

function isEngineId(v) {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(ENGINE_SPECS, v);
}

/** An engine's entry. Anything else (none, an older record's, one this agent doesn't know) is Claude's. */
function engineSpec(id) {
  return isEngineId(id) ? ENGINE_SPECS[id] : ENGINE_SPECS.claude;
}

/** What a state file or turn meta records for its engine: nothing for Claude, the default an older record reads as. */
function engineTag(id) {
  return isEngineId(id) && id !== 'claude' ? { engine: id } : {};
}

function codexVercelModel(model) {
  return typeof model === 'string' && /^[a-z0-9-]+\/[a-z0-9._-]{1,120}$/.test(model) ? model : null;
}

const CODEX_ERGO_PROFILE = 'us.amazon.ergo-1.0';
const CODEX_ERGO_PROVIDER = 'termag-bedrock-ergo';
const CODEX_ERGO_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

function codexBedrockModel(model) {
  return typeof model === 'string' && (model === CODEX_ERGO_PROFILE || /^us\.openai\.[a-z0-9][a-z0-9.-]{0,80}$/.test(model)) ? model : null;
}

// A Fireworks resource id, or Nexus Auto's documented `auto` (services/fireworksGateway.ts FIREWORKS_MODEL_ID): the
// gateway and Fireworks' Chat Completions API both take it, so a chat stored on Auto migrates to Codex as `auto`.
function codexFireworksModel(model) {
  return typeof model === 'string' && /^(?:accounts\/[a-z0-9-]+\/(?:models|routers)\/[A-Za-z0-9._-]{1,120}|auto)$/.test(model) ? model : null;
}

module.exports = { CODEX_ERGO_PROFILE, CODEX_ERGO_PROVIDER, CODEX_ERGO_EFFORTS, codexBedrockModel, ENGINE_SPECS, ENGINE_IDS, engineSpec, engineTag, isEngineId, codexVercelModel, codexFireworksModel };
