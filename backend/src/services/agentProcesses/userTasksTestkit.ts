/**
 * In-memory deps for userTasks.ts (tests only): a store of projects, members,
 * people and processes, and a fake engine holding user tasks and incidents.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SpaceRole } from '../spaces/spaceAccess';
import {
  OperatonError, type EngineVariable, type EngineVariables, type HistoricIdentityLink, type HistoricIncident, type HistoricTask, type IdentityLink, type Incident, type Task,
} from './engine';
import { incidentMessage } from './incidents';
import { normalizeBpmn } from './model';
import type { NewRecord } from './processes';
import type { LateAnswer, LateAnswerResult, LateAnswerSink, NeedsYouEngine, NeedsYouProcess, NeedsYouStore, Person } from './userTasks';

export const QUESTION_BPMN = readFileSync(join(__dirname, 'testdata', 'question.bpmn'), 'utf8');

export class MemoryNeedsYouStore implements NeedsYouStore {
  projects = new Map<string, { id: string; name: string; creator: string; members: Map<string, SpaceRole> }>();
  processes: NeedsYouProcess[] = [];
  persons = new Map<string, Person>();
  versions = new Map<string, number>();
  records: Array<NewRecord & { id: string }> = [];
  suspensions = new Map<string, { reason: string; actor: string; at: string }>();
  /** Files spaces a person can't read (a personal project's owner took them off it), as `userId:spaceId`. */
  spaceDenied = new Set<string>();
  private seq = 0;
  private locks = new Map<string, Promise<unknown>>();

  /** One holder of a key at a time across every service sharing this store, as the database's advisory lock gives replicas. */
  async withLock<T>(key: string, run: () => Promise<T>): Promise<T> {
    const mine = (this.locks.get(key) ?? Promise.resolve()).catch(() => undefined).then(run);
    this.locks.set(key, mine);
    try { return await mine; } finally { if (this.locks.get(key) === mine) this.locks.delete(key); }
  }

  addPerson(id: string, name = id): Person {
    const p = { id, name, email: `${id}@example.com` };
    this.persons.set(id, p);
    return p;
  }
  addProject(id: string, creator: string, members: Record<string, SpaceRole>) {
    this.projects.set(id, { id, name: `Project ${id}`, creator, members: new Map(Object.entries(members)) });
  }
  addProcess(p: Partial<NeedsYouProcess> & { id: string; tenantId: string }): NeedsYouProcess {
    const row: NeedsYouProcess = {
      userProjectId: p.tenantId, spaceId: `space_${p.tenantId}`, slug: p.id, engineKey: `ap_${p.id}`, deployedVersionId: null,
      suspendedAt: null, createdById: this.projects.get(p.tenantId)?.creator ?? 'creator', createdAt: new Date('2026-12-09T00:00:00Z'),
      space: `files-${p.tenantId}`, ...p,
    };
    this.processes.push(row);
    return row;
  }

  async projectsOf(userId: string) {
    return [...this.projects.values()].flatMap((p) => {
      const role = p.members.get(userId);
      return role && role !== 'viewer' ? [{ id: p.id, name: p.name, role }] : [];
    });
  }
  async roleIn(userId: string, projectId: string) { return this.projects.get(projectId)?.members.get(userId) ?? null; }
  async spaceRole(caller: { userId: string }, spaceId: string) { return this.spaceDenied.has(`${caller.userId}:${spaceId}`) ? null : 'editor' as const; }
  async processesOf(ids: string[]) { return this.processes.filter((p) => ids.includes(p.userProjectId)); }
  async processByEngineKey(key: string) { return this.processes.find((p) => p.engineKey === key) ?? null; }
  async versionsOf(ids: string[]) { return new Map([...this.versions].filter(([k]) => ids.includes(k))); }
  async people(ids: string[]) { return new Map(ids.flatMap((id) => (this.persons.has(id) ? [[id, this.persons.get(id)!] as const] : []))); }
  async findPerson(ref: string) { return [...this.persons.values()].find((p) => p.id === ref || p.email === ref) ?? null; }
  async lastSuspension(processId: string) { return this.suspensions.get(processId) ?? null; }
  async addRecord(record: NewRecord) {
    if (this.records.some((r) => r.processId === record.processId && r.dedupeKey === record.dedupeKey)) return 'duplicate' as const;
    const id = `rec${++this.seq}`;
    this.records.push({ ...record, id });
    return id;
  }
}

interface FakeTask extends Task { links: IdentityLink[]; local: EngineVariables; form: EngineVariables; submitted?: EngineVariables; deadlineAt?: string }

/** A fake engine: user tasks with their links and variables, incidents with details, and their history once gone (the identity-link log too). */
export class FakeNeedsYouEngine {
  tasks = new Map<string, FakeTask>();
  historicTasks: HistoricTask[] = [];
  incidents = new Map<string, Incident & { details: string; local: EngineVariables }>();
  historicIncidents: HistoricIncident[] = [];
  /** The identity-link log: each candidate group a task opened with, kept after it ends. */
  linkLog: HistoricIdentityLink[] = [];
  xml = new Map<string, string>();
  retries = new Map<string, number>();
  executionLocal = new Map<string, EngineVariables>();
  /** Set to make the next submit lose a race: the task ends (its deadline fired) as it is submitted. */
  loseNextSubmit = false;
  private seq = 0;

  async deployQuestion(processKey: string, tenantId: string): Promise<string> {
    const { xml } = await normalizeBpmn(QUESTION_BPMN, processKey, { projectId: tenantId });
    const id = `${processKey}:1:def${++this.seq}`;
    this.xml.set(id, xml);
    return id;
  }

  addTask(t: Partial<Task> & { processDefinitionId: string; tenantId: string; groups: string[]; deadlineAt?: string }): FakeTask {
    const id = `task${++this.seq}`;
    const task: FakeTask = {
      id, name: 'Ship this release?', taskDefinitionKey: 'ask_ship', processInstanceId: `pi${this.seq}`, executionId: `ex${this.seq}`,
      assignee: null, created: `2026-12-09T00:00:0${this.seq % 10}.000+0000`, due: null, followUp: null, priority: 50,
      description: 'The release candidate passed its checks.', formKey: null, suspended: false, ...t,
      links: t.groups.map((g) => ({ userId: null, groupId: g, type: 'candidate' })), local: {}, form: { severity: { type: 'String', value: 'high' } },
    };
    this.tasks.set(id, task);
    for (const l of task.links) {
      this.linkLog.push({ id: `link${++this.seq}`, time: task.created, type: l.type, userId: l.userId, groupId: l.groupId, taskId: id, operationType: 'add', tenantId: task.tenantId });
    }
    return task;
  }

  addNeedsPerson(over: { processDefinitionId: string; tenantId: string; question?: string; choices?: string[] }): Incident {
    const id = `inc${++this.seq}`;
    const i = {
      id, incidentType: 'failedExternalTask', incidentTimestamp: `2026-12-09T00:00:0${this.seq % 10}.000+0000`,
      incidentMessage: incidentMessage('needs_person', over.question ?? 'Which fix?'), processInstanceId: `pi${this.seq}`,
      processDefinitionId: over.processDefinitionId, executionId: `ex${this.seq}`, activityId: 'triage_step', configuration: `et${this.seq}`,
      tenantId: over.tenantId, annotation: null, local: {},
      details: JSON.stringify({ v: 1, kind: 'needs_person', question: over.question ?? 'Which fix?', evidence: 'two candidates', recommendation: 'the small one', choices: over.choices ?? [], raisedAt: '2026-12-09T00:00:00Z' }),
    };
    this.incidents.set(id, i);
    return i;
  }

  /** The task ends as its deadline would end it: gone, with its history. */
  expire(taskId: string, reason = 'deleted') {
    const t = this.tasks.get(taskId)!;
    this.tasks.delete(taskId);
    this.historicTasks.push({
      id: t.id, name: t.name, taskDefinitionKey: t.taskDefinitionKey, processInstanceId: t.processInstanceId, processDefinitionId: t.processDefinitionId,
      processDefinitionKey: t.processDefinitionId.split(':')[0]!, executionId: t.executionId, assignee: t.assignee, startTime: t.created,
      endTime: '2026-12-09T00:02:00.000+0000', deleteReason: reason, tenantId: t.tenantId,
    });
  }

  engine(): NeedsYouEngine {
    const gone = (op: string) => new OperatonError(`operaton ${op}: 404 Cannot find task`, 404, 'InvalidRequestException', op);
    const self = this;
    const e: Partial<NeedsYouEngine> = {
      async listTasks(q = {}) {
        const found = [...self.tasks.values()].filter((t) => (!q.tenantIdIn || q.tenantIdIn.includes(t.tenantId!))
          && (!q.candidateGroups || t.links.some((l) => l.groupId && q.candidateGroups!.includes(l.groupId)))
          && (q.includeAssignedTasks || !t.assignee));
        const from = q.firstResult ?? 0;
        return found.slice(from, q.maxResults === undefined ? undefined : from + q.maxResults);
      },
      async getTask(id) { return self.tasks.get(id) ?? null; },
      async getTaskIdentityLinks(id) { return self.tasks.get(id)?.links ?? null; },
      async getTaskFormVariables(id) { return self.tasks.get(id)?.form ?? null; },
      async getTaskLocalVariables(id) { return self.tasks.get(id)?.local ?? null; },
      async setTaskLocalVariable(id, name, v: EngineVariable) { const t = self.tasks.get(id); if (!t) throw gone('task.localVariable.set'); t.local[name] = v; },
      async setTaskAssignee(id, userId) { const t = self.tasks.get(id); if (!t) throw gone('task.assignee'); t.assignee = userId; },
      async submitTaskForm(id, variables) {
        const t = self.tasks.get(id);
        if (self.loseNextSubmit && t) { self.loseNextSubmit = false; self.expire(id); throw new OperatonError('operaton task.submitForm: 500 ENGINE-03005 Execution of UPDATE TaskEntity failed', 500, 'OptimisticLockingException', 'task.submitForm'); }
        if (!t) throw gone('task.submitForm');
        t.submitted = variables;
        self.expire(id, 'completed');
      },
      async listHistoricTasks(q = {}) { return self.historicTasks.filter((h) => !q.taskId || h.id === q.taskId); },
      async listHistoricIdentityLinks(q = {}) { return self.linkLog.filter((l) => (!q.taskId || l.taskId === q.taskId) && (!q.type || l.type === q.type)); },
      async listIncidents(q = {}) {
        return [...self.incidents.values()].filter((i) => (!q.tenantIdIn || q.tenantIdIn.includes(i.tenantId!))
          && (!q.processDefinitionKeyIn || q.processDefinitionKeyIn.includes(i.processDefinitionId.split(':')[0]!)));
      },
      async getIncident(id) { return self.incidents.get(id) ?? null; },
      async listHistoricIncidents(q = {}) { return self.historicIncidents.filter((h) => !q.incidentId || h.id === q.incidentId); },
      async getExternalTaskErrorDetails(id) { return [...self.incidents.values()].find((i) => i.configuration === id)?.details ?? null; },
      async getExecutionLocalVariables(id) { return self.executionLocal.get(id) ?? {}; },
      async setExecutionLocalVariable(id, name, v) { self.executionLocal.set(id, { ...(self.executionLocal.get(id) ?? {}), [name]: v }); },
      async setExternalTaskRetries(id, n) {
        self.retries.set(id, n);
        for (const [k, i] of self.incidents) if (i.configuration === id) self.incidents.delete(k);
      },
      async getProcessDefinitionXml(ref) { return 'id' in ref ? self.xml.get(ref.id) ?? null : null; },
      async listProcessInstances(q = {}) { return (q.processInstanceIds ?? []).map((id) => ({ id, businessKey: `bk-${id}` })) as never; },
      async listJobs(q = {}) {
        return [...self.tasks.values()].filter((t) => t.processInstanceId === q.processInstanceId && t.deadlineAt && q.activityId === 'deadline')
          .map((t) => ({ id: `job_${t.id}`, processInstanceId: t.processInstanceId, executionId: null, processDefinitionId: t.processDefinitionId, dueDate: t.deadlineAt!, retries: 3, suspended: false, tenantId: t.tenantId }));
      },
    };
    return e as NeedsYouEngine;
  }
}

/** A sink that records what it was given (the real one is lateAnswers.ts). */
export class RecordingLateAnswers implements LateAnswerSink {
  got: LateAnswer[] = [];
  async record(a: LateAnswer): Promise<LateAnswerResult | 'duplicate'> {
    if (this.got.some((g) => g.itemId === a.itemId && g.answeredBy === a.answeredBy)) return 'duplicate';
    this.got.push(a);
    return { recordId: `late${this.got.length}` };
  }
}
