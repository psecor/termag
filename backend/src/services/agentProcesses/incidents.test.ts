import { describe, expect, it } from 'vitest';
import { OperatonError, type Incident, type IncidentQuery, type OperatonClient } from './engine';
import { ENGINE_MESSAGE_MAX, INCIDENT_DETAILS_CONCURRENCY, INCIDENTS_LIST_MAX, incidentMessage, listProcessIncidents, parseIncidentDetails, parseIncidentMessage, toProcessIncident } from './incidents';

const incident = (over: Partial<Incident> = {}): Incident => ({
  id: 'inc_1', incidentType: 'failedExternalTask', incidentTimestamp: '2026-12-08T00:00:00.000+0000', incidentMessage: null,
  processInstanceId: 'pi_1', processDefinitionId: 'ap_x:1:1', executionId: 'exec_1', activityId: 'step',
  configuration: 'task_1', tenantId: 't', annotation: null, ...over,
});

describe('incident kinds', () => {
  it('marks the message with its kind, on one line, within the engine limit', () => {
    expect(incidentMessage('needs_person', 'Ship\nit?')).toBe('termag:needs_person: Ship it?');
    expect(incidentMessage('failure', 'x'.repeat(2_000))).toHaveLength(ENGINE_MESSAGE_MAX);
    expect(parseIncidentMessage('termag:failure: boom')).toEqual({ kind: 'failure', summary: 'boom' });
    expect(parseIncidentMessage('termag:needs_person: q')).toEqual({ kind: 'needs_person', summary: 'q' });
    expect(parseIncidentMessage('java.lang.RuntimeException')).toEqual({ kind: 'other', summary: 'java.lang.RuntimeException' });
    expect(parseIncidentMessage(null)).toEqual({ kind: 'other', summary: '' });
  });

  it('reads back only its own details', () => {
    expect(parseIncidentDetails('{"v":1,"kind":"needs_person","question":"q"}')).toEqual({ v: 1, kind: 'needs_person', question: 'q', evidence: '', recommendation: '', choices: [], raisedAt: '' });
    expect(parseIncidentDetails('{"v":1,"kind":"failure","message":"m","retryable":false}')).toEqual({ v: 1, kind: 'failure', message: 'm', retryable: false, failedAt: '' });
    for (const t of [null, '', 'stack trace', '{"v":2,"kind":"failure","message":"m"}', '{"v":1,"kind":"x"}', '[]']) expect(parseIncidentDetails(t)).toBeNull();
  });

  it('joins an incident with its details, ignoring details that disagree with the message', () => {
    const np = '{"v":1,"kind":"needs_person","question":"Ship?","evidence":"e","recommendation":"r","raisedAt":"2026"}';
    expect(toProcessIncident(incident({ incidentMessage: 'termag:needs_person: Ship?' }), np)).toEqual({
      id: 'inc_1', processDefinitionId: 'ap_x:1:1', tenantId: 't', kind: 'needs_person', message: 'Ship?', processInstanceId: 'pi_1', activityId: 'step', executionId: 'exec_1',
      externalTaskId: 'task_1', incidentType: 'failedExternalTask', createdAt: '2026-12-08T00:00:00.000+0000',
      needsPerson: { question: 'Ship?', evidence: 'e', recommendation: 'r', choices: [], raisedAt: '2026' }, failure: null,
    });
    expect(toProcessIncident(incident({ incidentMessage: 'termag:failure: x' }), np)).toMatchObject({ kind: 'failure', needsPerson: null, failure: null });
    expect(toProcessIncident(incident({ incidentType: 'failedJob', incidentMessage: 'boom' }), null)).toMatchObject({ kind: 'other', externalTaskId: null });
  });
});

describe('listProcessIncidents', () => {
  it('asks the engine for the newest 100 of the process, sorted before the page is cut', async () => {
    const queries: IncidentQuery[] = [];
    const engine = {
      listIncidents: async (q: IncidentQuery) => { queries.push(q); return [incident({ incidentMessage: 'termag:failure: x' })]; },
      getExternalTaskErrorDetails: async () => '{"v":1,"kind":"failure","message":"x","retryable":true}',
    } as unknown as OperatonClient;
    const got = await listProcessIncidents(engine, { engineKey: 'ap_x', tenantId: 't' }, { processInstanceId: 'pi_1' });
    expect(queries).toEqual([{ processDefinitionKeyIn: ['ap_x'], tenantIdIn: ['t'], processInstanceId: 'pi_1', sortBy: 'incidentTimestamp', sortOrder: 'desc', maxResults: INCIDENTS_LIST_MAX }]);
    expect(got[0]).toMatchObject({ kind: 'failure', failure: { message: 'x', retryable: true } });
  });

  it('fails when the engine fails to give the details, rather than answering them empty', async () => {
    const engine = {
      listIncidents: async () => [incident({ incidentMessage: 'termag:needs_person: Ship?' })],
      getExternalTaskErrorDetails: async () => { throw new OperatonError('operaton externalTask.errorDetails: 500 boom', 500, null, 'externalTask.errorDetails'); },
    } as unknown as OperatonClient;
    await expect(listProcessIncidents(engine, { engineKey: 'ap_x', tenantId: 't' })).rejects.toMatchObject({ status: 500 });
  });

  it('reads at most a few details at once', async () => {
    let inFlight = 0; let most = 0;
    const engine = {
      listIncidents: async () => Array.from({ length: 40 }, (_, i) => incident({ id: `inc_${i}`, configuration: `task_${i}`, incidentMessage: 'termag:failure: x' })),
      getExternalTaskErrorDetails: async () => { inFlight++; most = Math.max(most, inFlight); await new Promise((r) => setTimeout(r, 2)); inFlight--; return null; },
    } as unknown as OperatonClient;
    expect(await listProcessIncidents(engine, { engineKey: 'ap_x', tenantId: 't' })).toHaveLength(40);
    expect(most).toBeLessThanOrEqual(INCIDENT_DETAILS_CONCURRENCY);
    expect(most).toBeGreaterThan(1);
  });
});

