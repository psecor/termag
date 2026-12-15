// Settings › Usage, behind usage-pace-enabled and
// settings-redesign-enabled: the Claude seat's pace against its monthly limit
// (decision 1: pace and the limit are seat spend only), the month-to-date
// chart, spend by provider with Fireworks and Codex as estimates outside the
// limit, and the sidebar widget's switch. Each figure says where it comes
// from: the seat is the account's own meter (every machine, claude.ai too);
// The analytics source's figures are termag only. No seat reading (a Bedrock box): it says
// so, and shows termag's own Claude figure labelled as termag only.
import React, { useEffect, useState } from 'react';
import { Disclosure, DisclosurePanel, Heading, Button, Link as LpLink, Switch } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { usagePaceApi } from '../../../services/api';
import {
  agoWords, chartModel, dayWords, estimatesUsd, hasProjectionRate, instantWords, money, moneyFine, monthEndWords, noSeatReason, paceWords, pct, ratePerDay,
  resetInWords, resetWords, SEAT_SOURCE, TERMAG_ONLY, timeWords, type UsagePace,
} from '../../../usage/pace';
import { markUsageSeen } from '../../../usage/usageSeen';
import { conversationName, modelWords, weekWords, type UsageTermag } from '../../../usage/termag';
import { chatHref } from '../../../chat/simpleChat';
import { UsageChart } from '../../../usage/UsageChart';
import { setUsageInSidebar, useUsageInSidebar } from '../../../usage/sidebarPref';
import { apiError } from '../AppearanceSection';
import { SettingsCard, SettingsGroup, SettingsRow, SwitchRow, Tag } from './ui';
import { breakdownFirst, UsageBreakdownCard } from './UsageBreakdownCard';
import { FireworksNudge, useFireworksNudge } from './FireworksNudge';

function Callout({ u }: { u: UsagePace }) {
  const p = u.pace;
  if (u.seatWaiting) return <p className="sr-callout"><Icon name="info-circle-outline" size="medium" aria-hidden="true" /><span>Your Claude limit reset on {dayWords(u.month.start)}. This month's spend shows after your next chat turn.</span></p>;
  if ((!p || !u.seat) && u.claudeGateway) {
    // A gateway user has no seat to read, so the seat isn't missing: one line says why (PRD, "for a gateway user").
    return <p className="sr-callout" data-testid="no-seat-gateway"><Icon name="info-circle-outline" size="medium" aria-hidden="true" /><span><b>No seat figure:</b> Claude in termag runs through the Bedrock gateway, so there's no claude.ai seat to read and no limit to pace.</span></p>;
  }
  if (!p || !u.seat) {
    // Never termag's own Claude figure passed off as the seat: it misses laptop Claude Code and claude.ai.
    return <p className="sr-callout"><Icon name="info-circle-outline" size="medium" aria-hidden="true" /><span><b>Your whole Claude seat isn't available.</b> termag can read it from Anthropic only through a claude.ai login on one of your boxes. {noSeatReason(u)} So there's no limit to pace. The Claude figure below is {TERMAG_ONLY}: Claude Code on your laptop and claude.ai aren't in it.</span></p>;
  }
  if (p.state === 'over') {
    return <p className="sr-callout sr-callout-bad"><Icon name="warning" size="medium" aria-hidden="true" /><span><b>You reached your Claude limit{u.limitHitAt ? ` on ${dayWords(u.limitHitAt)}` : ''}.</b> Claude on your claude.ai seat can refuse turns until it resets on {resetWords(u)}. Boxes on the Bedrock gateway, Fireworks models and Codex aren't affected.</span></p>;
  }
  if (p.hitsLimitOn) {
    return <p className="sr-callout sr-callout-warn"><Icon name="warning" size="medium" aria-hidden="true" /><span><b>Ahead of pace.</b> At {u.rateFrom === 'month' ? 'this month\'s average so far' : 'the last 7 days\' rate'} you hit your limit on {dayWords(p.hitsLimitOn)}, before it resets on {resetWords(u)}.</span></p>;
  }
  return null;
}

function Hero({ u }: { u: UsagePace }) {
  const p = u.pace;
  if (u.seatWaiting) {
    return (
      <div className="usage-hero" data-tone="calm">
        {/* Not 0%: spend since the reset isn't known until a chat turn reads it. */}
        <div><div className="usage-big">—</div><div className="usage-big-sub">Claude limit used</div></div>
        <div className="usage-hero-text">
          <div className="usage-used"><b>Your limit reset on {dayWords(u.month.start)}</b> <span>This month's first reading comes with your next chat turn.</span></div>
          <div className="usage-under"><span>No pace yet</span><span>Resets again {resetWords(u)}, {resetInWords(u)}</span></div>
        </div>
      </div>
    );
  }
  if (!p || !u.seat) {
    const claude = u.providers?.claude;
    return (
      <div className="usage-hero" data-tone="none">
        <div><div className="usage-big">—</div><div className="usage-big-sub">Claude seat</div></div>
        <div className="usage-hero-text">
          <div className="usage-used"><b>Not available</b> <span>{u.claudeGateway ? 'Claude runs through termag\'s Bedrock gateway, not a seat' : 'termag hasn\'t read your seat from Anthropic'}</span></div>
          <div className="usage-under">
            <span>{claude ? `In termag only: ${money(claude.usd)} this month, ≈ ${money(claude.projectedUsd)} by ${monthEndWords(u)}` : 'No limit, so no pace'}</span>
            <span>The month ends {monthEndWords(u)}</span>
          </div>
        </div>
      </div>
    );
  }
  const words = paceWords(p);
  return (
    <div className="usage-hero" data-tone={p.state}>
      <div><div className="usage-big usage-tone">{words ?? '—'}</div><div className="usage-big-sub">{words ? 'even pace' : 'too early to pace'}</div></div>
      <div className="usage-hero-text">
        <div className="usage-used"><b>{pct(p.usedPct)} used</b> <span>{money(u.seat.usedUsd)} of your {money(u.seat.limitUsd)} Claude limit</span></div>
        <div className="usage-source">{SEAT_SOURCE}: every machine and claude.ai, not just termag · read {agoWords(u.seat.at, u.now)}</div>
        <div className="usage-bar usage-bar-thick" aria-hidden="true">
          <div className="usage-bar-fill" style={{ width: `${Math.min(100, p.usedPct * 100)}%` }} />
          <div className="usage-bar-even" style={{ left: `calc(${p.evenPct * 100}% - 1px)` }} />
        </div>
        {/* The even marker's label: where an even pace would be, now. */}
        <div className="usage-even-label" style={{ paddingLeft: `clamp(0px, calc(${p.evenPct * 100}% - 70px), calc(100% - 150px))` }}>even {pct(p.evenPct)} · {timeWords(u.now)}</div>
        <div className="usage-under">
          <span>{p.state === 'over'
            ? `Over by ${money(p.overByUsd ?? 0)}; no projection while you're at the limit`
            : !hasProjectionRate(u)
              ? 'No projection yet: not enough readings this month'
              : `Projected ≈ ${money(p.projectedUsd ?? u.seat.usedUsd)} by ${monthEndWords(u)} (${pct((p.projectedUsd ?? 0) / u.seat.limitUsd)})`}</span>
          <span>Resets {instantWords(u.month.resetAt)} · {resetInWords(u)}</span>
        </div>
      </div>
    </div>
  );
}

function Providers({ u }: { u: UsagePace }) {
  const pr = u.providers;
  if (!pr) return <SettingsCard><SettingsRow title="Spend by provider isn't available" meta={u.insights === 'unconfigured' ? 'The analytics source isn\'t set up on this orchestrator.' : 'The analytics source didn\'t answer. Try again in a couple of minutes.'} /></SettingsCard>;
  const seat = !!(u.seat && u.pace);
  // Each row names its source: the seat is the whole account; everything from the analytics source is termag's alone.
  const rows = [
    { key: 'Claude', usd: seat ? u.seat!.usedUsd : pr.claude.usd, proj: seat ? u.pace!.projectedUsd : pr.claude.projectedUsd, est: false,
      tag: seat ? 'whole seat' : TERMAG_ONLY,
      meta: seat ? `${SEAT_SOURCE}: everything on your claude.ai seat, laptop Claude Code and claude.ai included. Counts toward your limit.`
        : u.seatWaiting ? 'Your seat\'s spend shows after your next chat turn. Until then, Claude Code in termag only, from the analytics source.'
          : 'Claude Code in termag only, from the analytics source. Not your whole seat: Claude Code on your laptop and claude.ai aren\'t counted.' },
    { key: 'Fireworks', usd: pr.fireworks.usd, proj: pr.fireworks.projectedUsd, est: true, tag: `${TERMAG_ONLY}, estimate`, meta: 'Tokens from your termag sessions × Fireworks prices. Not part of your Claude limit.' },
    { key: 'Codex', usd: pr.codex.usd, proj: pr.codex.projectedUsd, est: true, tag: `${TERMAG_ONLY}, estimate`, meta: 'Tokens from your termag sessions × list prices for supported Bedrock models. Separate from your Claude limit.' },
  ];
  const total = rows.reduce((s, r) => s + r.usd, 0);
  return (
    <>
      <SettingsCard>
        <div className="usage-stack" aria-hidden="true">
          {rows.map(r => <span key={r.key} data-provider={r.key} style={{ flex: Math.max(r.usd, 0.0001) }} />)}
        </div>
        {rows.map(r => (
          <SettingsRow key={r.key} title={<><span className="usage-letter" data-provider={r.key} aria-hidden="true">{r.key === 'Codex' ? 'X' : r.key[0]}</span>{r.key}<Tag>{r.tag}</Tag></>} meta={r.meta}
            actions={<div className="usage-amt"><b>{r.est ? '≈ ' : ''}{money(r.usd)}</b><div>{total > 0 ? pct(r.usd / total) : '0%'} · {r.proj !== null ? `≈ ${money(r.proj)} by ${monthEndWords(u)}` : u.pace?.state === 'over' ? 'at the limit' : 'no projection yet'}</div></div>} />
        ))}
      </SettingsCard>
      {seat && pr.claude.usd > 0 && (
        // Decision 4: someone with a seat and Bedrock boxes sees the seat pace on top and Claude Code's own figure, which counts both, as a line.
        <p className="sr-group-note">Claude Code in termag cost {money(pr.claude.usd)} this month by its own figures. That counts Bedrock-gateway boxes too, which aren't part of the seat's limit.</p>
      )}
    </>
  );
}

/**
 * "In termag": what termag's own telemetry saw this month (the analytics source), termag only. Spend by model, this week against
 * the last, the cache hit rate, and the costliest conversations with their asks rolled up, each linked to its session
 * when termag knows it. Read only here, never by the sidebar widget.
 */
function InTermag({ t }: { t: UsageTermag | null }) {
  if (!t) return null;
  // Each part shows when the analytics source gave it; only with none is the card a notice.
  if (t.insights !== 'ok' || (!t.month && !t.week && !t.conversations)) {
    return <SettingsCard><SettingsRow title="termag's own figures aren't available" meta={t.insights === 'unconfigured' ? 'The analytics source isn\'t set up on this orchestrator.' : 'The analytics source didn\'t answer. Try again in a couple of minutes.'} /></SettingsCard>;
  }
  const total = t.month ? t.month.models.reduce((s, m) => s + m.usd, 0) : 0;
  const week = t.week ? weekWords(t.week) : null;
  return (
    <SettingsCard>
      {t.week && <SettingsRow title="This week" meta={week ? `${week} (${money(t.week.priorUsd ?? 0)})` : 'The 7 days to today'}
        actions={<div className="usage-amt"><b>{money(t.week.usd)}</b></div>} />}
      {t.cacheHitRate !== null && <SettingsRow title="Cache hit" meta="Claude Code's prompt tokens read from its cache, this month"
        actions={<div className="usage-amt"><b>{pct(t.cacheHitRate)}</b></div>} />}
      {t.month && t.month.models.length > 0 && (
        <SettingsRow title="By model" meta={`${money(t.month.usd)} this month in termag`}>
          <ul className="usage-models">
            {t.month.models.map(m => (
              <li key={m.model}><span>{m.model === 'Other' ? 'Other models' : modelWords(m.model)}</span><b>{money(m.usd)}</b><span className="usage-models-share">{total > 0 ? pct(m.usd / total) : '0%'}</span></li>
            ))}
          </ul>
        </SettingsRow>
      )}
      {t.conversations && t.conversations.length > 0 && (
        <SettingsRow title="Costliest conversations" meta="Claude Code's, this month; a conversation's asks are counted under it">
          <ol className="usage-convos">
            {t.conversations.map(c => (
              <li key={c.id}>
                {c.session
                  ? <LpLink href={chatHref(c.session.projectId, c.session.workstream)}>{conversationName(c)}</LpLink>
                  : <span>{conversationName(c)}</span>}
                <b>{c.usdApprox ? '≈ ' : ''}{moneyFine(c.usd)}</b>
                {c.delegatedUsd !== null && c.delegatedAsks > 0 && (
                  <span className="usage-convos-asks">+ {moneyFine(c.delegatedUsd)} in {c.delegatedAsks} {c.delegatedAsks === 1 ? 'ask' : 'asks'}</span>
                )}
              </li>
            ))}
          </ol>
        </SettingsRow>
      )}
      <div className="usage-more"><LpLink href="/insights">More in the analytics source ›</LpLink></div>
    </SettingsCard>
  );
}

/** Anything to chart: a seat reading, or the analytics source's spend. Not while a reset seat waits for its first reading:
 * The analytics source's series alone would draw it as having no limit. */
function hasData(u: UsagePace): boolean {
  if (u.seatWaiting) return false;
  return !!(u.seat && u.pace) || !!u.providers;
}

/** The chart's key: what each line is. */
function Legend({ u }: { u: UsagePace }) {
  const seat = !!(u.seat && u.pace);
  const m = chartModel(u);
  return (
    <ul className="usage-legend" aria-label="Chart key">
      <li><i data-k="actual" />{seat ? 'Claude, whole seat' : `Claude, ${TERMAG_ONLY}`}</li>
      {m.lead > 0 && <li><i data-k="lead" />Before termag's first reading</li>}
      {m.projection && <li><i data-k="projected" />Projected</li>}
      {m.limit !== null && <><li><i data-k="even" />Even pace</li><li><i data-k="limit" />Limit</li></>}
    </ul>
  );
}

export function UsagePanel() {
  const [u, setU] = useState<UsagePace | null>(null);
  const [termag, setTermag] = useState<UsageTermag | null>(null);
  const [error, setError] = useState('');
  const sidebar = useUsageInSidebar();
  // The Fireworks nudge is the page's first child: the page waits until it knows whether it shows (at most
  // FIREWORKS_NUDGE_WAIT_MS), so it never drops in above a page already drawn (#2558).
  const nudge = useFireworksNudge();
  // The rail's NEW mark goes once the section has been opened.
  useEffect(() => { markUsageSeen(); }, []);
  useEffect(() => {
    usagePaceApi.get().then(setU).catch(err => setError(apiError(err, 'Could not load your usage')));
    // Its own read: the analytics source's conversations take a while, and the rest of the page doesn't wait for them.
    usagePaceApi.termag().then(setTermag).catch(() => setTermag({ insights: 'unavailable', month: null, week: null, cacheHitRate: null, conversations: null }));
  }, []);
  if (!nudge.known) return <>{nudge.probe}{error && <p className="sr-error" role="alert">{error}</p>}</>;
  return (
    <>
      {nudge.probe}
      {error && <p className="sr-error" role="alert">{error}</p>}
      {/* Behind usage-spend-enabled: most of the last 30 days' priced spend on the Bedrock gateway → set up Fireworks. */}
      <FireworksNudge b={nudge.b} />
      {/* The ledger breakdown (T10, behind usage-spend-enabled): first for a gateway user, cause first; else under the cards below. */}
      {(u || error) && breakdownFirst(u) && <UsageBreakdownCard />}
      {u && <Callout u={u} />}
      {u && <SettingsGroup><SettingsCard><Hero u={u} /></SettingsCard></SettingsGroup>}
      {u && hasData(u) && (
        <SettingsGroup title="Month to date">
          <SettingsCard>
            <div className="usage-chart-card">
              <Legend u={u} />
              <UsageChart pace={u} height={230} />
              <p className="sr-group-note">
                {u.pace?.state === 'over'
                  ? 'You reached the limit, so there is no projection until it resets. '
                  : chartModel(u).projection
                    ? `The dashed line runs ${u.seat && u.pace && u.rateFrom === 'month' ? 'the month\'s average so far' : 'the last 7 days\' rate'}${ratePerDay(u) !== null ? ` (${money(ratePerDay(u)!)} a day)` : ''} to the end of the month. `
                    : 'No projection yet: not enough readings this month. '}
                {u.seat && u.pace && chartModel(u).lead > 0 && u.seatSince
                  ? `Readings since ${dayWords(u.seatSince)}; before that, a straight line from the reset (Anthropic gives only the total so far). `
                  : ''}
                {u.seat && u.pace ? `Even pace is ${money(u.seat.limitUsd * (86_400_000 / (Date.parse(u.month.resetAt) - Date.parse(u.month.start))))} a day.` : `Claude in ${TERMAG_ONLY}, not your whole seat.`}
              </p>
            </div>
          </SettingsCard>
        </SettingsGroup>
      )}
      {u && (
        // A total only with every provider's spend: without the analytics source, Fireworks and Codex are unknown, not zero.
        // Without a seat every figure is termag's alone, and the total says so.
        <SettingsGroup title={<>By provider · this month {u.providers && <span className="sr-group-count">≈ {money((u.seat && u.pace ? u.seat.usedUsd : u.providers.claude.usd) + estimatesUsd(u))} {u.seat && u.pace ? 'in all' : 'in termag'}</span>}</>}>
          <Providers u={u} />
        </SettingsGroup>
      )}
      {u && (
        <SettingsGroup title={<>In termag · this month <Tag>{TERMAG_ONLY}</Tag></>}>
          <InTermag t={termag} />
        </SettingsGroup>
      )}
      {u && !breakdownFirst(u) && <UsageBreakdownCard />}
      <SettingsGroup title="Sidebar">
        <SettingsCard>
          <SwitchRow title="Show usage in the sidebar" meta="Your pace and a bar, above your name. Saved in this browser."
            isSelected={sidebar} onChange={setUsageInSidebar} />
        </SettingsCard>
      </SettingsGroup>
      <Disclosure className="sr-more">
        <Heading level={4}><Button slot="trigger" variant="minimal" size="small">Where the numbers come from</Button></Heading>
        <DisclosurePanel>
          <ul className="sr-steps">
            <li>Claude, with a seat: your whole seat's spend and limit, from Anthropic. That's everything on the account (laptop Claude Code, claude.ai and termag), not just termag. A box reads it with your claude.ai login after your chat turns (the same reading as the context ring), at most once a minute. The limit resets at the start of each month, UTC.</li>
            <li>Without a seat reading: Claude Code's own cost per request in termag only, from termag's the analytics source. It isn't your whole seat.</li>
            <li>Fireworks and Codex estimates come from your termag sessions, using Fireworks and Bedrock list prices. Models without a price contribute $0 to the estimate.</li>
            <li>Projection: a straight line at the seat's own rate, from its readings over the last 7 days{u && u.rateFrom === 'month' ? '; until termag has six hours of them, the month\'s average so far' : ''}. Fireworks and Codex project at their last 7 days in the analytics source.</li>
            <li>The line: termag stores a reading of your seat at most every 5 minutes, from when it first read it. There's nothing from before then to fill in: Anthropic gives only the total so far.</li>
          </ul>
        </DisclosurePanel>
      </Disclosure>
    </>
  );
}
