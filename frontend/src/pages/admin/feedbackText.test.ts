import { describe, expect, it } from 'vitest';
import { agentText, emptyText, feedbackFiltersFromSearch, truncatedText, whereFrom } from './feedbackText';

describe('feedback text', () => {
  it('says where it came from: box, project, and the session when it is not main', () => {
    expect(whereFrom({ box: 'ana-box', project: 'termag', workstream: 'main', threadId: null, credential: 'box', feature: null })).toBe('ana-box · termag');
    expect(whereFrom({ box: 'ana-box', project: 'termag', workstream: 'ask-cmx1', threadId: 'cmx1', credential: 'box', feature: null })).toBe('ana-box · termag (ask thread cmx1)');
    expect(whereFrom({ box: null, project: 'termag', workstream: 'fix-x', threadId: null, credential: 'device', feature: null })).toBe('termag (fix-x)');
    expect(whereFrom({ box: null, project: null, workstream: null, threadId: null, credential: 'device', feature: null })).toBe('a sign-in, no box');
  });

  it('names the agent with what is known', () => {
    expect(agentText({ agentProvider: 'claude', agentModel: 'opus', cliVersion: '0.4.1' })).toBe('claude · opus · CLI 0.4.1');
    expect(agentText({ agentProvider: null, agentModel: null, cliVersion: null })).toBe('');
  });

  it('reads only filters the API takes from the URL', () => {
    expect(feedbackFiltersFromSearch(new URLSearchParams('status=new&kind=idea'))).toEqual({ status: 'new', kind: 'idea' });
    expect(feedbackFiltersFromSearch(new URLSearchParams('status=fixed&kind=rant'))).toEqual({});
    expect(emptyText({})).toMatch(/termag feedback/);
    expect(emptyText({ kind: 'idea' })).toBe('no feedback matches');
  });

  it('says when the list stopped at the newest 500, and how to reach older feedback', () => {
    expect(truncatedText(false, { status: 'new' })).toBeNull();
    expect(truncatedText(undefined, {})).toBeNull();
    expect(truncatedText(true, { status: 'new' })).toBe('Showing the newest 500 only: mark these seen, or pick a kind, to bring older new feedback into the list.');
    expect(truncatedText(true, {})).toBe('Showing the newest 500 only: pick a status or a kind to reach older feedback.');
    expect(truncatedText(true, { status: 'seen', kind: 'idea' })).toBe('Showing the newest 500 only: older feedback is not listed.');
  });
});

describe('Try early feedback', () => {
  it('names a feature from its flag, and says where web feedback came from', async () => {
    const { featureName, whereFrom, feedbackFiltersFromSearch } = await import('./feedbackText');
    expect(featureName('terminal-tabs-enabled')).toBe('Terminal tabs');
    expect(featureName('chat-file-attachments-enabled')).toBe('Chat file attachments');
    expect(whereFrom({ box: null, project: null, workstream: null, threadId: null, credential: 'web', feature: 'light-mode-enabled' })).toBe('Try early, in the browser');
    expect(feedbackFiltersFromSearch(new URLSearchParams('feature=light-mode-enabled'))).toEqual({ feature: 'light-mode-enabled' });
    expect(feedbackFiltersFromSearch(new URLSearchParams('feature=Not%20one'))).toEqual({});
  });
});

describe('chat composer feedback', () => {
  it('says it came from the chat composer, with the chat when it was the person\'s own', () => {
    expect(whereFrom({ box: 'ana-box', project: 'termag', workstream: 'main', threadId: null, credential: 'web', feature: null })).toBe('Chat composer, in the browser: ana-box · termag');
    expect(whereFrom({ box: 'ana-box', project: 'termag', workstream: 'fix-x', threadId: null, credential: 'web', feature: null })).toBe('Chat composer, in the browser: ana-box · termag (fix-x)');
    expect(whereFrom({ box: null, project: null, workstream: null, threadId: null, credential: 'web', feature: null })).toBe('Chat composer, in the browser');
  });
});
