import { describe, expect, it } from 'vitest';
import type { OperatonClient } from '../engine';
import { agentTopicsOf } from '.';

/** An engine with 250 waiting `op.log` steps listed first and one `agent.echo` step after them. */
function busyEngine() {
  const tasks = [...Array.from({ length: 250 }, (_, i) => ({ id: `t${i}`, topicName: 'op.log' })), { id: 'ta', topicName: 'agent.echo' }];
  let names = ['op.log', 'agent.echo'];
  const engine = {
    // The list endpoint pages: maxResults (at most 200 here) hides the agent step behind the others.
    listExternalTasks: async (q: { maxResults?: number }) => tasks.slice(0, q.maxResults ?? tasks.length),
    listExternalTaskTopicNames: async () => names,
  } as unknown as Pick<OperatonClient, 'listExternalTaskTopicNames'>;
  return { engine, setNames: (n: string[]) => { names = n; } };
}

describe('agentTopicsOf', () => {
  it('finds an agent topic however many other steps wait ahead of it, and remembers the ones it has seen', async () => {
    const { engine, setNames } = busyEngine();
    const topics = agentTopicsOf(engine);
    expect(await topics(['t1'])).toEqual(['agent.echo']);
    // A topic whose step is locked now (so not listed) stays asked for, for a step that becomes ready mid-poll.
    setNames(['agent.fixer']);
    expect(await topics(['t1'])).toEqual(['agent.echo', 'agent.fixer']);
  });
});
