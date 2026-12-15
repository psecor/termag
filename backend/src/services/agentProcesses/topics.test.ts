import { describe, expect, it } from 'vitest';
import { defaultRegistry } from './worker/loop';
import { TopicRegistry, topicFamily } from './topics';

describe('the topic registry', () => {
  it('has the deterministic topics, and agent.* known but unhandled', () => {
    const r = defaultRegistry();
    expect(r.topics()).toEqual(['check.always', 'op.log', 'op.lookback', 'op.noop', 'op.set-vars']);
    expect(r.isKnown('agent.echo')).toBe(true);
    expect(r.get('agent.echo')).toBeUndefined();
    expect(r.isKnown('op.missing')).toBe(false);
    expect(r.fetchTopics(['t'], []).map((t) => t.topicName).some((n) => n.startsWith('agent.'))).toBe(false);
  });

  it('refuses agent.*, unknown families, malformed names and duplicates', () => {
    const run = async () => {};
    expect(() => new TopicRegistry([{ topic: 'agent.echo', run }])).toThrow(/not run inline/);
    expect(() => new TopicRegistry([{ topic: 'job.x', run }])).toThrow(/not a topic name/);
    expect(() => new TopicRegistry([{ topic: 'op.Bad', run }])).toThrow(/not a topic name/);
    expect(() => new TopicRegistry([{ topic: 'op.a', run }, { topic: 'op.a', run }])).toThrow(/twice/);
  });

  it('names the family', () => {
    expect(topicFamily('check.ci-green')).toBe('check');
    expect(topicFamily('agent.steward')).toBe('agent');
    expect(topicFamily('agent.')).toBeNull();
  });

  it('builds fetch topics with each lock and variable list', () => {
    const r = new TopicRegistry([{ topic: 'op.a', lockDurationMs: 5_000, variables: ['x', 'y'], async run() {} }]);
    expect(r.fetchTopics(['t1'], ['y', 'z'])).toEqual([
      { topicName: 'op.a', lockDuration: 5_000, tenantIdIn: ['t1'], variables: ['x', 'y', 'z'], includeExtensionProperties: true },
    ]);
  });
});
