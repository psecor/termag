import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OperatonError, plainValue, toEngineVariable } from './engine';
import { lateAnswerSink } from './lateAnswers';
import { creatorProblem, creatorProblemText } from './creator';
import { candidateGroup, normalizeBpmn, type ProcessCaller } from './model';
import { definitionFacts } from './questions';
import { needsYou, PRIORITY_VAR, TurnBusyError, readPriorityReason, type NeedsYouItem } from './userTasks';
import { FakeNeedsYouEngine, MemoryNeedsYouStore, QUESTION_BPMN, RecordingLateAnswers } from './userTasksTestkit';

const person = (userId: string): ProcessCaller => ({ userId, via: 'browser' });

describe('Needs-you', () => {
  let store: MemoryNeedsYouStore;
  let fake: FakeNeedsYouEngine;
  let late: RecordingLateAnswers;
  let flagOff: Set<string>;
  let def: string;
  let svc: ReturnType<typeof needsYou>;

  beforeEach(async () => {
    store = new MemoryNeedsYouStore();
    fake = new FakeNeedsYouEngine();
    late = new RecordingLateAnswers();
    flagOff = new Set();
    for (const id of ['ann', 'ed', 'ed2', 'own2', 'vic', 'zed']) store.addPerson(id, id.toUpperCase());
    store.addProject('P1', 'ann', { ann: 'owner', own2: 'owner', ed: 'editor', ed2: 'editor', vic: 'viewer' });
    store.addProcess({ id: 'proc1', tenantId: 'P1', slug: 'release' });
    def = await fake.deployQuestion('ap_proc1', 'P1');
    store.versions.set(def, 1);
    svc = needsYou({
      store, engine: () => fake.engine(), enabled: async (id) => !flagOff.has(id), lateAnswers: late,
      now: () => new Date('2026-12-09T00:01:00Z'), log: () => {},
    });
  });

  const editorsTask = (over: Record<string, unknown> = {}) =>
    fake.addTask({ processDefinitionId: def, tenantId: 'P1', groups: [candidateGroup('P1', 'editor')], due: '2026-12-09T00:02:00.000+0000', ...over });
  const ownersTask = () => fake.addTask({ processDefinitionId: def, tenantId: 'P1', groups: [candidateGroup('P1', 'owner')], name: 'Owners only' });
  const items = async (userId: string): Promise<NeedsYouItem[]> => {
    const r = await svc.list(person(userId));
    expect(r.status).toBe(200);
    return (r.body as { items: NeedsYouItem[] }).items;
  };

  describe('the list', () => {
    it("asks the engine about a person's projects and processes in short queries, however many they have", async () => {
      store.addPerson('busy');
      for (let i = 0; i < 27; i++) {
        store.addProject(`B${i}`, 'busy', { busy: 'editor' });
        store.addProcess({ id: `bp${i}`, tenantId: `B${i}`, slug: `bp${i}` });
      }
      const engine = fake.engine();
      const tasks = vi.spyOn(engine, 'listTasks');
      const incidents = vi.spyOn(engine, 'listIncidents');
      const busy = needsYou({ store, engine: () => engine, enabled: async () => true, lateAnswers: late, log: () => {} });
      expect((await busy.list(person('busy'))).status).toBe(200);
      expect(tasks.mock.calls.map(([q]) => q!.tenantIdIn!.length)).toEqual([10, 10, 7]);
      expect(tasks.mock.calls.every(([q]) => q!.candidateGroups!.length === q!.tenantIdIn!.length)).toBe(true);
      expect(incidents.mock.calls.map(([q]) => q!.processDefinitionKeyIn!.length)).toEqual([25, 2]);
    });

    it('lists at most the 100 soonest questions, asking the engine about their instances a few at a time', async () => {
      for (let i = 0; i < 120; i++) editorsTask({ due: new Date(Date.UTC(2026, 11, 10, 0, i)).toISOString() });
      const engine = fake.engine();
      const instances = vi.spyOn(engine, 'listProcessInstances');
      const svc2 = needsYou({ store, engine: () => engine, enabled: async () => true, lateAnswers: late, log: () => {} });
      const r = await svc2.list(person('ed'));
      const list = (r.body as { items: NeedsYouItem[] }).items;
      expect(list).toHaveLength(100);
      expect(list.map((i) => i.due)).toEqual([...list.map((i) => i.due)].sort());
      expect(instances.mock.calls.map(([q]) => q!.processInstanceIds!.length)).toEqual([50, 50]);
    });

    it("chooses the soonest questions by the due date a person sees, a step's deadline timer included", async () => {
      for (let i = 0; i < 120; i++) editorsTask({ due: new Date(Date.UTC(2026, 11, 10, 0, i)).toISOString() });
      const timed = editorsTask({ due: null, deadlineAt: '2026-12-09T00:03:00.000+0000' });
      const list = await items('ed');
      expect(list).toHaveLength(100);
      expect(list[0].id).toBe(`task:${timed.id}`);
    });

    it('keeps the questions forwarded or delegated to the person in the list, however many sooner ones there are', async () => {
      for (let i = 0; i < 120; i++) editorsTask({ due: new Date(Date.UTC(2026, 11, 10, 0, i)).toISOString() });
      const forwarded = editorsTask({ due: '2026-12-11T00:00:00.000Z' });
      const delegated = editorsTask({ due: '2026-12-11T00:01:00.000Z' });
      expect((await svc.forward(person('own2'), 'task', forwarded.id, { to: 'ed', note: 'yours' })).status).toBe(200);
      expect((await svc.delegate(person('own2'), 'task', delegated.id, { to: 'ed' })).status).toBe(200);
      const list = await items('ed');
      expect(list).toHaveLength(100);
      expect(list.map((i) => i.id)).toEqual(expect.arrayContaining([`task:${forwarded.id}`, `task:${delegated.id}`]));
      expect(list.find((i) => i.id === `task:${forwarded.id}`)).toMatchObject({ forwardedToYou: true });
    });

    it("does not list a needs-person item whose delegation can't be read, as answerable by anyone", async () => {
      fake.addNeedsPerson({ processDefinitionId: def, tenantId: 'P1' });
      const engine = fake.engine();
      engine.getExecutionLocalVariables = async () => { throw new OperatonError('operaton execution.localVariables: 503', 503, 'Unavailable', 'execution.localVariables'); };
      const down = needsYou({ store, engine: () => engine, enabled: async () => true, lateAnswers: late, log: () => {} });
      expect((await down.list(person('ed'))).status).toBe(503);
    });

    it('gives an editor the questions for the editors, with everything a page shows', async () => {
      const t = editorsTask();
      ownersTask();
      const list = await items('ed');
      expect(list.map((i) => i.id)).toEqual([`task:${t.id}`]);
      expect(list[0]).toMatchObject({
        kind: 'question', title: 'Ship this release?', question: 'Ship this release?', evidence: 'The release candidate passed its checks.',
        recommendation: 'If no one answers by 2026-12-09T00:02:00.000+0000, it takes "Hold it".',
        choices: [{ id: 'ship', label: 'Ship it' }, { id: 'hold', label: 'Hold it' }], freeText: false, tier: '3', defaultAnswer: 'hold',
        due: '2026-12-09T00:02:00.000+0000', canAnswer: true, whyNot: null,
        actions: { answer: `/tasks/${t.id}/answer`, delegate: `/tasks/${t.id}/delegate`, forward: `/tasks/${t.id}/forward` },
        process: { id: 'proc1', slug: 'release', ref: 'files-P1:release', space: 'files-P1', engineKey: 'ap_proc1', suspended: false },
        instance: { id: t.processInstanceId, businessKey: `bk-${t.processInstanceId}`, version: 1 },
        project: { id: 'P1', name: 'Project P1', role: 'editor' },
        step: { activityId: 'ask_ship', name: 'Ship this release?' },
        variables: { severity: 'high' },
      });
    });

    it("takes the due date from the step's deadline timer when the task has none", async () => {
      editorsTask({ due: null, deadlineAt: '2026-12-09T00:03:00.000+0000' });
      expect((await items('ed'))[0]).toMatchObject({ due: '2026-12-09T00:03:00.000+0000', recommendation: 'If no one answers by 2026-12-09T00:03:00.000+0000, it takes "Hold it".' });
    });

    it("gives an owner the owners' questions too", async () => {
      editorsTask();
      ownersTask();
      expect((await items('own2')).map((i) => i.title).sort()).toEqual(['Owners only', 'Ship this release?']);
    });

    it('gives a viewer and a non-member nothing', async () => {
      editorsTask();
      fake.addNeedsPerson({ processDefinitionId: def, tenantId: 'P1' });
      expect(await items('vic')).toEqual([]);
      expect(await items('zed')).toEqual([]);
    });

    it('is off without the flag, and refuses a box credential', async () => {
      flagOff.add('ed');
      expect((await svc.list(person('ed'))).body).toMatchObject({ code: 'agent_processes_disabled' });
      expect((await svc.list({ userId: 'ann', via: 'box', instanceId: 'i1' })).body).toMatchObject({ code: 'not_a_person' });
      const onBox = await svc.list({ userId: 'ann', via: 'box-device' });
      expect(onBox.status).toBe(200);
    });

    it('puts needs-person first, then questions by priority and due date', async () => {
      const later = editorsTask({ due: '2026-12-09T05:00:00.000+0000' });
      const sooner = editorsTask({ due: '2026-12-09T01:00:00.000+0000' });
      const np = fake.addNeedsPerson({ processDefinitionId: def, tenantId: 'P1', choices: ['small', 'big'] });
      const list = await items('ed');
      expect(list.map((i) => i.id)).toEqual([`incident:${np.id}`, `task:${sooner.id}`, `task:${later.id}`]);
      expect(list[0]).toMatchObject({ kind: 'needs_person', question: 'Which fix?', evidence: 'two candidates', recommendation: 'the small one', choices: [{ id: 'small', label: 'small' }, { id: 'big', label: 'big' }], freeText: true, canAnswer: true });
    });

    it("says what T9-6's suspension says, and offers Resume only once the creator can run it again", async () => {
      // Suspended by T9-6 because its creator left: the item gives T9-6's reason, and no Resume (it would only be refused).
      store.projects.get('P1')!.members.delete('ann');
      store.processes[0]!.suspendedAt = new Date('2026-12-09T00:00:30Z');
      const [item] = await items('own2');
      expect(item).toMatchObject({ kind: 'creator_unavailable', id: 'process:proc1:creator', actions: {} });
      expect(item!.evidence).toBe(creatorProblemText('left_project', 'ANN'));
      expect(await creatorProblem({ roleIn: (u, pr) => store.roleIn(u, pr), enabled: async (u) => !flagOff.has(u) }, store.processes[0]!)).toBe('left_project');
      // Back in the project: the suspension stays, now with Resume.
      store.projects.get('P1')!.members.set('ann', 'editor');
      expect(await items('own2')).toMatchObject([{ kind: 'suspended', actions: { resume: '/proc1/resume' } }]);
      // Flag off for them: the same, with T9-6's flag reason.
      flagOff.add('ann');
      expect(await items('own2')).toMatchObject([{ kind: 'creator_unavailable', actions: {}, evidence: creatorProblemText('flag_off', 'ANN') }]);
    });

    it("offers an editor no Resume on a suspension its creator can't run, since the resume would be refused", async () => {
      store.projects.get('P1')!.members.delete('ann');
      store.processes[0]!.suspendedAt = new Date('2026-12-09T00:00:30Z');
      const [item] = await items('ed');
      expect(item).toMatchObject({ kind: 'suspended' });
      expect(item!.actions).toEqual({});
      // The card says why, and asks for no resume it doesn't offer.
      expect(item!.evidence).toContain(creatorProblemText('left_project', 'ANN'));
      expect(item!.recommendation).not.toMatch(/then resume it/);
      // The suspension stays until a person resumes it: the advice doesn't say it ends when the creator can run it again.
      expect(item!.recommendation).toMatch(/owner/);
      expect(item!.recommendation).not.toMatch(/until its creator can run it again/);
      // A creator sweep's own reason is the creator's problem already: it isn't said twice.
      store.suspensions.set('proc1', { reason: creatorProblemText('left_project', 'ANN'), actor: 'creator-sweep', at: '2026-12-09T00:00:30.000Z' });
      const [again] = await items('ed');
      expect(again!.evidence.split(creatorProblemText('left_project', 'ANN'))).toHaveLength(2);
      store.projects.get('P1')!.members.set('ann', 'editor');
      expect(await items('ed')).toMatchObject([{ kind: 'suspended', actions: { resume: '/proc1/resume' } }]);
    });

    it('tells the owners when the creator left the project, and shows a suspension', async () => {
      store.projects.get('P1')!.members.delete('ann');
      expect((await items('own2')).map((i) => [i.kind, i.title])).toEqual([['creator_unavailable', "files-P1:release can't run as ANN"]]);
      expect(await items('ed')).toEqual([]);
      store.projects.get('P1')!.members.set('ann', 'owner');
      flagOff.add('ann');
      expect((await items('own2'))[0]).toMatchObject({ kind: 'creator_unavailable', evidence: expect.stringContaining('Agent processes are off for ANN') });
      flagOff.delete('ann');
      store.processes[0]!.suspendedAt = new Date('2026-12-09T00:00:30Z');
      store.suspensions.set('proc1', { reason: 'too many PRs', actor: 'cap:open-prs', at: '2026-12-09T00:00:30.000Z' });
      expect((await items('ed'))[0]).toMatchObject({ kind: 'suspended', evidence: 'Suspended by cap:open-prs at 2026-12-09T00:00:30.000Z: too many PRs', actions: { resume: '/proc1/resume' } });
    });
  });

  describe('a member the files space no longer lets read', () => {
    it("lists nothing of the process, and refuses to answer, delegate, forward or answer late", async () => {
      const t = editorsTask();
      const i = fake.addNeedsPerson({ processDefinitionId: def, tenantId: 'P1' });
      expect((await items('ed')).length).toBeGreaterThan(0);
      store.spaceDenied.add('ed:space_P1');
      expect(await items('ed')).toEqual([]);
      expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 404, body: { code: 'not_found' } });
      expect(await svc.delegate(person('ed'), 'task', t.id, { to: 'ed2' })).toMatchObject({ status: 404 });
      expect(await svc.forward(person('ed'), 'task', t.id, { to: 'ed2' })).toMatchObject({ status: 404 });
      expect(await svc.forward(person('ed'), 'incident', i.id, { to: 'ed2' })).toMatchObject({ status: 404 });
      expect((await items('ed2')).length).toBeGreaterThan(0);
    });
  });

  describe('delegating to a member the files space does not let read', () => {
    it('refuses them as a recipient of a delegate or a forward', async () => {
      const t = editorsTask();
      store.spaceDenied.add('ed2:space_P1');
      expect(await svc.delegate(person('ed'), 'task', t.id, { to: 'ed2' })).toMatchObject({ status: 400, body: { code: 'not_a_candidate' } });
      expect(await svc.forward(person('ed'), 'task', t.id, { to: 'ed2' })).toMatchObject({ status: 400, body: { code: 'not_a_candidate' } });
      expect(await svc.delegate(person('ed'), 'task', t.id, { to: 'own2' })).toMatchObject({ status: 200 });
    });
  });

  describe('answering a question', () => {
    it('submits a declared choice as `answer`, and keeps a note as a record, never an answer', async () => {
      const t = editorsTask();
      const r = await svc.answer(person('ed'), 'task', t.id, { choice: 'ship', note: 'Checked the changelog.' });
      expect(r).toMatchObject({ status: 200, body: { answered: true, late: false, choice: 'ship' } });
      expect(plainValue(t.submitted!.answer!)).toBe('ship');
      expect(plainValue(t.submitted!.termagAnsweredBy!)).toBe('ed');
      expect(Object.keys(t.submitted!)).not.toContain('note');
      expect(store.records).toMatchObject([{ kind: 'answer.note', producer: 'person:ed', trust: 'person', payload: { note: 'Checked the changelog.', itemId: t.id } }]);
    });

    it('refuses a non-member, a viewer and an editor on an owners-only question', async () => {
      const t = editorsTask();
      expect(await svc.answer(person('zed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 404, body: { code: 'not_found' } });
      expect(await svc.answer(person('vic'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'forbidden' } });
      const o = ownersTask();
      expect(await svc.answer(person('ed'), 'task', o.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'forbidden' } });
      expect(await svc.answer(person('own2'), 'task', o.id, { choice: 'ship' })).toMatchObject({ status: 200 });
      expect(t.submitted).toBeUndefined();
    });

    it('refuses an undeclared choice, and free text as the answer', async () => {
      const t = editorsTask();
      expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'maybe' })).toMatchObject({ status: 400, body: { code: 'undeclared_choice', choices: ['ship', 'hold'] } });
      expect(await svc.answer(person('ed'), 'task', t.id, { text: 'ship it please' })).toMatchObject({ status: 400, body: { code: 'free_text_not_an_answer' } });
      expect(await svc.answer(person('ed'), 'task', t.id, {})).toMatchObject({ status: 400, body: { code: 'undeclared_choice' } });
      expect(t.submitted).toBeUndefined();
    });

    it('refuses a box token and a sign-in made on a box', async () => {
      const t = editorsTask();
      expect(await svc.answer({ userId: 'ed', via: 'box', instanceId: 'i1' }, 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'not_a_person' } });
      expect(await svc.answer({ userId: 'ed', via: 'box-device' }, 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'not_a_person' } });
      expect(t.submitted).toBeUndefined();
    });

    it("refuses a member removed (or made a viewer) after the question opened: it's their role now that counts", async () => {
      const t = editorsTask();
      expect((await items('ed')).map((i) => i.id)).toEqual([`task:${t.id}`]);
      store.projects.get('P1')!.members.delete('ed');
      expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 404 });
      store.projects.get('P1')!.members.set('ed', 'viewer');
      expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403 });
      expect(t.submitted).toBeUndefined();
    });

    it('refuses a person whose flag is off', async () => {
      const t = editorsTask();
      flagOff.add('ed');
      expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 404, body: { code: 'agent_processes_disabled' } });
    });
  });

  describe('late answers', () => {
    it("keeps an answer to a question its deadline already took as a late-answer, once per person", async () => {
      const t = editorsTask();
      fake.expire(t.id);
      const r = await svc.answer(person('ed'), 'task', t.id, { choice: 'ship', note: 'sorry, was out' });
      expect(r).toEqual({ status: 202, body: { answered: false, late: true, recordId: 'late1', endedAt: '2026-12-09T00:02:00.000+0000', ended: 'deleted' } });
      expect(late.got).toMatchObject([{ kind: 'question', itemId: t.id, activityId: 'ask_ship', question: 'Ship this release?', processInstanceId: t.processInstanceId, choice: 'ship', note: 'sorry, was out', answeredBy: 'ed' }]);
      expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 409, body: { code: 'late_answer_recorded' } });
      expect(await svc.answer(person('ed2'), 'task', t.id, { choice: 'nope' })).toMatchObject({ status: 400, body: { code: 'undeclared_choice' } });
      expect(await svc.answer(person('zed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 404 });
      expect(await svc.answer(person('vic'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403 });
    });

    it("checks a late answer against who the question was for when it opened: an editor's to an owners-only question is refused, an owner's is recorded", async () => {
      const t = ownersTask();
      fake.expire(t.id);
      expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'forbidden' } });
      expect(await svc.answer(person('vic'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'forbidden' } });
      expect(await svc.answer(person('zed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 404 });
      expect(await svc.answer({ userId: 'ann', via: 'box-device', instanceId: 'i1' }, 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'not_a_person' } });
      expect(late.got).toEqual([]);
      expect((await svc.answer(person('ed'), 'task', t.id, { choice: 'ship' })).body).toMatchObject({ error: 'You are an editor of this project; this needs an owner' });
      expect((await svc.answer(person('vic'), 'task', t.id, { choice: 'ship' })).body).toMatchObject({ error: 'You are a viewer of this project; this needs an owner' });
      expect(await svc.answer(person('ann'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 202, body: { late: true } });
      expect(late.got).toMatchObject([{ itemId: t.id, answeredBy: 'ann', choice: 'ship' }]);
      // An owner since demoted to editor no longer holds the role it was for.
      store.projects.get('P1')!.members.set('own2', 'editor');
      expect(await svc.answer(person('own2'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    });

    it("keeps a late choice to a needs-person step whose offered choices are gone with it", async () => {
      const i = fake.addNeedsPerson({ processDefinitionId: def, tenantId: 'P1', choices: ['small', 'big'] });
      fake.historicIncidents.push({
        id: i.id, incidentType: i.incidentType, incidentMessage: i.incidentMessage, processInstanceId: i.processInstanceId, processDefinitionId: i.processDefinitionId,
        processDefinitionKey: i.processDefinitionId.split(':')[0]!, executionId: i.executionId, activityId: i.activityId, configuration: i.configuration, tenantId: 'P1',
        createTime: '2026-12-09T00:00:00.000+0000', endTime: '2026-12-09T00:02:00.000+0000', open: false, resolved: true, deleted: false,
      });
      fake.incidents.delete(i.id);
      expect(await svc.answer(person('ed'), 'incident', i.id, { choice: 'big' })).toMatchObject({ status: 202, body: { late: true } });
      expect(late.got).toMatchObject([{ itemId: i.id, choice: 'big' }]);
    });

    it("checks a late answer to a needs-person step against the choices it offered, as an on-time answer is", async () => {
      const i = fake.addNeedsPerson({ processDefinitionId: def, tenantId: 'P1', choices: ['small', 'big'] });
      fake.historicIncidents.push({
        id: i.id, incidentType: i.incidentType, incidentMessage: i.incidentMessage, processInstanceId: i.processInstanceId, processDefinitionId: i.processDefinitionId,
        processDefinitionKey: i.processDefinitionId.split(':')[0]!, executionId: i.executionId, activityId: i.activityId, configuration: i.configuration, tenantId: 'P1',
        createTime: '2026-12-09T00:00:00.000+0000', endTime: '2026-12-09T00:02:00.000+0000', open: false, resolved: true, deleted: false,
      });
      // The step has ended: its error details stay readable only through the engine's external task.
      fake.incidents.delete(i.id);
      const engine = fake.engine();
      engine.getExternalTaskErrorDetails = async () => i.details;
      const ended = needsYou({ store, engine: () => engine, enabled: async () => true, lateAnswers: late, log: () => {} });
      expect(await ended.answer(person('ed'), 'incident', i.id, { choice: 'huge' })).toMatchObject({ status: 400, body: { code: 'undeclared_choice' } });
      expect(late.got).toEqual([]);
      expect(await ended.answer(person('ed'), 'incident', i.id, { choice: 'big' })).toMatchObject({ status: 202, body: { late: true } });
    });

    it("doesn't check a late needs-person answer against the choices of a later ask on the same step", async () => {
      const i = fake.addNeedsPerson({ processDefinitionId: def, tenantId: 'P1', choices: ['small', 'big'] });
      fake.historicIncidents.push({
        id: i.id, incidentType: i.incidentType, incidentMessage: i.incidentMessage, processInstanceId: i.processInstanceId, processDefinitionId: i.processDefinitionId,
        processDefinitionKey: i.processDefinitionId.split(':')[0]!, executionId: i.executionId, activityId: i.activityId, configuration: i.configuration, tenantId: 'P1',
        createTime: '2026-12-09T00:00:00.000+0000', endTime: '2026-12-09T00:02:00.000+0000', open: false, resolved: true, deleted: false,
      });
      fake.incidents.delete(i.id);
      // The step asked again after this ask ended: the external task's details are now the later ask's.
      const engine = fake.engine();
      engine.getExternalTaskErrorDetails = async () => JSON.stringify({ v: 1, kind: 'needs_person', question: 'Retry?', evidence: '', recommendation: '', choices: ['retry', 'skip'], raisedAt: '2026-12-09T00:05:00Z' });
      const ended = needsYou({ store, engine: () => engine, enabled: async () => true, lateAnswers: late, log: () => {} });
      expect(await ended.answer(person('ed'), 'incident', i.id, { choice: 'big' })).toMatchObject({ status: 202, body: { late: true } });
      expect(late.got).toMatchObject([{ itemId: i.id, choice: 'big' }]);
    });

    it('goes by the groups a question opened with, not ones added later, and refuses a question that was for none of the roles', async () => {
      const t = ownersTask();
      fake.linkLog.push({ id: 'late-link', time: '2026-12-09T00:01:30.000+0000', type: 'candidate', userId: null, groupId: candidateGroup('P1', 'editor'), taskId: t.id, operationType: 'add', tenantId: 'P1' });
      fake.expire(t.id);
      expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'forbidden' } });
      const ops = fake.addTask({ processDefinitionId: def, tenantId: 'P1', groups: ['ops'] });
      fake.expire(ops.id);
      expect(await svc.answer(person('ann'), 'task', ops.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'not_a_candidate' } });
    });

    it('turns an answer that loses the race with the deadline into a late answer', async () => {
      const t = editorsTask();
      fake.loseNextSubmit = true;
      expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 202, body: { late: true } });
      expect(late.got).toHaveLength(1);
    });

    it('keeps a late answer as a late-answer record on its instance, once per person and item (lateAnswers.ts)', async () => {
      const sink = lateAnswerSink({ store });
      const p = store.processes[0]!;
      const a = {
        process: p, kind: 'question' as const, itemId: 't1', activityId: 'ask_ship', stepName: 'Ship this release?', question: 'Ship this release?', processInstanceId: 'pi1',
        choice: 'ship', text: null, note: 'late', answeredBy: 'ed', answeredAt: '2026-12-09T00:03:00Z', endedAt: '2026-12-09T00:02:00Z', ended: 'deleted',
      };
      expect(await sink.record(a)).toEqual({ recordId: 'rec1' });
      expect(store.records).toEqual([expect.objectContaining({
        kind: 'late-answer', direction: 'in', producer: 'person:ed', trust: 'person', dedupeKey: 'late-answer:t1:ed', keys: ['instance:pi1', 'step:ask_ship', 'task:t1'],
        payload: expect.objectContaining({ question: 'Ship this release?', choice: 'ship', note: 'late', answeredBy: 'ed', answeredAt: '2026-12-09T00:03:00Z' }),
        summary: 'A late answer to Ship this release?: ship',
      })]);
      expect(await sink.record(a)).toBe('duplicate');
    });
  });

  describe('delegate and forward', () => {
    it("delegates to one member who could answer: then it's theirs (or an owner's) to answer, until it's given back", async () => {
      const t = editorsTask();
      expect(await svc.delegate(person('ed'), 'task', t.id, { to: 'vic' })).toMatchObject({ status: 400, body: { code: 'not_a_candidate' } });
      expect(await svc.delegate(person('ed'), 'task', t.id, { to: 'zed@example.com' })).toMatchObject({ status: 400, body: { code: 'not_a_candidate' } });
      expect(await svc.delegate(person('vic'), 'task', t.id, { to: 'ed2' })).toMatchObject({ status: 403 });
      expect(await svc.delegate(person('ed'), 'task', t.id, { to: 'ed2@example.com' })).toMatchObject({ status: 200, body: { delegated: true, assignee: { id: 'ed2' } } });
      expect(t.assignee).toBe('ed2');
      const mine = (await items('ed'))[0]!;
      expect(mine).toMatchObject({ assignee: { id: 'ed2', name: 'ED2' }, canAnswer: false, whyNot: 'Delegated to ED2' });
      expect((await items('ed2'))[0]).toMatchObject({ canAnswer: true });
      expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 403, body: { code: 'delegated' } });
      expect(await svc.delegate(person('ed'), 'task', t.id, { to: 'ed' })).toMatchObject({ status: 403, body: { code: 'delegated' } });
      expect(await svc.delegate(person('ed2'), 'task', t.id, { to: null })).toMatchObject({ status: 200, body: { delegated: false } });
      expect(t.assignee).toBeNull();
      expect(await svc.delegate(person('ed'), 'task', t.id, { to: 'ed2' })).toMatchObject({ status: 200 });
      expect(await svc.answer(person('own2'), 'task', t.id, { choice: 'hold' })).toMatchObject({ status: 200 });
    });

    it('forwards to a member with a note: it heads their list, and anyone who could answer still can', async () => {
      const a = editorsTask({ due: '2026-12-09T00:01:30.000+0000' });
      const b = editorsTask({ due: '2026-12-09T09:00:00.000+0000' });
      expect(await svc.forward(person('ed'), 'task', b.id, { to: 'ed', note: 'me' })).toMatchObject({ status: 400 });
      expect(await svc.forward(person('ed'), 'task', b.id, { to: 'vic' })).toMatchObject({ status: 400, body: { code: 'not_a_candidate' } });
      expect(await svc.forward(person('ed'), 'task', b.id, { to: 'own2', note: 'Your call: it touches billing.' })).toMatchObject({ status: 200, body: { forwarded: true } });
      const theirs = await items('own2');
      expect(theirs.map((i) => i.id)).toEqual([`task:${b.id}`, `task:${a.id}`]);
      expect(theirs[0]).toMatchObject({ forwardedToYou: true, forwards: [{ to: { id: 'own2' }, by: { id: 'ed' }, note: 'Your call: it touches billing.', toYou: true }] });
      expect((await items('ed'))[1]!.forwards).toMatchObject([{ toYou: false }]);
      expect((await items('ed')).map((i) => i.id)).toEqual([`task:${a.id}`, `task:${b.id}`]);
      expect(await svc.answer(person('ed2'), 'task', b.id, { choice: 'ship' })).toMatchObject({ status: 200 });
    });

    it("doesn't take an answer from someone a delegation made at the same moment shuts out", async () => {
      const t = editorsTask();
      const engine = fake.engine();
      const assign = engine.setTaskAssignee.bind(engine);
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let entered!: () => void;
      const assigning = new Promise<void>((r) => { entered = r; });
      engine.setTaskAssignee = async (id, user) => { entered(); await held; await assign(id, user); };
      const both = needsYou({ store, engine: () => engine, enabled: async () => true, lateAnswers: late, log: () => {} });
      const d = both.delegate(person('own2'), 'task', t.id, { to: 'ed2' });
      await assigning;
      const a = both.answer(person('ed'), 'task', t.id, { choice: 'ship' });
      await new Promise((r) => setTimeout(r, 20));
      release();
      expect((await d).status).toBe(200);
      expect(await a).toMatchObject({ status: 403, body: { code: 'delegated' } });
      expect(fake.historicTasks.find((h) => h.id === t.id)).toBeUndefined();
    });

    it("tells a person to try again when another change to the item holds its lock too long", async () => {
      const t = editorsTask();
      store.withLock = async () => { throw new TurnBusyError(); };
      expect(await svc.answer(person('ed'), 'task', t.id, { choice: 'ship' })).toMatchObject({ status: 503, body: { code: 'busy' } });
      expect(await svc.delegate(person('own2'), 'task', t.id, { to: 'ed' })).toMatchObject({ status: 503, body: { code: 'busy' } });
    });

    it('takes one of two answers to a needs-person made at once, and keeps the other as late', async () => {
      const i = fake.addNeedsPerson({ processDefinitionId: def, tenantId: 'P1', choices: ['small', 'big'] });
      const record = () => fake.historicIncidents.push({
        id: i.id, incidentType: i.incidentType, incidentMessage: i.incidentMessage, processInstanceId: i.processInstanceId, processDefinitionId: i.processDefinitionId,
        processDefinitionKey: i.processDefinitionId.split(':')[0]!, executionId: i.executionId, activityId: i.activityId, configuration: i.configuration, tenantId: 'P1',
        createTime: '2026-12-09T00:00:00.000+0000', endTime: '2026-12-09T00:01:00.000+0000', open: false, resolved: true, deleted: false,
      });
      const engine = fake.engine();
      const setRetries = engine.setExternalTaskRetries.bind(engine);
      engine.setExternalTaskRetries = async (id, n) => { await setRetries(id, n); record(); };
      const both = needsYou({ store, engine: () => engine, enabled: async () => true, lateAnswers: late, log: () => {} });
      const [a, b] = await Promise.all([
        both.answer(person('ed'), 'incident', i.id, { choice: 'small' }),
        both.answer(person('ed2'), 'incident', i.id, { choice: 'big' }),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 202]);
      // The step sees the answer that was taken, and the other is a late-answer record.
      const taken = (a.status === 200 ? 'small' : 'big');
      const kept = plainValue(fake.executionLocal.get(i.executionId)!.termagNeedsPersonAnswer!) as { answer: { choice: string } };
      expect(kept.answer.choice).toBe(taken);
      expect(late.got).toMatchObject([{ itemId: i.id, choice: taken === 'small' ? 'big' : 'small' }]);
    });

    it("takes one of two answers to a needs-person made at once through two replicas, and keeps the other as late", async () => {
      const i = fake.addNeedsPerson({ processDefinitionId: def, tenantId: 'P1', choices: ['small', 'big'] });
      const record = () => fake.historicIncidents.push({
        id: i.id, incidentType: i.incidentType, incidentMessage: i.incidentMessage, processInstanceId: i.processInstanceId, processDefinitionId: i.processDefinitionId,
        processDefinitionKey: i.processDefinitionId.split(':')[0]!, executionId: i.executionId, activityId: i.activityId, configuration: i.configuration, tenantId: 'P1',
        createTime: '2026-12-09T00:00:00.000+0000', endTime: '2026-12-09T00:01:00.000+0000', open: false, resolved: true, deleted: false,
      });
      const engine = fake.engine();
      // The engine answers each call a turn later, so two replicas' requests interleave.
      const setVar = engine.setExecutionLocalVariable.bind(engine);
      engine.setExecutionLocalVariable = async (id, name, v) => { await new Promise((r) => setTimeout(r, 5)); await setVar(id, name, v); };
      const setRetries = engine.setExternalTaskRetries.bind(engine);
      engine.setExternalTaskRetries = async (id, n) => { await new Promise((r) => setTimeout(r, 5)); await setRetries(id, n); record(); };
      const replica = () => needsYou({ store, engine: () => engine, enabled: async () => true, lateAnswers: late, log: () => {} });
      const [a, b] = await Promise.all([
        replica().answer(person('ed'), 'incident', i.id, { choice: 'small' }),
        replica().answer(person('ed2'), 'incident', i.id, { choice: 'big' }),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 202]);
      const taken = (a.status === 200 ? 'small' : 'big');
      const kept = plainValue(fake.executionLocal.get(i.executionId)!.termagNeedsPersonAnswer!) as { answer: { choice: string } };
      expect(kept.answer.choice).toBe(taken);
      expect(late.got).toMatchObject([{ itemId: i.id, choice: taken === 'small' ? 'big' : 'small' }]);
    });

    it('keeps every one of several forwards and delegations made at once', async () => {
      const t = editorsTask();
      const results = await Promise.all([
        svc.forward(person('ed'), 'task', t.id, { to: 'own2', note: 'one' }),
        svc.forward(person('ed'), 'task', t.id, { to: 'ed2', note: 'two' }),
        svc.forward(person('own2'), 'task', t.id, { to: 'ed', note: 'three' }),
      ]);
      expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
      expect((await items('own2'))[0]!.forwards.map((f) => f.note).sort()).toEqual(['one', 'three', 'two']);
      const [a, b] = await Promise.all([
        svc.delegate(person('own2'), 'task', t.id, { to: 'ed2' }),
        svc.forward(person('own2'), 'task', t.id, { to: 'ed', note: 'four' }),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      const item = (await items('own2'))[0]!;
      expect(item.assignee).toMatchObject({ id: 'ed2' });
      expect(item.forwards).toHaveLength(4);
    });

    it("fails the list rather than ranking a question as undated when its deadline can't be read", async () => {
      editorsTask({ due: null, deadlineAt: '2026-12-09T00:03:00.000+0000' });
      const engine = fake.engine();
      engine.listJobs = async () => { throw new OperatonError('operaton jobs: 503', 503, 'Unavailable', 'jobs'); };
      const down = needsYou({ store, engine: () => engine, enabled: async () => true, lateAnswers: late, log: () => {} });
      expect((await down.list(person('ed'))).status).toBe(503);
    });

    it('delegates and forwards a needs-person the same way, on its step', async () => {
      const i = fake.addNeedsPerson({ processDefinitionId: def, tenantId: 'P1' });
      expect(await svc.delegate(person('ed'), 'incident', i.id, { to: 'ed2' })).toMatchObject({ status: 200 });
      expect((await items('ed'))[0]).toMatchObject({ id: `incident:${i.id}`, assignee: { id: 'ed2' }, canAnswer: false });
      expect(await svc.answer(person('ed'), 'incident', i.id, { text: 'the small one' })).toMatchObject({ status: 403, body: { code: 'delegated' } });
      expect(await svc.forward(person('ed2'), 'incident', i.id, { to: 'own2' })).toMatchObject({ status: 200 });
      expect((await items('own2'))[0]).toMatchObject({ forwardedToYou: true });
    });

    it('says a delegate or forward came too late', async () => {
      const t = editorsTask();
      fake.expire(t.id);
      expect(await svc.delegate(person('ed'), 'task', t.id, { to: 'ed2' })).toMatchObject({ status: 409, body: { code: 'gone' } });
      expect(await svc.forward(person('ed'), 'task', t.id, { to: 'ed2' })).toMatchObject({ status: 409, body: { code: 'gone' } });
    });
  });

  describe('answering a needs-person', () => {
    it('takes one of its choices, or free text, and refuses a choice it did not offer', async () => {
      const i = fake.addNeedsPerson({ processDefinitionId: def, tenantId: 'P1', choices: ['small', 'big'] });
      expect(await svc.answer(person('ed'), 'incident', i.id, { choice: 'medium' })).toMatchObject({ status: 400, body: { code: 'undeclared_choice', choices: ['small', 'big'] } });
      expect(await svc.answer(person('ed'), 'incident', i.id, {})).toMatchObject({ status: 400, body: { code: 'no_answer' } });
      expect(await svc.answer(person('vic'), 'incident', i.id, { text: 'x' })).toMatchObject({ status: 403 });
      expect(await svc.answer(person('zed'), 'incident', i.id, { text: 'x' })).toMatchObject({ status: 404 });
      const r = await svc.answer(person('ed'), 'incident', i.id, { text: 'Neither: revert the change.', note: 'see the thread' });
      expect(r).toMatchObject({ status: 200, body: { answered: true, text: 'Neither: revert the change.' } });
      const answer = plainValue(fake.executionLocal.get(i.executionId)!.termagNeedsPersonAnswer!) as Record<string, unknown>;
      expect(answer).toMatchObject({ answer: { choice: null, text: 'Neither: revert the change.' }, answeredBy: 'ed', incidentId: i.id });
      expect(fake.retries.get(i.configuration!)).toBe(5);
      expect(store.records.map((x) => x.kind)).toEqual(['answer.note']);
    });

    it("doesn't answer a failure", async () => {
      const i = fake.addNeedsPerson({ processDefinitionId: def, tenantId: 'P1' });
      fake.incidents.get(i.id)!.incidentMessage = 'termag:failure: no checkout';
      expect(await svc.answer(person('ed'), 'incident', i.id, { text: 'x' })).toMatchObject({ status: 409, body: { code: 'not_a_question' } });
    });
  });

  describe("the prioritizer's reason (Q14's page shows it)", () => {
    it("gives the one-line reason kept on a question's task, and none when there is none", async () => {
      const t = editorsTask({ priority: 80 });
      const plain = editorsTask();
      t.local[PRIORITY_VAR] = toEngineVariable({ reason: '  Blocks 3 instances\n of the release process ' });
      const list = await items('ed');
      expect(list.find((x) => x.id === `task:${t.id}`)).toMatchObject({ priority: 80, priorityReason: 'Blocks 3 instances of the release process' });
      expect(list.find((x) => x.id === `task:${plain.id}`)!.priorityReason).toBeNull();
    });

    it("gives a needs-person's reason only when it was set for this incident, not an earlier ask on the same step", async () => {
      const i = fake.addNeedsPerson({ processDefinitionId: def, tenantId: 'P1' });
      fake.executionLocal.set(i.executionId, { [PRIORITY_VAR]: toEngineVariable({ reason: 'An earlier ask', incidentId: 'inc-old' }) });
      expect((await items('ed')).find((x) => x.id === `incident:${i.id}`)!.priorityReason).toBeNull();
      fake.executionLocal.set(i.executionId, { [PRIORITY_VAR]: toEngineVariable({ reason: 'Two deploys wait on it', incidentId: i.id }) });
      expect((await items('ed')).find((x) => x.id === `incident:${i.id}`)!.priorityReason).toBe('Two deploys wait on it');
    });

    it('cuts a long reason to one short line', () => {
      const r = readPriorityReason({ [PRIORITY_VAR]: toEngineVariable({ reason: 'x'.repeat(400) }) });
      expect(r).toHaveLength(300);
      expect(r!.endsWith('…')).toBe(true);
      expect(readPriorityReason({ [PRIORITY_VAR]: toEngineVariable('just text') })).toBeNull();
    });
  });

  describe('the spaces a person can read', () => {
    it("names each readable files space of the person's projects once, and not one they were taken off", async () => {
      editorsTask();
      expect(await svc.readableSpaces(person('ed'))).toEqual([{ projectId: 'P1', spaceId: store.processes.find((p) => p.tenantId === 'P1')!.spaceId }]);
      store.spaceDenied.add(`ed:${store.processes.find((p) => p.tenantId === 'P1')!.spaceId}`);
      expect(await svc.readableSpaces(person('ed'))).toEqual([]);
    });
  });

  describe('telling the project its Needs-you changed', () => {
    it("names the project after an answer, a delegation and a forward, and not after a refusal or a late answer", async () => {
      const changed: string[] = [];
      const svc2 = needsYou({ store, engine: () => fake.engine(), enabled: async () => true, lateAnswers: late, changed: (id) => changed.push(id), log: () => {} });
      const a = editorsTask();
      const b = editorsTask();
      expect((await svc2.answer(person('vic'), 'task', a.id, { choice: 'ship' })).status).toBe(403);
      expect((await svc2.answer(person('ed'), 'task', a.id, { choice: 'nope' })).status).toBe(400);
      expect(changed).toEqual([]);
      expect((await svc2.delegate(person('ed'), 'task', b.id, { to: 'ed2' })).status).toBe(200);
      expect((await svc2.forward(person('ed2'), 'task', b.id, { to: 'ann', note: 'yours?' })).status).toBe(200);
      expect((await svc2.answer(person('ed'), 'task', a.id, { choice: 'ship' })).status).toBe(200);
      expect(changed).toEqual(['P1', 'P1', 'P1']);
      expect((await svc2.answer(person('ann'), 'task', a.id, { choice: 'hold' })).status).toBe(202);
      expect(changed).toHaveLength(3);
    });
  });
});

describe('candidate groups and questions in a definition', () => {
  it("names the project's groups for `editor`, `owners` and none, and keeps others as written", async () => {
    const xml = QUESTION_BPMN.replace('operaton:candidateGroups="editor"', 'operaton:candidateGroups="owners, ops"');
    const { xml: out } = await normalizeBpmn(xml, 'ap_x', { projectId: 'P9' });
    expect(out).toContain('operaton:candidateGroups="project:P9:owner,ops"');
    const none = QUESTION_BPMN.replace(' operaton:candidateGroups="editor"', '');
    expect((await normalizeBpmn(none, 'ap_x', { projectId: 'P9' })).xml).toContain('operaton:candidateGroups="project:P9:editor"');
    expect((await normalizeBpmn(QUESTION_BPMN, 'ap_x', { projectId: 'P9' })).xml).toContain('operaton:candidateGroups="project:P9:editor"');
    expect((await normalizeBpmn(QUESTION_BPMN, 'ap_x')).xml).toContain('operaton:candidateGroups="editor"');
  });

  it("reads a question's answers, labels, tier and default", async () => {
    const f = await definitionFacts(QUESTION_BPMN);
    expect(f.deadlines).toEqual(new Map([['ask_ship', ['deadline']]]));
    expect(f.questions.get('ask_ship')).toEqual({
      activityId: 'ask_ship', name: 'Ship this release?', choices: ['ship', 'hold'], labels: { ship: 'Ship it', hold: 'Hold it' }, tier: '3', defaultAnswer: 'hold',
    });
  });
});
