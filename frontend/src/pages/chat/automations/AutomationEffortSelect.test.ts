import { describe, expect, it } from 'vitest';
import { automationEffortOptions } from './AutomationEffortSelect';

describe('automationEffortOptions', () => {
  it('Default, then the levels the model takes, in the chat\'s order and words', () => {
    expect(automationEffortOptions(['low', 'medium', 'high', 'xhigh', 'max']).map(o => o.label)).toEqual(['Default', 'Low', 'Medium', 'High', 'Extra high', 'Max']);
    expect(automationEffortOptions(['high', 'low']).map(o => o.id)).toEqual(['default', 'low', 'high']);
    expect(automationEffortOptions([]).map(o => o.id)).toEqual(['default']);
  });
});
