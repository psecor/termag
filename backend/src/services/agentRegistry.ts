/**
 * Agent Registry
 *
 * Tracks connected user-agents. Two coexisting maps:
 *
 *   userAgents     — keyed by userId. Holds legacy per-user agents
 *                    (Mac via launchd, Linux host via systemd-user).
 *                    One per user; new connect kicks
 *                    the previous off. Backwards-compatible with all
 *                    pre-Instance code.
 *
 *   instanceAgents — keyed by instanceId. Holds the agent for a specific
 *                    AWS box (Instance row). Multiple per user, one per
 *                    instance. New connect kicks any previous agent for
 *                    the SAME instance, but does NOT touch the user's
 *                    legacy agent or other instances.
 *
 * `sendToAgent(userId, ...)` still works for callers that don't know
 * about boxes (anything pre-Task E). Per-instance routing is
 * `sendToInstanceAgent(instanceId, ...)`.
 */

import { noteChatDispatch } from './runningChatTurns';
import { WebSocket, type RawData } from 'ws';
import { chatHistorySpanAttributes } from './chatSpanAttributes';
import { forgetBoxOwner, rememberBoxOwner } from './boxOwners';
import { hostSampleData } from './hostSamples';
import { Instance, User } from '@prisma/client';
import { prisma } from '../db';
import { withCodexPaneMemory } from './codexPaneMemory';
import { reconstructUserSessions, reconstructInstanceSessions } from './agentRuntime';
import { MAX_CAPABILITIES_CEILING, parseAgentHello, wellFormedCapabilities } from './agentHello';
import { MAX_CAPABILITIES_FLAG, maxCapabilitiesNow } from './helloCapabilitiesLimit';
import {
  AgentConnection,
  connectUpdate,
  parseAgentConnection,
  registryKeyOf,
  stuckMarkDropUpdate,
  warmCompletionUpdate,
} from './instanceLifecycle';
import { describeOnWarmRun, onWarmRunUpdate, parseOnWarmReport, promotesToWarm } from './onWarmStatus';
import { deliverToInstance, CREDENTIALS_CAPABILITY } from './credentialDelivery';
import { onClaimRunUpdate, parseOnClaimReport } from './onClaimStatus';
import { syncBoxAuthorizedKeys } from './sshKeySync';
import { clearsPowerErrorOnConnect } from './boxPowerPolicy';
import { recordBoxStartReady } from './boxStartLatency';
import { recordBoxReady } from './boxPowerEvents';
import { isTerminalReport, noteBoxActivity } from './boxActivity';
import { QUARANTINED } from './boxQuarantinePolicy';
import { personalizeNewBox } from './newBoxDotfiles';
import { notifyWorkspaceChange } from './workspaceEvents';
import { AGENT_TRACE_CONTEXT_CAPABILITY, agentTraceparent, withSpan } from './tracing/spans';


interface ConnectedAgent {
  ws: WebSocket;
  conn: AgentConnection;
  capabilities: string[];
  // Every well-formed capability the hello announced, before the bound
  // (agentHello.ts wellFormedCapabilities): what a changed bound is
  // reapplied from (reapplyCapabilityBound).
  announcedCapabilities: string[];
  // From the hello (agentHello.ts); null until it arrives or from an older agent.
  agentCommit: string | null;
  agentCommitAt: Date | null;
  // Until the hello, empty capabilities mean "not said yet", not "can't".
  helloReceived: boolean;
  pendingRequests: Map<string, {
    resolve: (data: any, bytes?: number) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
    /** The RPC's type, so a chat-history reply's own size can be measured as it arrives. */
    type: string;
  }>;
}

const userAgents = new Map<string, ConnectedAgent>();      // userId → agent (legacy)
const instanceAgents = new Map<string, ConnectedAgent>();  // instanceId → agent (V1+)


/**
 * How an agent RPC failed, for callers that must tell the two apart (a tool
 * update: services/toolUpdate/runs.ts). Both are plain Errors to everyone
 * else, with the messages they always had.
 *
 * AgentReplyError: the agent answered, with a top-level `error`; it did not
 * do what was asked.
 */
export class AgentReplyError extends Error {
  /** A fixed word for a failure agentReplyCode knows, else undefined: the span's description (`AgentReplyError git_dirty`). */
  readonly code: string | undefined;
  constructor(message: string) { super(message); this.name = 'AgentReplyError'; this.code = agentReplyCode(message); }
}

/**
 * The agent's error text never reaches a span (services/tracing/scrub.ts keeps a type and a code only), so a reply
 * error that recurs is told apart by a fixed word for what the text says, carried as the error's `code`, which the
 * span's exception description and `termag.rpc.error_code` keep. Without it every failed `git-worktree-remove` read
 * as a bare `AgentReplyError` (Dec 2026). Mostly git's messages; anything else has none.
 */
const AGENT_REPLY_CODES: ReadonlyArray<[RegExp, string]> = [
  // git-worktree-add's (agent/git-worktree-add.js): what is left once it has pruned and retried. Before the generic
  // ones below, which would read most of them as `already_exists`.
  [/is a missing but (already registered|locked) worktree/, 'git_stale_worktree'],
  [/already exists with commits that/, 'git_branch_diverged'],
  [/a branch named '.*' already exists/, 'git_branch_exists'],
  [/is already (checked out|used by worktree) at|already checked out in another worktree/, 'git_branch_checked_out'],
  [/the project directory .* does not exist/, 'git_no_dir'],
  [/detected dubious ownership/, 'git_dubious_ownership'],
  [/Unable to create '.*\.lock': File exists|cannot lock ref/, 'git_locked'],
  [/invalid reference: HEAD\b/, 'git_unborn_head'],
  [/invalid reference|not a valid object name/, 'git_invalid_ref'],
  // The agent's own words for an add it could not finish, including the two it
  // raises before the add starts. All end in "try again", which no generic
  // pattern below matches, but they are here with the rest of the add's.
  [/git did not finish adding .* within \d+s/, 'git_add_timeout'],
  [/changed while it was being recovered; try again/, 'git_branch_changed'],
  [/was interrupted and cannot be verified yet; try again/, 'git_add_unverified'],
  [/not enough of the caller's wait left to add .*; try again/, 'git_add_no_time'],
  [/contains modified or untracked files/, 'git_dirty'],
  [/is not a working tree/, 'git_not_a_worktree'],
  [/locked working tree|is locked/, 'git_locked'],
  [/not fully merged/, 'git_unmerged'],
  [/cannot change to/, 'git_no_dir'],
  [/not a git repository/, 'git_not_a_repo'],
  [/already exists/, 'already_exists'],
  [/EACCES|[Pp]ermission denied/, 'permission_denied'],
  [/ENOSPC|No space left/, 'no_space'],
  [/ENOENT|No such file or directory/, 'not_found'],
];

export function agentReplyCode(message: string): string | undefined {
  for (const [pattern, code] of AGENT_REPLY_CODES) if (pattern.test(message)) return code;
  return undefined;
}

/**
 * AgentTransportError: no answer came, because the request timed out, the
 * socket dropped while it was pending, or no agent was connected. After a
 * send, the agent may or may not have acted on it.
 */
export class AgentTransportError extends Error {
  constructor(message: string) { super(message); this.name = 'AgentTransportError'; }
}

/** AgentNotConnectedError: the AgentTransportError of a request that was never sent, as no agent was connected. */
export class AgentNotConnectedError extends AgentTransportError {
  constructor(message: string) { super(message); this.name = 'AgentNotConnectedError'; }
}

export interface ConnectedOwnedBox {
  instance: Instance;
  user: User;
  agentCommit: string | null;
  capabilities: string[];
}

/** What an owned box's agent said about itself on connect, for listeners outside this module. */
export interface BoxAgentHelloEvent extends ConnectedOwnedBox {
  /**
   * Resolves once the hello's host identity write and credential delivery
   * have finished, whether or not they succeeded: hostHome decides the
   * project dir, and the GitHub broker has to be in place before a clone.
   */
  settled: Promise<void>;
}

/** A frame an owned box's agent sent unprompted, with the box the socket is bound to. */
export interface BoxAgentFrame {
  instance: Instance;
  user: User;
  msg: Record<string, unknown>;
}

// Listeners on owned boxes' agents (services/boxUpdate, services/projectClone).
// Listeners rather than imports: those modules send through this one, and
// this module importing them back would be a cycle.
const boxHelloListeners = new Set<(ev: BoxAgentHelloEvent) => void>();
const boxFrameListeners = new Map<string, Set<(frame: BoxAgentFrame) => void>>();

/** Every agent hello, including a per-user agent and a warm box. Warm boxes have no user. */
export interface AgentHelloEvent {
  userId: string | null;
  instanceId: string | null;
  capabilities: readonly string[];
}

const agentHelloListeners = new Set<(ev: AgentHelloEvent) => void>();

/** At most ten names of a list, and how many more, for a log line. */
function namesOf(list: readonly string[]): string {
  return list.slice(0, 10).join(',') + (list.length > 10 ? `, and ${list.length - 10} more` : '');
}

/**
 * Applies a changed capability bound (helloCapabilitiesLimit.ts) to every
 * agent that has said hello: its kept capabilities become its announced ones
 * up to the bound. Capability checks read the live list, so they see it at
 * once; the hello's listeners ran on the list as it was then.
 */
export function reapplyCapabilityBound(bound: number): void {
  for (const agent of [...userAgents.values(), ...instanceAgents.values()]) {
    if (!agent.helloReceived) continue;
    const next = agent.announcedCapabilities.slice(0, bound);
    if (next.length === agent.capabilities.length) continue;
    console.log(`[AGENT] capability bound now ${bound}: ${registryKeyOf(agent.conn).label} keeps ${next.length} of ${agent.announcedCapabilities.length} (was ${agent.capabilities.length})`);
    agent.capabilities = next;
  }
}

function emitAgentHello(ev: AgentHelloEvent, label: string): void {
  for (const listener of agentHelloListeners) {
    try {
      listener(ev);
    } catch (err) {
      console.error(`[AGENT] a hello listener failed for ${label}:`, (err as Error).message);
    }
  }
}

/** Called after any agent's hello is recorded. Returns the unsubscribe. */
export function onAgentHello(listener: (ev: AgentHelloEvent) => void): () => void {
  agentHelloListeners.add(listener);
  return () => { agentHelloListeners.delete(listener); };
}

/** Called after an owned box's agent has said hello and its fields are recorded. Returns the unsubscribe. */
export function onBoxAgentHello(listener: (ev: BoxAgentHelloEvent) => void): () => void {
  boxHelloListeners.add(listener);
  return () => { boxHelloListeners.delete(listener); };
}

/** An ownerless pool box's hello or frame (an environment pool's, services/envPool.ts). */
export interface PoolBoxEvent { instance: Instance; capabilities: readonly string[]; msg: Record<string, unknown> }
const poolBoxListeners = new Map<string, Set<(ev: PoolBoxEvent) => void>>();

/**
 * Called for each frame of this type (or `hello`) from an ownerless pool box's
 * agent: an environment pool prepares a box before anybody owns it, and its
 * frames would otherwise go nowhere. Returns the unsubscribe.
 */
export function onPoolBoxFrame(type: string, listener: (ev: PoolBoxEvent) => void): () => void {
  let listeners = poolBoxListeners.get(type);
  if (!listeners) poolBoxListeners.set(type, listeners = new Set());
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function emitPoolBox(type: string, ev: PoolBoxEvent, label: string): void {
  for (const listener of poolBoxListeners.get(type) ?? []) {
    try {
      listener(ev);
    } catch (err) {
      console.error(`[AGENT] a pool ${type} listener failed for ${label}:`, (err as Error).message);
    }
  }
}

/** Called for each frame of this type from an owned box's agent. Returns the unsubscribe. */
export function onBoxAgentFrame(type: string, listener: (frame: BoxAgentFrame) => void): () => void {
  let listeners = boxFrameListeners.get(type);
  if (!listeners) boxFrameListeners.set(type, listeners = new Set());
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

// Terminal subscribers: streamId → { callback, agent, instanceId }. Like a
// browser pane's, a terminal stream is bound to the agent socket that opened
// its PTY: only that socket may feed it, input goes only to it, and its close
// ends the stream with a TERMINAL_AGENT_GONE event. The agent kills every PTY
// when its socket closes (agent/agent.js), so a box agent that reconnects is a
// new socket holding none of them. Routing by key sent a pane's keystrokes to
// that new socket, which dropped them, and the pane sat on a socket that still
// looked connected until the page was reloaded.
type TerminalStream = { onData: (msg: any) => void; agent: ConnectedAgent; instanceId: string | null };
const terminalStreams = new Map<string, TerminalStream>();

/** What a terminal stream's subscriber hears when the agent socket holding its PTY closes. */
export const TERMINAL_AGENT_GONE = 'terminal-agent-gone';
/**
 * The close the terminal socket gets for TERMINAL_AGENT_GONE: 1012, "service
 * restart". The browser (frontend/src/utils/terminalReconnect.ts) and the TUI
 * (tui/src/terminalSocket.ts) read any close but a parked box's as a drop and
 * dial again, which reattaches once the agent is back.
 */
export const TERMINAL_AGENT_GONE_CLOSE_CODE = 1012;

// Browser pane subscribers: streamId → { callback, holder }.
// A stream is bound to the agent socket that opened its browser: only that
// socket may feed it, and its close ends the stream, whether or not another
// agent has taken over the key by then (a box update does exactly that).
type BrowserStream = { onEvent: (msg: any) => void; agent: ConnectedAgent; instanceId: string | null };
const browserStreams = new Map<string, BrowserStream>();
// browser-blocked and browser-checkout come from guest panes only.
const BROWSER_STREAM_EVENTS: ReadonlySet<string> = new Set(['browser-frame', 'browser-nav', 'browser-exit', 'browser-blocked', 'browser-checkout', 'browser-dialog', 'browser-dialog-closed']);

let requestCounter = 0;

// A process draining for a deploy hands its agents to the new one. Their close
// here is not a disconnect: stamping agentDisconnectedAt could land after the
// new process recorded the reconnect, and the warm pool would read it as down.
let draining = false;

export function setAgentRegistryDraining(value: boolean): void {
  draining = value;
}

function nextRequestId(): string {
  return `req_${++requestCounter}_${Date.now()}`;
}

// A box's agent coming or going changes what its owner's box list says (a
// start lands as ready here), so their open tabs refetch it rather than keep
// the list from before. Read agent.conn when it happens, not the connection
// the socket registered with: a claim (rebindInstanceOwner) or a return to the
// pool (disownInstanceAgent) changes the owner without a reconnect. A warm box
// has no owner, so nobody is told.
function notifyBoxOwner(agent: ConnectedAgent): void {
  if (agent.conn.kind === 'owned-box') notifyWorkspaceChange(agent.conn.user.id, 'boxes');
}

export function registerAgent(user: User | null, ws: WebSocket, instance: Instance | null): void {
  const conn = parseAgentConnection({ user, instance });
  if (!conn) {
    ws.close(1008, 'agent token must carry a user or an instance');
    return;
  }

  const { scope, key: targetKey, label } = registryKeyOf(conn);
  const targetMap = scope === 'instance' ? instanceAgents : userAgents;

  // Replace any existing agent for the SAME key. Other agents (e.g. the
  // user's Mac while we're connecting an instance) stay put.
  const existing = targetMap.get(targetKey);
  if (existing && existing.ws.readyState === WebSocket.OPEN) {
    existing.ws.close(1000, 'replaced by new agent');
  }

  const agent: ConnectedAgent = {
    ws,
    conn,
    capabilities: [],
    announcedCapabilities: [],
    agentCommit: null,
    agentCommitAt: null,
    helloReceived: false,
    pendingRequests: new Map(),
  };
  targetMap.set(targetKey, agent);

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());

      // Response to a pending request
      if (msg.requestId && agent.pendingRequests.has(msg.requestId)) {
        const pending = agent.pendingRequests.get(msg.requestId)!;
        clearTimeout(pending.timer);
        agent.pendingRequests.delete(msg.requestId);

        if (msg.error) {
          pending.reject(new AgentReplyError(msg.error));
        } else {
          // The tunnel is not compressed, so the message's size is the reply's size on it.
          pending.resolve(msg.data, pending.type === 'chat-history' ? wireBytes(raw) : undefined);
        }
        return;
      }

      // Agent identifying itself on connect. Handled synchronously: a frame
      // that follows the hello on this socket must already see its
      // capabilities, so the bound is the one held in memory
      // (helloCapabilitiesLimit.ts), not a flag read here.
      if (msg.type === 'hello') {
        const maxCapabilities = maxCapabilitiesNow();
        const hello = parseAgentHello(msg, maxCapabilities);
        if (!hello) return;
        // A capability past the bound reads as missing on every capability
        // check, and the log line below prints only the kept list. Both
        // outgrowths of the bound were silent for weeks, so name what was cut,
        // and what was ignored for its shape.
        const wellFormed = wellFormedCapabilities(msg.capabilities);
        const cut = wellFormed.slice(hello.capabilities.length);
        if (cut.length > 0) {
          console.warn(
            `[AGENT] Hello: ${label} announced ${wellFormed.length} capabilities, past the bound of ${maxCapabilities}; ` +
            `these read as missing: ${namesOf(cut)}. The agent's list outgrew the bound: raise ${MAX_CAPABILITIES_FLAG}`,
          );
        }
        const ignored = Array.isArray(msg.capabilities) ? msg.capabilities.length - wellFormed.length : 0;
        if (ignored > 0) {
          console.warn(`[AGENT] Hello: ${label} sent ${ignored} capabilities that are not well formed, or past the ceiling of ${MAX_CAPABILITIES_CEILING}; ignored`);
        }
        agent.announcedCapabilities = wellFormed;
        agent.capabilities = hello.capabilities;
        agent.agentCommit = hello.agentCommit;
        agent.agentCommitAt = hello.agentCommitAt;
        agent.helloReceived = true;
        console.log(
          `[AGENT] Hello: ${label} unixUser=${hello.unixUser} home=${hello.home} ` +
          `hostname=${hello.hostname ?? 'unknown'} agentVersion=${hello.agentVersion ?? 'unknown'} ` +
          `agentCommit=${hello.agentCommit?.slice(0, 12) ?? 'unknown'} warm=${hello.warm}` +
          (hello.capabilities.length ? ` capabilities=${hello.capabilities.join(',')}` : ''),
        );
        let credentials: Promise<void> = Promise.resolve();
        if (conn.kind === 'owned-box' && hello.capabilities.includes(CREDENTIALS_CAPABILITY)) {
          credentials = deliverToInstance(conn.instance.id, conn.user.id).catch(err => {
            console.error(`[CRED] delivery to ${label} failed:`, err.message);
          });
        }
        let hostIdentity: Promise<unknown> = Promise.resolve();
        // Only an instance-bound connection has a row to record this on; a
        // per-user token names no host, so there is nothing to write.
        if (instance) {
          hostIdentity = prisma.instance.update({
            where: { id: instance.id },
            data: { hostUnixUser: hello.unixUser, hostHome: hello.home, ...hostSampleData(hello.host) },
          }).catch(err => {
            console.error(`[AGENT] Failed to record host identity for instance ${instance.id}:`, err.message);
          });
          // Catches up a box that was offline when its owner's keys changed.
          if (instance.userId && instance.kind === 'ec2') {
            syncBoxAuthorizedKeys(instance.id, instance.userId, hello.home).catch(err => {
              console.error(`[SSH-KEYS] instance ${instance.name}: sync on connect failed:`, err.message);
            });
          }
          // The backend starts the warm run rather than cloud-init, so the
          // GitHub token this RPC carries once the on-warm scripts need one is
          // handed to a connected agent and never rides in user_data. Re-sent
          // on every reconnect while the box is still warming, which is how a
          // run interrupted by an agent restart resumes reporting; the agent's
          // start is idempotent.
          // An environment pool's box: its pool code
          // sends environment-prepare, reading the row again first.
          if (hello.warm && conn.kind === 'warm-box') {
            emitPoolBox('hello', { instance, capabilities: hello.capabilities, msg }, label);
          }
          if (hello.warm && instance.status === 'warming') {
            console.log(`[POOL] instance ${instance.name} agent connected, starting the on-warm run`);
            // The status above is the token check's; the run carries a GitHub
            // token, so it goes only to a box still warming now.
            prisma.instance.findUnique({ where: { id: instance.id }, select: { status: true } })
              .then(row => {
                if (row?.status !== 'warming') {
                  console.warn(`[POOL] instance ${instance.name} is ${row?.status ?? 'gone'} now; not starting the on-warm run`);
                  return;
                }
                return sendToInstanceAgent(instance.id, 'on-warm-start', {});
              })
              .catch(err => {
                // Not fatal to the socket. The stuck sweep fails a box whose warm
                // run never reports, and the next reconnect tries again.
                console.error(`[POOL] instance ${instance.name} on-warm-start failed:`, err.message);
              });
          }
        }
        if (conn.kind === 'owned-box') {
          // The worktime accumulator banks runner sessions under this owner (services/boxOwners.ts).
          rememberBoxOwner(conn.instance.id, conn.user.unixUsername);
          // A box launched for its owner and marked for their dotfiles
          // (services/newBoxDotfiles.ts): after credentials, so a private
          // repository clones through the broker, and before the hello
          // settles, so a clone waits for the run as on a claimed box.
          let dotfiles: Promise<void> = Promise.resolve();
          if (conn.instance.onClaimStatus === 'pending' && !conn.instance.claimedAt) {
            const id = conn.instance.id;
            dotfiles = Promise.all([hostIdentity, credentials])
              .then(() => personalizeNewBox(id, hello.home, { prisma, send: (i, type, payload) => sendToInstanceAgent(i, type, payload) }));
          }
          const event: BoxAgentHelloEvent = {
            instance: conn.instance, user: conn.user, agentCommit: hello.agentCommit, capabilities: hello.capabilities,
            settled: Promise.all([hostIdentity, credentials, dotfiles]).then(() => { settledOwnedConns.add(conn); }),
          };
          for (const listener of boxHelloListeners) {
            try {
              listener(event);
            } catch (err) {
              console.error(`[AGENT] a hello listener failed for ${label}:`, (err as Error).message);
            }
          }
        }
        // The live connection, not the one this socket registered with. A warm
        // box claimed in place is owned by the time a late hello arrives, and
        // that hello is what opens the chat gate.
        const live = agent.conn;
        emitAgentHello({
          userId: live.kind === 'warm-box' ? null : live.user.id,
          instanceId: live.kind === 'user-agent' ? null : live.instance.id,
          capabilities: hello.capabilities,
        }, label);
        return;
      }

      if (msg.type === 'on-warm-status') {
        // Only an instance-bound connection owns these columns; a per-user
        // token names no box to write them on.
        if (!instance) return;
        const report = parseOnWarmReport(msg);
        if (!report) {
          console.warn(`[POOL] instance ${instance.name} sent an unreadable on-warm status`);
          return;
        }
        console.log(`[POOL] instance ${instance.name} on-warm ${describeOnWarmRun(report)}`);
        // updateMany rather than update because the where clause is guarded on
        // `warming`, so a box the sweep already failed, or one terminated
        // mid-run, reports its last state into nothing instead of throwing or
        // rewriting a settled outcome.
        prisma.instance.updateMany(onWarmRunUpdate(instance.id, report))
          .then(() => promotesToWarm(report) ? markWarmIfComplete(instance.id) : undefined)
          .catch(err => {
            console.error(`[POOL] Failed to record on-warm status for instance ${instance.id}:`, err.message);
          });
        // An environment pool box runs the hook during its prepare: its pool code records it (services/envPool.ts).
        if (agent.conn.kind === 'warm-box') emitPoolBox('on-warm-status', { instance, capabilities: agent.capabilities, msg }, label);
        return;
      }

      if (msg.type === 'on-claim-status') {
        if (!instance) return;
        const report = parseOnClaimReport(msg);
        if (!report) {
          console.warn(`[CLAIM] instance ${instance.name} sent an unreadable on-claim status`);
          return;
        }
        console.log(`[CLAIM] instance ${instance.name} personalization ${report.state}`);
        prisma.instance.updateMany(onClaimRunUpdate(instance.id, report)).catch(err => {
          console.error(`[CLAIM] Failed to record on-claim status for instance ${instance.id}:`, err.message);
        });
        return;
      }

      // Streaming terminal data from agent, and the pane's exit (agent/agent.js term.onExit),
      // which the viewer's socket turns into {type:'exit'} (index.ts). Before this the exit
      // reached no stream, so a viewer on a pane that ended (tmux's "no sessions" on a box
      // just up) never heard it.
      if ((msg.type === 'terminal-data' || msg.type === 'terminal-exit') && msg.streamId) {
        const stream = terminalStreams.get(msg.streamId);
        // Stream ids are guessable, so only the agent that holds a stream may feed it.
        if (stream && stream.agent === agent) {
          // The agent let go of an exited stream already: so does the registry.
          if (msg.type === 'terminal-exit') terminalStreams.delete(msg.streamId);
          stream.onData(msg);
        } else if (msg.type === 'terminal-exit') {
          // An exit for a stream nobody here reads: the agent has dropped it itself.
        } else {
          // Nobody here reads this stream, e.g. the agent spawned it after the
          // attach RPC timed out. Only the backend knows that, so it closes it.
          ws.send(JSON.stringify({ type: 'terminal-close', streamId: msg.streamId }));
        }
        return;
      }

      // A browser pane's frames, navigation and exit.
      if (typeof msg.type === 'string' && BROWSER_STREAM_EVENTS.has(msg.type) && msg.streamId) {
        const stream = browserStreams.get(msg.streamId);
        if (stream && stream.agent === agent) {
          if (msg.type === 'browser-exit') browserStreams.delete(msg.streamId);
          stream.onEvent(msg);
        } else if (msg.type !== 'browser-exit') {
          // Nobody here reads this stream (the viewer left while the attach
          // was in flight); only the backend knows that, so it closes it.
          ws.send(JSON.stringify({ type: 'browser-close', streamId: msg.streamId }));
        }
        return;
      }

      const frameListeners = typeof msg.type === 'string' ? boxFrameListeners.get(msg.type) : undefined;
      // agent.conn rather than conn: a warm box claimed while connected is owned without a reconnect.
      const owner = agent.conn;
      if (typeof msg.type === 'string' && owner.kind === 'warm-box') emitPoolBox(msg.type, { instance: owner.instance, capabilities: agent.capabilities, msg }, label);
      if (frameListeners && owner.kind === 'owned-box') {
        for (const listener of frameListeners) {
          try {
            listener({ instance: owner.instance, user: owner.user, msg });
          } catch (err) {
            console.error(`[AGENT] a ${msg.type} listener failed for ${label}:`, (err as Error).message);
          }
        }
      }
    } catch {
      // ignore malformed messages
    }
  });

  ws.on('close', () => {
    // The browsers died with this socket; tell their viewers now rather than
    // leaving a frozen last frame until they close the pane. This runs for a
    // replaced socket too: its replacement holds the key by now, but not
    // these browsers, so the guard below must not skip it.
    for (const [streamId, stream] of browserStreams) {
      if (stream.agent !== agent) continue;
      browserStreams.delete(streamId);
      try {
        stream.onEvent({ type: 'browser-exit', streamId, reason: 'agent disconnected' });
      } catch (err) {
        console.error(`[BROWSER-PANE] exit listener failed for ${streamId}:`, (err as Error).message);
      }
    }
    // Its terminals' PTYs are gone too: end each stream so its socket closes
    // and the pane redials. Not while draining: the drain closes every
    // terminal socket itself, a moment after the agents, so that a pane
    // redialling finds its box on the serving process
    // (services/orchestratorDrain.ts). A replaced socket's terminals end here
    // too, for the same reason as its browsers.
    if (!draining) {
      for (const [streamId, stream] of terminalStreams) {
        if (stream.agent !== agent) continue;
        terminalStreams.delete(streamId);
        try {
          stream.onData({ type: TERMINAL_AGENT_GONE, streamId });
        } catch (err) {
          console.error(`[TERMINAL] agent-gone listener failed for ${streamId}:`, (err as Error).message);
        }
      }
    }
    // Only remove if this is still the current agent for the key. Without
    // that guard a replaced socket's close would stamp over the live agent.
    if (targetMap.get(targetKey)?.ws === ws) {
      for (const [, pending] of agent.pendingRequests) {
        clearTimeout(pending.timer);
        pending.reject(new AgentTransportError('Agent disconnected'));
      }
      targetMap.delete(targetKey);
      if (conn.kind !== 'user-agent' && !draining) {
        prisma.instance.update({
          where: { id: conn.instance.id },
          data: { agentDisconnectedAt: new Date() },
        }).then(() => notifyBoxOwner(agent)).catch(err => {
          console.error(`[AGENT] Failed to stamp disconnect for instance ${conn.instance.id}:`, err.message);
        });
      }
      console.log(`[AGENT] Disconnected: ${label}`);
    }
  });

  console.log(`[AGENT] Connected: ${label}`);

  if (conn.kind !== 'user-agent') {
    const box = conn.instance;
    // The token was checked before this socket was in the map, so a
    // quarantine that landed in between had no socket to drop. Read the row
    // again now that it is, and drop it here instead.
    Promise.resolve()
      .then(() => prisma.instance.findUnique({ where: { id: box.id }, select: { status: true } }))
      .then(row => {
        if (row?.status === QUARANTINED && instanceAgents.get(box.id) === agent) {
          dropInstanceAgent(box.id, 'quarantined after its token was checked');
        }
      })
      .catch(err => console.error(`[AGENT] quarantine re-check for instance ${box.id} failed:`, err.message));
    const connectedAt = new Date();
    // Fire-and-forget; the connection is good regardless of whether these DB
    // writes land. Their order is load-bearing at both steps. The guarded
    // readyAt write has to land before the status flip clears its own
    // `provisioning` predicate, and that guard is what keeps the cold baseline
    // honest: it skips boxes that were already ready before the column
    // existed, external boxes whose agent the orchestrator never launched, and
    // pool boxes, whose equivalent measurement is warmedAt. The promotion then
    // has to follow the connect update rather than race it, because
    // connectUpdate's status comes from the row as read at auth time and would
    // write a stale "warming" back over a promotion that already landed. Every
    // write runs after the map insert, so the liveness lookup inside
    // markWarmIfComplete sees this socket.
    prisma.instance.updateMany({
      where: { id: box.id, status: 'provisioning', readyAt: null },
      data: { readyAt: connectedAt },
    }).then(first => {
      // The write-once readyAt landed: this is the box's first connect, the end of cold provisioning.
      if (first.count === 1) {
        void boxEnvironmentName(box.id).then(env => recordBoxReady(box, connectedAt, env));
      }
      return prisma.instance.updateMany(connectUpdate(box, connectedAt));
    })
      .then(applied => {
        if (applied.count === 0) {
          // The status moved under us, so its write was declined. The agent is
          // still connected, and the pool's liveness predicate reads this column
          // against agentDisconnectedAt, so it is recorded either way.
          return prisma.instance.updateMany({
            where: { id: box.id },
            data: { lastConnectedAt: connectedAt },
          }).then(() => prisma.instance.updateMany(stuckMarkDropUpdate(box.id)));
        }
        // A termag start ends when this write lands. A connect from stopped
        // or hibernated was powered on outside termag and has no request clock.
        if (box.status === 'starting') recordBoxStartReady(box.id, connectedAt.getTime());
        if (!clearsPowerErrorOnConnect(box.status)) return undefined;
        return prisma.instance.updateMany({
          where: { id: box.id, status: 'ready' },
          data: { provisioningError: null },
        });
      })
      .then(() => markWarmIfComplete(box.id))
      .then(() => notifyBoxOwner(agent)).catch(err => {
      console.error(`[AGENT] Failed to record connect for instance ${box.id}:`, err.message);
    });
  }

  switch (conn.kind) {
    case 'user-agent': {
      const owner = conn.user;
      // Legacy per-user: reconstruct tmux sessions after a short delay.
      // Fire-and-forget.
      setTimeout(() => {
        reconstructUserSessions(owner.id, owner.unixUsername).catch(err => {
          console.error(`[AGENT] Session reconstruction failed for ${owner.unixUsername}:`, err.message);
        });
      }, 2000);
      break;
    }
    case 'owned-box': {
      const { user: owner, instance: box } = conn;
      // Reconstruct only this instance's projects so a box-reboot can
      // reattach Claude/cursor/devin sessions without touching projects
      // that live on other agents (e.g. the user's Mac).
      setTimeout(() => {
        reconstructInstanceSessions(box.id, owner.id, owner.unixUsername).catch(err => {
          console.error(`[AGENT] Instance reconstruction failed for ${box.name}:`, err.message);
        });
      }, 2000);
      break;
    }
    case 'warm-box':
      // No owner and no projects yet; reconstruction happens when the claim
      // path assigns an owner.
      break;
    default: {
      const unreachable: never = conn;
      return unreachable;
    }
  }
}

/**
 * Promote a warming box to warm once both halves have landed: its agent is
 * connected and its on-warm run succeeded. Safe to call from either side, in
 * either order, any number of times — the guards live in the where clause.
 */
export async function markWarmIfComplete(instanceId: string): Promise<void> {
  const update = warmCompletionUpdate(instanceId, isInstanceAgentConnected(instanceId), new Date());
  if (!update) return;
  await prisma.instance.updateMany(update);
}

/**
 * Give a connected warm box's agent an owner, in place.
 *
 * A pool box registers as `{kind: 'warm-box'}` with nobody attached, and the
 * claim makes it somebody's. Rewriting the connection here is what lets
 * `sendForProject`, status routing and `getConnectedAgents` work on the box
 * the moment the claim returns, instead of after a reconnect picks the owner
 * up from the token. The registry key does not change: it was already the
 * instance id, which the claim does not touch.
 *
 * Returns an undo, or null when no live agent holds this instance.
 */
export function rebindInstanceOwner(instance: Instance, user: User): (() => void) | null {
  // A warm box claimed while its agent stays connected gets no new hello: the worktime accumulator learns its owner here.
  // The chat gate is not told here. A failed claim undoes this rebind, and a sweep started now would open the gate on an abandoned box.
  rememberBoxOwner(instance.id, user.unixUsername);
  const agent = getInstanceAgent(instance.id);
  if (!agent) return null;
  const previous = agent.conn;
  const owned: AgentConnection = { kind: 'owned-box', user, instance };
  agent.conn = owned;
  // Undo for a claim whose RPC failed: the row goes back to ownerless, so the
  // socket must too, or getConnectedAgents keeps listing the box as the
  // claimer's. A no-op once anything else has rebound or replaced the agent.
  return () => {
    if (instanceAgents.get(instance.id) === agent && agent.conn === owned) agent.conn = previous;
  };
}

// Owned-box connections whose credential delivery has finished, by connection
// object, so a rebind or a redial starts unsettled: the hello marks its own,
// and a claim marks the connection it rebound (settleClaimedOwner).
const settledOwnedConns = new WeakSet<AgentConnection>();

/** Whether the agent holding this instance is owned and its owner's credential delivery has finished. */
export function instanceAgentSettled(instanceId: string): boolean {
  const agent = instanceAgents.get(instanceId);
  return !!agent && agent.conn.kind === 'owned-box' && settledOwnedConns.has(agent.conn);
}

/**
 * A claim's credential delivery has finished on the connection
 * rebindInstanceOwner built for `instance`. A no-op once anything else has
 * rebound or replaced the agent: a redial is settled by its own hello.
 */
export function settleClaimedOwner(instance: Instance): void {
  const agent = instanceAgents.get(instance.id);
  if (agent && agent.conn.kind === 'owned-box' && agent.conn.instance === instance) settledOwnedConns.add(agent.conn);
}

/**
 * A warm box claimed in place gets no second hello. Re-fire the hello
 * listeners with the owner the socket now has, so the chat sweep can open
 * the recover gate. Only after the claim has stuck: see rebindInstanceOwner.
 */
export function notifyInstanceClaimed(instanceId: string): void {
  const agent = getInstanceAgent(instanceId);
  if (!agent || agent.conn.kind !== 'owned-box') return;
  emitAgentHello({
    userId: agent.conn.user.id,
    instanceId,
    capabilities: agent.capabilities,
  }, agent.conn.instance.name);
}

/**
 * Take the owner off whatever agent holds this instance now, as a redial with
 * its now-ownerless token would. For a claim that is abandoned after its row
 * reverted: the rebind's own undo only covers the socket it rebound, and the
 * box may have redialled with the claimer's token while the RPC was in flight.
 */
export function disownInstanceAgent(instanceId: string): void {
  forgetBoxOwner(instanceId);
  const agent = instanceAgents.get(instanceId);
  if (agent && agent.conn.kind === 'owned-box') {
    agent.conn = { kind: 'warm-box', instance: agent.conn.instance };
  }
}

/**
 * Close a box's agent socket from this end. For a hibernating box: a hibernate
 * freezes the agent with its socket, which can come back still established on
 * resume, and an agent that never redials never moves its box from `starting`
 * to `ready`. Closed here, the agent finds it dead on its first heartbeat after
 * waking and dials in again. Nothing pings agents from this side, so without
 * this a hibernated box would also keep reading as connected.
 */
export function dropInstanceAgent(instanceId: string, reason: string): boolean {
  const agent = instanceAgents.get(instanceId);
  if (!agent) return false;
  console.log(`[AGENT] Dropping instance ${instanceId}'s socket: ${reason}`);
  agent.ws.terminate();
  return true;
}

/**
 * Closes every agent socket this process holds for the user: their box agents
 * and their legacy agent. Found by the owner each socket connected as, so it
 * needs no list of the user's boxes. Returns how many it closed.
 */
export function dropAgentsOwnedBy(userId: string, reason: string): number {
  let n = 0;
  for (const [key, agent] of [...instanceAgents, ...userAgents]) {
    if (agent.conn.kind === 'warm-box' || agent.conn.user.id !== userId) continue;
    console.log(`[AGENT] Dropping ${key}'s socket: ${reason}`);
    agent.ws.terminate();
    n++;
  }
  return n;
}

/** The owners of the agent sockets this process holds. */
export function connectedOwnerIds(): string[] {
  const ids = new Set<string>();
  for (const agent of [...instanceAgents.values(), ...userAgents.values()]) {
    if (agent.conn.kind !== 'warm-box') ids.add(agent.conn.user.id);
  }
  return [...ids];
}

/** The environment a box was made from, by its first project's (Project.environmentFile), for box.ready; null for none. Never throws. */
export async function boxEnvironmentName(instanceId: string): Promise<string | null> {
  try {
    const project = await prisma.project.findFirst({
      where: { instanceId, environmentId: { not: null } }, orderBy: { createdAt: 'asc' }, select: { environmentFile: true },
    });
    const file = project?.environmentFile && typeof project.environmentFile === 'object' ? project.environmentFile as { name?: unknown } : null;
    return typeof file?.name === 'string' ? file.name : null;
  } catch {
    return null;
  }
}

/** Instances whose agent socket this process holds open right now. */
export function connectedInstanceIds(): string[] {
  const ids: string[] = [];
  for (const [id, agent] of instanceAgents) {
    if (agent.ws.readyState === WebSocket.OPEN) ids.push(id);
  }
  return ids;
}

/**
 * Every host that has a live agent socket right now, in ProjectHost shape:
 * owned boxes (their owner's id is what project discovery needs; ownerless
 * warm boxes have nothing to discover yet) and legacy per-user agents as
 * `{instanceId: null}`. Saves callers a project-list query just to find out
 * which hosts even have agents (the review sweep's quiet ticks).
 */
export function connectedProjectHosts(): ProjectHost[] {
  const out: ProjectHost[] = [];
  for (const [id, agent] of instanceAgents) {
    if (agent.ws.readyState === WebSocket.OPEN && agent.conn.kind === 'owned-box') {
      out.push({ userId: agent.conn.user.id, instanceId: id });
    }
  }
  for (const [userId, agent] of userAgents) {
    if (agent.ws.readyState === WebSocket.OPEN) out.push({ userId, instanceId: null });
  }
  return out;
}

export function getAgent(userId: string): ConnectedAgent | null {
  const agent = userAgents.get(userId);
  if (!agent || agent.ws.readyState !== WebSocket.OPEN) return null;
  return agent;
}

export function getInstanceAgent(instanceId: string): ConnectedAgent | null {
  const agent = instanceAgents.get(instanceId);
  if (!agent || agent.ws.readyState !== WebSocket.OPEN) return null;
  return agent;
}

/** The agent a new browser stream is opened on: the project's box agent, or the owner's legacy agent. */
function streamAgent(stream: { userId: string; instanceId: string | null }): ConnectedAgent | null {
  return stream.instanceId ? getInstanceAgent(stream.instanceId) : getAgent(stream.userId);
}

/** Who a box's agent is, what it can do, and the commit it runs: for credential delivery, box updates and clones. */
export function instanceAgentTransport(instanceId: string): {
  conn: AgentConnection; capabilities: string[]; agentCommit: string | null; agentCommitAt: Date | null; helloReceived: boolean;
} | null {
  const agent = getInstanceAgent(instanceId);
  return agent
    ? { conn: agent.conn, capabilities: agent.capabilities, agentCommit: agent.agentCommit, agentCommitAt: agent.agentCommitAt, helloReceived: agent.helloReceived }
    : null;
}

/** Every connected agent of a box somebody owns, with what its hello said: for the box-update sweep. */
export function connectedOwnedBoxes(): ConnectedOwnedBox[] {
  const out: ConnectedOwnedBox[] = [];
  for (const a of instanceAgents.values()) {
    if (a.conn.kind !== 'owned-box' || a.ws.readyState !== WebSocket.OPEN) continue;
    out.push({ instance: a.conn.instance, user: a.conn.user, agentCommit: a.agentCommit, capabilities: a.capabilities });
  }
  return out;
}

/** The connected boxes this user owns. */
export function connectedOwnedBoxIds(userId: string): string[] {
  const out: string[] = [];
  for (const [instanceId, a] of instanceAgents) {
    if (a.conn.kind === 'owned-box' && a.conn.user.id === userId && a.ws.readyState === WebSocket.OPEN) out.push(instanceId);
  }
  return out;
}

export function isAgentConnected(userId: string): boolean {
  return getAgent(userId) !== null;
}

export function isInstanceAgentConnected(instanceId: string): boolean {
  return getInstanceAgent(instanceId) !== null;
}

function sendOnAgent(agent: ConnectedAgent, type: string, payload: Record<string, unknown>, timeoutMs: number): Promise<any> {
  // A child span of whatever request or tick awaits the reply
  // (services/tracing/spans.ts): the method and the box, never the payload.
  return withSpan('termag.box.rpc', rpcSpanAttributes(agent.conn, type), (span) => {
    const requestId = nextRequestId();
    let timedOut = false;
    let replyBytes: number | undefined;
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        agent.pendingRequests.delete(requestId);
        timedOut = true;
        reject(new AgentTransportError(`Agent request timed out: ${type}`));
      }, timeoutMs);

      agent.pendingRequests.set(requestId, {
        resolve: (data, bytes) => { replyBytes = bytes; resolve(data); },
        reject, timer, type,
      });
      const startsTracedWork = type === 'codex-session-start'
        || (type === 'chat-send' && (payload.engine == null || payload.engine === 'claude' || payload.engine === 'pi'));
      const traceparent = startsTracedWork && agent.capabilities.includes(AGENT_TRACE_CONTEXT_CAPABILITY) ? agentTraceparent() : undefined;
      agent.ws.send(JSON.stringify({ requestId, type, ...payload, traceparent }));
    });
    return reply.then(
      (data) => {
        span.setAttribute('termag.rpc.outcome', 'ok');
        // How big a chat load was: entries, JSONL bytes read and reply bytes, more/stored, and the engine
        // (docs/agents/observability.md, "Chat loads"). A chat-history RPC is always the box's live transcript,
        // so `stored` is false; a body without an engine is Claude's (agent/chat-runner.js engineTag).
        if (type === 'chat-history' && data && typeof data === 'object') {
          const reply = data as Record<string, unknown>;
          const attrs = chatHistorySpanAttributes({
            ...reply,
            stored: false,
            // The reply carries `delta: true` only for a delta; every other one is a whole read. A version match
            // (`notModified`) read nothing, so it records no delta at all.
            delta: reply.delta === true,
            notModified: reply.notModified === true,
            engine: typeof reply.engine === 'string' ? reply.engine : 'claude',
            replyBytes,
          });
          for (const [key, value] of Object.entries(attrs)) span.setAttribute(key, value);
        }
        return data;
      },
      (err: unknown) => {
        span.setAttribute('termag.rpc.outcome', timedOut ? 'timeout' : 'error');
        if (err instanceof AgentReplyError && err.code) span.setAttribute('termag.rpc.error_code', err.code);
        throw err;
      },
    );
  });
}

/** A websocket message's size: the tunnel has no deflate, so this is what crossed it. */
function wireBytes(raw: RawData): number {
  if (Buffer.isBuffer(raw)) return raw.length;
  if (Array.isArray(raw)) return raw.reduce((sum, part) => sum + part.length, 0);
  return raw.byteLength;
}

/** An RPC's type is a fixed word from agent.js's handlers; anything else is reported as `other`. */
const RPC_METHOD = /^[a-z][a-z0-9:_-]{0,47}$/;

/** termag.box.rpc's attributes: ids and the method only. */
export function rpcSpanAttributes(conn: AgentConnection, type: string): Record<string, string> {
  const attrs: Record<string, string> = { 'termag.rpc.method': RPC_METHOD.test(type) ? type : 'other' };
  if (conn.kind === 'user-agent') {
    attrs['termag.user'] = conn.user.id;
    if (conn.user.unixUsername) attrs['termag.user.name'] = conn.user.unixUsername;
  }
  else attrs['termag.box'] = conn.instance.id;
  return attrs;
}

/**
 * Send a request to a user's legacy agent.
 */
export function sendToAgent(userId: string, type: string, payload: Record<string, unknown> = {}, timeoutMs: number = 10000): Promise<any> {
  const agent = getAgent(userId);
  if (!agent) return Promise.reject(new AgentNotConnectedError('Agent not connected'));
  return sendOnAgent(agent, type, payload, timeoutMs);
}

/**
 * Send a request to a specific instance's agent (AWS box).
 */
export function sendToInstanceAgent(instanceId: string, type: string, payload: Record<string, unknown> = {}, timeoutMs: number = 10000): Promise<any> {
  const agent = getInstanceAgent(instanceId);
  if (!agent) return Promise.reject(new AgentNotConnectedError('Instance agent not connected'));
  return sendOnAgent(agent, type, payload, timeoutMs);
}

/**
 * Project-keyed routing: sends to the project's box if it lives on one,
 * else to the user's legacy agent. The two predicates below pair with it.
 */
export type ProjectHost = { userId: string; instanceId: string | null };

/** What the agent serving a project said it can do in its hello; empty when none is connected. */
export function projectAgentCapabilities(project: ProjectHost): string[] {
  const agent = project.instanceId ? getInstanceAgent(project.instanceId) : getAgent(project.userId);
  return agent?.capabilities ?? [];
}

export function isProjectAgentConnected(project: ProjectHost): boolean {
  return project.instanceId
    ? isInstanceAgentConnected(project.instanceId)
    : isAgentConnected(project.userId);
}

export function sendForProject(
  project: ProjectHost,
  type: string,
  payload: Record<string, unknown> = {},
  timeoutMs: number = 10000,
): Promise<any> {
  if ((type === 'chat-send' || type === 'chat-compact') && typeof payload.chatKey === 'string') noteChatDispatch(payload.chatKey, payload.permissionMode);
  const send = (body: Record<string, unknown>) => project.instanceId
    ? sendToInstanceAgent(project.instanceId, type, body, timeoutMs)
    : sendToAgent(project.userId, type, body, timeoutMs);
  // Every Codex pane start, wherever it comes from, says whether the pane loads space memory (services/codexPaneMemory.ts).
  return type === 'codex-session-start' ? withCodexPaneMemory(project, payload).then(send) : send(payload);
}

/**
 * Request a terminal stream from the user's legacy agent.
 */
export async function requestTerminalStream(
  userId: string,
  tmuxSessionName: string,
  cols: number,
  rows: number,
  onData: (msg: any) => void,
): Promise<string> {
  const agent = getAgent(userId);
  if (!agent) throw new Error('Agent not connected');
  return attachTerminal(agent, null, tmuxSessionName, cols, rows, onData);
}

/**
 * Request a terminal stream from a specific instance's agent.
 */
export async function requestInstanceTerminalStream(
  instanceId: string,
  tmuxSessionName: string,
  cols: number,
  rows: number,
  onData: (msg: any) => void,
): Promise<string> {
  const agent = getInstanceAgent(instanceId);
  if (!agent) throw new Error('Instance agent not connected');
  return attachTerminal(agent, instanceId, tmuxSessionName, cols, rows, onData);
}

/** Open a PTY on `agent`, bound to that socket and no later one. */
async function attachTerminal(
  agent: ConnectedAgent,
  instanceId: string | null,
  tmuxSessionName: string,
  cols: number,
  rows: number,
  onData: (msg: any) => void,
): Promise<string> {
  const streamId = `stream_${nextRequestId()}`;
  terminalStreams.set(streamId, { onData, agent, instanceId });
  try {
    await sendOnAgent(agent, 'terminal-attach', { tmuxSessionName, streamId, cols, rows }, 10000);
    return streamId;
  } catch (err) {
    terminalStreams.delete(streamId);
    throw err;
  }
}

function sendToStreamAgent(streamId: string, msg: Record<string, unknown>): void {
  const stream = terminalStreams.get(streamId);
  if (!stream || stream.agent.ws.readyState !== WebSocket.OPEN) return;
  stream.agent.ws.send(JSON.stringify({ ...msg, streamId }));
}

export function sendTerminalInput(streamId: string, data: string): void {
  if (!isTerminalReport(data)) noteBoxActivity(terminalStreams.get(streamId)?.instanceId);
  sendToStreamAgent(streamId, { type: 'terminal-input', data });
}

export function sendTerminalPasteImage(streamId: string, data: string): void {
  noteBoxActivity(terminalStreams.get(streamId)?.instanceId);
  sendToStreamAgent(streamId, { type: 'terminal-paste-image', data });
}

export function sendTerminalResize(streamId: string, cols: number, rows: number): void {
  sendToStreamAgent(streamId, { type: 'terminal-resize', cols, rows });
}

export function sendTerminalMouse(streamId: string, enabled: boolean): void {
  sendToStreamAgent(streamId, { type: 'terminal-mouse', enabled });
}

export function closeTerminalStream(streamId: string): void {
  sendToStreamAgent(streamId, { type: 'terminal-close' });
  terminalStreams.delete(streamId);
}

/**
 * Ask the project's agent to open a browser pane and
 * subscribe to its frames. Resolves to the stream id once the agent has the
 * browser up (Chromium takes about a second to start, hence the longer wait).
 */
/**
 * What `browser-attach` carries (agent/browser-pane.js attach). A guest pane
 * adds its mode, the share's recipe, the workstream's
 * checkout, the pool size, the share's expiry and the link's `at` path.
 */
export interface BrowserAttachOptions {
  url: string;
  width: number;
  height: number;
  paneKey: string;
  persistProfile?: boolean;
  mode?: 'guest';
  recipe?: unknown;
  cwd?: string;
  maxGuestPanes?: number;
  profileExpiresAt?: string;
  atPath?: string;
  /** An owner's own share link: the share's recipe, which the agent resolves to open `atPath` on the share's app. */
  openRecipe?: unknown;
  /** The viewer's pane can answer a page's alert, confirm or prompt; otherwise the agent answers them, as before. */
  relayDialogs?: boolean;
}

export async function requestBrowserStream(
  host: ProjectHost,
  opts: BrowserAttachOptions,
  onEvent: (msg: any) => void,
): Promise<string> {
  // Bound to the socket that is asked, not to whoever holds the key later.
  const agent = streamAgent(host);
  if (!agent) throw new Error('Agent not connected');
  const streamId = `browser_${nextRequestId()}`;
  browserStreams.set(streamId, { onEvent, agent, instanceId: host.instanceId });
  try {
    await sendOnAgent(agent, 'browser-attach', { streamId, ...opts }, 20000);
    return streamId;
  } catch (err) {
    browserStreams.delete(streamId);
    throw err;
  }
}

/** What a viewer does to the browser that counts as using the box, like typing in a terminal. */
const BROWSER_ACTIVITY: ReadonlySet<unknown> = new Set(['browser-input', 'browser-navigate', 'browser-history', 'browser-dialog-answer']);

/** Relay a viewer's frame (input, navigate, history, resize) to the agent holding the stream. */
export function sendBrowserMessage(streamId: string, msg: Record<string, unknown>): void {
  const stream = browserStreams.get(streamId);
  if (!stream || stream.agent.ws.readyState !== WebSocket.OPEN) return;
  if (BROWSER_ACTIVITY.has(msg.type)) noteBoxActivity(stream.instanceId);
  stream.agent.ws.send(JSON.stringify({ ...msg, streamId }));
}

export function closeBrowserStream(streamId: string): void {
  sendBrowserMessage(streamId, { type: 'browser-close' });
  browserStreams.delete(streamId);
}

/** Ask the project's agent which web apps listen on the box. */
export function requestBrowserSuggestions(host: ProjectHost, cwd: string | null): Promise<unknown> {
  return sendForProject(host, 'browser-suggest', { cwd }, 15000);
}

/**
 * Does the project's box have a Chromium now (`browser-chromium`)?
 * With `install`, the agent starts installing one
 * when it doesn't. It answers at once; a Chromium it finds also asks the
 * guest launcher (up to 10 s), hence the wait.
 *
 * `adopt` adds capabilities the answer says the agent gained (the browser
 * pane's, which its next hello carries anyway) to the connection that was
 * asked, and only while that connection is still the box's and has said
 * hello: a reply that a replaced socket delivers late never marks the
 * replacement, which looked for its own Chromium at start.
 */
export async function requestBrowserChromium(host: ProjectHost, install: boolean): Promise<{ answer: unknown; adopt(capabilities: readonly string[]): void }> {
  const asked = host.instanceId ? getInstanceAgent(host.instanceId) : getAgent(host.userId);
  const answer = await sendForProject(host, 'browser-chromium', { install }, 15000);
  return {
    answer,
    adopt(capabilities) {
      const now = host.instanceId ? getInstanceAgent(host.instanceId) : getAgent(host.userId);
      if (!asked || now !== asked || !asked.helloReceived) return;
      const gained = capabilities.filter(c => !asked.capabilities.includes(c));
      if (gained.length) asked.capabilities = [...asked.capabilities, ...gained];
    },
  };
}

/**
 * Connected agents — for diagnostics. Includes both legacy and instance-bound.
 *
 * Ownerless warm-pool agents are skipped rather than widening userId to null.
 * The only consumers are the per-user token-usage sampler and the usage route,
 * both of which key everything by user; a warm box has nobody to attribute
 * usage to, and a null would reach `tokenUsageSampler.runUserScan`, which
 * reads `hosts[0].unixUsername` as a path root.
 */
export function getConnectedAgents(): Array<{ userId: string; unixUsername: string; instanceId: string | null }> {
  const out: Array<{ userId: string; unixUsername: string; instanceId: string | null }> = [];
  for (const a of userAgents.values()) {
    if (a.conn.kind !== 'user-agent') continue;
    out.push({ userId: a.conn.user.id, unixUsername: a.conn.user.unixUsername, instanceId: null });
  }
  for (const a of instanceAgents.values()) {
    if (a.conn.kind !== 'owned-box') continue;
    out.push({ userId: a.conn.user.id, unixUsername: a.conn.user.unixUsername, instanceId: a.conn.instance.id });
  }
  return out;
}

/**
 * Every connected agent that has said hello, as a software-inventory host: a box by its instance id, a per-user agent on
 * the orchestrator as `agent:<userId>`.
 */
export interface InventoryHost {
  hostKey: string;
  hostKind: 'box' | 'agent';
  instanceId: string | null;
  userId: string | null;
  capabilities: string[];
  agentCommit: string | null;
  agentCommitAt: Date | null;
}
export function inventoryHosts(): InventoryHost[] {
  const out: InventoryHost[] = [];
  for (const a of userAgents.values()) {
    if (a.conn.kind !== 'user-agent' || !a.helloReceived || a.ws.readyState !== WebSocket.OPEN) continue;
    out.push({ hostKey: `agent:${a.conn.user.id}`, hostKind: 'agent', instanceId: null, userId: a.conn.user.id, capabilities: [...a.capabilities], agentCommit: a.agentCommit, agentCommitAt: a.agentCommitAt });
  }
  for (const [instanceId, a] of instanceAgents) {
    if (!a.helloReceived || a.ws.readyState !== WebSocket.OPEN) continue;
    const userId = a.conn.kind === 'owned-box' ? a.conn.user.id : null;
    out.push({ hostKey: instanceId, hostKind: 'box', instanceId, userId, capabilities: [...a.capabilities], agentCommit: a.agentCommit, agentCommitAt: a.agentCommitAt });
  }
  return out;
}
