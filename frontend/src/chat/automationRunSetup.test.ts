import { describe, expect, it } from 'vitest';
import { runEndedEarly, runSetupSteps } from './automationRunSetup';

const run = (over: Record<string, unknown> = {}) => ({ state: 'pending', reason: null, reasonLabel: null, workstream: null, ...over });
const states = (steps: ReturnType<typeof runSetupSteps>) => steps.map(s => `${s.id}:${s.state}`);

describe('runSetupSteps (Run now opens its session at once)', () => {
  it('wakes a sleeping box first, its branch and agent waiting their turn', () => {
    const steps = runSetupSteps({ run: run(), box: { name: 'dev-box', status: 'stopped' } });
    expect(states(steps)).toEqual(['box:active', 'clone:pending', 'agent:pending']);
    expect(steps[0].text).toBe('Waking dev-box… about 15 s from stopped, up to 2 min from hibernated');
  });

  it('makes the branch once the box is up, and starts the agent once the run has its workstream', () => {
    expect(states(runSetupSteps({ run: run({ state: 'running' }), box: { name: 'dev-box', status: 'ready' } }))).toEqual(['box:done', 'clone:active', 'agent:pending']);
    const linked = runSetupSteps({ run: run({ state: 'running', workstream: 'run-20261124-1500-manual' }), box: { name: 'dev-box', status: 'ready' }, agentName: 'Codex' });
    expect(states(linked)).toEqual(['box:done', 'clone:done', 'agent:active']);
    expect(linked[2].text).toBe('Codex starts the run');
  });

  it("says why when the box's start was refused, or the run ended before it began", () => {
    expect(runSetupSteps({ run: run(), box: { name: 'dev-box', status: 'stopped', wakeError: 'Insufficient capacity' } })[0])
      .toMatchObject({ state: 'failed', text: "Couldn't start dev-box: Insufficient capacity. Trying again each minute" });
    // The automation's own record of a refused wake, as the scheduler keeps it (Devin, #2321).
    expect(runSetupSteps({ run: run(), box: { name: 'dev-box', status: 'stopped' }, startError: 'Insufficient capacity' })[0].state).toBe('failed');
    // A box that can't come up is never "up" (Bugbot, #2321).
    expect(runSetupSteps({ run: run(), box: { name: 'dev-box', status: 'terminated' } })[0]).toMatchObject({ state: 'failed', text: 'dev-box is terminated' });
    const skipped = runSetupSteps({ run: run({ state: 'skipped', reasonLabel: "today's run budget is used up" }), box: { name: 'dev-box', status: 'ready' } });
    expect(skipped.map(s => s.text)).toEqual(['dev-box is up', "Not started: today's run budget is used up"]);
    expect(runEndedEarly(run({ state: 'done', workstream: 'run-x' }))).toBeNull();
    // A run over before it began on a sleeping box narrates no wake (Bugbot, #2321).
    const ended = runSetupSteps({ run: run({ state: 'skipped', reasonLabel: 'the box was asleep' }), box: { name: 'dev-box', status: 'stopped' }, startError: 'Insufficient capacity' });
    expect(ended.map(s => s.text)).toEqual(['dev-box is stopped', 'Not started: the box was asleep']);
  });

  it("doesn't read a leftover wake error as a refusal once the box is starting (Bugbot, #2321)", () => {
    const steps = runSetupSteps({ run: run(), box: { name: 'dev-box', status: 'starting', wakeError: 'Insufficient capacity' } });
    expect(steps[0]).toMatchObject({ state: 'active', text: 'Waking dev-box… about 15 s from stopped, up to 2 min from hibernated' });
  });
});
