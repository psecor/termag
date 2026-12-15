// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolItem } from '../../chat/toolRuns';
import { stampParts } from '../../chat/chatTimes';
import type { ChatItem } from '../../chat/sdkChat';
import { MessageStamp, ReplyMeta, replyStamp, RunTime, ToolTime, userStamp } from './ChatTimes';
import { ToolCard } from './ToolCards';

// The stamp's midnight timer wakes on the *browser's* local midnight (`wakeNextMidnight`, ChatTimes.tsx): the zone
// `viewerTimeZone` reports in production. Its tests below have the viewer in Los Angeles (the Intl mock), so run this
// file's host there too. Otherwise the timer would key off the runner's (say UTC) midnight and a loose advance would
// hide a stamp that rereads its date hours late.
process.env.TZ = 'America/Los_Angeles';

function bash(id: string, over: Partial<ToolItem> = {}): ToolItem {
  return { kind: 'tool', key: `tool:${id}`, id, name: 'Bash', input: { command: 'make', description: 'Build' }, inputJson: '', result: 'ok', isError: false, done: true, ...over };
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // Not Intl: the fake timers' own Intl would hide the viewer's zone below.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  // The viewer is in Los Angeles; it is 28 Oct 2026, 18:20 there.
  vi.setSystemTime(new Date('2026-10-29T01:20:00Z'));
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ timeZone: 'America/Los_Angeles' } as Intl.ResolvedDateTimeFormatOptions);
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const render = (el: React.ReactElement) => act(() => root.render(el));
const time = (sel: string) => host.querySelector<HTMLElement>(`${sel} time`);

// The stamp is in the browser's locale, which is the test machine's here: compare with the same formatter.
const stampText = (iso: string) => { const p = stampParts(iso)!; return `${p.date}, ${p.time}`; };
const text = (iso: string) => ({ kind: 'text' as const, key: `t:${iso}`, text: 'hi', streaming: false, at: iso });

describe('ReplyMeta', () => {
  it('opens with the reply’s stamp, a tab stop with its full time on hover, then the cost', () => {
    const cost = { costUsd: 0.14, durationMs: 9000, endedAt: '2026-10-29T01:14:05.120Z' };
    render(<ReplyMeta cost={cost} stamp={replyStamp([text('2026-10-29T01:13:56Z')], cost.endedAt)} />);
    expect(host.querySelector('.sdk-reply-meta')!.textContent).toBe(`${stampText('2026-10-29T01:13:56Z')} · $0.14 · 9s`);
    const t = time('.sdk-reply-meta')!;
    expect(t.className).toBe('sdk-stamp');
    expect(t.getAttribute('dateTime')).toBe('2026-10-29T01:13:56Z');
    expect(t.tabIndex).toBe(0);
    // The end the footnote showed before is in the hover, so the reply has one time on screen.
    expect(t.dataset.tip).toMatch(/^Started .*\nEnded /);
    expect(host.querySelectorAll('time')).toHaveLength(1);
  });

  it('is the cost alone without a stamp (an older record with no time), and nothing with nothing known', () => {
    render(<ReplyMeta cost={{ costUsd: 0.14, durationMs: 9000 }} stamp={null} />);
    expect(host.querySelector('.sdk-reply-meta')!.textContent).toBe('$0.14 · 9s');
    expect(host.querySelector('time')).toBeNull();
    render(<ReplyMeta cost={{ costUsd: null, durationMs: null }} />);
    expect(host.querySelector('.sdk-reply-meta')).toBeNull();
  });

  it('is the stamp alone for a reply with a time and no cost', () => {
    render(<ReplyMeta cost={undefined} stamp={replyStamp([text('2026-10-29T01:13:56Z')], null)} />);
    expect(host.querySelector('.sdk-reply-meta')!.textContent).toBe(stampText('2026-10-29T01:13:56Z'));
    expect(host.querySelector('.sdk-reply-meta-sep')).toBeNull();
  });

  it('names the model a Fireworks turn ran on, from its own record, with the full id on hover', () => {
    const cost = { costUsd: null, durationMs: 9000, model: 'accounts/fireworks/models/glm-5p3-flash', tokens: { input: 10_000, output: 5_000, cacheRead: 0, cacheWrite: 0 } };
    render(<ReplyMeta cost={cost} stamp={replyStamp([text('2026-10-29T01:13:56Z')], null)} prices={[{ model: 'glm-5p3-flash', input: 1, cacheRead: 0, cacheWrite: 0, output: 2 }]} />);
    expect(host.querySelector('.sdk-reply-meta')!.textContent).toBe(`${stampText('2026-10-29T01:13:56Z')} · glm-5p3-flash · ≈$0.02 · 9s`);
    const model = host.querySelector<HTMLElement>('.sdk-reply-model')!;
    expect(model.getAttribute('data-tip')).toBe('This turn ran on accounts/fireworks/models/glm-5p3-flash');
    // Not a tab stop: a transcript's every reply would add one (vadim-korolik's review on #2750).
    expect(model.tabIndex).toBe(-1);
  });

  it('prices an engine-unpriced Fireworks turn from its tokens, and names it only when its record says a Fireworks model', () => {
    const cost = { costUsd: null, durationMs: 9000, model: 'glm-5p3-flash', tokens: { input: 10_000, output: 5_000, cacheRead: 0, cacheWrite: 0 } };
    const rows = [{ model: 'glm-5p3-flash', input: 1, cacheRead: 0, cacheWrite: 0, output: 2 }];
    render(<ReplyMeta cost={cost} stamp={null} prices={rows} />);
    // Auto's pick is bare: the price row is what tells it from another engine's bare id, and prices it.
    expect(host.querySelector('.sdk-reply-meta')!.textContent).toBe('glm-5p3-flash · ≈$0.02 · 9s');
    // Without the rows it is no known serving model: the footnote keeps the time alone.
    render(<ReplyMeta cost={cost} stamp={null} />);
    expect(host.querySelector('.sdk-reply-meta')!.textContent).toBe('9s');
    // A full Fireworks id is Fireworks' by its shape, so it names its model even before the rows are in.
    render(<ReplyMeta cost={{ ...cost, model: 'accounts/fireworks/models/glm-5p3-flash' }} stamp={null} />);
    expect(host.querySelector('.sdk-reply-meta')!.textContent).toBe('glm-5p3-flash · 9s');
    // A model no row knows is never assumed to be one of Fireworks'...
    render(<ReplyMeta cost={{ ...cost, model: 'mystery-model' }} stamp={null} prices={rows} />);
    expect(host.querySelector('.sdk-reply-meta')!.textContent).toBe('9s');
    // ...unless the turn's record says Auto picked it: Auto can route to a model the rate table has no row for.
    render(<ReplyMeta cost={{ ...cost, model: 'claude-opus-5-5', requestedModel: 'auto' }} stamp={null} prices={rows} />);
    expect(host.querySelector('.sdk-reply-meta')!.textContent).toBe('claude-opus-5-5 · 9s');
    // Only the gateway's unpriced turns: an engine-priced turn names no serving model.
    render(<ReplyMeta cost={{ costUsd: 0.14, durationMs: 9000, model: 'glm-5p3-flash' }} stamp={null} prices={rows} />);
    expect(host.querySelector('.sdk-reply-meta')!.textContent).toBe('$0.14 · 9s');
    // A record that only echoed the router names no pick.
    render(<ReplyMeta cost={{ ...cost, model: 'auto-us' }} stamp={null} prices={rows} />);
    expect(host.querySelector('.sdk-reply-meta')!.textContent).toBe('9s');
  });

  it('leads with no separator when the stamp it would open with draws nothing', () => {
    // A stamp that doesn't parse renders no time: the footnote must not start with a dangling " · ".
    render(<ReplyMeta cost={{ costUsd: 0.14, durationMs: 9000 }} stamp={{ at: 'not a time', tip: 'Ended ?' }} />);
    expect(host.querySelector('.sdk-reply-meta')!.textContent).toBe('$0.14 · 9s');
    expect(host.querySelector('.sdk-reply-meta-sep')).toBeNull();
  });
});

describe('replyStamp', () => {
  const tool = (over: Partial<ToolItem>) => bash('a', over);
  it('is when the reply began: its first item with a time of its own', () => {
    expect(replyStamp([tool({ startedAt: '2026-10-29T01:10:00Z' }), text('2026-10-29T01:12:00Z')], '2026-10-29T01:14:00Z')?.at).toBe('2026-10-29T01:10:00Z');
    expect(replyStamp([{ kind: 'text', key: 'x', text: 'streaming', streaming: true }, text('2026-10-29T01:12:00Z')], null)?.at).toBe('2026-10-29T01:12:00Z');
  });

  it('never takes a guessed start, and falls back to the turn’s end, said as the end', () => {
    const s = replyStamp([tool({ startedAt: '2026-10-29T01:10:00Z', startGuessed: true })], '2026-10-29T01:14:05Z');
    expect(s?.at).toBe('2026-10-29T01:14:05Z');
    expect(s?.tip).toMatch(/^Ended /);
  });

  it('is none with no time at all, or one that doesn’t parse', () => {
    expect(replyStamp([{ kind: 'text', key: 'x', text: 'hi', streaming: false }], null)).toBeNull();
    expect(replyStamp([], 'not a time')).toBeNull();
  });
});

describe('userStamp and MessageStamp', () => {
  const user = (over: Partial<Extract<ChatItem, { kind: 'user' }>>) => ({ kind: 'user' as const, key: 'u', text: 'hi', ...over });
  it('is when the message was sent, and none for one still pending or with no time', () => {
    expect(userStamp(user({ at: '2026-10-29T01:13:00Z' }))?.tip).toMatch(/^Sent /);
    expect(userStamp(user({ at: '2026-10-29T01:13:00Z', pending: true }))).toBeNull();
    expect(userStamp(user({}))).toBeNull();
  });

  it('draws the date and the time as parts a narrow pane can stack, with the date even today', () => {
    render(<MessageStamp stamp={{ at: '2026-10-29T01:13:00Z', tip: 'Sent then' }} />);
    const t = host.querySelector<HTMLElement>('time.sdk-stamp')!;
    expect(t.querySelector('.sdk-stamp-date')!.textContent).toBe(stampParts('2026-10-29T01:13:00Z')!.date);
    expect(t.querySelector('.sdk-stamp-date')!.textContent).not.toBe('');
    expect(t.textContent).toBe(stampText('2026-10-29T01:13:00Z'));
    expect(t.dataset.tip).toBe('Sent then');
  });

  it('adds the year when an open chat passes New Year, without a hover or any other rerender', () => {
    // 23:30 on 31 Dec 2026 in Los Angeles; the message is from 20 Dec, so it is still this year's and carries no year.
    vi.setSystemTime(new Date('2027-01-01T07:30:00Z'));
    render(<MessageStamp stamp={{ at: '2026-12-20T20:00:00Z', tip: 'Sent then' }} />);
    const date = () => host.querySelector('.sdk-stamp-date')!.textContent!;
    expect(date()).not.toContain('2026');
    // The stamp's own midnight timer wakes it at the viewer's next local midnight (30 minutes away: 23:30 -> 00:00),
    // so advancing to a minute before it must still show no year, and crossing it by a minute must.
    act(() => { vi.advanceTimersByTime(29 * 60_000); });
    expect(date()).not.toContain('2026');
    act(() => { vi.advanceTimersByTime(2 * 60_000); });
    expect(date()).toContain('2026');
  });
});

describe('ToolTime', () => {
  it('counts a running call live, ticking without a re-render from above', () => {
    render(<ToolCard item={bash('t1', { done: false, result: null, startedAt: '2026-10-29T01:19:48Z' })} />);
    const live = host.querySelector<HTMLElement>('.sdk-tool-time')!;
    expect(live.hasAttribute('data-live')).toBe(true);
    expect(live.textContent).toBe('running 12s');
    act(() => { vi.advanceTimersByTime(3000); });
    expect(host.querySelector('.sdk-tool-time')!.textContent).toBe('running 15s');
    act(() => { vi.advanceTimersByTime(12 * 60_000); });
    expect(host.querySelector('.sdk-tool-time')!.textContent).toBe('running 12m');
    expect(time('.sdk-tool-time')!.dataset.tip).toBe('Started 28 Oct 2026, 18:19:48 PDT');
  });

  it('sits inside the head row, so it takes no room of its own', () => {
    render(<ToolCard item={bash('t1', { done: false, result: null, startedAt: '2026-10-29T01:19:48Z' })} />);
    expect(host.querySelector('.sdk-tool-head .sdk-tool-time')).not.toBeNull();
  });

  it('shows a finished call’s duration and end, hover only (no data-live)', () => {
    render(<ToolTime item={bash('t1', { startedAt: '2026-10-29T01:02:11Z', endedAt: '2026-10-29T01:14:05Z' })} />);
    const el = host.querySelector<HTMLElement>('.sdk-tool-time')!;
    expect(el.hasAttribute('data-live')).toBe(false);
    expect(el.textContent).toBe('11m 54s · 18:14');
    expect(time('.sdk-tool-time')!.dataset.tip).toBe('Ended 28 Oct 2026, 18:14:05 PDT, after 11m 54s');
  });

  it('says "about" for a time taken from the nearest event, and shows only the end without a start', () => {
    render(<ToolTime item={bash('t1', { endedAt: '2026-10-29T01:14:05Z', endGuessed: true })} />);
    expect(host.querySelector('.sdk-tool-time')!.textContent).toBe('18:14');
    expect(time('.sdk-tool-time')!.dataset.tip).toBe('Ended about 28 Oct 2026, 18:14:05 PDT');
  });

  it('shows nothing for a call with no times at all', () => {
    render(<ToolTime item={bash('t1')} />);
    expect(host.innerHTML).toBe('');
    render(<ToolTime item={bash('t1', { done: false, result: null })} />);
    expect(host.innerHTML).toBe('');
  });

  it('counts a background call while its task runs, then shows only its start', () => {
    const start = '2026-10-29T01:15:00Z';
    render(<ToolTime item={bash('t1', { background: 'running', startedAt: start, endedAt: '2026-10-29T01:15:01Z' })} />);
    expect(host.querySelector('.sdk-tool-time')!.textContent).toBe('running 5m');
    render(<ToolTime item={bash('t1', { background: 'done', startedAt: start, endedAt: '2026-10-29T01:15:01Z' })} />);
    expect(host.querySelector('.sdk-tool-time')!.textContent).toBe('started 18:15');
  });
});

describe('RunTime', () => {
  it('shows a finished run’s span and total, the full span on hover', () => {
    render(<RunTime tools={[
      bash('a', { startedAt: '2026-10-29T01:02:11Z', endedAt: '2026-10-29T01:05:00Z' }),
      bash('b', { startedAt: '2026-10-29T01:05:01Z', endedAt: '2026-10-29T01:14:05Z' }),
    ]} />);
    expect(host.querySelector('.sdk-run-time')!.textContent).toBe('18:02–18:14 · 11m 54s');
    expect(time('.sdk-run-time')!.dataset.tip).toBe('28 Oct 2026, 18:02:11 – 18:14:05 PDT, 11m 54s in all');
  });

  it('claims no end for a run with a call sent to the background: its endedAt is when it was sent, not when its task ended (Bugbot #893)', () => {
    render(<RunTime tools={[
      bash('a', { startedAt: '2026-10-29T01:02:11Z', endedAt: '2026-10-29T01:02:12Z', background: 'done' }),
      bash('b', { startedAt: '2026-10-29T01:02:13Z', endedAt: '2026-10-29T01:02:20Z' }),
    ]} />);
    expect(host.querySelector('.sdk-run-time')!.textContent).toBe('started 18:02');
    expect(time('.sdk-run-time')!.dataset.tip).toBe('Started 28 Oct 2026, 18:02:11 PDT');
  });

  it('says since when for a run still going, and nothing for a run with no times', () => {
    render(<RunTime tools={[bash('a', { startedAt: '2026-10-29T01:02:11Z', endedAt: '2026-10-29T01:05:00Z' }), bash('b', { done: false, result: null })]} />);
    expect(host.querySelector('.sdk-run-time')!.textContent).toBe('since 18:02');
    render(<RunTime tools={[bash('a'), bash('b')]} />);
    expect(host.innerHTML).toBe('');
  });
});
