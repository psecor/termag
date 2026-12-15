// The Agents tab (chat-agents-panel-enabled): offered beside a session, after its Pull request.
import { describe, expect, it } from 'vitest';
import { shownSidePanelTab, sidePanelTabs } from './sidePanel';

describe('the Agents tab', () => {
  it('is offered beside a session when asked for, after Pull request', () => {
    expect(sidePanelTabs({ files: false, session: true, pr: true, agents: true, review: true })).toEqual(['terminal', 'browser', 'pr', 'agents', 'review']);
    expect(sidePanelTabs({ files: true, session: false, agents: true })).toEqual(['files']);
  });

  it('falls back to Terminal when a place remembers it and it is no longer offered', () => {
    expect(shownSidePanelTab('agents', { files: false, session: true, agents: true })).toBe('agents');
    expect(shownSidePanelTab('agents', { files: false, session: true })).toBe('terminal');
  });
});
