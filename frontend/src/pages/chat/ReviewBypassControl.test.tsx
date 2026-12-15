// @vitest-environment jsdom
// A review chat's No prompts switch: the owner's own, which the server checks the PR for.
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ reviewBypass: vi.fn() }));
vi.mock('../../services/api', () => ({ chatApi: { reviewBypass: api.reviewBypass } }));

import { ReviewBypassControl } from './ReviewBypassControl';
import { chromeFromHistory, reviewApprovalsNow, showsTrustNote } from '../../chat/composerChrome';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); api.reviewBypass.mockReset(); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const show = (on: boolean, onChange = vi.fn()) => {
  act(() => root.render(<ReviewBypassControl projectId="p1" workstream="review-4242" on={on} onChange={onChange} />));
  return onChange;
};
const toggle = async () => { await act(async () => { (host.querySelector('input[type="checkbox"]') as HTMLInputElement).click(); }); };

describe('ReviewBypassControl', () => {
  it('says the review asks first, and turns No prompts on through the server', async () => {
    api.reviewBypass.mockResolvedValue({ on: true });
    const onChange = show(false);
    expect(host.textContent).toContain('No prompts');
    expect(host.querySelector('.chat-review-bypass-hint')!.textContent).toBe('Asks before it runs commands, edits files or writes to GitHub.');
    await toggle();
    expect(api.reviewBypass).toHaveBeenCalledWith('p1', 'review-4242', true);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it("tells a Cursor chat it can't post to GitHub in No prompts, on or off; other chats don't say it (2026-11-18)", () => {
    act(() => root.render(<ReviewBypassControl projectId="p1" workstream="review-4242" on onChange={vi.fn()} cursor />));
    expect(host.querySelector('.chat-review-bypass-hint')!.textContent).toBe("No prompts: nothing asks; full trust, like the Lab's bypass. Cursor can't post to GitHub in No prompts.");
    act(() => root.render(<ReviewBypassControl projectId="p1" workstream="review-4242" on={false} onChange={vi.fn()} cursor />));
    expect(host.querySelector('.chat-review-bypass-hint')!.textContent).toBe("Asks before it runs commands, edits files or writes to GitHub. Cursor can't post to GitHub in No prompts.");
    show(true);
    expect(host.querySelector('.chat-review-bypass-hint')!.textContent).not.toContain('Cursor');
  });

  it('says what No prompts lets it do while on, and says why when the server refuses it', async () => {
    show(true);
    expect(host.querySelector('.chat-review-bypass-hint')!.textContent).toBe("No prompts: nothing asks; full trust, like the Lab's bypass.");
    api.reviewBypass.mockRejectedValueOnce({ response: { data: { error: 'The pull request is from a fork, so the chat always asks before running things.' } } });
    const onChange = show(false);
    await toggle();
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('The pull request is from a fork, so the chat always asks before running things.');
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('chromeFromHistory: No prompts', () => {
  it('is offered only where the history says so', () => {
    expect(chromeFromHistory({ reviewBypass: { on: false } }).reviewBypass).toEqual({ on: false });
    expect(chromeFromHistory({ reviewBypass: { on: true } }).reviewBypass).toEqual({ on: true });
    expect(chromeFromHistory({}).reviewBypass).toBeNull();
    expect(chromeFromHistory({ reviewBypass: { on: 'yes' } }).reviewBypass).toBeNull();
  });
});

describe('the trust note on a review chat (showsTrustNote)', () => {
  const untrusted = { trusted: false, reason: null, mode: 'dontAsk' } as never;
  it("doesn't say the chat can't run commands where this viewer's turns run the review tier or No prompts", () => {
    expect(showsTrustNote({ reserve: false, trust: untrusted, reviewApprovals: false })).toBe(true);
    expect(showsTrustNote({ reserve: false, trust: untrusted, reviewApprovals: true })).toBe(false);
    // A session kept read-only shows its own note whatever an earlier turn ran: the tier never runs there.
    expect(showsTrustNote({ reserve: false, trust: { ...(untrusted as object), sessionReadOnly: 'picked', projectTrusted: true } as never, reviewApprovals: true })).toBe(true);
    expect(showsTrustNote({ reserve: true, trust: null, reviewApprovals: true })).toBe(false);
    expect(showsTrustNote({ reserve: true, trust: null, reviewApprovals: false })).toBe(true);
    expect(showsTrustNote({ reserve: true, noReserve: true, trust: null, reviewApprovals: false })).toBe(false);
    expect(showsTrustNote({ reserve: false, trust: { trusted: true, reason: 'trusted', mode: 'bypassPermissions' } as never, reviewApprovals: false })).toBe(false);
    expect(chromeFromHistory({ reviewApprovals: true }).reviewApprovals).toBe(true);
    expect(chromeFromHistory({}).reviewApprovals).toBe(false);
  });

  it("follows the owner's latest live turn over what history last said, either way (Bugbot, #1927)", () => {
    // History said the tier; the owner's next turn ran read-only (the flag off): the note comes back.
    expect(reviewApprovalsNow(true, false, true)).toBe(false);
    // History said read-only; the owner's turn now runs the tier: no note.
    expect(reviewApprovalsNow(false, true, true)).toBe(true);
    // No live word yet: history's.
    expect(reviewApprovalsNow(true, undefined, true)).toBe(true);
    // A sharee: never the owner's live tier.
    expect(reviewApprovalsNow(false, true, false)).toBe(false);
    // The flag off: no tier runs, whatever a turn this tab saw said, so the note shows.
    expect(reviewApprovalsNow(true, true, true, false)).toBe(false);
    expect(chromeFromHistory({ reviewApprovalsOn: true }).reviewApprovalsOn).toBe(true);
    expect(chromeFromHistory({}).reviewApprovalsOn).toBe(false);
  });
});
