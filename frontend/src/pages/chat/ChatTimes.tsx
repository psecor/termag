// When things happened, in an SDK chat's transcript (chat/chatTimes.ts): a
// message's and a reply's stamp ("Nov 24, 6:31 PM") beside it, a reply's cost,
// a tool call's duration and end, a run's span, all muted and shown on hover or
// focus, with the full timestamp and its zone on hover over the time. The one thing always shown is a running call's live counter.
// The full timestamp is the chat's own hover bubble (`data-tip`, Tooltips.tsx),
// as for the transcript's other hover text: a time is not a control, and a
// call's sits inside its head button, where no LaunchPad trigger can go.
import React, { useEffect, useState } from 'react';
import { formatElapsed, fullSpan, fullTime, shortSpan, shortTime, spanText, fullStamp, stampClock, stampLayoutFor, stampParts, timeMs, type StampLayout } from '../../chat/chatTimes';
import { turnMeta, turnServingModel, type ChatItem, type TurnCost } from '../../chat/sdkChat';
import type { ModelPrices } from '../../chat/sessionUsage';
import type { ToolItem } from '../../chat/toolRuns';

/** The time now, ticking every `every` ms while `on`: a running call's counter. */
export function useNow(on: boolean, every = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [on, every]);
  return now;
}

/**
 * A call's or a run's time with its full timestamp on hover. Not a tab stop: it is inside its head button, which
 * keyboard focus already reaches (a message's and a reply's own time is MessageStamp's, which is one).
 */
function TimeTip({ iso, tip, children }: { iso: string; tip: string; children: React.ReactNode }) {
  return <time className="sdk-time-at" dateTime={iso} data-tip={tip}>{children}</time>;
}

const about = (guessed: boolean | undefined) => (guessed ? 'about ' : '');

const sameDay = (a: string, b: string) => stampParts(a)?.date === stampParts(b)?.date;

/** When a message was sent or a reply began, for its stamp, and what its full-time hover says. */
export interface Stamp { at: string; tip: string }

/** A message's stamp: when it was sent (its item's own `at`), or none. */
export function userStamp(item: Extract<ChatItem, { kind: 'user' }>): Stamp | null {
  if (item.pending || !item.at || timeMs(item.at) == null) return null;
  return { at: item.at, tip: `Sent ${fullStamp(item.at)}` };
}

/** replyStamp's inputs, without formatting: when it began (or, for a record with no item time, when it ended). */
export function replyStampTimes(items: readonly ChatItem[], endedAt: string | null | undefined): { at: string; end: string | null; began: boolean } | null {
  const end = endedAt && timeMs(endedAt) != null ? endedAt : null;
  for (const it of items) {
    const start = it.kind === 'text' ? it.at : it.kind === 'tool' && !it.startGuessed ? it.startedAt : null;
    if (start && timeMs(start) != null) return { at: start, end, began: true };
  }
  return end ? { at: end, end, began: false } : null;
}

/**
 * A reply's stamp: when it began, the first of its items with a time of its own (a text's line, a call's start,
 * never a guessed one), else, for a record with none (an older box's turn, a provider whose lines carry no time),
 * when its turn ended. Never a guess, so a reply with neither has no stamp.
 */
export function replyStamp(items: readonly ChatItem[], endedAt: string | null | undefined): Stamp | null {
  const t = replyStampTimes(items, endedAt);
  if (!t) return null;
  if (!t.began) return { at: t.at, tip: `Ended ${fullStamp(t.at)}` };
  return { at: t.at, tip: `Started ${fullStamp(t.at)}${t.end ? `\nEnded ${sameDay(t.at, t.end) ? stampClock(t.end) : fullStamp(t.end)}` : ''}` };
}

/**
 * Rerenders every stamp at the viewer's next local midnight, and again each midnight: stampParts decides whether the
 * year joins the date by the current date, so a chat left open across New Year would keep a December message's year
 * off, and nothing rerenders a quiet stamp on hover. One timer for all of them, and none while no stamp is mounted.
 * In the browser the local zone is the one stampParts formats in (chat/chatTimes.ts viewerTimeZone).
 */
const dayRerenders = new Set<() => void>();
let dayVersion = 0;
let dayTimer: ReturnType<typeof setTimeout> | undefined;
function wakeNextMidnight() {
  if (dayTimer != null) return;
  const next = new Date();
  next.setHours(24, 0, 0, 0);
  dayTimer = setTimeout(() => {
    dayTimer = undefined;
    dayVersion += 1;
    for (const rerender of dayRerenders) rerender();
    wakeNextMidnight();
  }, Math.max(1000, next.getTime() - Date.now()));
}
function subscribeDay(rerender: () => void): () => void {
  dayRerenders.add(rerender);
  wakeNextMidnight();
  return () => {
    dayRerenders.delete(rerender);
    if (dayRerenders.size === 0 && dayTimer != null) { clearTimeout(dayTimer); dayTimer = undefined; }
  };
}
const readDay = () => dayVersion;
function useDayTick(): number { return React.useSyncExternalStore(subscribeDay, readDay, readDay); }

/**
 * A message's or a reply's muted stamp, "Nov 24, 6:31 PM" in the viewer's locale and zone, shown only while its
 * message is hovered or focused (pages/chat/chat.css, .sdk-stamp). It is a tab stop, so the keyboard reaches it;
 * it is a plain `<time>` with the chat's hover bubble for the full time (`data-tip`, as TimeTip), because it is not a
 * control: LaunchPad's Tooltip needs a pressable trigger.
 */
// Memoized: a transcript streaming into its last reply redraws every group (groupTurns makes new group objects), and
// a completed reply's stamp is unchanged; its formatters must not run again for each update.
export const MessageStamp = React.memo(function MessageStamp({ stamp }: { stamp: Stamp }) {
  useDayTick();
  const parts = stampParts(stamp.at);
  if (!parts) return null;
  return (
    <time className="sdk-stamp" dateTime={stamp.at} data-tip={stamp.tip} tabIndex={0}>
      <span className="sdk-stamp-date">{parts.date}</span>
      <span className="sdk-stamp-sep">, </span>
      <span className="sdk-stamp-time">{parts.time}</span>
    </time>
  );
});

/**
 * A reply's muted footnote: its stamp, then, on a Fireworks turn whose record names the model it ran on, that model,
 * then "$0.14 · 9s". In a pane with room beside the column the stamp moves out to the reply's right
 * (.sdk-transcript[data-stamps='gutter']), and the footnote keeps the model and cost. The stamp is the reply's
 * one time: the end the footnote showed before is in its full-time hover.
 */
export function ReplyMeta({ cost, stamp, prices = null }: { cost: TurnCost | undefined; stamp?: Stamp | null; prices?: ModelPrices | null }) {
  const meta = cost ? turnMeta(cost, prices) : null;
  // Auto picks the model for each turn, so the reply of a Fireworks turn says which one it ran on — decided from the
  // turn's own record (turnServingModel), not from the model the session runs on now.
  const serving = turnServingModel(cost, prices);
  // MessageStamp draws nothing for a time it can't parse: no separator may lead the footnote then.
  const stampShows = !!(stamp && stampParts(stamp.at));
  if (!meta && !stampShows && !serving) return null;
  return (
    <div className="sdk-reply-meta">
      {stampShows && <MessageStamp stamp={stamp!} />}
      {stampShows && (serving || meta) && <span className="sdk-reply-meta-sep"> · </span>}
      {/* The chat's own hover bubble (data-tip, Tooltips.tsx): LaunchPad's Tooltip needs a pressable trigger, and a
          reply's model label is plain text; no tab stop either, since a transcript's every reply would add one. */}
      {serving && <span className="sdk-reply-model" data-tip={`This turn ran on ${cost!.model}`}>{serving}</span>}
      {serving && meta && <span className="sdk-reply-meta-sep"> · </span>}
      {meta && <span className="sdk-reply-cost">{meta}</span>}
    </div>
  );
}

/**
 * A call's times, over the right of its head row (inside its head button, so
 * a click there opens the card as anywhere on the row): while it runs, a quiet
 * live counter ("running 12m"); once done, its duration and end on hover
 * ("4s · 18:14"). A call sent to the background counts on while its task
 * runs; its end is the task's, which nothing times, so then only its start.
 */
export function ToolTime({ item }: { item: ToolItem }) {
  const running = !item.done || item.background === 'running';
  const now = useNow(running && !!item.startedAt);
  const start = item.startedAt && timeMs(item.startedAt) != null ? item.startedAt : null;
  const end = item.endedAt && timeMs(item.endedAt) != null ? item.endedAt : null;
  if (running) {
    if (!start) return null;
    return (
      <span className="sdk-tool-time" data-live="">
        <TimeTip iso={start} tip={`Started ${about(item.startGuessed)}${fullTime(start)}`}>
          running {formatElapsed(now - timeMs(start)!)}
        </TimeTip>
      </span>
    );
  }
  if (item.background) {
    if (!start) return null;
    return (
      <span className="sdk-tool-time">
        <TimeTip iso={start} tip={`Started ${about(item.startGuessed)}${fullTime(start)}`}>started {shortTime(start)}</TimeTip>
      </span>
    );
  }
  if (!end) return null;
  const took = spanText(start, end);
  const guessed = item.startGuessed || item.endGuessed;
  return (
    <span className="sdk-tool-time">
      <TimeTip iso={end} tip={`Ended ${about(item.endGuessed)}${fullTime(end)}${took ? `, after ${about(guessed)}${took}` : ''}`}>
        {took ? `${took} · ` : ''}{shortTime(end)}
      </TimeTip>
    </span>
  );
}

/**
 * A run's span on hover, over the right of its heading: "18:02–18:14 · 11m 54s",
 * the full times on hover over it. A run still going says since when, and
 * one with a call sent to the background only when it started.
 */
export function RunTime({ tools }: { tools: readonly ToolItem[] }) {
  const starts = tools.map(t => t.startedAt).filter((t): t is string => !!t && timeMs(t) != null);
  const start = starts.length ? starts.reduce((a, b) => (b < a ? b : a)) : null;
  if (!start) return null;
  const going = tools.some(t => !t.done || t.background === 'running');
  // A call sent to the background ended, as far as its endedAt says, when it was sent; its
  // task's end has no time. A run with one has no end to show, only its start, as its card does.
  const startTip = `Started ${about(tools.find(t => t.startedAt === start)?.startGuessed)}${fullTime(start)}`;
  if (!going && tools.some(t => t.background)) {
    return <span className="sdk-run-time"><TimeTip iso={start} tip={startTip}>started {shortTime(start)}</TimeTip></span>;
  }
  const ends = tools.map(t => t.endedAt).filter((t): t is string => !!t && timeMs(t) != null);
  const end = !going && ends.length ? ends.reduce((a, b) => (b > a ? b : a)) : null;
  const guessed = tools.some(t => t.startGuessed || t.endGuessed);
  if (!end) {
    return (
      <span className="sdk-run-time">
        <TimeTip iso={start} tip={startTip}>since {shortTime(start)}</TimeTip>
      </span>
    );
  }
  const took = spanText(start, end);
  const tip = `${guessed ? 'About ' : ''}${fullSpan(start, end)}${took ? `, ${took} in all` : ''}`;
  return (
    <span className="sdk-run-time">
      <TimeTip iso={start} tip={tip}>
        {shortSpan(start, end)}{took ? ` · ${took}` : ''}
      </TimeTip>
    </span>
  );
}

/**
 * The stamp layout for a transcript (chat/chatTimes.ts stampLayoutFor), following its scroller's width: a side
 * panel, the context card's padding or a window resize all change it. `footer` until it is measured.
 */
export function useStampLayout(scroller: React.RefObject<HTMLElement | null>): StampLayout {
  const [layout, setLayout] = useState<StampLayout>('footer');
  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(entries => {
      const width = entries[entries.length - 1]?.contentRect.width;
      if (width) setLayout(stampLayoutFor(width));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [scroller]);
  return layout;
}
