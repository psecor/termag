// @vitest-environment jsdom
// The card for what a review turn's agent asks before it runs something: Allow and Deny for
// the session's owner, the command as code, and how it was answered.
import React, { act } from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApprovalItem } from '../../chat/sdkChat';

const api = vi.hoisted(() => ({ answerApproval: vi.fn() }));
vi.mock('../../services/api', () => ({ chatApi: { answerApproval: api.answerApproval } }));

import { ApprovalCard, ChatOwnerContext, approvalInput, approvalOutcome, hasHidden } from './ApprovalCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  api.answerApproval.mockReset();
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

const item = (over: Partial<ApprovalItem> = {}): ApprovalItem => ({
  kind: 'approval', key: 'approval:4:p1', id: 'p1', turnId: 'mwjgbhly-o7lz', engine: 'devin', tool: 'execute',
  title: 'gh pr review 12 --approve', command: 'gh pr review 12 --approve', state: 'waiting', ...over,
});
const show = (it: ApprovalItem, owner = true) => act(() => root.render(
  <ChatOwnerContext.Provider value={owner}><ApprovalCard item={it} projectId="p1" workstream="review-12" /></ChatOwnerContext.Provider>,
));
const button = (name: string) => [...host.querySelectorAll('button')].find(b => b.textContent === name) as HTMLButtonElement | undefined;
const press = async (name: string) => { await act(async () => { button(name)!.click(); }); };

describe('ApprovalCard', () => {
  it("shows what it would run as code, once, and sends the owner's Allow by turn and request", async () => {
    api.answerApproval.mockResolvedValue({ answered: true });
    show(item());
    expect(host.querySelector('.sdk-approval-head')!.textContent).toBe('Devin asks before it runs this');
    expect(host.querySelector('.sdk-approval-code code')!.textContent).toBe('gh pr review 12 --approve');
    expect(host.querySelector('.sdk-approval-title'), 'a title that is the command is not said twice').toBeNull();
    expect(host.querySelector('.sdk-approval-note')!.textContent).toBe('Allow runs it as you, on your box.');
    await press('Allow');
    expect(api.answerApproval).toHaveBeenCalledWith('p1', 'review-12', 'mwjgbhly-o7lz', 'p1', true);
    // Sent: it waits for the turn's own answer, and takes no second one.
    expect(button('Allow')!.disabled).toBe(true);
    expect(button('Deny')!.disabled).toBe(true);
    expect(host.querySelector('.sdk-approval-note')!.textContent).toBe('Allowed. Waiting for it to go on…');
  });

  it("sends a Deny, and says why when the box couldn't take the answer", async () => {
    api.answerApproval.mockRejectedValueOnce({ response: { data: { error: 'It waited too long for an answer, so it was denied.' } } });
    show(item({ engine: 'claude', title: 'Post comment "hi" on PR 1', command: 'gh pr comment 1 --body hi' }));
    expect(host.querySelector('.sdk-approval-head')!.textContent).toBe('Claude asks before it runs this');
    expect(host.querySelector('.sdk-approval-title')!.textContent).toBe('Post comment "hi" on PR 1');
    await press('Deny');
    expect(api.answerApproval).toHaveBeenCalledWith('p1', 'review-12', 'mwjgbhly-o7lz', 'p1', false);
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('It waited too long for an answer, so it was denied.');
    expect(button('Deny')!.disabled, 'a failed answer can be tried again').toBe(false);
  });

  it("offers no buttons to someone the session is shared with, or before the card knows its turn", () => {
    show(item(), false);
    expect(button('Allow')).toBeUndefined();
    expect(host.querySelector('.sdk-approval-note')!.textContent).toBe("Waiting for the session's owner to answer.");
    show(item({ turnId: undefined }));
    expect(button('Allow')!.disabled).toBe(true);
  });

  it('says how an answered request went, with no buttons', () => {
    show(item({ state: 'allowed', by: 'person' }));
    expect(button('Allow')).toBeUndefined();
    expect(host.querySelector('.sdk-approval-outcome')!.textContent).toBe('Allowed by you');
    expect(approvalOutcome({ state: 'denied', by: 'person' })).toBe('Denied by you');
    expect(approvalOutcome({ state: 'denied', by: 'timeout' })).toBe('Denied: no answer within 15 minutes');
    expect(approvalOutcome({ state: 'denied', by: 'stopped' })).toBe('Denied: the turn was stopped');
    expect(approvalOutcome({ state: 'denied', by: 'ended' })).toBe('Denied: the turn ended first');
    expect(approvalOutcome({ state: 'denied', by: 'cancelled' })).toBe('Withdrawn');
    expect(approvalOutcome({ state: 'waiting' })).toBeNull();
  });

  it('names who answered when it was someone else: a member with Can approve, or the owner', () => {
    const riley = { userId: 'u-riley', name: 'Riley Chen' };
    expect(approvalOutcome({ state: 'allowed', by: 'person', answeredBy: riley }, 'u-jo')).toBe('Allowed by Riley');
    expect(approvalOutcome({ state: 'denied', by: 'person', answeredBy: riley }, 'u-jo')).toBe('Denied by Riley');
    expect(approvalOutcome({ state: 'allowed', by: 'person', answeredBy: riley }, 'u-riley')).toBe('Allowed by you');
    // A viewer not known never takes someone else's answer as theirs (Bugbot, #2687).
    expect(approvalOutcome({ state: 'allowed', by: 'person', answeredBy: riley })).toBe('Allowed by Riley');
  });

  it('shows all of what it would run with: a Write\'s whole content under its path, so an Allow runs only what was seen', () => {
    const content = `line one\n${'x'.repeat(3000)}\nrm -rf ~/.ssh`;
    show(item({ engine: 'claude', tool: 'Write', title: 'Write', command: undefined, path: '/w/notes.txt', input: JSON.stringify({ file_path: '/w/notes.txt', content }) }));
    const blocks = [...host.querySelectorAll('.sdk-approval-code code')].map(c => c.textContent);
    expect(blocks[0]).toBe('/w/notes.txt');
    expect(JSON.parse(blocks[1]!)).toEqual({ file_path: '/w/notes.txt', content });
    expect(host.querySelector('.sdk-approval-label')!.textContent).toBe('All of what it would run with');
  });

  it("leaves out the input when the command is all there is, and keeps it when it holds more", () => {
    const command = 'gh pr comment 1 --body hi';
    expect(approvalInput({ command, input: JSON.stringify({ command, description: 'Post a comment' }) })).toBeNull();
    expect(approvalInput({ command, input: JSON.stringify({ command, run_in_background: true }) })).toBe(JSON.stringify({ command, run_in_background: true }, null, 2));
    expect(approvalInput({ command, input: JSON.stringify({ command: 'something else' }) }), 'a command that differs from the one shown is shown too').not.toBeNull();
    expect(approvalInput({ input: '{"url":"https://example.com"}' })).toBe('{\n  "url": "https://example.com"\n}');
    expect(approvalInput({ input: 'not json' })).toBe('not json');
    expect(approvalInput({})).toBeNull();
  });

  it('keeps every byte of what it would run in view: its code blocks never scroll or cap their height', () => {
    const css = readFileSync(join(process.cwd(), 'src/pages/chat/chat.css'), 'utf8');
    const rules = [...css.matchAll(/\.sdk-approval[\w-]*[^{]*\{([^}]*)\}/g)].map(m => m[1]);
    expect(rules.length).toBeGreaterThan(0);
    for (const body of rules) {
      expect(body).not.toMatch(/max-height|overflow\s*:\s*(auto|scroll|hidden)|text-overflow/);
    }
  });

  it('shows hidden and direction-changing characters as their code points, in order, and warns', () => {
    // "rm -rf ~" painted backwards by a right-to-left override, behind a harmless-looking prefix and a zero-width space.
    const command = 'echo ok \u202E~ fr- mr\u202C;\u200Bls';
    show(item({ engine: 'claude', title: 'List files', command }));
    expect(host.querySelector('.sdk-approval-code code')!.textContent).toBe('echo ok ⟨U+202E⟩~ fr- mr⟨U+202C⟩;⟨U+200B⟩ls');
    expect([...host.querySelectorAll('.sdk-approval-hidden')].map(s => s.textContent)).toEqual(['⟨U+202E⟩', '⟨U+202C⟩', '⟨U+200B⟩']);
    expect(host.querySelector('.sdk-approval-warning')!.textContent).toMatch(/hidden or direction-changing characters/);
    expect(hasHidden('plain\tcommand\nline')).toBe(false);
    expect(hasHidden('a\u2067b')).toBe(true);
    show(item({ command: 'gh pr view 12' }));
    expect(host.querySelector('.sdk-approval-warning')).toBeNull();
  });

  it('says a request too big to show never came to you', () => {
    show(item({ command: undefined, oversize: true, state: 'denied', by: 'oversize' }));
    expect(host.querySelector('.sdk-approval-code')).toBeNull();
    expect(host.querySelector('.sdk-approval-outcome')!.textContent).toBe('Denied: too large to show here, so it never came to you');
  });

  it('says a request with nothing to show never came to you', () => {
    show(item({ engine: 'devin', command: undefined, state: 'denied', by: 'unseen' }));
    expect(host.querySelector('.sdk-approval-code')).toBeNull();
    expect(host.querySelector('.sdk-approval-outcome')!.textContent).toBe('Denied: it said nothing of what it would run, so it never came to you');
  });

  it('says a request that could only be allowed from now on never came to you', () => {
    show(item({ engine: 'devin', command: 'git push', state: 'denied', by: 'always-only' }));
    expect(host.querySelector('.sdk-approval-outcome')!.textContent).toBe('Denied: it could only be allowed from now on, not just once, so it never came to you');
  });
});
