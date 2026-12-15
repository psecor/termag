/**
 * Tmux Pane Poller — infers agent status for providers without hooks/event APIs.
 *
 * Polls tmux pane content periodically and detects status from output patterns.
 * Provider-specific patterns (idle prompts, activity words, spinners, status bars)
 * come from the provider registry's pollerConfig.
 *
 * Three-state model:
 *   - working (green): activity patterns or spinner visible, or content recently changed
 *   - idle (red): idle prompt visible with no activity
 *   - not_running: agent process not in foreground
 *
 * Debounce strategy: cooldown-based. Any working signal resets a timer.
 * Only transition away from working after the cooldown expires.
 */

import * as fs from 'fs';
import { prisma } from '../db';
import { capturePaneText, isAgentRunning, sessionName } from './tmux';
import { getStatus, setStatus, notifyStatusChange } from './status';
import { PROVIDERS, pollerProviderIds, ProviderConfig } from '../providers/registry';


const POLL_INTERVAL_MS = 2000;
const WORKING_COOLDOWN_MS = 4000;

// Estimated context window size for token approximation (cursor-like providers)
const ESTIMATED_WINDOW_TOKENS = 200_000;
const SESSION_RESET_THRESHOLD = 15;
const PERSIST_INTERVAL_MS = 60_000;
const USAGE_FILE = process.env.TMUX_POLLER_USAGE_FILE || '/var/tmp/termag-poller-usage.json';

// ── Session state ───────────────────────────────────────────

interface SessionState {
  lastContent: string;
  lastChangeAt: number;
  lastWorkingAt: number;
  provider: string;
  /** The registered owner's unixUsername: whose usage this pane's estimates are. */
  owner: string;
  /**
   * Every account that registered this name, with its provider; `owner` is the
   * first. Two accounts can make one name (`ana`'s `b-proj` and `ana-b`'s
   * `proj` are both `ana-b-proj-agent`): the pane the poller reads is the
   * orchestrator's, and nothing says whose it is, so while more than one holds
   * the name its readings are booked to no one (see `contested`).
   */
  owners: Map<string, string>;
}

/** Two accounts hold the name: no reading of it is booked, and its pending peak is frozen. */
function contested(reg: SessionState): boolean {
  return reg.owners.size > 1;
}

interface SessionUsageState {
  /** Fixed when the pane's usage is first seen; never parsed from the session name. */
  owner: string;
  lastContextPct: number;
  sessionPeakPct: number;
  /** The day sessionPeakPct was reached: the day its estimate is booked on. */
  peakDate: string;
}

interface DailyUsage {
  completedTokens: number;
  calls: number;
}

const polledSessions = new Map<string, SessionState>();
const sessionUsage = new Map<string, SessionUsageState>();
const usageByUser = new Map<string, Map<string, DailyUsage>>();
let pollTimer: NodeJS.Timeout | null = null;
let persistTimer: NodeJS.Timeout | null = null;
// Leadership can come and go (services/orchestratorDrain.ts), so starts and
// stops interleave. A start awaits the database before arming its timers: a
// stop in that window bumps the generation, and the start then arms nothing.
let generation = 0;
let starting: Promise<void> | null = null;

// ── Helpers ─────────────────────────────────────────────────

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(/\x1b[()][A-Z0-9]/g, '')
    .replace(/\x1b[^[\]]/g, '');
}

/**
 * The UTC day, as the ledger and the spend summary key days (usageSpendSummary.ts
 * monthWindow), so an estimate lands on the same day on a host in any zone.
 */
function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

// ── Usage accumulation (for providers with statusBarParser) ─

function ensureUserDay(username: string, date: string): DailyUsage {
  let userMap = usageByUser.get(username);
  if (!userMap) {
    userMap = new Map();
    usageByUser.set(username, userMap);
  }
  let day = userMap.get(date);
  if (!day) {
    day = { completedTokens: 0, calls: 0 };
    userMap.set(date, day);
  }
  return day;
}

/** Books a pane's pending peak to its owner on the day the peak was reached. */
function bankPeak(tmuxSession: string, state: SessionUsageState, why: string): void {
  if (state.sessionPeakPct <= 0) return;
  const tokens = Math.round((state.sessionPeakPct / 100) * ESTIMATED_WINDOW_TOKENS);
  const day = ensureUserDay(state.owner, state.peakDate);
  day.completedTokens += tokens;
  day.calls += 1;
  console.log(`[TMUX-POLLER] ${why} for ${tmuxSession}: banked ${tokens} tokens on ${state.peakDate} (peak ${state.sessionPeakPct.toFixed(1)}%)`);
}

function recordContextPct(tmuxSession: string, owner: string, pct: number): void {
  const today = todayStr();
  const state = sessionUsage.get(tmuxSession);
  // A peak is only ever added to by its own owner's readings.
  if (state && state.owner !== owner) return;

  if (!state) {
    sessionUsage.set(tmuxSession, { owner, lastContextPct: pct, sessionPeakPct: pct, peakDate: today });
    return;
  }

  if (pct < state.lastContextPct - SESSION_RESET_THRESHOLD && state.sessionPeakPct > 0) {
    bankPeak(tmuxSession, state, 'Session reset');
    state.sessionPeakPct = pct;
    state.peakDate = today;
  } else if (pct > state.sessionPeakPct) {
    state.sessionPeakPct = pct;
    state.peakDate = today;
  }

  state.lastContextPct = pct;
}

/** Get estimated usage data for a user from polled providers */
export function getPollerUsage(username: string): Record<string, { input: number; output: number; cacheRead: number; cacheCreate: number; reasoning: number; calls: number }> {
  const result: Record<string, { input: number; output: number; cacheRead: number; cacheCreate: number; reasoning: number; calls: number }> = {};

  const userMap = usageByUser.get(username);
  if (userMap) {
    for (const [date, day] of userMap) {
      result[date] = { input: day.completedTokens, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: day.calls };
    }
  }

  // A running pane's pending peak, on the day it was reached (not today: a
  // peak from last month is last month's estimate).
  for (const state of sessionUsage.values()) {
    if (state.owner !== username) continue;
    if (state.sessionPeakPct <= 0) continue;
    const activeTokens = Math.round((state.sessionPeakPct / 100) * ESTIMATED_WINDOW_TOKENS);
    if (!result[state.peakDate]) {
      result[state.peakDate] = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0, reasoning: 0, calls: 0 };
    }
    result[state.peakDate].input += activeTokens;
  }

  return result;
}

/**
 * The usage file: `{ <unixUsername>: { <day>: DailyUsage } }`, the banked days,
 * plus under PANES_KEY each running pane's pending peak (owner, peak, peak
 * day), so a restart doesn't re-date that peak to its first reading after.
 * `#` is in no unixUsername. A backend from before PANES_KEY reads both `#`
 * keys as users no one asks for and writes them back, so the file stays
 * readable in both directions; but it writes WRITER_KEY's number back as `{}`
 * (it copies every key's entries, and a number has none). PANES_KEY is only
 * trusted next to a number there: after a rollback its peaks are stale, and
 * the older backend has already counted that pane itself.
 * Owner-only (0600): session names carry project names.
 */
const PANES_KEY = '#panes';
const WRITER_KEY = '#writer';
const USAGE_FILE_MODE = 0o600;

function persistUsage(): void {
  try {
    const data: Record<string, unknown> = {};
    for (const [username, userMap] of usageByUser) {
      data[username] = Object.fromEntries(userMap);
    }
    if (sessionUsage.size > 0) {
      data[WRITER_KEY] = 2;
      data[PANES_KEY] = Object.fromEntries(sessionUsage);
    }
    // A fresh file each time, so one created before this was 0644 is replaced
    // by an owner-only one, and a reader never sees half a write.
    const tmp = `${USAGE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: USAGE_FILE_MODE });
    fs.chmodSync(tmp, USAGE_FILE_MODE);
    fs.renameSync(tmp, USAGE_FILE);
  } catch (err) {
    console.error('[TMUX-POLLER] Failed to persist usage:', (err as Error).message);
  }
}

function isPaneUsage(v: unknown): v is SessionUsageState {
  const o = v as SessionUsageState | null;
  return !!o && typeof o === 'object'
    && typeof o.owner === 'string' && o.owner !== ''
    && Number.isFinite(o.lastContextPct) && Number.isFinite(o.sessionPeakPct)
    && typeof o.peakDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.peakDate);
}

function loadUsage(): void {
  try {
    if (!fs.existsSync(USAGE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf-8')) as Record<string, Record<string, unknown>>;
    const panesCurrent = typeof (raw as Record<string, unknown>)[WRITER_KEY] === 'number';
    for (const [key, entries] of Object.entries(raw)) {
      if (key === PANES_KEY) {
        if (!panesCurrent || !entries || typeof entries !== 'object') continue;
        for (const [session, pane] of Object.entries(entries)) {
          if (isPaneUsage(pane)) sessionUsage.set(session, { ...pane });
        }
        continue;
      }
      if (key.startsWith('#')) continue;
      const userMap = new Map<string, DailyUsage>();
      for (const [date, day] of Object.entries(entries)) {
        userMap.set(date, day as DailyUsage);
      }
      usageByUser.set(key, userMap);
    }
    if (usageByUser.size > 0 || sessionUsage.size > 0) {
      console.log(`[TMUX-POLLER] Loaded usage data for ${usageByUser.size} user(s), ${sessionUsage.size} pending pane peak(s)`);
    }
  } catch (err) {
    console.error('[TMUX-POLLER] Failed to load usage:', (err as Error).message);
  }
}

/**
 * A pending peak reloaded for a pane this start didn't register to the same
 * owner (stopped or archived while the backend was down): banked on its day
 * for its owner, as unregistering it would have. A contested name still held
 * by the peak's owner keeps it frozen, whichever order its workflows load in.
 */
function settleRestoredPanes(): void {
  for (const [session, usage] of sessionUsage) {
    const reg = polledSessions.get(session);
    if (reg?.owners.has(usage.owner)) continue;
    bankPeak(session, usage, 'Restored pane not registered to its owner');
    sessionUsage.delete(session);
  }
}

// ── Status inference ────────────────────────────────────────

type RawStatus = 'working' | 'waiting' | 'idle' | 'not_running';

function inferRawStatus(
  paneContent: string,
  config: ProviderConfig,
  previousContent: string | undefined,
  lastChangeAt: number,
  now: number,
): RawStatus {
  const pollerCfg = config.pollerConfig;
  if (!pollerCfg) return 'idle';

  const lines = paneContent.split('\n');
  const nonEmpty = lines.filter(l => l.trim());
  const tail = nonEmpty.slice(-20);

  // Check for activity patterns or spinner on short lines
  const hasActivity = tail.some(line => {
    const trimmed = line.trim();
    if (trimmed.length >= 80) return false;
    if (pollerCfg.activityPatterns.some(p => p.test(trimmed))) return true;
    if (pollerCfg.spinnerPattern?.test(trimmed)) return true;
    return false;
  });

  const tailText = tail.join('\n');
  const hasPrompt = pollerCfg.idlePattern.test(tailText);

  // Check for waiting-on-user patterns (e.g. permission prompts) — highest priority
  if (pollerCfg.waitingPatterns?.length) {
    const hasWaiting = tail.some(line =>
      pollerCfg.waitingPatterns!.some(p => p.test(line))
    );
    if (hasWaiting) return 'waiting';
  }

  // Activity/spinner beats the prompt (some TUIs like vibe always show the
  // input box, so the prompt alone doesn't mean idle).
  if (hasActivity) return 'working';

  const contentChanged = previousContent !== undefined && previousContent !== '' && paneContent !== previousContent;
  if (contentChanged && !hasPrompt) return 'working';

  if (!hasPrompt && now - lastChangeAt < 3000) return 'working';

  return 'idle';
}

// ── Poll loop ───────────────────────────────────────────────

async function pollSession(tmuxSession: string): Promise<void> {
  const state = polledSessions.get(tmuxSession)!;
  const config = PROVIDERS[state.provider];
  const pollerSource = `tmux-poller:${state.provider}`;

  const running = await isAgentRunning(tmuxSession);
  if (!running) {
    const current = getStatus(tmuxSession);
    if ((current.source && current.source.startsWith('tmux-poller')) || current.status === 'not_running') {
      if (current.status !== 'not_running') {
        setStatus(tmuxSession, 'not_running', { source: pollerSource });
        notifyStatusChange(tmuxSession);
      }
    }
    return;
  }
  if (!config) return;

  const rawContent = await capturePaneText(tmuxSession);
  const paneContent = stripAnsi(rawContent);
  const previous = state.lastContent || undefined;
  const now = Date.now();

  if (paneContent !== state.lastContent) {
    state.lastChangeAt = now;
  }
  state.lastContent = paneContent;

  // Don't override status from non-poller sources
  const current = getStatus(tmuxSession);
  if (current.source && !current.source.startsWith('tmux-poller') && current.source !== 'tmux-fallback') {
    return;
  }

  const raw = inferRawStatus(paneContent, config, previous, state.lastChangeAt, now);

  // Parse status bar metadata if the provider has a parser
  const lines = paneContent.split('\n');
  let pollerMeta: Record<string, any> | undefined;
  if (config.pollerConfig?.statusBarParser) {
    const parsed = config.pollerConfig.statusBarParser(lines);
    if (Object.keys(parsed).length > 0) {
      pollerMeta = parsed;
      // Feed context % into usage accumulator if present
      // Only while this registration is still current: a pane unregistered
      // (its peak banked) while this poll awaited tmux must not get a new one.
      if (typeof parsed.cursorContextPct === 'number' && polledSessions.get(tmuxSession) === state && !contested(state)) {
        recordContextPct(tmuxSession, state.owner, parsed.cursorContextPct);
      }
    }
  }

  const metaChanged = JSON.stringify(current.pollerMeta) !== JSON.stringify(pollerMeta);

  if (raw === 'working') {
    state.lastWorkingAt = now;
    if (current.status !== 'working' || metaChanged) {
      setStatus(tmuxSession, 'working', { source: pollerSource, pollerMeta });
      notifyStatusChange(tmuxSession);
    }
    return;
  }

  if (current.status === 'working') {
    const elapsed = now - state.lastWorkingAt;
    if (elapsed < WORKING_COOLDOWN_MS) return;
  }

  if (current.status !== raw || metaChanged) {
    setStatus(tmuxSession, raw, { source: pollerSource, pollerMeta });
    notifyStatusChange(tmuxSession);
  }
}

async function pollAll(): Promise<void> {
  const sessions = Array.from(polledSessions.keys());
  for (const session of sessions) {
    try {
      await pollSession(session);
    } catch (err) {
      console.error(`[TMUX-POLLER] Error polling ${session}:`, (err as Error).message);
    }
  }
}

// ── Public API ──────────────────────────────────────────────

/**
 * `owner` is the pane owner's unixUsername, from the caller's record. The
 * session name can't give it back: unixUsernames may contain `-`, the name's
 * separator, so `ana-b-proj-agent` could be ana's or ana-b's.
 */
export function registerPollerSession(tmuxSession: string, provider: string, owner: string): void {
  const existing = polledSessions.get(tmuxSession);
  if (!existing) {
    console.log(`[TMUX-POLLER] Registered ${tmuxSession} (${provider})`);
    polledSessions.set(tmuxSession, newRegistration(provider, owner));
    return;
  }
  // The same owner again (a relaunch, or two of their workstreams on one
  // name): the first registration stays, as it always has.
  if (existing.owners.has(owner)) return;
  // Two accounts on one name. Handing the name to either would book one
  // account's pane to the other (the pane read is the orchestrator's tmux,
  // whoever registered). The peak so far stays pending for its owner, frozen,
  // and nothing more is booked until one of them leaves the name (a rename or
  // an unregister).
  console.warn(`[TMUX-POLLER] ${tmuxSession} registered by ${owner} and ${existing.owner}: session names collide; its estimates stop`);
  existing.owners.set(owner, provider);
}

function newRegistration(provider: string, owner: string): SessionState {
  return { lastContent: '', lastChangeAt: 0, lastWorkingAt: 0, provider, owner, owners: new Map([[owner, provider]]) };
}

/**
 * `owner`'s pane was renamed in the orchestrator's tmux (a project or
 * workstream rename that tmux carried out; a box's panes aren't the ones this
 * poller reads). tmux refuses a name it already has, so the pane now at `to`
 * is this one. Its registration (with its own provider) and its pending peak
 * move there, as its status does: the agent is still running, and a fresh
 * estimate would count its context twice. At `to`, `owner`'s own registration
 * (say a box project of theirs) gives way to it, another account's makes the
 * name contested, and a peak already there, from a pane that is gone, is
 * banked for its owner. Anyone else holding the old name keeps it.
 */
export function renamePollerSession(from: string, to: string, owner: string, workstreamId?: string): void {
  if (from === to) return;
  // A start may compute names from workflow rows read before this rename's
  // own row update lands (this one, or the next if this one is discarded).
  if (workstreamId !== undefined) recentRenames.set(workstreamId, { to, at: Date.now() });
  const reg = polledSessions.get(from);
  const provider = reg?.owners.get(owner);
  if (!reg || provider === undefined) {
    // Not registered (yet: a cold start reloads peaks before it registers):
    // a reloaded peak of `owner`'s still follows its pane.
    if (sessionUsage.get(from)?.owner === owner) moveUsage(from, to, owner);
    return;
  }

  reg.owners.delete(owner);
  if (reg.owners.size === 0) polledSessions.delete(from);
  else {
    const [first, firstProvider] = reg.owners.entries().next().value as [string, string];
    reg.owner = first;
    reg.provider = firstProvider;
  }

  const dest = polledSessions.get(to);
  if (!dest || (dest.owners.size === 1 && dest.owners.has(owner))) {
    polledSessions.set(to, newRegistration(provider, owner));
  } else {
    dest.owners.set(owner, provider);
    console.warn(`[TMUX-POLLER] ${from} renamed to ${to}, which another account holds: session names collide; its estimates stop`);
  }

  moveUsage(from, to, owner);
}

/** `owner`'s pending peak goes with its pane to `to`; a peak there, from a gone pane, is banked for its owner. */
function moveUsage(from: string, to: string, owner: string): void {
  const stale = sessionUsage.get(to);
  if (stale) {
    bankPeak(to, stale, 'Renamed over');
    sessionUsage.delete(to);
  }
  const usage = sessionUsage.get(from);
  if (usage?.owner === owner) {
    sessionUsage.delete(from);
    sessionUsage.set(to, usage);
  }
}

/**
 * Recent renames, by workstream id, that a start applies to the names it
 * computes from workflow rows: the rename route moves tmux and the poller
 * before it updates the project or workstream row, so a start in between reads
 * an old name. Keyed by the workstream's id, which no rename changes: names
 * are reused (an undo, a pane taking a name just left, a workstream renamed
 * twice) and collide across accounts, but an id is one pane, and its latest
 * rename is where that pane is. An entry lasts long enough to cover a route's
 * row update, not forever.
 */
const RENAME_REPLAY_MS = 120_000;
const recentRenames = new Map<string, { to: string; at: number }>();

function afterRecentRenames(workstreamId: string, name: string): string {
  const now = Date.now();
  for (const [k, v] of recentRenames) if (now - v.at > RENAME_REPLAY_MS) recentRenames.delete(k);
  return recentRenames.get(workstreamId)?.to ?? name;
}

/** Stops polling a pane and banks its pending peak on the day it was reached. */
export function unregisterPollerSession(tmuxSession: string): void {
  if (polledSessions.has(tmuxSession)) {
    console.log(`[TMUX-POLLER] Unregistered ${tmuxSession}`);
    polledSessions.delete(tmuxSession);
  }
  const usage = sessionUsage.get(tmuxSession);
  if (usage) {
    bankPeak(tmuxSession, usage, 'Pane stopped');
    sessionUsage.delete(tmuxSession);
  }
}

export function startTmuxPoller(): Promise<void> {
  if (pollTimer) return Promise.resolve();
  // A second start while one is in flight joins it rather than arming a
  // second set of timers.
  if (starting) return starting;
  const mine = ++generation;
  starting = runStart(mine).finally(() => { if (generation === mine) starting = null; });
  return starting;
}

/**
 * The file is read once per process. A later start (leadership comes back,
 * services/orchestratorDrain.ts) keeps what is in memory: it is newer than the
 * file, and reloading would restore a peak banked since the last persist.
 */
let usageLoaded = false;

async function runStart(mine: number): Promise<void> {
  if (!usageLoaded) { usageLoaded = true; loadUsage(); }

  // Register all non-archived workflows for providers that need polling
  const pollerIds = pollerProviderIds();
  if (pollerIds.length === 0) { settleRestoredPanes(); return; }

  const workflows = await prisma.workflow.findMany({
    where: { type: 'agent', provider: { in: pollerIds } },
    include: { project: { include: { user: true } }, workstream: true },
  });
  // A stop (or a newer start) since: this list is stale, and registering it
  // could put back an owner a rename has taken off a name.
  if (generation !== mine) return;

  // findMany has no order, so a name two workflows make must not depend on it:
  // the same owner's first registration stays, and two owners contest the
  // name whichever comes first (registerPollerSession).
  for (const wf of workflows) {
    if (!wf.project.archived && wf.provider) {
      const owner = wf.project.user.unixUsername;
      const session = afterRecentRenames(wf.workstream.id, sessionName(owner, wf.project.name, 'agent', wf.workstream.name));
      registerPollerSession(session, wf.provider, owner);
    }
  }

  if (generation !== mine) return;
  settleRestoredPanes();
  if (polledSessions.size > 0) {
    console.log(`[TMUX-POLLER] Starting with ${polledSessions.size} session(s)`);
    await pollAll();
  }
  if (generation !== mine) return;

  pollTimer = setInterval(() => {
    pollAll().catch(err => console.error('[TMUX-POLLER] Poll error:', err));
  }, POLL_INTERVAL_MS);

  persistTimer = setInterval(persistUsage, PERSIST_INTERVAL_MS);
}

export function stopTmuxPoller(): void {
  generation++;
  starting = null;
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
  if (persistTimer) { clearInterval(persistTimer); persistTimer = null; }
  persistUsage();
}
