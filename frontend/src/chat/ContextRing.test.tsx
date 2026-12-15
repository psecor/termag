// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ContextRing } from './ContextRing';
import { Tooltips } from '../pages/chat/Tooltips';
import { emptyUsage, type ChatUsage } from './contextUsage';
import { applyEvent, emptyChat, fromHistory, withKeptUsage } from './sdkChat';

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const now = () => new Date(2026, 9, 23, 14, 0).getTime();
const render = (usage: ChatUsage, costUsd: number | null = null) => act(() => root.render(<ContextRing usage={usage} costUsd={costUsd} now={now} />));
const button = () => document.querySelector('button.chat-ring-btn') as HTMLButtonElement;
const pop = () => document.querySelector('.chat-ring-pop');
const arc = (kind: string) => document.querySelector(`.chat-ring-arc[data-kind="${kind}"]`);
const track = (kind: string) => document.querySelector(`.chat-ring-track[data-kind="${kind}"]`);
const meters = (kind: string) => [...document.querySelectorAll(`.chat-ring-meter[data-kind="${kind}"]`)];

describe("ContextRing: Claude's breakdown", () => {
  const breakdown = {
    model: 'claude-haiku-5-5', tokens: '61.4k / 1m (6%)',
    categories: [
      { category: 'System prompt', tokens: '3.1k', percent: '0.3%' },
      { category: 'MCP tools (deferred)', tokens: '136.6k', percent: '13.7%' },
      { category: 'Messages', tokens: '43.2k', percent: '4.3%' },
      { category: 'Free space', tokens: '905.6k', percent: '90.6%' },
    ],
  };

  it('shows the chat’s latest /context, each category in its words, what it doesn’t count quieter', () => {
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={0.5} breakdown={breakdown} now={now} />));
    act(() => button().click());
    const rows = [...document.querySelectorAll('.chat-ring-part')];
    expect(rows.map(r => r.textContent)).toEqual(['System prompt3.1k · 0.3%', 'MCP tools (deferred)136.6k · 13.7%', 'Messages43.2k · 4.3%', 'Free space905.6k · 90.6%']);
    expect(rows.map(r => r.hasAttribute('data-muted'))).toEqual([false, true, false, true]);
    expect(pop()?.textContent).toContain("Claude's breakdown");
    expect(pop()?.textContent).toContain('From /context · 61.4k / 1m (6%)');
  });

  it("says the chat's cost includes its subagents' when it ran any, and not otherwise", () => {
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={0.0134} withSubagents sinceClearedUsd={0.01} now={now} />));
    act(() => button().click());
    expect(document.querySelector('.chat-ring-row-label')?.textContent).toBe('This chat · includes subagents · $0.01 since cleared');
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={0.0134} now={now} />));
    expect(document.querySelector('.chat-ring-row-label')?.textContent).toBe('This chat');
  });

  it('with the split, shows the main thread beside the total with subagents', () => {
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={1.34} withSubagents split={{ mainUsd: 0.86, totalUsd: 1.34 }} now={now} />));
    act(() => button().click());
    expect([...document.querySelectorAll('.chat-ring-row-label')].slice(0, 2).map(e => e.textContent)).toEqual(['This chat (main thread)', 'With subagents']);
    expect(document.querySelector('.chat-ring-cost-main b')?.textContent).toBe('$0.86');
    expect(document.querySelector('.chat-ring-cost-total b')?.textContent).toBe('$1.34');
    // Since cleared counts whole turns, subagents' included: it's on the total's row, not the main thread's.
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={1.34} withSubagents sinceClearedUsd={0.4} split={{ mainUsd: 0.86, totalUsd: 1.34 }} now={now} />));
    expect([...document.querySelectorAll('.chat-ring-row-label')].slice(0, 2).map(e => e.textContent)).toEqual(['This chat (main thread)', 'With subagents · $0.40 since cleared']);
    // No subagents' share to show (the two the same to the cent): the one row.
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={0.5} split={{ mainUsd: 0.5, totalUsd: 0.5 }} now={now} />));
    expect(document.querySelector('.chat-ring-cost-main')).toBeNull();
    expect(document.querySelector('.chat-ring-row-label')?.textContent).toBe('This chat');
  });

  it('says how to get one when the chat has none', () => {
    render(emptyUsage, 0.5);
    act(() => button().click());
    expect(document.querySelectorAll('.chat-ring-part')).toHaveLength(0);
    expect(pop()?.textContent).toContain("Type /context for Claude's breakdown");
  });

  it('shows the cost without the Claude hint in a Codex chat', () => {
    act(() => root.render(<ContextRing costUsd={0.5} claudeCode={false} now={now} />));
    act(() => button().click());
    expect(pop()?.textContent).toContain('$0.50');
    expect(pop()?.textContent).not.toContain('Claude');
  });
});

describe('ContextRing', () => {
  it('reopens an Ergo manual compact with the threshold of its own reading', () => {
    const model = 'us.amazon.ergo-1.0';
    const reading = { type: 'system', subtype: 'codex_context', model, window: 996_139, tokens: 45_000 };
    const user = { type: 'user', uuid: 'u1', message: { role: 'user', content: 'fixture' } };
    const at = '2026-12-03T09:00:00.000Z';
    const boundary = { type: 'context-compacted', uuid: 'compact', preTokens: 120_000, at };
    const records = [
      { turnId: 't1', sessionId: 'ergo', at: '2026-12-03T08:59:00.000Z', userUuid: 'u1', prompt: 'fixture', costUsd: null, durationMs: null, compactWindow: 250_000 },
      { turnId: 't2', sessionId: 'ergo', at, prompt: '/compact', costUsd: null, durationMs: null, compactWindow: 150_000 },
    ];
    const live = applyEvent(applyEvent(emptyChat, { type: 'turn-start', compact: true, compactWindow: 150_000 }), reading);
    const reopened = fromHistory([user, boundary, { ...reading, compactWindow: 150_000 }], 'ergo', null, records);
    const legacy = fromHistory([user, boundary, reading], 'ergo', null, records);
    for (const chat of [live, reopened, legacy]) {
      render(chat.usage!, 52);
      expect(button().getAttribute('aria-label')).toContain('30%');
      const ring = arc('context');
      expect(Number(ring?.getAttribute('stroke-dashoffset')) / Number(ring?.getAttribute('stroke-dasharray'))).toBeCloseTo(0.7);
    }
    act(() => button().click());
    expect(pop()?.textContent).toContain('45k of 150k tokens · 30%');

    const unknown = withKeptUsage(reopened, fromHistory([user, boundary], 'ergo', null, records));
    render(unknown.usage!);
    expect(button().getAttribute('aria-label')).not.toContain('%');

    const switched = applyEvent(reopened, { type: 'system', subtype: 'init', session_id: 'new-thread' });
    render(switched.usage!);
    expect(button().getAttribute('aria-label')).not.toContain('%');
  });

  it('is an empty track until Claude reports usage', () => {
    render(emptyUsage);
    expect(button().getAttribute('aria-label')).toBe('Context usage not known yet');
    // The arc is mounted at zero, faded out, so it can wind down and up.
    expect(arc('context')?.hasAttribute('data-empty')).toBe(true);
    act(() => button().click());
    expect(pop()?.textContent).toContain('Fills in with the next reply');
  });

  it('fills with the context, says it on hover, and a click shows the numbers and the cost', () => {
    render({ ...emptyUsage, contextTokens: 84_206, model: 'claude-opus-5-5', contextWindow: 200_000 }, 0.42);
    expect(button().getAttribute('aria-label')).toBe('Context 42% used');
    expect(arc('context')?.getAttribute('data-tone')).toBe('ok');
    // No plan usage reported, so no inner ring.
    expect(track('plan')).toBeNull();
    expect(pop()).toBeNull();
    // Hovering the ring is a glance: its label as a tooltip (pages/chat/Tooltips.tsx), not the popover.
    expect(button().getAttribute('data-tip')).toBe('Context 42% used');
    act(() => button().click());
    expect(pop()?.textContent).toContain('84.2k of 200k tokens · 42%');
    expect(pop()?.textContent).toContain('This chat$0.42');
    expect(pop()?.textContent).not.toContain('Plan usage');
  });

  it('shows the plan windows in an inner ring of their own, which turns with the fullest', () => {
    render({
      ...emptyUsage, contextTokens: 40_000,
      limits: {
        seven_day: { utilization: 0.93, resetsAt: new Date(2026, 9, 26, 9, 0).getTime(), status: 'allowed_warning' },
        five_hour: { utilization: 0.23, resetsAt: new Date(2026, 9, 23, 18, 40).getTime(), status: 'allowed' },
      },
    });
    expect(arc('context')?.getAttribute('data-tone')).toBe('ok');
    expect(arc('plan')?.getAttribute('data-tone')).toBe('danger');
    act(() => button().click());
    // The bars take their ring's colour: one for the context, one per window for the plan.
    expect(meters('context')).toHaveLength(1);
    expect(meters('plan').map(m => m.getAttribute('data-tone'))).toEqual(['ok', 'danger']);
    const text = pop()?.textContent ?? '';
    expect(text).toContain('Plan usage');
    expect(text.indexOf('5-hour window')).toBeLessThan(text.indexOf('7-day window'));
    expect(text).toContain('23%');
    expect(text).toContain('93%');
    expect(text).toMatch(/resets 6:40\sPM/);
  });

  it("shows no plan usage for an Enterprise seat's extra-usage window, until it nears its limit", () => {
    const overage = { utilization: null, resetsAt: new Date(2026, 10, 1, 0, 0).getTime(), status: 'allowed' };
    render({ ...emptyUsage, contextTokens: 84_206, model: 'claude-opus-5-5', limits: { overage } });
    act(() => button().click());
    expect(pop()?.textContent).toContain('84.2k of 1M tokens · 8%');
    expect(pop()?.textContent).not.toContain('Plan usage');
    expect(track('plan')).toBeNull();
    render({ ...emptyUsage, contextTokens: 84_206, model: 'claude-opus-5-5', limits: { overage: { ...overage, status: 'allowed_warning' } } });
    // Nothing to fill, so the inner ring's track says it instead.
    expect(arc('plan')?.hasAttribute('data-empty')).toBe(true);
    expect(track('plan')?.getAttribute('data-tone')).toBe('warn');
    expect(pop()?.textContent).toContain('Extra usageClose to the limit');
  });

  it("shows a seat's monthly spend with its amounts and reset", () => {
    render({
      ...emptyUsage, contextTokens: 84_206, model: 'claude-opus-5-5',
      limits: {
        overage: { utilization: null, resetsAt: new Date(2026, 10, 1, 0, 0).getTime(), status: 'allowed' },
        monthly_spend: { utilization: 0.1169, resetsAt: new Date(2026, 10, 1, 0, 0).getTime(), status: 'allowed', detail: '$818 of $7,000' },
      },
    });
    act(() => button().click());
    const text = pop()?.textContent ?? '';
    expect(text).toContain('Plan usage');
    expect(text).toContain('Monthly spend12%');
    expect(text).toMatch(/\$818 of \$7,000 · resets/);
    expect(text).not.toContain('Extra usage');
  });

  it('says a rejected window has hit its limit', () => {
    render({ ...emptyUsage, limits: { five_hour: { utilization: 1, resetsAt: null, status: 'rejected' } } });
    act(() => button().click());
    expect(pop()?.textContent).toContain('Limit reached');
  });

  // Escape goes to whatever has focus: the popover's dialog, once a click opened it.
  const escape = () => {
    const e = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => { (document.activeElement ?? document.body).dispatchEvent(e); });
    return e;
  };

  it('opens on a click and stays open, as a popover anchored to the ring', () => {
    render({ ...emptyUsage, contextTokens: 10_000 });
    act(() => button().click());
    expect(button().getAttribute('aria-expanded')).toBe('true');
    expect(pop()?.classList.contains('lp-theme')).toBe(true);
    expect(pop()?.querySelector('[role="dialog"]')?.getAttribute('aria-label')).toBe('Context and usage');
    // Moving the pointer off the ring (on its way to the popover's buttons) leaves it open.
    act(() => { document.querySelector('.chat-ring')!.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })); });
    expect(pop()).not.toBeNull();
  });

  // SdkChatView's Escape-to-stop stands down while any [role="dialog"] is open and when Escape was taken.
  it('is a dialog while open, and takes the Escape that closes it', async () => {
    render({ ...emptyUsage, contextTokens: 10_000 });
    act(() => button().click());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    // React Aria moves focus into the dialog on the next frame.
    await act(async () => { await new Promise(r => requestAnimationFrame(() => r(null))); });
    expect(escape().defaultPrevented).toBe(true);
    expect(pop()).toBeNull();
  });

  it('closes when the ring is clicked again', () => {
    render({ ...emptyUsage, contextTokens: 10_000 });
    act(() => button().click());
    expect(pop()).not.toBeNull();
    act(() => button().click());
    expect(pop()).toBeNull();
  });
});

describe('ContextRing: Compact, Clear and Resume', () => {
  const usage = { ...emptyUsage, contextTokens: 40_800, contextWindow: 1_000_000 };
  const ready = { enabled: true, reason: null };
  type Controls = NonNullable<React.ComponentProps<typeof ContextRing>['actions']>;
  const renderActions = (actions: Controls | null, extra: Partial<React.ComponentProps<typeof ContextRing>> = {}) =>
    act(() => root.render(<ContextRing usage={usage} costUsd={0.25} actions={actions} now={now} {...extra} />));
  const btn = (cls: string) => document.querySelector(`.${cls}`) as HTMLButtonElement | null;

  it('is not there when the session does not offer it', () => {
    renderActions(null);
    act(() => button().click());
    expect(document.querySelector('.chat-ring-actions')).toBeNull();
  });

  it('keeps focus in the popover when the pressed button disables itself, so Escape still closes it', () => {
    renderActions({ clear: ready, compact: ready, resume: false, onAction: () => {} });
    act(() => button().click());
    act(() => btn('chat-ring-compact')!.click());
    expect(document.activeElement?.getAttribute('role')).toBe('dialog');
  });

  it('runs each action on its first click, with no confirm', () => {
    const ran: string[] = [];
    renderActions({ clear: ready, compact: ready, resume: false, onAction: a => ran.push(a) });
    act(() => button().click());
    act(() => btn('chat-ring-compact')!.click());
    act(() => btn('chat-ring-clear')!.click());
    expect(ran).toEqual(['compact', 'clear']);
    expect(btn('chat-ring-resume')).toBeNull();
  });

  it('offers Resume previous context after a clear', () => {
    const ran: string[] = [];
    renderActions({ clear: { enabled: false, reason: 'Context is already clear.' }, compact: { enabled: false, reason: 'Nothing to compact yet.' }, resume: true, onAction: a => ran.push(a) });
    act(() => button().click());
    act(() => btn('chat-ring-resume')!.click());
    expect(ran).toEqual(['resume']);
    expect(btn('chat-ring-clear')!.getAttribute('data-tip')).toBe('Context is already clear.');
  });

  it('shows a disabled action\'s reason in the simple UI\'s tooltip, though the popover is portalled out of .chat-root (Devin, #2297)', async () => {
    const why = { enabled: false, reason: 'Wait for Claude to finish, or stop it, first.' };
    act(() => root.render(<div className="chat-root"><ContextRing usage={usage} costUsd={0.25} actions={{ clear: ready, compact: why, resume: false, onAction: () => {} }} now={now} /><Tooltips /></div>));
    act(() => button().click());
    expect(btn('chat-ring-compact')!.closest('.chat-root')).toBeNull();
    await act(async () => {
      btn('chat-ring-compact')!.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      await new Promise(r => setTimeout(r, 700));
    });
    expect(document.querySelector('.chat-tip')?.textContent).toBe(why.reason);
  });

  it('is short labels on LaunchPad\'s small buttons, the explanation and any reason in the tooltip, no text beside them', () => {
    const why = { enabled: false, reason: 'Wait for Claude to finish, or stop it, first.' };
    renderActions({ clear: ready, compact: why, resume: false, onAction: () => {} });
    act(() => button().click());
    const buttons = [...document.querySelectorAll('.chat-ring-actions button')] as HTMLButtonElement[];
    expect(buttons.map(b => b.textContent)).toEqual(['Compact now', 'Clear']);
    // LaunchPad's Button, not the hand-rolled btn-tiny, inside the LaunchPad theme's scope.
    expect(buttons.some(b => b.classList.contains('btn-tiny'))).toBe(false);
    expect(document.querySelector('.chat-ring-actions')!.classList.contains('lp-theme')).toBe(true);
    expect(btn('chat-ring-compact')!.disabled).toBe(true);
    expect(btn('chat-ring-compact')!.getAttribute('data-tip')).toBe(why.reason);
    expect(btn('chat-ring-clear')!.getAttribute('data-tip')).toMatch(/empty context/);
    // Portalled out of .chat-root, the popover opts its buttons into the chat's tooltips (pages/chat/Tooltips.tsx).
    expect(btn('chat-ring-compact')!.closest('.chat-root')).toBeNull();
    expect(btn('chat-ring-compact')!.closest('[data-tips]')).not.toBeNull();
    expect(document.querySelector('.chat-ring-actions')!.textContent).toBe('Compact nowClear');
  });

  it('keeps one layout: the meter is there before Claude reports, and a compaction says one line', () => {
    renderActions(null, { usage: { ...emptyUsage }, compactedFrom: 163_152 });
    act(() => button().click());
    expect(document.querySelector('.chat-ring-sub')!.textContent).toBe('Compacted from 163k tokens');
    expect(meters('context')).toHaveLength(1);
  });

  it('keeps its labels while an action is on its way, and disables the row', () => {
    renderActions({ clear: ready, compact: ready, resume: false, busy: 'compact', onAction: () => {} });
    act(() => button().click());
    expect(btn('chat-ring-compact')!.textContent).toBe('Compact now');
    expect(btn('chat-ring-clear')!.disabled).toBe(true);
    expect(document.querySelector('.chat-ring-actions')!.getAttribute('aria-busy')).toBe('true');
  });

  it('keeps the arc mounted at zero, faded, so a clear winds it down', () => {
    renderActions(null, { usage: { ...emptyUsage } });
    expect(arc('context')?.hasAttribute('data-empty')).toBe(true);
    renderActions(null);
    expect(arc('context')?.hasAttribute('data-empty')).toBe(false);
  });
});

describe('ContextRing: cost rows', () => {
  it('shows the chat total, and a smaller since-cleared figure only after a clear', () => {
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={0.5} now={now} />));
    act(() => button().click());
    expect(pop()?.textContent).toContain('This chat$0.50');
    expect(pop()?.textContent).not.toContain('Since cleared');
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={0.5} sinceClearedUsd={0.1} now={now} />));
    // The same row, so the popover does not grow on a clear.
    expect(document.querySelectorAll('.chat-ring-row')).toHaveLength(1);
    expect(document.querySelector('.chat-ring-row')?.textContent).toBe('This chat · $0.10 since cleared$0.50');
  });
});

describe('ContextRing: every row stays one line (Bugbot #738)', () => {
  it('gives the cost label its full text as a tooltip, for when the popover cuts it short', () => {
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={1234.56} sinceClearedUsd={123.45} now={now} />));
    act(() => button().click());
    const label = document.querySelector('.chat-ring-row .chat-ring-row-label') as HTMLElement | null;
    expect(label?.textContent).toBe('This chat · $123.45 since cleared');
    expect(label?.title).toBe('This chat · $123.45 since cleared');
    expect(document.querySelector('.chat-ring-row b')?.textContent).toBe('$1234.56');
  });
});

describe('ContextRing: two looks only, enabled or disabled (review on #738)', () => {
  const ready = { enabled: true, reason: null };
  const renderActions = (actions: React.ComponentProps<typeof ContextRing>['actions']) =>
    act(() => root.render(<ContextRing usage={{ ...emptyUsage, contextTokens: 40_000 }} costUsd={0.25} actions={actions} now={now} />));
  const labels = () => [...document.querySelectorAll('.chat-ring-actions button')].map(b => b.textContent);

  it('puts Resume last, so Compact and Clear never move when it comes or goes', () => {
    renderActions({ clear: ready, compact: ready, resume: true, onAction: () => {} });
    act(() => button().click());
    expect(labels()).toEqual(['Compact now', 'Clear', 'Resume']);
  });

  it('hides Resume while another action is on its way, instead of a disabled Resume', () => {
    renderActions({ clear: ready, compact: ready, resume: true, busy: 'clear', onAction: () => {} });
    act(() => button().click());
    expect(labels()).toEqual(['Compact now', 'Clear']);
  });

  it('hides an action the chat can never do', () => {
    renderActions({ clear: ready, compact: null, resume: false, onAction: () => {} });
    act(() => button().click());
    expect(labels()).toEqual(['Clear']);
    renderActions({ clear: null, compact: null, resume: false, onAction: () => {} });
    expect(document.querySelector('.chat-ring-actions')).toBeNull();
  });
});

describe('ContextRing: Usage', () => {
  const session = { turns: 3, counted: 3, tokens: { input: 12, output: 4100, cacheRead: 1_250_000, cacheWrite: 98_000 }, cacheHit: 93, lastTurnUsd: 0.31, unpriced: null };
  const cells = () => [...document.querySelectorAll('.chat-ring-cell')].map(c => c.textContent);

  it('shows the turns and their tokens in a grid, then the chat’s cost and the last turn’s', () => {
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={4.12} session={session} now={now} />));
    act(() => button().click());
    expect(pop()?.textContent).toContain('Usage');
    expect(cells()).toEqual(['Turns3', 'Cache hit93%', 'Input12', 'Output4.1k', 'Cache read1.3M', 'Cache write98k']);
    expect(pop()?.textContent).toContain('This chat$4.12');
    expect(document.querySelector('.chat-ring-last')?.textContent).toBe('Last turn$0.31');
  });

  it('says whose tokens they are: some turns’ only, or the main thread’s', () => {
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={4.12} withSubagents session={{ ...session, counted: 2 }} now={now} />));
    act(() => button().click());
    expect(pop()?.textContent).toContain('Tokens from 2 of 3 turns · main thread only');
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={4.12} session={{ ...session, counted: 0, cacheHit: null }} now={now} />));
    expect(cells()).toEqual(['Turns3', 'Cache hit—', 'Input—', 'Output—', 'Cache read—', 'Cache write—']);
    expect(pop()?.textContent).toContain('Tokens from the next turn on');
  });

  it('shows no dollars for a chat Claude Code can’t price, and says why', () => {
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={9.99} session={{ ...session, lastTurnUsd: null, unpriced: 'No cost for Fireworks models: Claude Code only guesses their price' }} now={now} />));
    act(() => button().click());
    expect(pop()?.textContent).not.toContain('$');
    expect(document.querySelector('.chat-ring-unpriced')?.textContent).toContain('Fireworks');
  });

  it('labels Ergo estimates for both the latest turn and the chat total', () => {
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={0.030264256} now={now}
      session={{ ...session, lastTurnUsd: 0.015132128, lastTurnEstimated: true, estimated: true, unpriced: 'Some Amazon Ergo turns have no estimate' }} />));
    act(() => button().click());
    expect(pop()?.textContent).toContain('This chat (includes estimates)≈$0.03');
    expect(pop()?.textContent).toContain('Last turn≈$0.02');
    expect(pop()?.textContent).toContain('Some Amazon Ergo turns have no estimate');
  });
});

describe('ContextRing: when Claude compacts by itself', () => {
  const usage = { ...emptyUsage, contextTokens: 84_206, model: 'claude-opus-5-5', contextWindow: 1_000_000 };
  const line = () => document.querySelector('.chat-ring-autocompact')?.textContent ?? null;

  it("says where Claude compacts this chat, at the ring's compact-at value", () => {
    act(() => root.render(<ContextRing usage={usage} costUsd={0.4} autoCompacts now={now} />));
    act(() => button().click());
    expect(line()).toBe('Claude compacts this chat on its own near 1M');
  });

  it("names the model's window when the box compacts sooner, in place of the old note", () => {
    act(() => root.render(<ContextRing usage={{ ...usage, compactWindow: 200_000 }} costUsd={0.4} autoCompacts now={now} />));
    act(() => button().click());
    expect(line()).toBe("Claude compacts this chat on its own near 200k, before the model's 1M window fills");
    expect(pop()?.textContent).not.toContain('Compacts at');
  });

  it('says nothing before the first reply, nor for another engine, which keeps the old note', () => {
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={null} autoCompacts now={now} />));
    act(() => button().click());
    expect(line()).toBeNull();
    act(() => root.render(<ContextRing usage={{ ...usage, compactWindow: 200_000 }} costUsd={0.4} now={now} />));
    expect(line()).toBeNull();
    expect(pop()?.textContent).toContain("Compacts at 200k · the model's window is 1M");
  });
});

describe('ContextRing: Breakdown after each reply', () => {
  const reading = {
    model: 'claude-haiku-5-5', totalTokens: 19688, maxTokens: 1000000,
    categories: [
      { id: 'system_prompt', name: 'System prompt', tokens: 3278, kind: 'used' },
      { id: 'messages', name: 'Messages', tokens: 4020, kind: 'used' },
      { id: 'mcp_tools_deferred', name: 'MCP tools (deferred)', tokens: 2313, kind: 'deferred' },
      { id: 'free_space', name: 'Free space', tokens: 992702, kind: 'free' },
    ],
  };

  it('draws the window as a stacked bar and a row per category, ahead of a /context answer', () => {
    const breakdown = { model: null, tokens: null, categories: [{ category: 'Old', tokens: '1k', percent: '1%' }] };
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={0.5} reading={reading} breakdown={breakdown} now={now} />));
    act(() => button().click());
    expect(pop()?.textContent).toContain('Breakdown19.7k of 1M · after the last reply');
    expect([...document.querySelectorAll('.chat-ring-stack i')].map(i => i.getAttribute('data-tone'))).toEqual(['messages', 'system', 'free']);
    expect([...document.querySelectorAll('.chat-ring-part')].map(r => r.textContent)).toEqual(['Messages4k · 0.4%', 'System prompt3.3k · 0.3%', 'Free space993k · 99.3%']);
    expect(pop()?.textContent).toContain('2.3k of tools deferred until searched for');
    expect(pop()?.textContent).not.toContain('Old');
  });

  it('says a Codex chat has no breakdown, rather than leaving a blank', () => {
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={null} codex now={now} />));
    act(() => button().click());
    expect(pop()?.textContent).toContain('Codex reports how full the context is, not what fills it');
  });

  it('shows Codex\'s line, not the breakdown Claude made before a switch to Codex (Devin, #2298)', () => {
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={0.5} reading={reading} codex now={now} />));
    act(() => button().click());
    expect(pop()?.textContent).toContain('Codex reports how full the context is, not what fills it');
    expect(document.querySelector('.chat-ring-stack')).toBeNull();
  });

  it('keeps /context in the hint before the first reading: an older box never sends one (Devin, #2298)', () => {
    act(() => root.render(<ContextRing usage={emptyUsage} costUsd={0.5} autoBreakdown now={now} />));
    act(() => button().click());
    expect(pop()?.textContent).toContain("Claude's breakdown fills in after the next reply, or type /context");
  });
});

describe('ContextRing: Hand off… (chat-handoff-ui-enabled)', () => {
  const usage = { ...emptyUsage, contextTokens: 40_800, contextWindow: 1_000_000 };
  const ready = { enabled: true, reason: null };
  const open = (actions: React.ComponentProps<typeof ContextRing>['actions']) => {
    act(() => root.render(<ContextRing usage={usage} costUsd={0.25} actions={actions} now={now} />));
    act(() => button().click());
  };
  const handoffBtn = () => document.querySelector('.chat-ring-handoff') as HTMLButtonElement | null;

  it('sits after Clear with the line on when to use it, and opens the dialog as the popover closes', async () => {
    let opened = 0;
    open({ clear: ready, compact: ready, resume: false, onAction: () => {}, handoff: ready, onHandoff: () => { opened++; } });
    expect([...document.querySelectorAll('.chat-ring-actions button')].map(b => b.textContent)).toEqual(['Compact now', 'Clear', 'Hand off…']);
    expect(document.querySelector('.chat-ring-handoff-when')?.textContent).toMatch(/^Compact keeps going here on a summary\. Hand off has the agent write a handoff first/);
    expect(handoffBtn()!.getAttribute('data-tip')).toMatch(/write a handoff/);
    await act(async () => { handoffBtn()!.click(); });
    expect(opened).toBe(1);
    expect(pop()).toBeNull();
  });

  it('holds Compact and Clear while a handoff is on its way (Bugbot, #2323)', () => {
    open({ clear: ready, compact: ready, resume: false, busy: 'handoff', onAction: () => {}, handoff: ready, onHandoff: () => {} });
    const named = (t: string) => [...document.querySelectorAll('.chat-ring-actions button')].find(b => b.textContent === t) as HTMLButtonElement;
    expect([named('Compact now').disabled, named('Clear').disabled, named('Hand off…').disabled]).toEqual([true, true, true]);
  });

  it('is disabled with its reason, and not there where the chat never can', () => {
    open({ clear: ready, compact: ready, resume: false, onAction: () => {}, handoff: { enabled: false, reason: 'Nothing to hand off yet.' }, onHandoff: () => {} });
    expect(handoffBtn()!.disabled).toBe(true);
    expect(handoffBtn()!.getAttribute('data-tip')).toBe('Nothing to hand off yet.');
    act(() => button().click());
    open({ clear: ready, compact: ready, resume: false, onAction: () => {} });
    expect(handoffBtn()).toBeNull();
    expect(document.querySelector('.chat-ring-handoff-when')).toBeNull();
  });
});
