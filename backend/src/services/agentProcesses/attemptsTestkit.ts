/**
 * Agent steps in memory, for tests (attempts.test.ts, attempts.integration.test.ts):
 * an AttemptStore, and a RunPath whose runs are rows a test drives (start one,
 * end it, or have its "agent" call a tool the way a run on the box would).
 * Not imported by the app.
 */
import { randomBytes } from 'node:crypto';
import { ENDED_STATES, type AttemptRow, type AttemptStore, type RunPath, type SessionRow, type StepProcess, type StepRun } from './attempts';
import type { BriefRecord } from './brief';

let seq = 0;
const id = (p: string) => `${p}${(++seq).toString(36).padStart(4, '0')}${randomBytes(4).toString('hex')}`;

export interface MemoryAttempts {
  store: AttemptStore;
  processes: Map<string, StepProcess>;
  attempts: Map<string, AttemptRow>;
  sessions: Map<string, SessionRow>;
  records: { processId: string; processInstanceId: string; record: BriefRecord }[];
}

/** `now`: the clock an attempt's startedAt is read off (a test's own clock; real time by default). */
export function memoryAttemptStore(opts: { now?: () => number } = {}): MemoryAttempts {
  const clock = opts.now ?? Date.now;
  const processes = new Map<string, StepProcess>();
  const attempts = new Map<string, AttemptRow>();
  const sessions = new Map<string, SessionRow>();
  const records: MemoryAttempts['records'] = [];
  const archivedAt = new Map<string, Date>();
  const copy = <T>(x: T): T => (x ? structuredClone(x) : x);
  const sorted = (xs: AttemptRow[]) => xs.sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime() || a.id.localeCompare(b.id)).map(copy);
  const store: AttemptStore = {
    async processByEngineKey(engineKey) { return copy([...processes.values()].find((p) => p.engineKey === engineKey) ?? null); },
    async process(pid) { return copy(processes.get(pid) ?? null); },
    async attempt(aid) { return copy(attempts.get(aid) ?? null); },
    async attemptByRun(runId) { return copy([...attempts.values()].find((a) => a.automationRunId === runId) ?? null); },
    async attemptsOfTask(t) { return sorted([...attempts.values()].filter((a) => a.externalTaskId === t)); },
    async openAttempts() { return sorted([...attempts.values()].filter((a) => !ENDED_STATES.includes(a.state))); },
    async createAttempt(a) {
      const row: AttemptRow = { ...a, id: id('att'), automationRunId: null, agentAttemptId: null, state: 'starting', outcome: null, why: null, resultAt: null, startedAt: new Date(clock() + seq), finishedAt: null };
      attempts.set(row.id, row);
      return copy(row);
    },
    async transition(aid, from, lease, to, patch) {
      const a = attempts.get(aid);
      if (!a || a.state !== from || a.leaseToken !== lease) return false;
      // As JSON, as the Postgres column keeps it (an undefined key is gone).
      Object.assign(a, structuredClone({ ...patch, ...(patch.additions ? { additions: JSON.parse(JSON.stringify(patch.additions)) } : {}) }), to ? { state: to } : {});
      return true;
    },
    async noteLedgerAttempt(aid, agentAttemptId) {
      const a = attempts.get(aid);
      if (a && !a.agentAttemptId) a.agentAttemptId = agentAttemptId;
    },
    async addSet(aid, name, value, fits) {
      // Awaits first, as the Postgres read does, so parallel sets interleave here as they would there.
      await Promise.resolve();
      const a = attempts.get(aid);
      if (!a || a.state !== 'running') return 'over';
      const sets = { ...(a.additions.sets ?? {}), [name]: structuredClone(value) };
      if (!fits(sets)) return 'too_much';
      a.additions = { ...a.additions, sets };
      return 'set';
    },
    async session(pi, key) { return copy(sessions.get(`${pi}|${key}`) ?? null); },
    async createSession(s) {
      const k = `${s.processInstanceId}|${s.sessionKey}`;
      if (!sessions.has(k)) {
        sessions.set(k, { ...s, id: id('ses'), workstreamId: null, replacedAt: null, replacedReason: null, replacedWorkstreamId: null, replacedInstanceId: null, replacements: 0 });
      }
      return copy(sessions.get(k)!);
    },
    async updateSession(sid, patch) {
      const s = [...sessions.values()].find((x) => x.id === sid)!;
      Object.assign(s, patch);
      return copy(s);
    },
    async whyCandidates(pi) {
      const mine = [...attempts.values()].filter((a) => a.processInstanceId === pi && a.why);
      const done = mine.filter((a) => a.state === 'completed')
        .sort((x, y) => (y.resultAt?.getTime() ?? 0) - (x.resultAt?.getTime() ?? 0) || y.startedAt.getTime() - x.startedAt.getTime())[0];
      return [...(done ? [done] : []), ...mine.filter((a) => a.state === 'completing')].map((a) => ({
        activityId: a.activityId, role: a.role, outcome: a.outcome, why: a.why!, resultAt: a.resultAt, externalTaskId: a.externalTaskId,
        state: a.state as 'completing' | 'completed',
      }));
    },
    async attemptsOfSession(sid) { return sorted([...attempts.values()].filter((a) => a.sessionId === sid)); },
    async recordsOf(processId, processInstanceId, limit, received = []) {
      return records.filter((r) => r.processId === processId && (r.processInstanceId === processInstanceId || (r.record.id !== undefined && received.includes(r.record.id)))).slice(-limit).map((r) => r.record);
    },
    async addOutputRecord(r) {
      records.push({ processId: r.processId, processInstanceId: r.processInstanceId, record: { kind: 'link', direction: 'out', producer: `attempt:${r.attemptId}`, summary: r.summary, payload: { url: r.url }, receivedAt: new Date() } });
      return { id: id('rec'), created: true };
    },
    async instancesToArchive(limit, after) {
      const out = new Set<string>();
      for (const a of attempts.values()) {
        if (!archivedAt.has(a.processInstanceId) && (after === null || a.processInstanceId > after)) out.add(a.processInstanceId);
      }
      return [...out].sort().slice(0, limit);
    },
    async instanceSessions(pi) {
      return {
        runIds: [...attempts.values()].filter((a) => a.processInstanceId === pi && a.automationRunId).map((a) => a.automationRunId!),
        workstreamIds: [...sessions.values()].filter((x) => x.processInstanceId === pi && x.workstreamId).map((x) => x.workstreamId!),
      };
    },
    async markInstanceArchived(pi, at) { archivedAt.set(pi, at); },
  };
  return { store, processes, attempts, sessions, records };
}

export interface FakeRun extends StepRun {
  automationId: string;
  brief: string;
  /** The workstream it continues, as the caller asked. */
  continued: string | null;
  interrupted: string | null;
}

export interface FakeRunPath {
  runs: RunPath;
  all: Map<string, FakeRun>;
  /** Workstream ids with the box each is on, and whether that box is gone. */
  workstreams: Map<string, { projectId: string; instanceId: string; gone?: 'box_gone' | 'session_gone'; archived?: string }>;
  automations: number;
  /** What `kick` does: by default the run starts at once (`running`, on a workstream). */
  onKick: (run: FakeRun) => void;
  start(run: FakeRun): void;
  /** End a run as its turn would (done/failed…) and tell the steps service, as runFinished does. */
  end(runId: string, state?: string, summary?: string): void;
  /** The automation's checkout and box. */
  place: { projectId: string; instanceId: string };
  /** Called when a run ends: wired to the service's settleRun by the test. */
  onEnd: (runId: string) => Promise<void> | void;
}

export function fakeRunPath(place = { projectId: 'proj_run', instanceId: 'box_1' }): FakeRunPath {
  const all = new Map<string, FakeRun>();
  const workstreams: FakeRunPath['workstreams'] = new Map();
  let nws = 0;
  const f: FakeRunPath = {
    all, workstreams, automations: 0, place,
    onEnd: () => {},
    start(run) {
      if (run.state !== 'pending') return;
      run.state = 'running';
      run.instanceId = f.place.instanceId;
      if (!run.workstreamId) {
        run.workstreamId = `ws_${++nws}`;
        workstreams.set(run.workstreamId, { ...f.place });
      }
    },
    onKick: (run) => f.start(run),
    end(runId, state = 'done', summary) {
      const run = all.get(runId);
      if (!run || (run.state !== 'pending' && run.state !== 'running')) return;
      run.state = state;
      run.summary = summary ?? run.summary;
      void f.onEnd(runId);
    },
    runs: {
      async ensureAutomation() { f.automations++; return { automationId: 'auto_1', ...f.place }; },
      async createRun({ automationId, brief, continueWorkstreamId }) {
        if (continueWorkstreamId) {
          const holder = [...all.values()].find((r) => r.workstreamId === continueWorkstreamId);
          if (holder && (holder.state === 'pending' || holder.state === 'running')) return 'busy';
          if (holder) holder.workstreamId = null;
        }
        const run: FakeRun = { id: id('run'), automationId, brief, state: 'pending', reason: null, summary: null, workstreamId: continueWorkstreamId, instanceId: null, continued: continueWorkstreamId, interrupted: null };
        all.set(run.id, run);
        return { runId: run.id };
      },
      kick(runId) { const r = all.get(runId); if (r) f.onKick(r); },
      async run(runId) { const r = all.get(runId); return r ? { id: r.id, state: r.state, reason: r.reason, summary: r.summary, workstreamId: r.workstreamId, instanceId: r.instanceId } : null; },
      async sessionAlive({ workstreamId }) { const w = workstreams.get(workstreamId); return !w ? 'session_gone' : w.gone ?? 'alive'; },
      async workstreamPlace(ws) { const w = workstreams.get(ws); return w ? { projectId: w.projectId, instanceId: w.instanceId } : null; },
      async ledgerAttempt(ws) { return `ledger_${ws}`; },
      async interrupt(runId, why) { const r = all.get(runId); if (r && (r.state === 'pending' || r.state === 'running')) { r.state = 'failed'; r.reason = 'interrupted'; r.interrupted = why; } },
      async archiveWorkstream(ws, why) {
        const w = workstreams.get(ws);
        if (!w) return false;
        for (const r of all.values()) if (r.workstreamId === ws) await f.runs.interrupt(r.id, why);
        if (w.archived) return false;
        w.archived = why;
        return true;
      },
      async scrubBrief(runId) { const r = all.get(runId); if (r) r.brief = r.brief.replace(/--lease \S+/g, '--lease (ended)'); },
    },
  };
  return f;
}

/** The attempt id and lease a brief hands its agent, as the agent reads them. */
export function toolArgs(brief: string): { attemptId: string; lease: string } {
  const m = /--attempt (\S+) --lease (\S+)/.exec(brief);
  if (!m) throw new Error('no tool arguments in the brief');
  return { attemptId: m[1], lease: m[2] };
}
