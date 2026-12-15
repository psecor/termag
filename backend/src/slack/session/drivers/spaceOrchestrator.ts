/**
 * The space orchestrator's TurnDriver: one Slack turn of a space
 * thread, run as a chat-runner turn on the space runner's box.
 *
 *  1. The orchestrator: the space's SpaceSlack row, its project and box (services/spaceSlack/orchestrator.ts).
 *  2. The context: what the session will load and who wrote it, by provenance (provenance.ts), sticky for the
 *     session; then the mode and profile (turnMode.ts). A refusal (not a member, an old or shared box) is the
 *     reply, and nothing is sent.
 *  3. The box: up now, or woken and waited for (wake.ts), up to 15 minutes.
 *  4. The chat: `slack-<hash>` for this binding and the turn's profile (slackChat.ts): a guest turn never resumes
 *     the session of the runner's owner turns (review 4569168179).
 *  5. The mirror: the `space-sync` RPC for this space when the last copy is over 60 s old, waiting at most 10 s.
 *  6. The send: chatSendRpcPayload with the mode, the profile, promptAuthorUserId, ownerUserId, mixed,
 *     elevated and memoryChecked (the box refuses an open mode itself, and demotes a turn over memory it wasn't
 *     judged on, agent/chat-guest.js), `orchestrator: true` and the space's
 *     memory; `sendForProject(host, 'chat-send', payload, 15_000)` as the automation runner does. A timeout is
 *     "unknown", not a failure: the turn may have started, and the relay or the timeout settles it.
 *  7. The relay: text deltas and the end, through relay.ts (cross-process). Stop interrupts the chat; the turn
 *     times out after 30 minutes (SPACE_TURN_TIMEOUT_MS).
 *
 * It implements M2's `TurnDriver` (`slack/session/runTurn.ts`, on main). The driver's extra `elevation` field
 * rides on the result beside `text` (M8 reads it; runTurn ignores it).
 */
import { randomUUID } from 'node:crypto';
import type { SpaceEventInput } from '../../../services/spaces/spaceStore';
import { chatSendRpcPayload } from '../../../services/chatRunner';
import {
  mergeReasons, mixedReasonsFor, sessionMemoryVersions, writtenByOthers,
  type Authorship, type StoredVersion, type ThreadProvenanceStore,
} from '../../../services/spaceSlack/provenance';
import { CHAT_GUEST_CAPABILITY, elevationSummary, isDedicatedBox, selectTurnMode, type TurnProfile } from '../../../services/spaceSlack/turnMode';
import type { RelayEvent } from '../../../services/spaceSlack/relay';
import type { SlackChat } from '../../../services/spaceSlack/slackChat';
import { noteSpaceTurnEnded, noteSpaceTurnStarted, SPACE_TURN_MAX_MS } from '../../../services/spaceSlack/wake';
import { ClaudeRunStopped } from '../../executor';

// M2's session layer (on main): the driver interface, and the thread scope it carries.
import type { TurnContext, TurnDriver } from '../runTurn';
export type { ThreadScope } from '../scope';
export type { TurnContext, TurnDriver };

/**
 * A space turn's own timeout: wake.ts SPACE_TURN_MAX_MS, the time its box is held busy, so the two can't drift apart.
 * Not #555's AGENT_TIMEOUT_MS (SLACK_AGENT_TIMEOUT_MINUTES), which only the operator driver uses (Bugbot 4634444050).
 */
export const SPACE_TURN_TIMEOUT_MS = SPACE_TURN_MAX_MS;
export const CHAT_SEND_RPC_MS = 15_000;
/** The mirror is refreshed when older than this, waiting at most MIRROR_WAIT_MS. */
export const MIRROR_FRESH_MS = 60_000;
/** The box stops one send by its id (agent/chat-runner.js stopSend). */
export const INTERRUPT_SEND_CAPABILITY = 'chat-interrupt-send-v1';
export const MIRROR_WAIT_MS = 10_000;

export interface Host { userId: string; instanceId: string }

export interface Orchestrator {
  spaceSlack: { id: string; spaceId: string; runnerUserId: string; status: string; instanceId: string | null };
  space: { id: string; name: string };
  /** The orchestrator project and its main directory on the box (tmux.projectDirFor). */
  project: { id: string; name: string; cwd: string };
}

export interface DriverDeps {
  orchestrator(spaceId: string): Promise<Orchestrator | null>;
  capabilities(instanceId: string): readonly string[];
  liveProjectIdsOnBox(runnerUserId: string, instanceId: string): Promise<string[]>;
  /**
   * The session's memory authorship: its snapshot when it has one, else every memory version now. "Memory" here is
   * what the session's index carries: the space's memory paths (spaceMemory.ts isMemoryPath) and its
   * `.termag/skills/` files, which the index names. The box reports both in memoryLoaded and demotes a turn over
   * any version not in `versions` (agent/chat-guest.js memoryLoadedOf, review 4499319701). So M8's wiring must
   * include the skills, or a space with any skill runs every turn as a guest (reviews 4499391345, 4499416457).
   */
  memoryAuthorship(spaceId: string, snapshot: StoredVersion[] | null): Promise<{ authorship: Authorship; versions: StoredVersion[] }>;
  fileAuthorship(spaceId: string, runnerUserId: string): Promise<Authorship>;
  /** The thread's earlier messages that go into the context (members only): who wrote each, and the lines. */
  threadContext(key: string): Promise<{ authors: Array<string | null>; lines: Array<{ name: string; text: string }> }>;
  names(userIds: string[]): Promise<Map<string, string>>;
  provenance: ThreadProvenanceStore;
  /** wake.ts readyOrQueue, then wait until the box is up (or the 15 minutes pass, or Stop). */
  waitForBox(o: Orchestrator, ctx: TurnContext): Promise<{ ok: true } | { ok: false; text: string }>;
  /** The binding's chat for the turn's profile (slackChat.ts ensureSlackChat): the owner's and a guest's are two sessions. */
  ensureChat(o: Orchestrator, key: string, profile: TurnProfile): Promise<SlackChat>;
  syncMirror(host: Host, space: string): Promise<void>;
  send(host: Host, payload: Record<string, unknown>, timeoutMs: number): Promise<unknown>;
  /**
   * chat-interrupt. With `sendId` (a box with INTERRUPT_SEND_CAPABILITY), only that send is stopped: its turn if it runs,
   * its job if it is queued, or the send itself when it comes in; another turn on the chat goes on (Bugbot 4623563605).
   */
  interrupt(host: Host, chatKey: string, sendId?: string): Promise<void>;
  watch(chatKey: string, watcher: (e: RelayEvent) => void): () => void;
  /** Settles once a Clear of this thread (clear.ts) has finished, or at once when there is none. */
  clearSettled(key: string): Promise<boolean>;
  /** clear.ts clearGeneration: moves when a Clear of the thread starts in this process. */
  clearGeneration(key: string): number;
  /** The thread's session mark in the database (slack_agent_threads.resetAt, which every process's Clear writes), or null. */
  sessionMark(key: string): Promise<string | null>;
  /** clear.ts clearMayBeRunning: a recent mark this process didn't finish, so a Clear may be running elsewhere. */
  clearMayBeRunning(key: string, mark: string | null): boolean;
  /**
   * clear.ts settleOwedReset: a Clear's chat-reset that didn't reach the box (sent from a process without its socket)
   * is done here first, where the turn is sent from. False when the chats couldn't be reset: the turn isn't sent.
   */
  settleOwedReset(key: string): Promise<boolean>;
  memoryServedSince(instanceId: string, spaceId: string, since: number): StoredVersion[] | null;
  recordEvent(e: SpaceEventInput): Promise<void>;
  now?(): number;
  timeoutMs?: number;
  /** The wait for a mirror sync before a turn (MIRROR_WAIT_MS), for tests. */
  mirrorWaitMs?: number;
}

/** What a turn's message says the context holds, as untrusted data. Pure. */
export function slackRequestMessage(m: {
  space: string; fromName: string; role: string; channel: string; threadTs: string; text: string;
  routerNote?: string | null; context: Array<{ name: string; text: string }>;
}): string {
  const attr = (s: string) => s.replace(/["<>\n\r]/g, ' ').slice(0, 200);
  // A message can't close or open these blocks itself: their tags are defused in anything quoted.
  const defuse = (s: string) => s.replace(/<(\/?)(slack-request|slack-thread-context|router-note)\b/gi, '‹$1$2');
  const parts = [
    `<slack-request space="${attr(m.space)}" from="${attr(m.fromName)} (${attr(m.role)})" channel="${attr(m.channel)}" thread="${attr(m.threadTs)}">`,
    defuse(m.text),
    '</slack-request>',
  ];
  if (m.routerNote) parts.push('<router-note untrusted>', defuse(m.routerNote), '</router-note>');
  if (m.context.length) {
    parts.push('<slack-thread-context untrusted>');
    for (const l of m.context.slice(-20)) parts.push(`${attr(l.name)}: ${defuse(l.text)}`);
    parts.push('</slack-thread-context>');
  }
  return parts.join('\n');
}

const lastMirrorSync = new Map<string, number>();
/** For tests. */
// A sync still running on the box, by box and space: a later turn doesn't start another, nor wait on it (review 4499293012).
const mirrorSyncing = new Map<string, Promise<boolean>>();
export function resetMirrorSyncs(): void { lastMirrorSync.clear(); mirrorSyncing.clear(); }

const TIMED_OUT = /timed out/i;
const CLEARING = "_This thread is still being cleared on the orchestrator's box; send it again in a moment._";
const RESET_OWED = "_This thread was cleared, but the orchestrator's box couldn't start its fresh session yet; send it again in a moment._";

export function spaceOrchestratorDriver(opts: { channelId: string; threadTs: string; elevated?: boolean }, deps: DriverDeps): TurnDriver {
  const now = () => (deps.now ? deps.now() : Date.now());
  // The busy hold is released however the turn ends, a throw while preparing it included (review 4497824993,
  // 4497851413): noteSpaceTurnEnded is idempotent, so the body's own releases stand.
  return {
    name: 'space-orchestrator',
    async run(ctx) {
      try { return await body(ctx); } finally { noteSpaceTurnEnded(ctx.key); }
    },
  };

  async function body(ctx: TurnContext): Promise<{ text: string; elevation?: { summary: string } }> {
      if (!ctx.spaceId) return { text: "_This thread isn't bound to a space._" };
      const o = await deps.orchestrator(ctx.spaceId);
      if (!o || o.spaceSlack.status !== 'active' || !o.spaceSlack.instanceId) {
        return { text: `_This space's orchestrator is ${o ? o.spaceSlack.status : 'not set up'}._` };
      }
      const runner = o.spaceSlack.runnerUserId;
      const host: Host = { userId: runner, instanceId: o.spaceSlack.instanceId };
      // A Clear still resetting this thread's box chat finishes first: a turn sent now would go to the old session,
      // and the reset could land in the middle of it (review 4497299046, 4497396365).
      if (!(await deps.clearSettled(ctx.key))) return { text: CLEARING };
      let sentGen = deps.clearGeneration(ctx.key);
      let sentMark: string | null = null;
      let queuedOnBox = false;
      // Not a member: nothing to wake the box for.
      if (!ctx.requester.userId || !ctx.requester.role) return { text: "_You're not a member of this space._" };
      // Nor for a non-runner on a box the runner shares with other work: that turn is refused whatever the box
      // says once up (review 4497545265). The capabilities here are the ones selectTurnMode needs to get that far.
      if (ctx.requester.userId !== runner) {
        const pre = selectTurnMode({
          requesterUserId: ctx.requester.userId, requesterRole: ctx.requester.role, runnerUserId: runner, mixed: true, elevated: false,
          capabilities: [CHAT_GUEST_CAPABILITY], dedicatedBox: isDedicatedBox(o.project.id, await deps.liveProjectIdsOnBox(runner, host.instanceId)),
        });
        if (!pre.ok && pre.code === 'box_not_dedicated') return { text: `_${pre.text}_` };
      }
      // Up before anything is read from it: a stopped box's agent has sent no hello, so its capabilities would read
      // as none and a guest turn would be refused as outdated rather than woken for (review 4497396349).
      const up = await deps.waitForBox(o, ctx);
      if (!up.ok) return { text: `_${up.text}_` };
      if (ctx.signal.aborted) throw new ClaudeRunStopped();
      // The box is this turn's from now: the space-slack-turn busy check holds it (noted again at the send, below).
      noteSpaceTurnStarted(ctx.key, host.instanceId, now());
      const caps = deps.capabilities(host.instanceId);

      // What the session will load, by provenance, sticky for the session.
      const before = await deps.provenance.get(ctx.key);
      const memory = await deps.memoryAuthorship(o.space.id, before?.memoryVersions ?? null);
      const files = await deps.fileAuthorship(o.space.id, runner);
      const thread = await deps.threadContext(ctx.key);
      const reasons = mixedReasonsFor({
        runnerUserId: runner, memory: memory.authorship, files,
        // This turn's own requester is in the session's transcript from now on.
        messageAuthors: [...thread.authors, ctx.requester.userId], routerNote: false,
      });
      // Mixed if it was, or if this turn's context is; written only once the box takes the turn (below): a turn
      // refused here never reached the box, so it can't have mixed the session (review 4497299013).
      const mix = { mixed: !!before?.mixedAt || reasons.length > 0, reasons: mergeReasons(before?.mixedReasons ?? [], reasons) };
      const mode = selectTurnMode({
        requesterUserId: ctx.requester.userId, requesterRole: ctx.requester.role, runnerUserId: runner,
        mixed: mix.mixed, elevated: opts.elevated === true, capabilities: caps,
        dedicatedBox: isDedicatedBox(o.project.id, await deps.liveProjectIdsOnBox(runner, host.instanceId)),
      });
      if (!mode.ok) { noteSpaceTurnEnded(ctx.key); return { text: `_${mode.text}_` }; }
      const ids = new Set([runner]);
      if (ctx.requester.userId) ids.add(ctx.requester.userId);
      for (const r of mix.reasons) if (r.kind !== 'router-note') for (const a of r.authors) if (a) ids.add(a);
      const people = await deps.names([...ids]);
      const summary = mix.mixed ? elevationSummary(mix.reasons, id => people.get(id) ?? 'a former member') : null;
      // slack.elevate is recorded once the box takes the elevated turn (below), never for one refused or held back
      // before it (review 4498758159).

      // The profile's own chat: a guest's turn never resumes the session holding the runner's owner turns, their
      // tool output included (review 4569168179). The thread's provenance stays one for both, the safe side.
      const chat = await deps.ensureChat(o, ctx.key, mode.profile);
      if (ctx.signal.aborted) throw new ClaudeRunStopped();

      // The guest's (and everyone's) view of the space's files: fresh enough, or said to be not.
      const syncKey = `${host.instanceId}\0${o.space.name}`;
      const running = mirrorSyncing.get(syncKey);
      if (running) ctx.onNotice("_Using the space's files as last copied to the box: a fresh copy is still under way._");
      else if (caps.includes('space-sync-v1') && now() - (lastMirrorSync.get(syncKey) ?? 0) > MIRROR_FRESH_MS) {
        // A copy slower than the wait finishes on its own: it counts as fresh once it does, and until then a turn
        // neither starts another nor waits for it.
        const copy = deps.syncMirror(host, o.space.name).then(() => { lastMirrorSync.set(syncKey, now()); return true; }, () => false)
          .finally(() => { if (mirrorSyncing.get(syncKey) === copy) mirrorSyncing.delete(syncKey); });
        mirrorSyncing.set(syncKey, copy);
        const synced = await Promise.race([
          copy,
          new Promise<boolean>(resolve => { const t = setTimeout(() => resolve(false), deps.mirrorWaitMs ?? MIRROR_WAIT_MS); t.unref?.(); }),
        ]);
        if (synced) lastMirrorSync.set(syncKey, now());
        else ctx.onNotice("_Using the space's files as last copied to the box: a fresh copy didn't finish in time._");
      }

      const role = ctx.requester.role ?? 'viewer';
      const message = slackRequestMessage({
        space: o.space.name, fromName: people.get(ctx.requester.userId ?? '') ?? ctx.requester.slackId, role,
        channel: opts.channelId, threadTs: opts.threadTs, text: ctx.message, context: thread.lines,
      });
      // What the box may load with tools: the versions judged above, and on a later turn the space's current
      // memory too when only the runner wrote it (a change notice points the session at it). Anything else it
      // loaded demotes the turn to a guest on the box (agent/chat-guest.js uncheckedMemory).
      let judged = memory.versions;
      if (before?.memoryVersions) {
        const current = await deps.memoryAuthorship(o.space.id, null);
        if (!writtenByOthers(runner, current.authorship)) judged = [...judged, ...current.versions];
      }
      const memoryChecked = checkedList(judged);
      const mySendId = randomUUID();
      const payload = chatSendRpcPayload({
        chatKey: chat.chatKey, cwd: o.project.cwd, projectId: o.project.id, project: o.project.name,
        workstream: chat.workstream, workstreamId: chat.workstreamId, requireCheckout: false,
        permissionMode: mode.permissionMode, orchestrator: true,
      }, message, caps, {
        memorySpace: o.space.name,
        sendId: mySendId,
        spaceTurn: { profile: mode.profile, promptAuthorUserId: mode.promptAuthorUserId, ownerUserId: mode.ownerUserId, mixed: mode.mixed, elevated: mode.elevated, memoryChecked },
      });

      // The relay, from before the send: a fast turn's events must find their watcher.
      let streamed = '';
      // Where the streamed text's unbroken run ends and starts, by the relay's offsets (tailHeld).
      const run: StreamRun = { next: null, from: 0 };
      let final = '';
      // The last result chunk came: `final` is the whole answer, not a part of one.
      let resultDone = false;
      // The result pieces taken so far: the next one's `part`.
      let resultParts = 0;
      // Something of the answer never came (a lost NOTIFY): the reply is partial however it ends.
      let holed = false;
      let failed: string | null = null;
      let started: Extract<RelayEvent, { k: 'start' }> | null = null;
      let settle!: () => void;
      const ended = new Promise<void>(resolve => { settle = resolve; });
      // This turn's events only: of the turn chat-send names (its answer's turnId), else of the first turn to start
      // once it is sent; never a stopped or timed-out turn's late text, start or end (review 4497299032, 4497396334,
      // 4497545146). Events before the turn is known wait in `early`, so a lost start loses nothing (4497544962).
      let turnId: string | null | undefined;
      const early: RelayEvent[] = [];
      // An event of this turn's own came (text, result, error, end): the box ran it, start report or not.
      let ranOwn = false;
      // The box says positively that the turn ended before any process (notStarted on its start, its end or its answer:
      // a failed create, sent at once or from the queue, or a send stopped while it started). It loaded nothing, so it
      // never marks the session mixed, records no snapshot and no elevation (Bugbot 4646472974, 4647010989, 4647011002).
      // Anything the box doesn't say so of stays mixed, failing closed (review 4498698645): a lost start report with
      // events of its own, a box too old to send notStarted, a timed-out send with no answer.
      let neverStarted = false;
      // chat-send gave no answer in time: the box may have run the turn, with nothing of it seen here.
      let sendTimedOut = false;
      const take = (e: RelayEvent) => {
        // The turn's own start, after its turnId came from chat-send: keep its report (memoryLoaded, memoryUnchecked),
        // which marks the session mixed (review 4497825421, 4497851406). Another turn's start is nothing.
        // Once the turn has an id, a start without one is not its: a stale report never stands for it (review 4499333910).
        if (e.k === 'start') { if (!started && (turnId === null || e.turnId === turnId)) started = e; return; }
        // Once the turn has an id, an event without one is not its (a leftover from an older runner, a late notify):
        // it never ends this turn (review 4499293005).
        if (turnId !== null && e.turnId !== turnId) return;
        if (e.k === 'end' && e.notStarted === true) neverStarted = true;
        ranOwn = true;
        // The last result chunk and a runner error end the wait too: a lost `end` doesn't hold an answer already in
        // hand until the timeout (review 4499293017).
        if (e.k === 'text') { streamed += e.chunk; trackRun(run, e); ctx.onText(e.chunk); } else if (e.k === 'result') {
          // A piece that isn't the next one (a NOTIFY lost before it): the answer has a hole (review 4623305887).
          if (typeof e.part === 'number' && e.part !== resultParts) { holed = true; failed = failed ?? LOST_ON_THE_WAY; }
          resultParts++;
          final = resultText(final, e, streamed, run);
          // A tail over text this side never got (a NOTIFY lost) is no answer: what came is partial, and says so (review 4622848843).
          if (typeof e.tail === 'number' && !tailHeld(e, streamed, run)) { holed = true; failed = failed ?? LOST_ON_THE_WAY; }
          if (e.isError) failed = failed ?? 'the turn ended with an error'; if (e.last) { resultDone = true; settle(); } } else if (e.k === 'error') { failed = e.message; settle(); }
        // The turn's end with an answer under way but no last result piece (lost on the way): what came is partial,
        // and says so, never a finished-looking answer (review 4623305887).
        else { if (!resultDone && (final || streamed)) failed = failed ?? LOST_ON_THE_WAY; settle(); }
      };
      const latch = (id: string | null, start: Extract<RelayEvent, { k: 'start' }> | null) => {
        turnId = id;
        // A start already kept for this turn stays kept: its report marks the session mixed (review 4499136199).
        const kept: Extract<RelayEvent, { k: 'start' }> | null = started;
        started = start ?? (early.find((e): e is Extract<RelayEvent, { k: 'start' }> => e.k === 'start' && (id === null || e.turnId === id)) ?? null)
          ?? (kept && (id === null || kept.turnId === id) ? kept : null);
        for (const e of early.splice(0)) take(e);
      };
      let sendReturned = false;
      // The send's own id (agent/chat-send-ids.js): a box with it puts it in the turn's turn-start, so the turn is
      // known however the box ran it, at once, queued (perhaps started before the RPC returned) or after a timed-out
      // RPC; another send's start is never this one's (review 4498836453, 4498999254). A box that sends none keeps
      // the fallback below.
      const ours = (e: RelayEvent) => e.k === 'start' && e.sendId === mySendId;
      const another = (e: RelayEvent) => e.k === 'start' && typeof e.sendId === 'string' && e.sendId !== mySendId;
      // Queued on a box whose starts name no send: the ends still to come of the turns ahead of this one. Each of
      // their starts is theirs; this turn's is the first after the last of their ends (Bugbot 4634228141).
      let endsAhead = 0;
      const unwatch = deps.watch(chat.chatKey, e => {
        if (ours(e)) { latch(e.turnId ?? null, e as Extract<RelayEvent, { k: 'start' }>); return; }
        if (turnId !== undefined) { take(e); return; }
        early.push(e);
        if (!sendReturned) return;
        if (e.k === 'end' && endsAhead > 0) { endsAhead--; early.splice(0); return; }
        // A start after the send came back, with no turn ahead left to end, is the turn's: latch on it.
        if (e.k === 'start' && endsAhead === 0 && !another(e)) latch(e.turnId ?? null, e);
      });
      // Whether the box took the turn (or may have: no answer in time). A refused send loaded nothing on the box, so it
      // records no snapshot (review 4496916957): the session's first accepted turn does.
      let accepted = false;
      // Whether the box is known to have started the turn: chat-send answered with a turn it started at once (not
      // queued), or this turn's start came. An elevation is recorded only then, never for a send that timed out and
      // never ran, nor a queued one stopped before it started (review 4499136105).
      let startedNow = false;
      const sentAt = now();
      try {
        // A Clear that couldn't reset the box's chats (its process didn't hold the box's socket): reset them now, or
        // the box resumes the session Slack says was cleared (review 4593625933). First, before the Clear checks
        // below: a Clear that starts during this reset (up to 15 s) is one they see (review 4593870607).
        if (!(await deps.settleOwedReset(ctx.key))) return { text: RESET_OWED };
        // A Clear asked for while the box woke or the mirror synced: wait for it here too (review 4497592577).
        if (!(await deps.clearSettled(ctx.key))) return { text: CLEARING };
        // The session this turn is sent into: a Clear that finished before here started it (review 4497825556).
        sentGen = deps.clearGeneration(ctx.key);
        sentMark = await deps.sessionMark(ctx.key);
        // A Clear running in another process (its mark recent, and not one this process finished): don't send into
        // the chat it is resetting (review 4498115068).
        if (deps.clearMayBeRunning(ctx.key, sentMark)) return { text: CLEARING };
        // Stop pressed while the turn was being prepared (the mirror wait, the Clear checks): nothing is started on the
        // box (review 4498999263).
        if (ctx.signal.aborted) throw new ClaudeRunStopped();
        noteSpaceTurnStarted(ctx.key, host.instanceId, now());
        // What came before the send is no event of this turn: the owed reset's (chat-reset ends the chats' turns), or a
        // turn the box ran before. Only what comes from here on can be its start (review 4622956991).
        early.splice(0);
        let queuedAt = 1;
        try {
          const answer = await deps.send(host, payload, CHAT_SEND_RPC_MS) as { turnId?: unknown; queued?: unknown; position?: unknown; notStarted?: unknown } | null | undefined;
          accepted = true;
          if (answer?.notStarted === true) neverStarted = true;
          queuedOnBox = answer?.queued === true;
          if (typeof answer?.position === 'number' && Number.isSafeInteger(answer.position) && answer.position > 0) queuedAt = answer.position;
          // The box names the turn it started: that turn, whatever start came first (a stale one included). Unless this
          // send's own start (its sendId) came first: that is the turn, and its report is kept (review 4499136199).
          if (typeof answer?.turnId === 'string' && !(started && ours(started))) latch(answer.turnId, null);
          if (typeof answer?.turnId === 'string' && !queuedOnBox) startedNow = true;
        } catch (err) {
          const why = (err as Error).message;
          // No answer is not a no: the box may have started the turn, so wait for the relay or the timeout.
          if (TIMED_OUT.test(why)) { accepted = true; sendTimedOut = true; }
          if (!TIMED_OUT.test(why)) {
            if (/mode-refused/.test(why)) return { text: `_The orchestrator's box refused this turn's mode (${why}). It may need a termag update._` };
            throw err;
          }
        }
        sendReturned = true;
        // No answer in time: a start already here is this turn's (the box took the send). Queued on the box: it is
        // not: the box starts a queued job only after the running turn ends, so a start seen during the RPC is that
        // turn's, and this one is the first to start from now (review 4498034563).
        // A start that names another send is never this one's, either way.
        if (turnId === undefined && !queuedOnBox) { const s0 = early.find((e): e is Extract<RelayEvent, { k: 'start' }> => e.k === 'start' && !another(e)); if (s0) latch(s0.turnId ?? null, s0); }
        // Queued, and the box already ran it (the turns ahead of it ended during the RPC): this turn's start is the
        // first after the end of the `position`th of them, and what came before it is theirs (review 4623112949).
        if (turnId === undefined && queuedOnBox) {
          let endAt = -1;
          let found = 0;
          for (; found < queuedAt; found++) { const at = early.findIndex((e, i) => i > endAt && e.k === 'end'); if (at < 0) break; endAt = at; }
          const startAt = found < queuedAt ? -1 : early.findIndex((e, i) => i > endAt && e.k === 'start' && !another(e));
          const s1 = startAt < 0 ? null : (early[startAt] as Extract<RelayEvent, { k: 'start' }>);
          early.splice(0, startAt < 0 ? early.length : startAt);
          if (s1) latch(s1.turnId ?? null, s1);
          // Not run yet: the ends of the turns ahead that haven't come wait in the watcher.
          else endsAhead = queuedAt - found;
        }
        // The busy hold's 30 minutes run from here, as the turn's timer does (review 4497702844).
        noteSpaceTurnStarted(ctx.key, host.instanceId, now());
        const stopped = new Promise<'stopped'>(resolve => {
          if (ctx.signal.aborted) resolve('stopped');
          else ctx.signal.addEventListener('abort', () => resolve('stopped'), { once: true });
        });
        let timer: NodeJS.Timeout | undefined;
        const timedOut = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), deps.timeoutMs ?? SPACE_TURN_TIMEOUT_MS); timer.unref?.(); });
        const how = await Promise.race([ended.then(() => 'ended' as const), stopped, timedOut]);
        clearTimeout(timer);
        // Stop or the timeout stops this send, never the chat: a turn queued behind another must not stop the one
        // running ahead of it, nor be left to start once Slack has stopped waiting (Bugbot 4623563605). A box without
        // the capability only stops the whole chat, which drops its queue too, so this send doesn't start later either.
        if (how !== 'ended') await deps.interrupt(host, chat.chatKey, caps.includes(INTERRUPT_SEND_CAPABILITY) ? mySendId : undefined).catch(() => {});
        if (how === 'stopped') throw new ClaudeRunStopped();
        const text = final || streamed;
        // A guest turn only because its context is mixed: M8 renders Allow tools for this turn from `elevation`. A
        // failed or timed-out one keeps it too, so the runner can try the request again with tools (review 4499393570).
        const offer = mode.offerElevation && summary ? { elevation: { summary } } : {};
        if (how === 'timeout') return { text: `${text}${text ? '\n\n' : ''}_The turn ran out of time (30 minutes) and was stopped._`, ...offer };
        if (failed && !text) return { text: `_The orchestrator's turn failed: ${failed}_`, ...offer };
        // Text, then a runner error: what came, and that the turn died before it finished, never a finished-looking
        // answer (review 4499355635). An error result's text is its own answer, said as it is, but only a whole one:
        // result chunks whose last never came are as partial as streamed text (review 4593524792).
        if (failed && (!final || !resultDone || holed)) return { text: `${text}\n\n_The orchestrator's turn failed before it finished: ${failed}_`, ...offer };
        return { text, ...offer };
      } finally {
        unwatch();
        noteSpaceTurnEnded(ctx.key);
        // A start the box sent for a turn that never had a process is its word that the turn never ran, not a report of
        // what a running turn loaded.
        // (Set in the watcher's closure, which the type checker can't follow.)
        if ((started as Extract<RelayEvent, { k: 'start' }> | null)?.notStarted === true) { neverStarted = true; started = null; }
        // What the box loaded, as it reported it at turn-start: the session's snapshot (its first turn), and
        // mixed from now on if the box found memory nobody judged. Without a report, what the box was served.
        // A Clear during the turn may have started a new session, seen in this process (clearGeneration) or in the
        // thread's row (sessionMark), and a mark that can't be read counts as one (review 4498115218). Then this turn's
        // memory snapshot isn't the new session's, and isn't written (review 4497592591). Mixed always is: a Clear
        // whose box reset failed left this turn's context in the box, so dropping it would open tools over that
        // (review 4498698645). In a session that really is new, that keeps it mixed, so its turns are guests until
        // the runner elevates one or Clears again: the safe side, and a fresh session costs one Clear (review 4498804795).
        const finalMark = await deps.sessionMark(ctx.key).catch(() => undefined);
        const sameSession = deps.clearGeneration(ctx.key) === sentGen && finalMark !== undefined && finalMark === sentMark;
        if (accepted && mode.elevated && !neverStarted && (startedNow || started !== null)) {
          await deps.recordEvent({
            spaceId: o.space.id, actorUserId: runner, action: 'slack.elevate', surface: 'slack',
            note: `${opts.channelId}/${opts.threadTs}: ${summary ?? ''}`.slice(0, 200),
          }).catch(err => console.warn(`[SPACE-SLACK] ${ctx.key}: recording slack.elevate: ${(err as Error).message}`));
        }
        if (accepted && reasons.length && !neverStarted) {
          await deps.provenance.markMixed(ctx.key, reasons, new Date(now())).catch(err => console.warn(`[SPACE-SLACK] ${ctx.key}: recording that the session is mixed: ${(err as Error).message}`));
        }
        if (accepted) {
          try {
            await recordLoaded(deps, ctx.key, { first: !before?.memoryVersions && sameSession && !neverStarted, started, ran: (startedNow || ranOwn) && !neverStarted, neverStarted, sendTimedOut, judged, runner, instanceId: host.instanceId, spaceId: o.space.id, sentAt });
          } catch (err) {
            console.warn(`[SPACE-SLACK] ${ctx.key}: recording the session's memory: ${(err as Error).message}`);
          }
        }
      }
  }
}

/** The streamed text's unbroken run by the relay's `at` offsets: where it ends (null: no offset yet), where it starts. */
export interface StreamRun { next: number | null; from: number }

/** A text event into the run: one that doesn't start where the run ends (a NOTIFY lost before it) starts a new one. */
export function trackRun(run: StreamRun, e: Extract<RelayEvent, { k: 'text' }>): void {
  if (typeof e.at !== 'number' || !Number.isSafeInteger(e.at)) return;
  if (run.next !== e.at) run.from = e.at;
  run.next = e.at + e.chunk.length;
}

/**
 * Whether this side has the text a `tail` result names: all of its last `tail` units, unbroken, up to `of`
 * (review 4622848843). A relay that sends no offsets is taken at its length alone. Pure.
 */
export function tailHeld(e: Extract<RelayEvent, { k: 'result' }>, streamed: string, run: StreamRun | null = null): boolean {
  if (typeof e.tail !== 'number' || !Number.isSafeInteger(e.tail) || e.tail <= 0 || e.tail > streamed.length) return false;
  if (typeof e.of !== 'number') return true;
  return !!run && run.next === e.of && e.of - e.tail >= run.from;
}

/** Why a reply is partial when part of it never reached this process (relay.ts NOTIFYs). */
const LOST_ON_THE_WAY = 'part of the answer was lost on its way from the box';

/**
 * The final answer so far, with this `result` piece: a forwarded answer that is the end of the streamed text says
 * only how much of it (relay.ts `tail`, review 4569168184). A tail over text this side doesn't hold (tailHeld: a
 * NOTIFY lost) leaves the answer as it was; the driver marks the turn failed then. Pure.
 */
export function resultText(final: string, e: Extract<RelayEvent, { k: 'result' }>, streamed: string, run: StreamRun | null = null): string {
  if (typeof e.tail === 'number') return tailHeld(e, streamed, run) ? streamed.slice(streamed.length - e.tail) : final;
  return final + e.chunk;
}

const bare = (e: string) => e.trim().replace(/^W\//, '').replace(/^"|"$/g, '');

/** The judged versions as the box compares them: `(path, etag)`, the ones with an ETag. */
export function checkedList(versions: readonly StoredVersion[]): Array<{ path: string; etag: string }> {
  const out = new Map<string, { path: string; etag: string }>();
  for (const v of versions) if (v.etag) out.set(`${v.path}\0${bare(v.etag)}`, { path: v.path, etag: bare(v.etag) });
  return [...out.values()];
}

/**
 * The box's report of what the session loaded: on the first turn it is the snapshot (each file's version id
 * from the judged list; one not in it has none, so it counts as someone else's), and a demotion for unjudged
 * memory makes the session mixed for its later turns.
 */
async function recordLoaded(deps: DriverDeps, key: string, r: {
  first: boolean; started: Extract<RelayEvent, { k: 'start' }> | null; ran: boolean; neverStarted: boolean; sendTimedOut: boolean; judged: StoredVersion[]; runner: string; instanceId: string; spaceId: string; sentAt: number;
}): Promise<void> {
  // A turn the box says never had a process loaded nothing: it marks nothing (the ruling on review 4498698645).
  if (r.neverStarted) return;
  const loaded = r.started?.loaded ?? null;
  // Only the box's own finding makes it mixed: a list too long to report was still checked there, file by file.
  if (r.started?.unchecked) {
    const unknown = loaded ? loaded.filter(l => !r.judged.some(j => j.path === l.path && j.etag && bare(j.etag) === l.etag)).length : 1;
    await deps.provenance.markMixed(key, [{ kind: 'memory', authors: [], unattributed: Math.max(unknown, 1) }], new Date());
  } else if (!r.started && (r.ran || r.sendTimedOut)) {
    // The turn ran, or may have (chat-send never answered), but its report never came (a lost NOTIFY): what it loaded
    // is unknown, so it may have been memory nobody judged. Mixed, the safe side: the next turns are guests until the
    // runner elevates one or Clears (Bugbot 4634523474).
    await deps.provenance.markMixed(key, [{ kind: 'memory', authors: [], unattributed: 1 }], new Date());
  }
  // The session's first snapshot is of a turn that ran: its start report, or an event of its own. One that never
  // started (stopped while starting, a timed-out send nothing came of, a queued job that died before a process) loaded
  // nothing, and a snapshot written for it would stand for good in place of the turn that does run (Bugbot 4646826325).
  if (!r.first || (!r.started && !r.ran)) return;
  if (loaded) {
    await deps.provenance.setMemoryVersions(key, loaded.map(l => {
      const j = r.judged.find(v => v.path === l.path && v.etag && bare(v.etag) === l.etag);
      return { path: l.path, versionId: j?.versionId ?? null, etag: l.etag };
    }));
    return;
  }
  await recordSnapshot(deps, key, r.instanceId, r.spaceId, r.runner, r.sentAt, r.judged);
}

/** The session's memory snapshot: what the box was served (when this process saw it) with what was current. */
async function recordSnapshot(deps: DriverDeps, key: string, instanceId: string, spaceId: string, runner: string, since: number, current: StoredVersion[]): Promise<void> {
  const served = deps.memoryServedSince(instanceId, spaceId, since);
  const versions = sessionMemoryVersions(null, served, current);
  await deps.provenance.setMemoryVersions(key, versions);
  // A version served that the check before the send didn't see (a write in between) can make the session mixed now.
  if (served && served.some(v => !current.some(c => c.path === v.path && c.versionId === v.versionId))) {
    const again = await deps.memoryAuthorship(spaceId, versions);
    if (writtenByOthers(runner, again.authorship)) {
      await deps.provenance.markMixed(key, mixedReasonsFor({ runnerUserId: runner, memory: again.authorship, files: null, messageAuthors: [], routerNote: false }), new Date());
    }
  }
}
