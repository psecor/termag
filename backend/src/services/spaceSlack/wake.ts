/**
 * Waking the space orchestrator's box for a Slack turn, and holding the turn meanwhile
 * (when the runner's box stopped or hibernated).
 *
 * - A turn for a box that is up and connected runs now.
 * - A box that is stopped **or hibernated** is started (gotcha `box-hibernated-not-stopped`: `wakeAction` treats
 *   both as `start`), as the runner (`powerRequestError` for the runner, then `requestPower(box, 'start',
 *   { markInUse: true, startedBy: 'space-slack' })`), at most once a minute per box like the ask queue's `wakeBox`.
 *   The turn waits in `SpaceSlackPending`.
 * - A box on its way up or down is waited for; a terminated or failed one gets no turn.
 * - A pending turn older than 15 minutes is dropped, and the thread told.
 *
 * And the `space-slack-turn` busy check (services/boxLifecycle.ts): a box with a space turn running (within the
 * 30-minute turn timeout) or waiting for it (within the 15 minutes) is not parked under it. Running turns are
 * this process's (the driver notes them); waiting ones are rows, seen by every process.
 *
 * The side effects come in through `WakeDeps`, so the decisions are tested without a database.
 */
import { wakeAction } from '../agentMessages';
import { registerBoxBusyCheck } from '../boxLifecycle';

/** How long a turn waits for the box to wake before it is dropped. */
export const PENDING_TTL_MS = 15 * 60_000;
/**
 * A space turn's timeout: a running turn holds its box no longer than this. The space orchestrator's driver times
 * its turn out at this very constant (SPACE_TURN_TIMEOUT_MS), which no setting changes. #555's AGENT_TIMEOUT_MS
 * (SLACK_AGENT_TIMEOUT_MINUTES) times out the operator driver's turns only, never a space turn (Bugbot 4634444050).
 */
export const SPACE_TURN_MAX_MS = 30 * 60_000;
/**
 * A claim older than this is a drain that died mid-run (a crash or a deploy): longer than any turn's timeout,
 * so a turn still running is never taken for one.
 */
export const CLAIM_STALE_MS = SPACE_TURN_MAX_MS + 5 * 60_000;
/**
 * The longest a turn waits at all. PENDING_TTL_MS is the box's time to wake; a turn whose box is up waits on, behind
 * its thread's running turn (CLAIM_STALE_MS at most) or for the process holding the box's socket, and this ends it
 * if it never runs (review 4591121088).
 */
export const PENDING_MAX_MS = PENDING_TTL_MS + CLAIM_STALE_MS;
/** One start request per box per minute, as the ask queue's wakeBox (askService.ts RESTART_EVERY_MS). */
export const WAKE_EVERY_MS = 60_000;

export interface WakeBox {
  id: string;
  name: string;
  userId: string | null;
  status: string;
}

export interface PendingTurn {
  id: string;
  spaceId: string;
  channelId: string;
  threadTs: string;
  slackId: string;
  message: string;
  queuedAt: Date;
  /** Set while a drain runs it (take): the row stays, and holds back its thread's later turns (review 4590602278). */
  claimedAt?: Date | null;
}

/**
 * A thread's queue key: its space's, as well as its channel's and thread's. A channel relinked to another space may
 * still have the old space's rows queued, and they never hold the new space's turns back (Bugbot 4646632241).
 */
export const threadKeyOf = (t: { spaceId: string; channelId: string; threadTs: string }) => `${t.spaceId}:${t.channelId}:${t.threadTs}`;

export interface WakeDeps {
  box(instanceId: string): Promise<WakeBox | null>;
  /** The box's agent is connected here and settled (askService.ts readyTransport). */
  connected(instanceId: string): boolean;
  /**
   * Start the box as the runner, in one step on one read of the row: `{ refused }` with why (powerRequestError),
   * `'moved'` when it has left stopped/hibernated meanwhile (another start won: wait for it, never refuse), or
   * `'started'`. The row checked is the row requestPower's guarded write is made from, so a move after the check
   * makes that write fail rather than apply (review 4497292806).
   */
  tryStart(box: WakeBox, runnerUserId: string): Promise<{ refused: string } | 'moved' | 'started'>;
  /** An open resize holds the box (services/boxResize.ts): a turn sent then is killed by its stop, so wait. */
  resizing(instanceId: string): Promise<boolean>;
  enqueue(turn: Omit<PendingTurn, 'id' | 'queuedAt' | 'claimedAt'>): Promise<PendingTurn>;
  /** Every pending turn, claimed or not, oldest first. */
  pending(): Promise<PendingTurn[]>;
  /**
   * Claims these unclaimed rows (sets claimedAt); answers the ids it claimed, so two processes never both run one.
   * A claimed row stays in the queue until `finish`: deleting it at the claim would hide that its thread has a turn
   * in flight from another drain, which could then run the thread's next turn first (review 4590602278).
   */
  take(ids: string[]): Promise<string[]>;
  /** Deletes claimed rows: run, or dropped. */
  finish(ids: string[]): Promise<void>;
  /**
   * Deletes these stale claims, each only while its claim is still the one read (same claimedAt); answers the ids
   * it deleted. Two passes that read one dead drain's claim both get here, and only the one that removed the row
   * tells its thread (review 4590684487).
   */
  dropStale(turns: PendingTurn[]): Promise<string[]>;
  /** Clears the claim on these rows (id and queuedAt kept), after a run that failed to start them. */
  restore(turns: PendingTurn[]): Promise<void>;
  /** The space's orchestrator box and runner. */
  /**
   * The space's orchestrator box and runner, and whether its Slack is `active`, `paused` (paused or suspended:
   * answers stop until it is active again) or `off` (disabled). Null: no Slack for the space at all.
   */
  orchestratorOf(spaceId: string): Promise<{ instanceId: string | null; runnerUserId: string; state?: 'active' | 'paused' | 'off' } | null>;
  log?(line: string): void;
}

export type WakeOutcome =
  | { kind: 'ready' }
  | { kind: 'queued'; pending: PendingTurn; woke: boolean }
  | { kind: 'refused'; text: string };

const lastStart = new Map<string, number>();

/** For tests. */
export function resetWakeThrottle(): void { lastStart.clear(); }

const isUp = (status: string) => status === 'ready';
/**
 * A box no turn can wait for: terminated, failed, or quarantined (gotcha box-quarantine-held-by-status: nothing
 * may start it, so waiting would only strand the turn for 15 minutes). wakeAction calls quarantined `wait`.
 */
export const isGone = (status: string | null) => status === 'quarantined' || wakeAction(status) === 'gone';

async function wakeOnce(box: WakeBox, runnerUserId: string, deps: WakeDeps, now: number): Promise<{ woke: boolean; refused: string | null }> {
  if (wakeAction(box.status) !== 'start') return { woke: false, refused: null };
  if (now - (lastStart.get(box.id) ?? 0) < WAKE_EVERY_MS) return { woke: false, refused: null };
  // A resize stops and starts the box itself; the turn waits under its own deadline (as the ask queue does).
  if (await deps.resizing(box.id)) return { woke: false, refused: null };
  try {
    const r = await deps.tryStart(box, runnerUserId);
    if (r === 'moved') return { woke: false, refused: null };
    // Only a start that went out is throttled: a refusal is said again to the next turn, never hidden behind
    // the minute as if the box were waking (review 4497544501, 4497641733).
    if (r !== 'started') return { woke: false, refused: r.refused };
    lastStart.set(box.id, now);
    deps.log?.(`[SPACE-SLACK] started ${box.name} (${box.status}) for a waiting turn`);
    return { woke: true, refused: null };
  } catch (err) {
    // A start that threw (EC2 or the database) counts against the minute too, so queued turns and drains don't
    // retry it at once (review 4497812868); the next sweep after the minute looks again.
    lastStart.set(box.id, now);
    deps.log?.(`[SPACE-SLACK] starting ${box.name}: ${(err as Error).message}`);
    return { woke: false, refused: null };
  }
}

/**
 * Whether a turn for the space's orchestrator box can run now; if not, it is queued and the box woken.
 * `runnerUserId` is whose box it is and who starts it.
 */
export async function readyOrQueue(
  turn: { spaceId: string; channelId: string; threadTs: string; slackId: string; message: string },
  orchestrator: { instanceId: string | null; runnerUserId: string },
  deps: WakeDeps,
  now = Date.now(),
): Promise<WakeOutcome> {
  if (!orchestrator.instanceId) return { kind: 'refused', text: "This space's orchestrator has no box yet." };
  const box = await deps.box(orchestrator.instanceId);
  if (!box || isGone(box.status)) {
    return { kind: 'refused', text: `This space's orchestrator box is ${box?.status ?? 'gone'}; its runner needs to choose another.` };
  }
  // Behind the thread's own waiting turns, so a thread's turns keep their order (review 4497580349). Not behind a
  // claimed one: that turn is running under runTurn's run claim, which answers a new message on the thread itself,
  // and a drained turn's own wait comes through here (it must not queue behind itself).
  const behind = (await deps.pending()).some(t => !t.claimedAt && threadKeyOf(t) === threadKeyOf(turn));
  if (!behind && isUp(box.status) && deps.connected(box.id) && !(await deps.resizing(box.id))) return { kind: 'ready' };
  const { woke, refused } = await wakeOnce(box, orchestrator.runnerUserId, deps, now);
  if (refused) return { kind: 'refused', text: `termag could not start ${box.name}: ${refused}` };
  const pending = await deps.enqueue(turn);
  return { kind: 'queued', pending, woke };
}

export interface DrainHandlers {
  /**
   * The box is up: run these turns (claimed, so no other process runs them). Called with one turn at a time, so
   * a failure means that turn did not start.
   */
  run(turns: PendingTurn[]): Promise<void>;
  /** Dropped after PENDING_TTL_MS (the box never woke) or PENDING_MAX_MS, or because the box is gone or can't be started: tell the thread. */
  dropped(turn: PendingTurn, why: string): Promise<void>;
}

/**
 * One pass over the waiting turns: drop the expired, run those whose box is up, and wake the rest (throttled).
 * Run on **every** orchestrator process every few seconds, as the ask queue's tickQueue is, never on the leader
 * alone (review 4590652134): only the process holding the box's agent socket can send its turn, and `connected` is
 * that socket in this process. A box that is up but connected to another process is left to that process's pass
 * here: not run, not woken, not dropped (only the 15 minutes drop it). The row claim (`take`) keeps two passes
 * from running one turn, and a thread's claimed turn holds its later ones back in every process.
 */
export async function drainPending(deps: WakeDeps, handlers: DrainHandlers, now = Date.now()): Promise<{ ran: number; dropped: number }> {
  const all = await deps.pending();
  let ran = 0;
  let dropped = 0;
  const drop = async (turns: PendingTurn[], why: string, stale = false) => {
    let ids: string[];
    if (stale) ids = await deps.dropStale(turns);
    else {
      ids = await deps.take(turns.map(t => t.id));
      if (ids.length) await deps.finish(ids);
    }
    for (const id of ids) {
      const t = turns.find(x => x.id === id)!;
      dropped++;
      await handlers.dropped(t, why).catch(err => deps.log?.(`[SPACE-SLACK] telling ${t.channelId} a turn was dropped: ${(err as Error).message}`));
    }
  };
  // A claim past any turn's timeout is a drain that died mid-run: the turn is over one way or the other.
  const stale = all.filter(t => t.claimedAt && now - t.claimedAt.getTime() >= CLAIM_STALE_MS);
  if (stale.length) await drop(stale, 'termag restarted while this turn ran; send it again if it got no answer', true);
  // A claimed turn is running: it never expires as one still waiting. The 15 minutes are the box's to wake in, so
  // they end a waiting turn only while its box isn't up (below), and never one behind its thread's running turn:
  // that turn may run up to CLAIM_STALE_MS, and every process holds the thread's later turns behind it (review
  // 4591121088). PENDING_MAX_MS ends any turn that still never ran.
  const threadKey = threadKeyOf;
  const inFlight = new Set(all.filter(t => t.claimedAt && !stale.includes(t)).map(threadKey));
  const outwaited = (t: PendingTurn) => !t.claimedAt && !inFlight.has(threadKey(t)) && now - t.queuedAt.getTime() >= PENDING_TTL_MS;
  // A space with a live claim is running its queue: a pass runs a space's turns one after another, each up to its
  // timeout, so a turn behind them (its thread's, or another thread's in that pass) is still on its way, not one that
  // never ran. Each claim ends within CLAIM_STALE_MS, so the wait stays bounded (Bugbot 4637543081).
  const busySpaces = new Set(all.filter(t => t.claimedAt && !stale.includes(t)).map(t => t.spaceId));
  const expired = all.filter(t => !t.claimedAt && !busySpaces.has(t.spaceId) && now - t.queuedAt.getTime() >= PENDING_MAX_MS);
  if (expired.length) await drop(expired, `this turn waited over ${Math.round(PENDING_MAX_MS / 60_000)} minutes and never ran; send it again`);
  const bySpace = new Map<string, PendingTurn[]>();
  for (const t of all) if (!expired.includes(t) && !stale.includes(t)) bySpace.set(t.spaceId, [...(bySpace.get(t.spaceId) ?? []), t]);
  for (const [spaceId, turns] of bySpace) {
    const orch = await deps.orchestratorOf(spaceId);
    // Paused (or suspended, a runner change) while the box woke: the turns wait for it to be active again, and the
    // 15 minutes end them if it isn't; never dropped as a gone box (review 4498833577).
    if (orch?.state === 'paused') {
      const old = turns.filter(outwaited);
      // Not the box's doing: a paused space never starts or runs it here (review 4593523500).
      if (old.length) await drop(old, "this space's Slack was paused for over 15 minutes while this turn waited; send it again once it's back");
      continue;
    }
    // Only the waiting ones are dropped: a claimed turn is its drain's to settle.
    const waiting = turns.filter(t => !t.claimedAt);
    if (!orch || orch.state === 'off') {
      await drop(waiting, orch ? 'Slack is turned off for this space' : "this space's Slack isn't set up any more");
      continue;
    }
    const box = orch.instanceId ? await deps.box(orch.instanceId) : null;
    if (!box || isGone(box.status)) {
      await drop(waiting, `the orchestrator's box is ${box?.status ?? 'gone'}`);
      continue;
    }
    if (isUp(box.status) && deps.connected(box.id) && !(await deps.resizing(box.id))) {
      // One at a time, each claimed just before it runs: a crash or a deploy mid-pass loses at most the turn in
      // flight, never the rest (review 4497402083); a failure puts back only its own turn (4497255464); and once a
      // thread's turn fails, its later turns wait behind it, so a thread's turns never run out of order (4497363570).
      const threadOf = threadKeyOf;
      // A thread with a turn another drain is running waits behind it, whenever this pass read the queue (review
      // 4590602278): the claimed row is still there until that run settles.
      const blocked = new Set<string>(turns.filter(t => t.claimedAt).map(threadOf));
      for (const t of turns) {
        if (blocked.has(threadOf(t))) continue;
        // Taken by another pass (an overlapping deploy): that thread is in flight there, so its later turns wait
        // too (review 4497580369). Across processes a thread's turns are serialized by runTurn's run claim.
        if (!(await deps.take([t.id])).length) { blocked.add(threadOf(t)); continue; }
        let ok = false;
        try {
          await handlers.run([t]);
          ok = true;
          ran++;
        } catch (err) {
          blocked.add(threadOf(t));
          // Claimed but not started: back in the queue as it was, so a later pass (or the 15 minutes) settles it.
          deps.log?.(`[SPACE-SLACK] running a waiting turn for ${box.name} failed; it waits again: ${(err as Error).message}`);
          try {
            await deps.restore([t]);
          } catch (restoreErr) {
            deps.log?.(`[SPACE-SLACK] putting it back failed: ${(restoreErr as Error).message}`);
            dropped++;
            await deps.finish([t.id]).catch(() => {});
            await handlers.dropped(t, "termag couldn't start the orchestrator's turn").catch(() => {});
          }
        }
        // Run: the row goes now, which lets the thread's next turn go. A delete that fails leaves the claim, which
        // holds the thread until it goes stale (CLAIM_STALE_MS), and never runs the turn twice.
        if (ok) await deps.finish([t.id]).catch(err => deps.log?.(`[SPACE-SLACK] removing a run turn: ${(err as Error).message}`));
      }
      continue;
    }
    // Up, but its socket is another process's (that pass runs these) or it is resizing: they wait, to PENDING_MAX_MS.
    if (isUp(box.status)) continue;
    const old = waiting.filter(outwaited);
    if (old.length) await drop(old, "the orchestrator's box didn't wake within 15 minutes");
    const still = waiting.filter(t => !old.includes(t));
    // Nothing left to run: a start would only reset the box's idle clock (review 4593465662).
    if (!still.length) continue;
    const { refused } = await wakeOnce(box, orch.runnerUserId, deps, now);
    if (refused) await drop(still, `termag could not start ${box.name}: ${refused}`);
  }
  return { ran, dropped };
}

// ── The busy check ─────────────────────────────────────────────────────────

/** Space turns running in this process: key → { instanceId, startedAt }. */
const running = new Map<string, { instanceId: string; startedAt: number }>();

/** The driver: a space turn started on this box. */
export function noteSpaceTurnStarted(key: string, instanceId: string, now = Date.now()): void {
  running.set(key, { instanceId, startedAt: now });
}

/** The driver: the turn ended (its relay's turn-end, a failure, Stop or the timeout). */
export function noteSpaceTurnEnded(key: string): void {
  running.delete(key);
}

/** For tests. */
export function resetSpaceTurns(): void { running.clear(); }

/**
 * The boxes among `ids` a space turn holds: one running here inside its timeout, a live claim, or a turn waiting as
 * long as drainPending keeps it waiting. None can hold a box for good.
 */
export async function spaceSlackBusyIds(
  ids: readonly string[],
  deps: Pick<WakeDeps, 'pending' | 'orchestratorOf' | 'box'>,
  now = Date.now(),
): Promise<Set<string>> {
  const want = new Set(ids);
  const busy = new Set<string>();
  for (const [key, r] of running) {
    if (now - r.startedAt >= SPACE_TURN_MAX_MS) { running.delete(key); continue; }
    if (want.has(r.instanceId)) busy.add(r.instanceId);
  }
  // Running is a claim younger than CLAIM_STALE_MS: an older one is a dead or stuck drain, and holds the box no longer
  // than a turn may run (reviews 4593465515, 4593523506), whether or not a drain has deleted its row yet. A waiting turn
  // holds the box as long as drainPending keeps it: within the 15 minutes, or behind its thread's running turn (review
  // 4591121088), and on a box that is up (its socket another process's, or resizing) to PENDING_MAX_MS. Let go at the
  // 15 minutes there, the idle sweep would park the box under it, and the next drain would drop it as a box that never
  // woke (Bugbot 4646465782).
  const all = await deps.pending();
  const threadOf = threadKeyOf;
  const liveClaim = (t: PendingTurn) => !!t.claimedAt && now - t.claimedAt.getTime() < CLAIM_STALE_MS;
  const inFlight = new Set(all.filter(liveClaim).map(threadOf));
  const holds = (t: PendingTurn, boxUp: boolean) => {
    if (t.claimedAt) return liveClaim(t);
    const age = now - t.queuedAt.getTime();
    return age < PENDING_TTL_MS || ((boxUp || inFlight.has(threadOf(t))) && age < PENDING_MAX_MS);
  };
  for (const spaceId of new Set(all.map(t => t.spaceId))) {
    const orch = await deps.orchestratorOf(spaceId);
    // Only an active space's waiting turns hold its box: a paused one's may wait, but not keep it up.
    if (!orch?.instanceId || (orch.state ?? 'active') !== 'active' || !want.has(orch.instanceId) || busy.has(orch.instanceId)) continue;
    const turns = all.filter(t => t.spaceId === spaceId);
    // The box is read only when the 15 minutes alone don't settle it.
    if (turns.some(t => holds(t, false))) { busy.add(orch.instanceId); continue; }
    const box = await deps.box(orch.instanceId);
    if (box && isUp(box.status) && turns.some(t => holds(t, true))) busy.add(orch.instanceId);
  }
  return busy;
}

/** Registers `space-slack-turn` with the lifecycle sweep; wakePrisma.ts calls it with the real deps. */
export function registerSpaceSlackBusyCheck(deps: Pick<WakeDeps, 'pending' | 'orchestratorOf' | 'box'>): void {
  registerBoxBusyCheck('space-slack-turn', ids => spaceSlackBusyIds(ids, deps));
}
