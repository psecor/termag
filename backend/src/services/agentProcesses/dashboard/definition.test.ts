// The demo definition (testdata/demo.bpmn): the process the dashboard docs and
// demo deploy through termag (create, propose, approve), so it must pass the
// checker as a person's proposal would, with the worker's own topics.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkBpmn, formatViolations } from '../checker/check';
import { processTopics } from '../topics';
import { defaultRegistry } from '../worker/loop';
import { flowNodesOf } from './definition';

const DEMO = readFileSync(join(__dirname, 'testdata/demo.bpmn'), 'utf8');

describe('the demo definition', () => {
  it('passes the checker, so it can be proposed and approved', async () => {
    const r = await checkBpmn(DEMO, { knownTopics: processTopics(defaultRegistry(), []) });
    expect(r.ok, formatViolations(r, 'demo.bpmn')).toBe(true);
  });

  it('has the steps the board shows, in order', async () => {
    expect((await flowNodesOf(DEMO)).filter((n) => n.column).map((n) => [n.id, n.label])).toEqual([
      ['log', 'Log it'], ['wait', 'Waiting (timer)'], ['check', 'Check: done?'],
    ]);
  });
});
