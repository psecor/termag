/**
 * What a real Operaton answers for an agent step's external task once its process is suspended the way
 * processes.ts `suspendNow` does it (definition and instances). The heartbeat (attempts.ts) renews each live step's
 * lock and treats only `isGone` answers as the step having ended under its run, so a suspended step's run is stopped
 * by its process's creator check there, not by this answer.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OperatonError } from './client';
import { operatonTestConfigured, operatonTestEngine } from './testkit';
import { isGone } from '../attempts';
import { toEngineVariables } from './variables';

const testdata = join(__dirname, '../../../../../operaton/testdata');

describe.skipIf(!operatonTestConfigured)('a suspended process\'s locked external task, on a real Operaton', () => {
  it('refuses its lock and its completion as suspended, which is not gone, and unlocks it', async () => {
    const { engine, tenantId, cleanup } = operatonTestEngine('t96-suspended');
    try {
      const key = `ap_t96_${Date.now().toString(36)}`;
      const bpmn = readFileSync(join(testdata, 'security_patch.bpmn'), 'utf8').replace('id="security_patch"', `id="${key}"`);
      const dmn = readFileSync(join(testdata, 'intake_rules.dmn'), 'utf8');
      await engine.deploy({ name: 't96', tenantId, resources: [{ name: 'p.bpmn', content: bpmn }, { name: 'intake_rules.dmn', content: dmn }] });
      const pi = await engine.startProcessInstance({ key, tenantId }, {
        businessKey: 'k', variables: toEngineVariables({ existingTaskId: null, patched: null, severity: 'high', kev: false, exposed: false }),
      });
      await engine.correlateMessage({ messageName: 'patched_version', tenantId, businessKey: 'k', processVariables: toEngineVariables({ patched: '1.2.3', severity: 'critical' }) });
      const fetched = await engine.fetchAndLock({ maxTasks: 5, asyncResponseTimeout: 1000, topics: [{ topicName: 'agent.upgrader', lockDuration: 60_000, tenantIdIn: [tenantId] }] });
      const task = fetched.find((t) => t.processInstanceId === pi.id);
      expect(task).toBeTruthy();

      await engine.setProcessSuspended(key, tenantId, true, { includeProcessInstances: true });
      const answer = async (f: () => Promise<unknown>) => {
        try { await f(); return 'ok'; } catch (e) { const err = e as OperatonError; return { status: err.status, gone: isGone(err), suspended: /is suspended/.test(err.message) }; }
      };
      const refused = { status: 400, gone: false, suspended: true };
      expect(await answer(() => engine.extendExternalTaskLock(task!.id, 60_000))).toEqual(refused);
      expect(await answer(() => engine.completeExternalTask(task!.id, {}))).toEqual(refused);
      // attempts.ts handBack unlocks a step the engine refuses to lock, so the engine hands it out on resume.
      expect(await answer(() => engine.unlockExternalTask(task!.id))).toBe('ok');
    } finally {
      await cleanup();
    }
  });
});
