// The person's own spend, as every surface says it:
// one termag total with its dates, today, the providers that drove it
// (cause-first, the route's order), the $0 providers folded into one unpriced
// line, and the coverage note. The scope — termag only, list-price estimates —
// is stated once here, not per figure. Text only, so
// it fits the simple UI's popover and Lab alike; the caller brings any link.
import React from 'react';
import { Link } from 'react-router-dom';
import { FLAGS, useFlag } from '../flags';
import { dayWords, moneyFine, moneyShort, TERMAG_ONLY, type UsagePace } from './pace';
import { coverageNotes, cursorEstimateWords, todaySection, todayProviderWords, rangeWords, spendShort, unpricedWords, type SpendSummaryData } from './spend';
import { useUsagePace } from './useUsagePace';
import { useUsageSpend } from './useUsageSpend';
import './usage.css';

/**
 * The seat's own line, where termag can read the seat: "Seat: $X of
 * $Y, on pace / ahead / hits the limit Dec 20 / 92% used / limit reached". Its own label, never added into the
 * termag total; absent, not zero, without a reading — and silent about the
 * pace while the month is too young for one, instead of reading unknown as on pace.
 */
export function seatLineWords(pace: UsagePace | null | undefined): string | null {
  const p = pace?.pace;
  const seat = pace?.seat;
  if (!p || !seat) return null;
  // The seat's own status first, in the route's terms (backend seatPace): at its limit it is never "on pace";
  // a warning says its own cause (a projected limit hit, or 90% used), never "ahead" for a seat that isn't.
  const how = seat.limitReached || p.state === 'over' ? ', limit reached'
    : p.hitsLimitOn ? `, hits the limit ${dayWords(p.hitsLimitOn)}`
      : p.pace !== null && p.pace > 1 ? ', ahead'
        : p.state === 'warning' ? `, ${Math.round(p.usedPct * 100)}% used`
          : p.pace === null ? '' : ', on pace';
  return `Seat: ${moneyShort(seat.usedUsd)} of ${moneyShort(seat.limitUsd)}${how}`;
}

export function SpendSummary({ data, pace, foot }: { data: SpendSummaryData; pace?: UsagePace | null; foot?: React.ReactNode }) {
  const today = todaySection(data);
  const unpriced = unpricedWords(data);
  const notes = coverageNotes(data);
  const seat = seatLineWords(pace);
  const range = rangeWords(data.month.from, data.month.to);
  const cursor = cursorEstimateWords(data);
  return (
    <div className="usage-spend">
      {/* The month total and its dates first, on every surface Lab's card included: a date range is never shown
          without its dollar figure (12-07). */}
      <span className="usage-top">
        {/* No tone: the termag figure has no limit, so a seat's warning or over state never paints it. */}
        <span className="usage-pace">{spendShort(data.month.usd)}<small>in termag</small></span>
        <span className="usage-right">{range}</span>
      </span>
      {seat && <span className="usage-spend-seat">{seat}</span>}
      <dl className="usage-facts">
        <dt>Today · <span className="usage-nowrap">{dayWords(data.today.date)}</span></dt><dd>{today.total}</dd>
        {/* Today's section is today's only: the month total is the headline's, said once (review on #2536). */}
        {today.rows.map(p => (
          <React.Fragment key={`${p.provider}\n${p.backend ?? ''}`}>
            <dt>{todayProviderWords(p)} · today</dt>
            <dd>{p.text}</dd>
          </React.Fragment>
        ))}
      </dl>
      {/* Coverage is the month's, under the headline that dates it: no range of its own to repeat. */}
      {unpriced && <p className="usage-spend-unpriced">{unpriced}</p>}
      {/* Outside the provider list and the total on purpose: an estimate, not a ledger dollar. It says "this month" itself. */}
      {cursor && <p className="usage-spend-estimate" title={cursor.title}>{cursor.text}</p>}
      <p className="usage-spend-note">{[TERMAG_ONLY, 'list-price estimates', ...notes].join(' · ')}</p>
      {foot}
    </div>
  );
}

/**
 * Where Lab's spend links go: Settings › Usage, which exists only in the
 * redesigned Settings and only with usage-pace-enabled on (SettingsShell's
 * sections). Null without it, so Lab never links to a section that isn't there.
 */
export const LAB_USAGE_HREF = '/settings?from=labs#usage';
function useLabUsageHref(): string | null {
  const redesign = useFlag(FLAGS.settingsRedesign, false);
  const pace = useFlag(FLAGS.usagePace, false);
  return redesign && pace ? LAB_USAGE_HREF : null;
}

/**
 * Labs: the small summary under New project (ProjectControl), through to
 * Settings › Usage where it exists. It leads with the month, as the Chat widget does, then today (12-07:
 * the card had the month's dated notes but not its total, so "Dec 1–7" read as a week with no figure). Lab has no seat rows of its own, so the
 * seat's pace is its second line here, from the same shared read as the Chat
 * widget, while usage-pace-enabled is on and the seat is readable.
 */
export function SpendLabSummary() {
  const on = useFlag(FLAGS.usageSpend, false);
  const paceOn = useFlag(FLAGS.usagePace, false);
  const href = useLabUsageHref();
  const data = useUsageSpend(on);
  const pace = useUsagePace(on && paceOn);
  if (!on || !data) return null;
  return (
    <div className="usage-spend-labs">
      <SpendSummary data={data} pace={pace} foot={href && <Link className="usage-spend-link" to={href}>Open Usage ›</Link>} />
    </div>
  );
}

/**
 * Labs' top bar chip (App.tsx's project bar): the person's own month total, said as theirs ("Your total"), so it
 * never reads as the open chat's figure beside the chat's name (LabChatSpend; 12-07). Short for a narrow bar;
 * the title and accessible name say it in full. A link to Settings › Usage where it exists.
 */
export function chipWords(data: SpendSummaryData): { who: string; figure: string; text: string; label: string } {
  const range = rangeWords(data.month.from, data.month.to);
  const usd = spendShort(data.month.usd);
  const who = 'Your total:';
  const figure = `${usd} · ${range}`;
  return {
    // The accessible name starts with the visible text as written, so voice control finds the link by what it shows
    // (WCAG 2.5.3, Devin on #2573); the scope follows it.
    who, figure, text: `${who} ${figure}`,
    label: `${who} ${figure}. Your termag spend this month: list-price estimates, termag only; not this chat's.`,
  };
}

export function SpendChip() {
  const on = useFlag(FLAGS.usageSpend, false);
  const href = useLabUsageHref();
  const data = useUsageSpend(on);
  if (!on || !data) return null;
  const { who, figure, label } = chipWords(data);
  // On a narrow bar the label gives way first: "Your total:" ellipsises, the amount and its dates never do (Bugbot on #2573).
  const body = <><span className="usage-spend-chip-who">{who}</span> <span className="usage-spend-chip-figure">{figure}</span></>;
  return href
    ? <Link className="usage-spend-chip" to={href} title={label} aria-label={label}>{body}</Link>
    : <span className="usage-spend-chip" title={label} aria-label={label} role="note">{body}</span>;
}
