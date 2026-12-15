// The sidebar's spend-pace widget, behind
// usage-pace-enabled, on by default with Settings › Usage's "Show usage in the
// sidebar" switch: a small card above the account row with the pace, % and $,
// a bar with the even-pace tick and a line under it. Its chevron collapses it
// to one line; hovering (350 ms) or clicking opens a popover with a mini chart
// and the facts, and Open Usage › goes to Settings › Usage. With the sidebar
// collapsed to its rail it's a dot (UsageRailDot) that opens the same popover.
// Calm is neutral; only a warning and over the limit are coloured.
import React, { useEffect, useRef, useState } from 'react';
import { Button, Dialog, IconButton, Link as LpLink, Popover } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { FLAGS, useFlag } from '../../flags';
import { LP_THEME } from '../../launchpad/theme';
import {
  agoWords, dayWords as resetWordsOf, estimatesUsd, hasProjectionRate, money, moneyFine, moneyShort, monthEndWords, noSeatReason, paceTone, paceWords, pct, resetWords, SEAT_SOURCE,
  statusLine, TERMAG_ONLY, type UsagePace,
} from '../../usage/pace';
import { rangeWords, spendShort, todaySection, type SpendSummaryData } from '../../usage/spend';
import { seatLineWords, SpendSummary } from '../../usage/SpendSummary';
import { useUsageSpend, useUsageSpendSettled } from '../../usage/useUsageSpend';
import { UsageChart } from '../../usage/UsageChart';
import { useUsageInSidebar } from '../../usage/sidebarPref';
import { useUsagePace } from '../../usage/useUsagePace';
import { setUsageWidgetCollapsed, useUsageWidgetCollapsed } from '../../usage/widgetPref';
import { setUsageInSidebar } from '../../usage/sidebarPref';
import { useSidebarCollapsed } from '../../chat/sidebarRail';
import { useAuth } from '../../contexts/AuthContext';
import { accountInitials, AppRouter } from './SidebarChrome';
import { PersonAvatar } from '../../components/PersonAvatar';

const HOVER_MS = 350;

/** The pace for the sidebar, or null when the widget is off (the flag, the person's switch, or no answer yet). */
export function useSidebarUsage(): UsagePace | null {
  const flag = useFlag(FLAGS.usagePace, false);
  // The switch lives in Settings › Usage, which needs the redesign: without it the widget always shows,
  // so a hidden widget always has a way back.
  const redesign = useFlag(FLAGS.settingsRedesign, false);
  const shown = useUsageInSidebar();
  return useUsagePace(flag && (shown || !redesign));
}

function headline(u: UsagePace): { big: string; small: string; right: string } {
  // A seat whose limit just reset: it has a limit, and no reading yet this month, so what it has used is unknown
  // (a dash, as Settings › Usage shows it), not 0%.
  if (u.seatWaiting) return { big: '—', small: 'used', right: 'limit reset' };
  if (u.pace && u.seat) {
    return { big: paceWords(u.pace) ?? pct(u.pace.usedPct), small: paceWords(u.pace) ? 'even pace' : 'used', right: `${pct(u.pace.usedPct)} · ${moneyShort(u.seat.usedUsd)}` };
  }
  // No seat: the whole seat is unknown (a dash), never termag's own Claude figure in its place; that one is the line
  // under it, labelled termag only.
  return { big: '—', small: 'seat', right: 'not read' };
}

function Bar({ u }: { u: UsagePace }) {
  if (!u.pace) return null;
  return (
    <div className="usage-bar" aria-hidden="true">
      <div className="usage-bar-fill" style={{ width: `${Math.min(100, u.pace.usedPct * 100)}%` }} />
      <div className="usage-bar-even" style={{ left: `calc(${u.pace.evenPct * 100}% - 1px)` }} />
    </div>
  );
}

function Facts({ u, spend }: { u: UsagePace; spend: SpendSummaryData | null }) {
  const p = u.pace;
  const seat = !!(p && u.seat);
  const redesign = useFlag(FLAGS.settingsRedesign, false);
  return (
    <div className="usage-pop-body">
      <h4 className="usage-pop-title"><span className="usage-dot" aria-hidden="true" />{seat && p && paceWords(p) ? `${paceWords(p)} even pace` : 'This month'}</h4>
      <p className="usage-pop-sub">{seat ? `${money(u.seat!.usedUsd)} of your ${money(u.seat!.limitUsd)} Claude limit · ${pct(p!.usedPct)}`
        : u.seatWaiting ? `Your Claude limit reset on ${resetWordsOf(u.month.start)}; this month's first reading comes with your next chat turn.`
          : `Your whole Claude seat isn't available: ${noSeatReason(u, true)}`}</p>
      {seat && <p className="usage-pop-source">{SEAT_SOURCE}, every machine · read {agoWords(u.seat!.at, u.now)}</p>}
      {/* Only the seat's chart: without a seat reading, a chart of the analytics source's spend (termag only) and its projection would
          read as the seat's, with no room here to say otherwise. Settings › Usage charts it, labelled. */}
      {seat && <UsageChart pace={u} height={72} mini />}
      {/* The ledger's own spend replaces the analytics source-derived termag rows: one source for the person's own figure, its
          scope and dates stated once. The seat's rows stay — the seat is not termag's figure. */}
      {spend && <SpendSummary data={spend} />}
      <dl className="usage-facts">
        {seat && <><dt>Even pace now</dt><dd>{pct(p!.evenPct)} · {money(u.seat!.limitUsd * p!.evenPct)}</dd></>}
        {seat && <><dt>Claude, whole seat</dt><dd>{money(u.seat!.usedUsd)}</dd></>}
        {!seat && !spend && <><dt>Claude, {TERMAG_ONLY}</dt><dd>{u.providers ? money(u.providers.claude.usd) : '—'}</dd></>}
        {!spend && u.providers && <><dt>Fireworks, Codex</dt><dd>≈ {money(estimatesUsd(u))} <span className="usage-est">{TERMAG_ONLY}, est.</span></dd></>}
        {p?.state === 'over'
          ? <><dt>Over the limit by</dt><dd>{money(p.overByUsd ?? 0)}</dd></>
          // Only the seat's projection: without one, a projection of termag's own figure would read as the seat's.
          : seat && p!.projectedUsd !== null && hasProjectionRate(u) && <><dt>Projected {monthEndWords(u)}</dt><dd>≈ {money(p!.projectedUsd ?? 0)} · {pct((p!.projectedUsd ?? 0) / u.seat!.limitUsd)}</dd></>}
        {seat && <><dt>Resets</dt><dd>{resetWords(u)}</dd></>}
      </dl>
      {/* Both actions need the redesign (Settings › Usage, where the switch turns it back on): without it, no footer. */}
      {redesign && (
        <div className="usage-pop-foot">
          <Button size="small" variant="minimal" onPress={() => setUsageInSidebar(false)}>Hide from the sidebar</Button>
          {/* Through the app's router, so the link keeps termag's base path (it renders in a portal). */}
          <AppRouter><LpLink href="/settings?from=chat#usage">Open Usage ›</LpLink></AppRouter>
        </div>
      )}
    </div>
  );
}

/**
 * Hover for 350 ms or click to open; leaving both the trigger and the popover closes it. A click, an Esc or a close
 * from outside cancels a hover still waiting, so it can't reopen what was just closed. `shown` false (the sidebar
 * swapped this form for the other: card for rail, or back) closes it, as its trigger is hidden.
 */
function useHoverPopover(shown: boolean) {
  const [open, setOpenNow] = useState(false);
  const timer = useRef<number | null>(null);
  const clear = () => { if (timer.current !== null) { window.clearTimeout(timer.current); timer.current = null; } };
  useEffect(() => clear, []);
  const setOpen = (v: boolean) => { clear(); setOpenNow(v); };
  useEffect(() => { if (!shown) { clear(); setOpenNow(false); } }, [shown]);
  return {
    open, setOpen,
    enter: () => { clear(); timer.current = window.setTimeout(() => setOpen(true), HOVER_MS); },
    leave: () => { clear(); timer.current = window.setTimeout(() => setOpen(false), HOVER_MS); },
  };
}

function UsagePopover({ u, spend, triggerRef, hover }: { u: UsagePace; spend: SpendSummaryData | null; triggerRef: React.RefObject<HTMLElement | null>; hover: ReturnType<typeof useHoverPopover> }) {
  return (
    <Popover triggerRef={triggerRef} isOpen={hover.open} onOpenChange={hover.setOpen} placement="right bottom" className={`${LP_THEME} usage-pop`}
      data-tone={paceTone(u)} isNonModal>
      <Dialog aria-label="Usage this month" onMouseEnter={hover.enter} onMouseLeave={hover.leave}>
        <Facts u={u} spend={spend} />
      </Dialog>
    </Popover>
  );
}

export function UsageWidget() {
  const u = useSidebarUsage();
  const collapsed = useUsageWidgetCollapsed();
  // The ledger's own spend: with usage-spend-enabled on and
  // an answer in, the headline becomes the termag total and the pace bar stays.
  const spendOn = useFlag(FLAGS.usageSpend, false);
  const spend = useUsageSpend(spendOn);
  // With usage-spend on, the card waits for the spend read too (a figure or a failure), so its headline is the right
  // one from its first paint: shown on the pace alone, it read as the seat's, then turned into the termag total and
  // grew the seat's line, and the sidebar's foot jumped (#2536). A failed read keeps the pace headline.
  const spendSettled = useUsageSpendSettled(spendOn);
  // The card is hidden (not unmounted) while the sidebar is its rail: close its popover then.
  const hover = useHoverPopover(!useSidebarCollapsed());
  const ref = useRef<HTMLDivElement>(null);
  // The archive Undo toast sits above the sidebar's foot (sessionCard.css .sb-toast-region): lift it by this card's
  // height, which the foot gained, so it never covers the card or its own Undo. Hidden (the rail), it measures 0.
  const shown = !!u && spendSettled;
  useEffect(() => {
    const el = ref.current;
    const root = document.documentElement;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(([entry]) => {
      root.style.setProperty('--sb-usage-h', `${Math.round(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height)}px`);
    });
    ro.observe(el);
    return () => { ro.disconnect(); root.style.removeProperty('--sb-usage-h'); };
  }, [shown]);
  if (!u || !spendSettled) return null;
  const h = headline(u);
  // With the ledger's spend in, the headline is the termag total and its dates;
  // the seat's line keeps its own label underneath.
  // Every figure names its dates: the month's range, and today's day.
  const sh = spend
    ? { big: spendShort(spend.month.usd), small: 'in termag', right: rangeWords(spend.month.from, spend.month.to), sub: `Today, ${resetWordsOf(spend.today.date)}: ${todaySection(spend).total} · ${TERMAG_ONLY}, est.` }
    : null;
  const tone = paceTone(u);
  return (
    <div className={`${LP_THEME} usage-widget`} data-tone={tone} data-collapsed={collapsed || undefined} ref={ref}
      onMouseEnter={hover.enter} onMouseLeave={hover.leave}>
      <Button variant="minimal" className="usage-widget-open"
        aria-label={sh ? `In termag ${sh.big}, ${sh.right}. Show the details` : `Usage this month: ${h.big} ${h.small}, ${h.right}. Show the details`}
        aria-expanded={hover.open} onPress={() => hover.setOpen(!hover.open)}>
        {collapsed ? (
          <span className="usage-line">{/* The dot is the seat's tone: beside the termag figure it would be an unlabelled seat warning, so the spend line has none (the card, its popover and the rail dot keep the seat). */}{!sh && <span className="usage-dot" aria-hidden="true" />}<span className={sh ? 'usage-spend-figure' : 'usage-tone'}>{sh?.big ?? h.big}</span><span>{sh ? `in termag · ${sh.right}` : u.pace && paceWords(u.pace) ? `pace · ${pct(u.pace.usedPct)}` : h.small}</span></span>
        ) : (
          <span className="usage-card">
            {/* The termag figure takes no tone: it has no limit, so the seat's pace state must not paint it. */}
            <span className="usage-top"><span className={`usage-pace${sh ? '' : ' usage-tone'}`}>{sh?.big ?? h.big}<small>{sh?.small ?? h.small}</small></span><span className="usage-right">{sh?.right ?? h.right}</span></span>
            <Bar u={u} />
            {/* The bar is the seat's: under the termag headline it keeps its own label, then today's ledger line. */}
            {sh && seatLineWords(u) && <span className="usage-sub usage-spend-seat-sub">{seatLineWords(u)}</span>}
            <span className="usage-sub">{sh ? sh.sub : statusLine(u)}</span>
          </span>
        )}
      </Button>
      <IconButton icon={collapsed ? 'chevron-up' : 'chevron-down'} size="small" variant="minimal" className="usage-widget-fold"
        aria-label={collapsed ? 'Show the usage card' : 'Collapse usage to one line'} onPress={() => setUsageWidgetCollapsed(!collapsed)} />
      <UsagePopover u={u} spend={sh ? spend : null} triggerRef={ref} hover={hover} />
    </div>
  );
}

/** The collapsed sidebar's rail: the person's avatar with a dot in the pace's tone, at its foot, that opens the same popover. */
export function UsageRailDot() {
  const u = useSidebarUsage();
  const spendOn = useFlag(FLAGS.usageSpend, false);
  const spend = useUsageSpend(spendOn);
  const { user } = useAuth();
  const hover = useHoverPopover(useSidebarCollapsed());
  const ref = useRef<HTMLDivElement>(null);
  if (!u) return null;
  const h = headline(u);
  return (
    <div className="usage-rail" data-tone={paceTone(u)} ref={ref} onMouseEnter={hover.enter} onMouseLeave={hover.leave}>
      <Button variant="minimal" className="sb-rail-btn usage-rail-btn" aria-label={`Usage this month: ${h.big} ${h.small}, ${h.right}`} onPress={() => hover.setOpen(!hover.open)}>
        <PersonAvatar userId={user?.id} size="small" className="usage-rail-avatar" initials={accountInitials(user?.displayName || user?.email || '')} />
        <span className="usage-rail-dot" aria-hidden="true" />
      </Button>
      <UsagePopover u={u} spend={spend} triggerRef={ref} hover={hover} />
    </div>
  );
}
