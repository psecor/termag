// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReadOnlyChip, ReadOnlyTurnLine, reasonParts } from './ReadOnlyTurnNotice';

vi.mock('../../launchpad/sprite', () => ({ ensureLaunchPadSprite: () => Promise.resolve() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
function show(el: React.ReactElement): HTMLDivElement {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root!.render(el));
  return host;
}
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = null; host = null; });

const FIX = 'give branch vk/x an upstream on origin: push it with `git push -u origin vk/x`, or `git branch --set-upstream-to=origin/<base> vk/x`';
const PR = 'termag: branch termag-hbrook/m7-wake was checked out from a pull request';

/** The chip's popover, opened as a press on its button would. */
function openChip(el: HTMLElement): HTMLElement {
  const button = el.querySelector<HTMLButtonElement>('.chat-readonly-btn')!;
  act(() => { button.click(); });
  return document.querySelector<HTMLElement>('.chat-readonly-pop [role="dialog"]')!;
}

describe('ReadOnlyTurnLine', () => {
  it('says in one line that the agent can only read from here and why, the branch as code', () => {
    const el = show(<ReadOnlyTurnLine reason={PR} agent={{ name: 'Devin', readTier: 'only its ask mode this turn' }} />);
    const line = el.querySelector('.sdk-readonly[role="note"]')!;
    expect(line.textContent).toBe('Devin can only read from here, because termag: branch termag-hbrook/m7-wake was checked out from a pull request.');
    expect([...line.querySelectorAll('code')].map(c => c.textContent)).toEqual(['termag-hbrook/m7-wake']);
    // Not the old card: no alert, no heading, no "on purpose" paragraph (that is the chip's).
    expect(el.querySelector('[role="alert"]')).toBeNull();
    expect(el.querySelector('h4')).toBeNull();
    expect(line.textContent).not.toContain('on purpose');
    expect(el.querySelector('.lp-theme')).not.toBeNull();
  });

  it('carries the fix when there is one, its commands as code', () => {
    const el = show(<ReadOnlyTurnLine reason="the checkout has an origin but branch vk/x tracks none of its branches" fix={FIX} />);
    const line = el.querySelector('.sdk-readonly')!;
    expect(line.textContent).toContain('Claude can only read from here, because the checkout has an origin but branch vk/x tracks none of its branches.');
    expect(line.textContent).toContain('To get full tools back, in a terminal on the box, give branch vk/x an upstream');
    expect([...line.querySelectorAll('code')].map(c => c.textContent)).toEqual(['vk/x', 'git push -u origin vk/x', 'git branch --set-upstream-to=origin/<base> vk/x']);
  });
});

describe('ReadOnlyChip', () => {
  it('is a quiet Read-only button whose popover says everything the old card did', () => {
    const el = show(<ReadOnlyChip readOnly={{ reason: 'the checkout has an origin but branch vk/x tracks none of its branches', fix: FIX }} />);
    expect(el.querySelector('.chat-readonly-btn')!.textContent).toBe('Read-only');
    expect(document.querySelector('.chat-readonly-pop')).toBeNull();
    const pop = openChip(el);
    expect(pop.closest('.chat-readonly-pop')!.classList.contains('lp-theme')).toBe(true);
    expect(pop.querySelector('h3')!.textContent).toBe('This session is read-only');
    expect(pop.textContent).toContain('Claude has only Read, Grep and Glob this turn: no shell, no edits, no MCP servers.');
    expect(pop.textContent).toContain('The box refused full tools because the checkout has an origin but branch vk/x tracks none of its branches.');
    expect(pop.textContent).toContain('To get them back, in a terminal on the box, give branch vk/x an upstream on origin');
    expect(pop.textContent).toContain('The next message then runs with every tool.');
    expect([...pop.querySelectorAll('code')].map(c => c.textContent)).toEqual(['vk/x', 'git push -u origin vk/x', 'git branch --set-upstream-to=origin/<base> vk/x']);
  });

  it("names the chat's own agent and its read tier, and says a refusal with no fix is on purpose", () => {
    const el = show(<ReadOnlyChip readOnly={{ reason: PR }} agent={{ name: 'Cursor', readTier: 'only its plan mode this turn: it reads the code' }} />);
    const pop = openChip(el);
    expect(pop.textContent).toContain('Cursor has only its plan mode this turn: it reads the code.');
    expect(pop.textContent).not.toContain('Claude');
    expect(pop.textContent).toContain('That is on purpose for this checkout, so its turns stay read-only.');
  });
});

describe('reasonParts', () => {
  it('marks only the branch a reason names as code', () => {
    expect(reasonParts('branch main was checked out from a pull request')).toEqual([{ text: 'branch ' }, { text: 'main', code: true }, { text: ' was checked out from a pull request' }]);
    expect(reasonParts('branch b tracks up/b, not a branch of origin')).toEqual([{ text: 'branch ' }, { text: 'b', code: true }, { text: ' tracks up/b, not a branch of origin' }]);
    expect(reasonParts('HEAD is detached')).toEqual([{ text: 'HEAD is detached' }]);
    expect(reasonParts("it is a worktree not marked as the project's own")).toEqual([{ text: "it is a worktree not marked as the project's own" }]);
  });
});
