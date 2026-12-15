/**
 * In-memory deps for processes.ts (tests only): a store, a space with roles
 * and files, and a fake engine that records what it was asked; for the
 * pages (pages.ts), project roles and the engine's history.
 */
import { SpaceOpError } from '../spaces/spaceFileOps';
import type { SpaceRole } from '../spaces/spaceAccess';
import type { ProcessCaller } from './model';
import type { HistoricActivityInstance, HistoricProcessInstance, HistoricVariableInstance, HistoricVariableUpdate } from './engine';
import type { InstanceAttemptRow, InstanceRecordRow, PageEngine, PageStore } from './pages';
import type { ProcessEngine, ProcessRow, ProcessSpaces, ProcessStore, VersionRow, NewRecord, CheckerJson } from './processes';

export class MemoryProcessStore implements ProcessStore {
  projects = new Map<string, { id: string; userId: string }>(); // spaceId → project
  /** `${projectId}/${userId}` → project role (UserProjectMember, or the creator of a project with none). */
  members = new Map<string, SpaceRole>();
  processes = new Map<string, ProcessRow>();
  rows: VersionRow[] = [];
  records: Array<NewRecord & { id: string; delivery?: { messageName: string; result: string; processInstanceId: string | null } }> = [];
  private seq = 0;

  async projectOfSpace(spaceId: string) { return this.projects.get(spaceId) ?? null; }
  addMembers(projectId: string, members: Record<string, SpaceRole>): void {
    for (const [u, r] of Object.entries(members)) this.members.set(`${projectId}/${u}`, r);
  }
  async roleIn(userId: string, projectId: string) { return this.members.get(`${projectId}/${userId}`) ?? null; }
  async processesToSweep() {
    const out = [];
    for (const p of [...this.processes.values()].sort((a, b) => a.id.localeCompare(b.id))) if (!p.suspendedAt || await this.incompleteSuspension(p.id)) out.push({ ...p });
    return out;
  }
  async incompleteSuspension(processId: string) {
    const last = this.records.filter((r) => r.processId === processId && (r.kind === 'process.suspended' || r.kind === 'process.resumed')).at(-1);
    const payload = last?.payload as { by?: unknown; reason?: unknown; complete?: unknown } | undefined;
    if (last?.kind !== 'process.suspended') return { by: null, reason: '' };
    if (payload?.complete === true) return null;
    return { by: String(payload?.by ?? last.producer), reason: typeof payload?.reason === 'string' ? payload.reason : '' };
  }
  async createProcess(row: Omit<ProcessRow, 'deployedVersionId' | 'suspendedAt' | 'createdAt'>) {
    if ([...this.processes.values()].some((p) => p.spaceId === row.spaceId && p.slug === row.slug)) return 'slug_taken' as const;
    const p: ProcessRow = { ...row, deployedVersionId: null, suspendedAt: null, createdAt: new Date('2026-12-08T00:00:00Z') };
    this.processes.set(p.id, p);
    return { ...p };
  }
  async process(id: string) { const p = this.processes.get(id); return p ? { ...p } : null; }
  async processBySlug(spaceId: string, slug: string) {
    const p = [...this.processes.values()].find((x) => x.spaceId === spaceId && x.slug === slug);
    return p ? { ...p } : null;
  }
  async processesIn(spaceIds: string[]) { return [...this.processes.values()].filter((p) => spaceIds.includes(p.spaceId)); }
  async versions(processId: string) { return this.rows.filter((v) => v.processId === processId).sort((a, b) => a.version - b.version).map((v) => ({ ...v })); }
  async version(processId: string, version: number) { const v = this.rows.find((x) => x.processId === processId && x.version === version); return v ? { ...v } : null; }
  async createVersion(v: Parameters<ProcessStore['createVersion']>[0]) {
    if (this.rows.some((x) => x.processId === v.processId && x.version === v.version)) return 'taken' as const;
    const row: VersionRow = {
      ...v, id: `v${++this.seq}`, approvedById: null, approvedAt: null, engineDeploymentId: null, engineDefinitionId: null, engineVersion: null,
      createdAt: new Date('2026-12-08T00:00:00Z'),
    };
    this.rows.push(row);
    return { ...row };
  }
  async updateVersion(id: string, patch: Partial<VersionRow>) {
    const v = this.rows.find((x) => x.id === id)!;
    Object.assign(v, patch);
    return { ...v };
  }
  async recheckVersion(id: string, checker: CheckerJson, roles: Record<string, string>) {
    const v = this.rows.find((x) => x.id === id);
    if (!v || v.state !== 'checked') return null;
    const deployed = this.rows.find((x) => x.processId === v.processId && x.state === 'deployed');
    if (deployed && deployed.version > v.version) return null;
    Object.assign(v, { checker, roles, state: 'awaiting-approval' });
    return { ...v };
  }
  async markDeployed(processId: string, versionId: string, engine: { deploymentId: string; definitionId: string; version: number }) {
    const p = this.processes.get(processId)!;
    const row = this.rows.find((x) => x.id === versionId)!;
    const current = p.deployedVersionId && p.deployedVersionId !== versionId ? this.rows.find((x) => x.id === p.deployedVersionId)! : null;
    // The engine holds it, but an older version never takes the place of a newer deployed one.
    const older = current !== null && current.version > row.version;
    if (current && !older) current.state = 'superseded';
    Object.assign(row, {
      state: older ? 'superseded' : 'deployed', engineDeploymentId: engine.deploymentId, engineDefinitionId: engine.definitionId, engineVersion: engine.version,
    });
    if (!older) p.deployedVersionId = versionId;
  }
  async setSuspended(processId: string, at: Date | null) { this.processes.get(processId)!.suspendedAt = at; }
  async addRecord(record: NewRecord, delivery?: { messageName: string; result: string; processInstanceId: string | null }) {
    const id = `r${++this.seq}`;
    this.records.push({ ...record, id, delivery });
    return id;
  }
  async setDelivery(recordId: string, result: string, processInstanceId: string | null) {
    const r = this.records.find((x) => x.id === recordId)!;
    r.delivery = { ...r.delivery!, result, processInstanceId };
  }
}

export class MemorySpaces implements ProcessSpaces {
  /** spaceId → name */
  names = new Map<string, string>();
  /** `${spaceId}/${userId}` → role */
  roles = new Map<string, SpaceRole>();
  /** `${spaceId}/${path}` → bytes */
  files = new Map<string, Buffer>();
  writes: string[] = [];
  private seq = 0;

  addSpace(id: string, name: string, members: Record<string, SpaceRole>): void {
    this.names.set(id, name);
    for (const [u, r] of Object.entries(members)) this.roles.set(`${id}/${u}`, r);
  }
  put(spaceId: string, path: string, content: string): void { this.files.set(`${spaceId}/${path}`, Buffer.from(content)); }
  get(spaceId: string, path: string): string | undefined { return this.files.get(`${spaceId}/${path}`)?.toString('utf8'); }

  async role(caller: ProcessCaller, spaceId: string) { return this.roles.get(`${spaceId}/${caller.userId}`) ?? null; }
  async find(caller: ProcessCaller, ref: string) {
    const id = this.names.has(ref) ? ref : [...this.names].find(([, n]) => n === ref)?.[0];
    if (!id || !(await this.role(caller, id))) return null;
    return { id, name: this.names.get(id)! };
  }
  async spacesOf(caller: ProcessCaller) { return [...this.names.keys()].filter((id) => this.roles.has(`${id}/${caller.userId}`)); }
  async name(spaceId: string) { return this.names.get(spaceId) ?? null; }
  async read(spaceId: string, path: string) { return this.files.get(`${spaceId}/${path}`) ?? null; }
  async list(spaceId: string, dir: string) {
    const prefix = `${spaceId}/${dir}`;
    return [...this.files.keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/')).map((k) => k.slice(prefix.length));
  }
  async write(spaceId: string, path: string, bytes: Buffer, opts: { mustBeNew?: boolean }) {
    const key = `${spaceId}/${path}`;
    if (opts.mustBeNew && this.files.has(key)) throw new SpaceOpError(412, 'changed', 'changed');
    this.files.set(key, bytes);
    this.writes.push(path);
    return { versionId: `sv${++this.seq}`, etag: `"e${this.seq}"` };
  }
}

export interface FakeEngineCall { op: string; args: unknown[] }

/** Enough of Operaton for processes.ts: deployments, definitions, instances and suspension. */
export function fakeEngine() {
  const calls: FakeEngineCall[] = [];
  const deployments: Array<{ id: string; name: string; tenantId: string; definition: { id: string; key: string; version: number }; xml: string }> = [];
  const instances: Array<{ id: string; definitionId: string; businessKey: string | null; suspended: boolean; key: string; tenantId: string }> = [];
  const suspendedKeys = new Set<string>();
  let fail: Error | null = null;
  const rec = (op: string, ...args: unknown[]) => { calls.push({ op, args }); if (fail) throw fail; };
  const engine: ProcessEngine = {
    async deploy(input) {
      rec('deploy', input);
      const key = /<bpmn:process id="([^"]+)"/.exec(String(input.resources[0].content))![1];
      const version = deployments.filter((d) => d.definition.key === key).length + 1;
      const d = { id: `dep${deployments.length + 1}`, name: input.name, tenantId: input.tenantId, definition: { id: `${key}:${version}:x`, key, version }, xml: String(input.resources[0].content) };
      deployments.push(d);
      return {
        id: d.id, name: d.name, source: 'termag', deploymentTime: '', tenantId: d.tenantId,
        deployedProcessDefinitions: { [d.definition.id]: { ...d.definition, name: null, versionTag: null, deploymentId: d.id, resource: '', suspended: false, tenantId: d.tenantId, historyTimeToLive: 180 } },
        deployedDecisionDefinitions: null,
      };
    },
    async listDeployments(q) {
      rec('listDeployments', q);
      return deployments.filter((d) => d.name === q?.name && q?.tenantIdIn?.includes(d.tenantId)).map((d) => ({ id: d.id, name: d.name, source: 'termag', deploymentTime: '', tenantId: d.tenantId }));
    },
    async listProcessDefinitions(q) {
      rec('listProcessDefinitions', q);
      return deployments.filter((d) => d.id === q?.deploymentId).map((d) => ({ ...d.definition, name: null, versionTag: null, deploymentId: d.id, resource: '', suspended: false, tenantId: d.tenantId, historyTimeToLive: 180 }));
    },
    async startProcessInstance(ref, input) {
      rec('start', ref, input);
      const def = deployments.find((d) => 'id' in ref && d.definition.id === ref.id)!.definition;
      const i = { id: `pi${instances.length + 1}`, definitionId: def.id, businessKey: input?.businessKey ?? null, suspended: false, key: def.key, tenantId: deployments[0].tenantId };
      instances.push(i);
      return { ...i, ended: false, variables: input?.variables ?? {} };
    },
    async setProcessSuspended(key, tenantId, suspended, opts) {
      rec('suspend', key, tenantId, suspended, opts);
      if (suspended) suspendedKeys.add(key); else suspendedKeys.delete(key);
      for (const i of instances) if (i.key === key) i.suspended = suspended;
      return deployments.filter((d) => d.definition.key === key).length;
    },
    async listProcessInstances(q) {
      rec('listInstances', q);
      return instances.filter((i) => i.key === q?.processDefinitionKey).map((i) => ({ id: i.id, definitionId: i.definitionId, businessKey: i.businessKey, ended: false, suspended: i.suspended, tenantId: i.tenantId }));
    },
    async getProcessDefinitionXml(ref) {
      rec('definitionXml', ref);
      return deployments.find((d) => 'id' in ref && d.definition.id === ref.id)?.xml ?? null;
    },
    async listIncidents(q) { rec('listIncidents', q); return []; },
    async getExternalTaskErrorDetails(id) { rec('errorDetails', id); return null; },
  } as ProcessEngine;
  return { engine, calls, deployments, instances, suspendedKeys, failWith(e: Error | null) { fail = e; } };
}

/** The pages' store (pages.ts): project roles by `${userProjectId}/${userId}`, and an instance's records and attempts. */
export class MemoryPageStore implements PageStore {
  roles = new Map<string, SpaceRole>();
  records: Array<InstanceRecordRow & { processId: string; processInstanceId: string }> = [];
  attempts: Array<InstanceAttemptRow & { processId: string; processInstanceId: string }> = [];
  /** `<userId>/<projectId>/<workstream>` for each session a person could open in the chat. */
  openable = new Set<string>();
  /** Space name or id → id, for a `<space>:<slug>` reference read without a grant on the space. */
  spaceIds = new Map<string, string>();

  async spaceIdOf(ref: string) { return this.spaceIds.get(ref) ?? null; }
  async projectRole(userId: string, userProjectId: string) { return this.roles.get(`${userProjectId}/${userId}`) ?? null; }
  async instanceRecords(processId: string, pid: string) {
    return this.records.filter((r) => r.processId === processId && r.processInstanceId === pid).map(({ processId: _p, processInstanceId: _i, ...r }) => r);
  }
  async canOpenSession(userId: string, projectId: string, workstream: string) { return this.openable.has(`${userId}/${projectId}/${workstream}`); }
  async instanceAttempts(processId: string, pid: string) {
    return this.attempts.filter((a) => a.processId === processId && a.processInstanceId === pid).map(({ processId: _p, processInstanceId: _i, ...a }) => a);
  }
}

/** The engine's history for the pages, in memory: instances, their steps and variables, and definition XML. */
export function fakeHistory() {
  const instances: HistoricProcessInstance[] = [];
  const steps: HistoricActivityInstance[] = [];
  const variables: HistoricVariableInstance[] = [];
  const updates: HistoricVariableUpdate[] = [];
  const xml = new Map<string, string>();
  const engine: PageEngine = {
    async getHistoricProcessInstance(id) { return instances.find((i) => i.id === id) ?? null; },
    async listHistoricProcessInstances(q) {
      const rows = instances.filter((i) => i.processDefinitionKey === q?.processDefinitionKey && (!q?.tenantIdIn || q.tenantIdIn.includes(i.tenantId ?? '')));
      return (q?.order === 'desc' ? [...rows].reverse() : rows).slice(0, q?.maxResults ?? rows.length);
    },
    async listHistoricActivityInstances(q) {
      const rows = steps.filter((s) => s.processInstanceId === q?.processInstanceId && (!q?.unfinished || s.endTime === null));
      const from = q?.firstResult ?? 0;
      return rows.slice(from, from + (q?.maxResults ?? rows.length));
    },
    async listHistoricVariableInstances(q) {
      const rows = variables.filter((v) => v.processInstanceId === q?.processInstanceId);
      const from = q?.firstResult ?? 0;
      return rows.slice(from, from + (q?.maxResults ?? rows.length));
    },
    async listHistoricVariableUpdates(q) {
      return updates.filter((u) => u.processInstanceId === q?.processInstanceId).slice(0, q?.maxResults ?? updates.length);
    },
    async getProcessDefinitionXml(ref) { return 'id' in ref ? xml.get(ref.id) ?? null : null; },
    async listIncidents() { return []; },
    async getExternalTaskErrorDetails() { return null; },
  } as PageEngine;
  return { engine, instances, steps, variables, updates, xml };
}
