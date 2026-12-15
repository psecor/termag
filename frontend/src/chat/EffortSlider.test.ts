import { expect, it } from 'vitest';
import { effortTicks } from './EffortSlider';
import { EFFORT_LEVELS } from './composer';

it('puts one tick per level at its stop, low to max', () => {
  const ticks = effortTicks(EFFORT_LEVELS, 'high');
  expect(ticks.map(t => t.id)).toEqual(EFFORT_LEVELS.map(l => l.id));
  expect(ticks[0].left).toBe(0);
  expect(ticks[ticks.length - 1].left).toBe(100);
  expect(ticks.map(t => t.left)).toEqual(ticks.map((_, i) => (i / (ticks.length - 1)) * 100));
});

it('marks the chosen level selected and the levels up to it reached', () => {
  const ticks = effortTicks(EFFORT_LEVELS, 'medium');
  const at = EFFORT_LEVELS.findIndex(l => l.id === 'medium');
  expect(ticks.map(t => t.selected)).toEqual(EFFORT_LEVELS.map((_, i) => i === at));
  expect(ticks.map(t => t.reached)).toEqual(EFFORT_LEVELS.map((_, i) => i <= at));
});

it('shows fewer ticks for a model with fewer levels, spread over the whole track', () => {
  const levels = EFFORT_LEVELS.slice(0, 3);
  const ticks = effortTicks(levels, levels[2].id);
  expect(ticks).toHaveLength(3);
  expect(ticks.map(t => t.left)).toEqual([0, 50, 100]);
  expect(ticks[2].selected).toBe(true);
});

it('selects nothing on Default or a level the model does not take', () => {
  for (const effort of ['default', EFFORT_LEVELS[EFFORT_LEVELS.length - 1].id] as const) {
    const ticks = effortTicks(EFFORT_LEVELS.slice(0, 3), effort);
    expect(ticks.some(t => t.selected || t.reached)).toBe(false);
  }
});
