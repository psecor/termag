import { describe, it, expect } from 'vitest';
import { planSessionRenames, validateWorkstreamRename } from './workstreamRename';

describe('validateWorkstreamRename', () => {
  it('accepts a safe new name, trimmed', () => {
    expect(validateWorkstreamRename('feat-x', '  feat-y ')).toEqual({ ok: true, name: 'feat-y' });
  });
  it('rejects unsafe characters, main, and no-ops', () => {
    expect(validateWorkstreamRename('a', 'has space')).toHaveProperty('ok', false);
    expect(validateWorkstreamRename('a', 'slash/y')).toHaveProperty('ok', false);
    expect(validateWorkstreamRename('a', '')).toHaveProperty('ok', false);
    expect(validateWorkstreamRename('a', 42)).toHaveProperty('ok', false);
    expect(validateWorkstreamRename('main', 'other')).toMatchObject({ ok: false, error: expect.stringMatching(/main/) });
    expect(validateWorkstreamRename('a', 'main')).toMatchObject({ ok: false, error: expect.stringMatching(/reserved/) });
    expect(validateWorkstreamRename('a', 'a')).toMatchObject({ ok: false, error: expect.stringMatching(/already/) });
  });
  it('refuses to rename an automation run, or to take a run name', () => {
    expect(validateWorkstreamRename('run-20261020-0900', 'triage-monday')).toMatchObject({ ok: false, error: expect.stringMatching(/automation run/) });
    expect(validateWorkstreamRename('run-20261020-0900-2', 'other')).toMatchObject({ ok: false, error: expect.stringMatching(/automation run/) });
    expect(validateWorkstreamRename('feat-x', 'run-20261020-0900')).toMatchObject({ ok: false, error: expect.stringMatching(/scheduler/) });
    expect(validateWorkstreamRename('run-x', 'runway')).toEqual({ ok: true, name: 'runway' });
  });

  it('refuses to take an ask thread\'s name', () => {
    expect(validateWorkstreamRename('feat-x', 'ask-cmvpvr0by19t1ex4aevd9iv3e')).toMatchObject({ ok: false, error: expect.stringMatching(/ask threads/) });
    expect(validateWorkstreamRename('feat-x', 'ask-short')).toEqual({ ok: true, name: 'ask-short' });
  });

  it('refuses a desktop thread\'s name, and to rename a desktop thread\'s session (services/threadChat.ts)', () => {
    expect(validateWorkstreamRename('feat-x', 'thread-0123456789abcdef')).toMatchObject({ ok: false, error: expect.stringMatching(/desktop threads/) });
    expect(validateWorkstreamRename('thread-0123456789abcdef', 'feat-x')).toMatchObject({ ok: false, error: expect.stringMatching(/keeps the name/) });
    expect(validateWorkstreamRename('feat-x', 'thread-fix')).toEqual({ ok: true, name: 'thread-fix' });
  });
});

describe('planSessionRenames', () => {
  it('renames the agent pair for an agent workflow', () => {
    expect(planSessionRenames('me', 'proj', 'old', 'new', ['agent'])).toEqual([
      { role: 'agent', from: 'me-proj-old-agent', to: 'me-proj-new-agent' },
      { role: 'ctrl', from: 'me-proj-old-ctrl', to: 'me-proj-new-ctrl' },
      { role: 'review', from: 'me-proj-old-review', to: 'me-proj-new-review' },
      // Every review slot.
      ...[2, 3, 4, 5, 6, 7, 8].map(n => ({ role: 'review', from: `me-proj-old-review-${n}`, to: `me-proj-new-review-${n}` })),
      // Every terminal slot past the ctrl pane.
      ...[2, 3, 4, 5, 6, 7, 8].map(n => ({ role: 'ctrl', from: `me-proj-old-ctrl-${n}`, to: `me-proj-new-ctrl-${n}` })),
    ]);
  });
  it('renames the data pair for a data workflow and de-duplicates repeated types', () => {
    const plan = planSessionRenames('me', 'proj', 'old', 'new', ['data', 'data', 'agent']);
    expect(plan.map(p => p.role)).toEqual(['data', 'data-ctrl', 'agent', 'ctrl', ...Array(8).fill('review'), ...Array(7).fill('ctrl')]);
  });
  it('renames an agentless workstream\'s terminal slots, which belong to the workstream', () => {
    const plan = planSessionRenames('me', 'proj', 'old', 'new', ['data']);
    expect(plan.map(p => p.role)).toEqual(['data', 'data-ctrl', ...Array(7).fill('ctrl')]);
  });
  it('leaves only terminal slots with no workflows (they exist on any workstream)', () => {
    expect(planSessionRenames('me', 'proj', 'old', 'new', []).map(p => p.role)).toEqual(Array(7).fill('ctrl'));
  });
});
