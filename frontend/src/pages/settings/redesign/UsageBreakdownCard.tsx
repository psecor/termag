// Settings › Usage's breakdown card (Frontend; T10), behind usage-spend-enabled: the
// person's own spend from the ledger (GET /api/usage/spend/breakdown), cause first. By model and the costliest
// conversations lead, then the days, then by backend and by project → workstream → asks, each part loading on its
// own. "termag only" and "list-price estimate" are said once, at the top; every part
// names its UTC days. Models and backends at $0 fold into one "no price yet" line, with their tokens, never priced at
// a guessed rate. A gateway user (no seat to pace) gets the card first on the page; UsagePanel places it. Under a
// part whose figure points to a change the person can make, one short suggestion says what (spendBreakdown.ts).
// By model and the projects are read with ?compare=1: the window's figure on each cheaper
// model the person's picker offers heads the first card, and By model and the costliest conversations show the figure
// on the one they compare with, an estimate.
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Disclosure, DisclosurePanel, Heading, Button, Label, Link as LpLink, ListBox, ListBoxItem, Popover, Select, SelectValue, ToggleButton, ToggleButtonGroup,
} from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../../launchpad/theme';
import { usageSpendBreakdownApi } from '../../../services/api';
import { backendWords as altBackendWords, savingWords } from '../../../usage/spendCompare';
import { useLocation } from 'react-router-dom';
import { FLAGS, useFlag } from '../../../flags';
import { chatHref } from '../../../chat/simpleChat';
import { dayWords, moneyFine, moneyShort, pct, TERMAG_ONLY } from '../../../usage/pace';
import { fittingTicks } from '../../../usage/UsageChart';
import {
  altCell, askTree, askWords, backendWords, chatSuggestion, chatWords, cloudUsd, compareChoice, costliestChats, dailySeries, foldUnpriced,
  ledgerModelWords, modelSuggestion, projectSuggestion, savingFigures, tokenWords, windowWords,
  type AltFigure, type BackendBreakdown, type ModelBreakdown, type ModelSpend, type ProjectBreakdown, type SpendSeries, type SpendSuggestion,
  type SpendWindow,
} from '../../../usage/spendBreakdown';
import { SettingsCard, SettingsGroup, SettingsRow } from './ui';
import { availableSections, sectionHref, settingsTarget } from './sections';
import '../../../usage/usageBreakdown.css';

/** One part's answer: loading (undefined), the breakdown, or why there is none. */
type Part<T> = T | 'error' | 'off' | undefined;

function errorPart(err: unknown): 'error' | 'off' {
  const r = (err as { response?: { status?: number; data?: { code?: string } } })?.response;
  return r?.status === 404 && r.data?.code === 'usage_spend_disabled' ? 'off' : 'error';
}

/** A part's answer and the window it answers for. */
interface Answered<T> { win: SpendWindow; part: Part<T> }

/**
 * The three breakdowns for a window, each read on its own so a slow one doesn't hold the others. Switching windows
 * keeps each part's last answer until the new window's lands, and says which are `stale`, so the card keeps its
 * figures (dimmed) instead of dropping to one-line "Loading…" rows that make the page below jump (#2540).
 */
function useBreakdowns(win: SpendWindow) {
  const [model, setModel] = useState<Answered<ModelBreakdown>>();
  const [backend, setBackend] = useState<Answered<BackendBreakdown>>();
  const [project, setProject] = useState<Answered<ProjectBreakdown>>();
  useEffect(() => {
    let live = true;
    const days = win === '30' ? 30 : undefined;
    const read = <T,>(p: Promise<T>, set: (v: Answered<T>) => void) => {
      p.then(v => { if (live) set({ win, part: v }); }, err => { if (live) set({ win, part: errorPart(err) }); });
    };
    // By backend shows no figure on other models, so it isn't asked to price any.
    read(usageSpendBreakdownApi.get('model', days, true), setModel);
    read(usageSpendBreakdownApi.get('backend', days), setBackend);
    read(usageSpendBreakdownApi.get('project', days, true), setProject);
    return () => { live = false; };
  }, [win]);
  // Stale: an answer for another window, shown until this one's lands. A part never answered is loading (undefined).
  const stale = (a: Answered<unknown> | undefined) => !!a && a.win !== win;
  return {
    model: model?.part, backend: backend?.part, project: project?.part,
    stale: { model: stale(model), backend: stale(backend), project: stale(project) },
  };
}

/** Compact from $1 up, cents below: a chart's figure never says $0 for real spend. */
const amount = (v: number) => (v >= 1 ? moneyShort(v) : moneyFine(v));
/** "Dec 3: $33, and 500k tokens with no price yet": one day, for the bar's tooltip and the list a screen reader reads. */
const dayLine = (d: { day: string; usd: number; unpricedTokens: number }) =>
  `${dayWords(d.day)}: ${moneyFine(d.usd)}${d.unpricedTokens > 0 ? `, and ${tokenWords(d.unpricedTokens)} with no price yet` : ''}`;
const share = (usd: number, total: number) => (total > 0 ? pct(usd / total) : '0%');
const ready = <T,>(p: Part<T>): p is T => p !== undefined && p !== 'error' && p !== 'off';

function Unavailable({ part }: { part: 'error' | undefined }) {
  return <div className="usage-bd-wait">{part === 'error' ? 'Couldn\'t load this part. Try again in a couple of minutes.' : 'Loading…'}</div>;
}

/** A part's one suggestion: what to do about its figure, under it. Nothing when there's no clear action. */
function Tip({ s }: { s: SpendSuggestion | null }) {
  if (!s) return null;
  return (
    <p className="usage-bd-tip" data-testid="spend-suggestion">
      <Icon name="lightbulb" size="small" aria-hidden="true" />
      <span>{s.text}{s.link && <>{' '}<LpLink href={s.link.href}>{s.link.label}</LpLink></>}</span>
    </p>
  );
}

/** A model row's backend, unless its name already says it ("glm-5p3 (Fireworks)" doesn't add "· Fireworks"). */
function backendTail(r: ModelSpend): string | null {
  const words = backendWords(r.backend);
  return ledgerModelWords(r).endsWith(`(${words})`) ? null : words;
}

/** The one line every $0 row folds into: which models (or backends) have no price yet, and their tokens. */
function NoPrice({ names, tokens, alt = false }: { names: string[]; tokens: number; alt?: boolean }) {
  if (names.length === 0) return null;
  return (
    <li className="usage-bd-noprice">
      <span>No price yet: {names.join(', ')}</span>
      <b>{tokens > 0 ? tokenWords(tokens) : '$0'}</b>
      <span className="usage-models-share">not in the total</span>
      {/* An empty compare cell while By model compares, so its tokens sit in the Spent column (Bugbot, #2671). */}
      {alt && <span className="usage-models-alt" />}
    </li>
  );
}

/** A compare model as the person picked it: "GLM 5.3 · Fireworks", "Sonnet 5.5" on the default backend. */
const altName = (f: Pick<AltFigure, 'label' | 'backend'>) => {
  const words = altBackendWords(f.backend);
  return words ? `${f.label} · ${words}` : f.label;
};

/** Where the person keeps the model they compare with, so the card opens on it next time. */
export const COMPARE_WITH_KEY = 'termag.usage.compareWith';
function readCompareWith(): string | null {
  try { return localStorage.getItem(COMPARE_WITH_KEY); } catch { return null; }
}
function saveCompareWith(model: string): void {
  try { localStorage.setItem(COMPARE_WITH_KEY, model); } catch { /* private mode: it's just not kept */ }
}

/**
 * The window's figure on each cheaper model the person's picker offers, and which of them By model and the costliest
 * conversations compare with (a LaunchPad Select). Nothing when none costs less, or the route gave no `compare`.
 */
function OnOtherModels({ figures, choice, onPick }: { figures: AltFigure[]; choice: AltFigure | null; onPick: (model: string) => void }) {
  if (figures.length === 0 || !choice) return null;
  return (
    <SettingsRow title="On other models" meta="the same tokens, an estimate">
      <div className="usage-bd-alt" data-testid="spend-on-other-models">
        <ul className="usage-bd-chips" aria-label="This spend on the models your picker offers">
          {figures.map(f => (
            <li key={f.model} className="usage-bd-chip">
              <span>On {altName(f)}</span> <b>~{amount(f.usd)}</b> <span className="usage-bd-saving">{savingWords(f.saving)}</span>
            </li>
          ))}
        </ul>
        <Select className={`${LP_THEME} usage-bd-compare`} selectedKey={choice.model} onSelectionChange={k => { if (k != null) onPick(String(k)); }}>
          <Label className="usage-bd-compare-label">Compare with</Label>
          <Button variant="minimal" size="small" className="usage-bd-compare-button">
            <SelectValue />
            <Icon name="chevron-down" size="small" aria-hidden="true" />
          </Button>
          <Popover className={LP_THEME} placement="bottom end">
            <ListBox items={figures}>
              {f => <ListBoxItem id={f.model} textValue={altName(f)}>{altName(f)}</ListBoxItem>}
            </ListBox>
          </Popover>
        </Select>
      </div>
      <p className="usage-bd-tip">
        <Icon name="info-circle-outline" size="small" aria-hidden="true" />
        <span>Each figure is the same tokens at that model's list price, with the same cache hits; rows already cheaper keep their own price. It's an estimate, not a promise: a cheaper model may take more turns.</span>
      </p>
    </SettingsRow>
  );
}

function ByModel({ b, choice }: { b: Part<ModelBreakdown>; choice: AltFigure | null }) {
  if (!ready(b)) return <SettingsRow title="By model"><Unavailable part={b === 'off' ? undefined : b} /></SettingsRow>;
  const { priced, unpriced, unpricedTokens } = foldUnpriced(b.rows);
  return (
    <SettingsRow title="By model" meta={windowWords(b.from, b.to)}>
      {b.rows.length === 0 ? <div className="usage-bd-wait">No spend on these days.</div> : (
        <ul className="usage-models">
          {/* The column's heading, for sight: each figure under it says its model to a screen reader itself. */}
          {choice && (
            <li className="usage-models-head" aria-hidden="true">
              <span /><b>Spent</b><span className="usage-models-share">Share</span><span className="usage-models-alt">On {choice.label}</span>
            </li>
          )}
          {priced.map(r => (
            <li key={`${r.provider}|${r.model}|${r.backend}`}>
              <span>{ledgerModelWords(r)}{backendTail(r) && <span className="usage-bd-dim"> · {backendTail(r)}</span>}</span>
              <b>{moneyFine(r.usd)}</b>
              <span className="usage-models-share">{share(r.usd, b.total.usd)}</span>
              {choice && <AltCell text={altCell(r, choice, moneyFine)} label={choice.label} />}
            </li>
          ))}
          <NoPrice names={unpriced.map(ledgerModelWords)} tokens={unpricedTokens} alt={!!choice} />
        </ul>
      )}
      <Tip s={modelSuggestion(b)} />
    </SettingsRow>
  );
}

/** By model's figure on the compare model: "~$377.94", or "same" / "kept", each said with its model to a screen reader. */
function AltCell({ text, label }: { text: string | null; label: string }) {
  const words = text === 'same' ? `is ${label}` : text === 'kept' ? `already costs no more than ${label}` : `on ${label}`;
  return (
    <span className="usage-models-alt" data-alt={text?.startsWith('~') ? 'saves' : text ?? undefined}>
      {text}{text && <span className="sr-visually-hidden"> {words}</span>}
    </span>
  );
}

/** A conversation's figure on the compare model, when that costs less. */
function chatAlt(c: { usd: number; alt?: Record<string, number> }, choice: AltFigure | null): number | null {
  const usd = choice ? c.alt?.[choice.model] : undefined;
  return usd !== undefined && usd < c.usd - 0.005 ? usd : null;
}

function Costliest({ b, choice }: { b: Part<ProjectBreakdown>; choice: AltFigure | null }) {
  if (!ready(b)) return <SettingsRow title="Costliest conversations"><Unavailable part={b === 'off' ? undefined : b} /></SettingsRow>;
  const chats = costliestChats(b.rows);
  return (
    <SettingsRow title="Costliest conversations" meta={`${windowWords(b.from, b.to)}; a conversation's asks are counted in it`}>
      {chats.length === 0 ? <div className="usage-bd-wait">No conversation has a priced figure on these days.</div> : (
        <ol className="usage-convos">
          {chats.map(c => (
            <li key={`${c.projectId}|${c.workstream}`}>
              <LpLink href={chatHref(c.projectId, c.workstream)}>{chatWords(c)}</LpLink>
              <b>{moneyFine(c.usd)}</b>
              {c.asks > 0 && <span className="usage-convos-asks">incl. {moneyFine(c.asksUsd)} in {c.asks} {c.asks === 1 ? 'ask' : 'asks'}</span>}
              {/* Always there while comparing, empty for a chat that costs no less, so the dollars above line up. */}
              {choice && <span className="usage-convos-alt">{chatAlt(c, choice) !== null && `~${moneyFine(chatAlt(c, choice)!)} on ${choice.label}`}</span>}
            </li>
          ))}
        </ol>
      )}
      <Tip s={chatSuggestion(b)} />
    </SettingsRow>
  );
}

/**
 * The window's spend per UTC day, as bars against the person's own days: no projection, since there's no limit to
 * measure one against. Hand-drawn SVG, as UsageChart is: LaunchPad has no chart. A bar's day and figure are
 * its tooltip and its label for a screen reader.
 */
function DayBars({ total, from, to }: { total: SpendSeries; from: string; to: string }) {
  const days = dailySeries(total, from, to);
  const ref = useRef<SVGSVGElement>(null);
  const [measured, setMeasured] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => { const w = Math.round(entry.contentRect.width); if (w > 0) setMeasured(w); });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const w = measured ?? 760;
  const height = 150;
  const pad = { l: 44, r: 8, t: 10, b: 22 };
  // The busiest day is the scale and the figure said; only a window with no spend at all draws against a stand-in.
  const peak = Math.max(0, ...days.map(d => d.usd));
  const max = peak > 0 ? peak : 1;
  const step = (w - pad.l - pad.r) / Math.max(days.length, 1);
  const barW = Math.max(2, step * 0.7);
  const Y = (v: number) => pad.t + (height - pad.t - pad.b) * (1 - v / max);
  const xs = days.map((_, i) => pad.l + step * i + step / 2);
  const ticks = new Set(fittingTicks(xs));
  return (
    <svg ref={ref} className="usage-chart usage-bd-days" viewBox={`0 0 ${w} ${height}`} style={{ height }} role="img"
      aria-label={`Spend per day, ${windowWords(from, to)}: ${amount(total.usd)} in all, most on one day ${moneyFine(peak)}.`}>
      {(peak > 0 ? [0, peak] : [0]).map(v => (
        <g key={v}>
          <line x1={pad.l} x2={w - pad.r} y1={Y(v)} y2={Y(v)} className="usage-chart-grid" />
          <text x={pad.l - 6} y={Y(v) + 4} textAnchor="end">{amount(v)}</text>
        </g>
      ))}
      {days.map((d, i) => (
        <g key={d.day}>
          <title>{dayLine(d)}</title>
          <rect x={xs[i] - barW / 2} y={Y(d.usd)} width={barW} height={Math.max(0, Y(0) - Y(d.usd))} rx={2} className="usage-bd-bar" />
          {ticks.has(i) && <text x={xs[i]} y={height - 6} textAnchor={i === 0 ? 'start' : i === days.length - 1 ? 'end' : 'middle'}>{dayWords(d.day)}</text>}
        </g>
      ))}
    </svg>
  );
}

function ByDay({ b }: { b: Part<ModelBreakdown> }) {
  if (!ready(b)) return <SettingsRow title="By day"><Unavailable part={b === 'off' ? undefined : b} /></SettingsRow>;
  const days = dailySeries(b.total, b.from, b.to);
  const top = days.reduce((m, d) => (d.usd > m.usd ? d : m), days[0]);
  return (
    <div className="usage-chart-card">
      <DayBars total={b.total} from={b.from} to={b.to} />
      {/* The chart is one image to a screen reader; each day's figure is here, read in order. */}
      <ul className="sr-visually-hidden" aria-label="Spend each day">
        {days.map(d => <li key={d.day}>{dayLine(d)}</li>)}
      </ul>
      <p className="sr-group-note">
        {moneyFine(b.total.usd / Math.max(days.length, 1))} a day on average over {days.length} {days.length === 1 ? 'day' : 'days'}, {windowWords(b.from, b.to)}
        {top && top.usd > 0 ? `; the most on ${dayWords(top.day)}, ${moneyFine(top.usd)}.` : '.'}
      </p>
    </div>
  );
}

/** By backend draws nothing: an answer with no rows. */
const backendEmpty = (b: Part<BackendBreakdown>) => ready(b) && b.rows.length === 0;
/** A project breakdown's spend not tied to a project, when it has any. */
const looseOf = (b: ProjectBreakdown) => (b.unattributed && (b.unattributed.usd > 0 || b.unattributed.unpricedTokens > 0) ? b.unattributed : null);
/** By project draws nothing: an answer with no rows and nothing loose. */
const projectEmpty = (b: Part<ProjectBreakdown>) => ready(b) && b.rows.length === 0 && !looseOf(b);

function ByBackend({ b }: { b: Part<BackendBreakdown> }) {
  if (!ready(b)) return <SettingsRow title="By backend"><Unavailable part={b === 'off' ? undefined : b} /></SettingsRow>;
  const { priced, unpriced, unpricedTokens } = foldUnpriced(b.rows);
  if (backendEmpty(b)) return null;
  return (
    <SettingsRow title="By backend" meta={`${windowWords(b.from, b.to)}; where the model ran`}>
      <ul className="usage-models">
        {priced.map(r => (
          <li key={r.backend}><span>{backendWords(r.backend)}</span><b>{moneyFine(r.usd)}</b><span className="usage-models-share">{share(r.usd, b.total.usd)}</span></li>
        ))}
        <NoPrice names={unpriced.map(r => backendWords(r.backend))} tokens={unpricedTokens} />
      </ul>
    </SettingsRow>
  );
}

/**
 * Settings › Projects' URL for the project suggestion's link, keeping Lab's ?from=labs as the rail's links do, or null
 * when the person has no Projects section (user-projects-enabled off): settingsTarget would open none for it.
 */
function useProjectsHref(): string | null {
  const { search } = useLocation();
  const projects = useFlag(FLAGS.userProjects, false);
  const has = settingsTarget('/settings', '#projects', availableSections({ usage: true, projects })).section === 'projects';
  return has ? sectionHref(search, 'projects') : null;
}

function ByProject({ b, model }: { b: Part<ProjectBreakdown>; model: Part<ModelBreakdown> }) {
  const projectsHref = useProjectsHref();
  if (!ready(b)) return <SettingsRow title="By project"><Unavailable part={b === 'off' ? undefined : b} /></SettingsRow>;
  const loose = looseOf(b);
  if (projectEmpty(b)) return null;
  return (
    <SettingsRow title="By project" meta={`${windowWords(b.from, b.to)}; each conversation's asks sit under it`}>
      <div className="usage-bd-projects">
        {b.rows.map(p => (
          <Disclosure key={p.projectId} className="usage-bd-project">
            <Heading level={4} className="usage-bd-project-head">
              <Button slot="trigger" variant="minimal" size="small">{p.name}</Button>
              <b>{moneyFine(p.usd)}</b>
              <span className="usage-models-share">{share(p.usd, b.total.usd)}</span>
            </Heading>
            <DisclosurePanel>
              <ul className="usage-models usage-bd-tree">
                {p.workstreams.map(w => (
                  <React.Fragment key={w.workstream}>
                    <li>
                      <span><LpLink href={chatHref(p.projectId, w.workstream)}>{w.workstream === 'main' ? 'main' : w.workstream}</LpLink></span>
                      <b>{moneyFine(w.usd)}</b>
                      <span className="usage-models-share">{w.unpricedTokens > 0 ? `+ ${tokenWords(w.unpricedTokens)}` : ''}</span>
                    </li>
                    {askTree(w.asks).map(({ item: a, depth }) => (
                      <li key={a.threadId} className="usage-bd-ask" style={{ paddingLeft: `${16 * (depth + 1)}px` }}>
                        <span>↳ <LpLink href={chatHref(a.projectId, a.workstream)}>{askWords(a)}</LpLink></span>
                        <b>{moneyFine(a.usd)}</b>
                        <span className="usage-models-share">ask</span>
                      </li>
                    ))}
                  </React.Fragment>
                ))}
              </ul>
            </DisclosurePanel>
          </Disclosure>
        ))}
        {loose && (
          <div className="usage-bd-project-head usage-bd-unattributed">
            {/* Its tokens with no price sit in the name, so the figure and share line up with the projects' above. */}
            <span>Not tied to a project yet{loose.unpricedTokens > 0 && <span className="usage-bd-dim"> · + {tokenWords(loose.unpricedTokens)}</span>}</span>
            <b>{moneyFine(loose.usd)}</b>
            <span className="usage-models-share">{share(loose.usd, b.total.usd)}</span>
          </div>
        )}
      </div>
      {/* Cloud sessions never have a project: their dollars come out of the share first, so it waits for by model. */}
      {ready(model) && model.from === b.from && <Tip s={projectSuggestion(b, cloudUsd(model), projectsHref)} />}
    </SettingsRow>
  );
}

/** What the figures leave out: live estimates (tokens, no dollars) and spend not yet tied to a project. */
function Coverage({ model, project }: { model: Part<ModelBreakdown>; project: Part<ProjectBreakdown> }) {
  const notes: string[] = [];
  const loose = ready(project) ? project.unattributed : null;
  if (loose && (loose.usd > 0 || loose.unpricedTokens > 0)) {
    const parts = [loose.usd > 0 ? moneyFine(loose.usd) : '', loose.unpricedTokens > 0 ? `${tokenWords(loose.unpricedTokens)} with no price yet` : ''].filter(Boolean);
    notes.push(`Not tied to a project yet: ${parts.join(', and ')}.`);
  }
  if (ready(model) && model.estimatedTokens > 0) notes.push(`${tokenWords(model.estimatedTokens)} from live estimates (such as Cursor) have no dollar figure and aren't in it.`);
  if (notes.length === 0) return null;
  return <p className="sr-group-note">{notes.join(' ')}</p>;
}

function Breakdown() {
  const [win, setWin] = useState<SpendWindow>('month');
  const { model, backend, project, stale } = useBreakdowns(win);
  const [picked, setPicked] = useState<string | null>(readCompareWith);
  // The route says off (the flag changed under the page): show nothing, as with the flag off.
  if (model === 'off' || backend === 'off' || project === 'off') return null;
  const figures = ready(model) ? savingFigures(model.total, model.compare) : [];
  const choice = compareChoice(figures, picked);
  const pick = (m: string) => { setPicked(m); saveCompareWith(m); };
  const head = ready(model) ? model : ready(project) ? project : ready(backend) ? backend : null;
  return (
    <SettingsGroup
      title={<>Your spend{head ? ` · ${windowWords(head.from, head.to)}` : ''} {head && <span className="sr-group-count">≈ {moneyFine(head.total.usd)}</span>}</>}
      note={<>
        {/* Scope and estimate, once for the whole card. */}
        <b>{TERMAG_ONLY}:</b> Claude Code on your laptop, claude.ai and the desktop app's local sessions aren't in it.
        Every dollar is an estimate at list prices, before the flag source's discounts. Days are UTC.
      </>}>
      <div className="usage-bd-window">
        <ToggleButtonGroup appearance="elevated" aria-label="Days to show" selectionMode="single" disallowEmptySelection selectedKeys={[win]}
          onSelectionChange={keys => { const k = [...keys][0]; if (k === 'month' || k === '30') setWin(k); }}>
          <ToggleButton id="month" appearance="elevated">Month to date</ToggleButton>
          <ToggleButton id="30" appearance="elevated">Last 30 days</ToggleButton>
        </ToggleButtonGroup>
      </div>
      <SettingsCard stale={stale.model || stale.project}>
        <OnOtherModels figures={figures} choice={choice} onPick={pick} />
        <ByModel b={model} choice={choice} />
        <Costliest b={project} choice={choice} />
      </SettingsCard>
      <SettingsCard stale={stale.model}><ByDay b={model} /></SettingsCard>
      {/* Both its parts draw nothing with no spend on these days: no empty bordered card (#2540). */}
      {!(backendEmpty(backend) && projectEmpty(project)) && (
        <SettingsCard stale={stale.backend || stale.project}>
          <ByBackend b={backend} />
          <ByProject b={project} model={model} />
        </SettingsCard>
      )}
      <Coverage model={model} project={project} />
    </SettingsGroup>
  );
}

/** The card, behind usage-spend-enabled; off, nothing. */
export function UsageBreakdownCard() {
  const on = useFlag(FLAGS.usageSpend, false);
  return on ? <Breakdown /> : null;
}

export { breakdownFirst } from '../../../usage/spendBreakdown';
