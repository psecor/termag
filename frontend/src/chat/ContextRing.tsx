// The session composer's context ring (chat/contextUsage.ts): a round button
// with two rings. The outer one fills with Claude's context window; the inner
// one, there once Claude has reported plan usage, fills with the fullest plan
// window. Each has its own colour, which the popover's bars share, and turns
// amber or red as it fills. Hovering it shows its one-line label as a tooltip;
// a click (or Enter) opens the numbers in LaunchPad's Popover, anchored above
// the ring with its arrow, a fixed width kept inside the viewport (the old hover peek closed in the gap on the way to its buttons, and a phone
// stretched it across the composer). It stays open until Escape, a click
// elsewhere or the ring again. It is a dialog, so while it is open the
// session's Escape-to-stop (useSdkChat) stands down and Escape closes it: a
// deliberate click, not a glance, opened it. A plan
// window's status can colour the inner ring too: an Enterprise seat's
// extra-usage window has no utilization, only allowed, allowed_warning or
// rejected.
//
// Compact now and Clear (agent chat-context-v1) sit under the numbers when the
// session offers them: opening the popover and clicking one is the whole
// interaction, with no confirm. A clear can be taken back: until the next
// message, Resume puts the cleared session back. They are LaunchPad's small
// default buttons (moved them off btn-tiny, as the composer's Trust
// went), each with its explanation, or why it is disabled, in its tooltip
// (data-tip, pages/chat/Tooltips.tsx). What cannot apply is hidden, not disabled: Resume whenever
// it cannot be used, Compact or Clear where this chat can never do them. The popover keeps
// one layout whatever it holds (every line is one line, the meter is always
// there, the actions are one row), so it never resizes under the pointer.
//
// Usage (chat/sessionUsage.ts) sits under the context: the turns the
// chat ran and their tokens as a two-column grid, then what it cost. Its
// tokens are the main thread's; dollars only for a Claude model, whose cost
// Claude Code knows (a Fireworks or GPT chat says why it has none).
//
// Breakdown (chat/contextReading.ts) follows: Claude's own categories
// after the newest reply, as one stacked bar of the window and a row each,
// largest first; the autocompact buffer and free space close the bar, quieter.
// Without one (chat-context-breakdown-enabled off, an older box agent) the
// chat's latest /context stands in, as before. A Codex chat says that Codex
// reports only how full its context is.
import React from 'react';
import { Button, Dialog, DialogTrigger, OverlayArrow, Popover, Pressable } from '@launchpad-ui/components';
import { LP_THEME } from '../launchpad/theme';
import { HANDOFF_WHEN } from './handoff';
import { formatCost, type ActionState, type ContextAction } from './sdkChat';
import type { ContextBreakdown } from './contextBreakdown';
import type { SessionUsage } from './sessionUsage';
import { readingView, type ContextReading, type ReadingRow } from './contextReading';
import {
  contextView, emptyUsage, formatTokens, planPercent, planTone, resetText, ringLabel, ringTone, shownWindows, statusTone, windowLabel,
  windowPercent, windowValue, type ChatUsage, type RingTone,
} from './contextUsage';

const SIZE = 20;
const STROKE = 2.25;
const GAP = 1;
const OUTER_R = (SIZE - STROKE) / 2;
const INNER_R = OUTER_R - STROKE - GAP;

/** Which ring a bar or an arc belongs to, for its colour. */
type RingKind = 'context' | 'plan';

/** One ring: its track, and an arc from twelve o'clock for the percent. */
function Ring({ r, kind, percent, tone }: { r: number; kind: RingKind; percent: number | null; tone: RingTone }) {
  const circumference = 2 * Math.PI * r;
  const fill = Math.min(100, percent ?? 0);
  // The arc stays mounted at zero, faded out, so a clear or a compact winds it down instead of dropping it in one frame.
  return (
    <>
      <circle className="chat-ring-track" data-kind={kind} data-tone={fill > 0 || tone === 'ok' ? undefined : tone} cx={SIZE / 2} cy={SIZE / 2} r={r} fill="none" strokeWidth={STROKE} />
      <circle
        className="chat-ring-arc" data-kind={kind} data-tone={tone} data-empty={fill > 0 ? undefined : ''}
        cx={SIZE / 2} cy={SIZE / 2} r={r} fill="none" strokeWidth={STROKE} strokeLinecap="round"
        strokeDasharray={circumference} strokeDashoffset={circumference * (1 - fill / 100)}
        transform={`rotate(-90 ${SIZE / 2} ${SIZE / 2})`}
      />
    </>
  );
}

/** A row's label: one line, cut with an ellipsis when the popover is too narrow, its full text the tooltip. */
function RowLabel({ text }: { text: string }) {
  return <span className="chat-ring-row-label" title={text}>{text}</span>;
}

function Meter({ kind, percent, tone }: { kind: RingKind; percent: number; tone: RingTone }) {
  return (
    <div className="chat-ring-meter" data-kind={kind} data-tone={tone} aria-hidden="true">
      <i style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
    </div>
  );
}

/** One row of the Breakdown list: its colour's swatch, its name and its tokens · share of the window. */
function ReadingLine({ row }: { row: ReadingRow }) {
  return (
    <div className="chat-ring-row chat-ring-part" data-muted={row.muted || undefined}>
      <span className="chat-ring-swatch" data-tone={row.tone} aria-hidden="true" />
      <RowLabel text={row.name} />
      <b>{formatTokens(row.tokens)} · {row.percent}%</b>
    </div>
  );
}

/** The Breakdown section: the window as one stacked bar, then a row per category; deferred tools, not in it, in a note. */
function ReadingRows({ view }: { view: NonNullable<ReturnType<typeof readingView>> }) {
  const { used, window, rows, reserved, deferred } = view;
  return (
    <>
      <hr className="chat-ring-sep" />
      <div className="chat-ring-head">Breakdown</div>
      <div className="chat-ring-sub">{`${formatTokens(used)} of ${formatTokens(window)} · after the last reply`}</div>
      <div className="chat-ring-stack" aria-hidden="true">
        {[...rows, ...reserved].map(r => <i key={r.key} data-tone={r.tone} style={{ width: `${Math.max(0, Math.min(100, r.percent))}%` }} />)}
      </div>
      {rows.map(r => <ReadingLine key={r.key} row={r} />)}
      {reserved.map(r => <ReadingLine key={r.key} row={r} />)}
      {deferred > 0 && <div className="chat-ring-note">{`${formatTokens(deferred)} of tools deferred until searched for`}</div>}
    </>
  );
}

/** One cell of the Usage grid: a label and its number, on one line. */
function UsageCell({ label, value }: { label: string; value: string }) {
  return (
    <div className="chat-ring-cell">
      <span className="chat-ring-row-label">{label}</span>
      <b>{value}</b>
    </div>
  );
}

/**
 * The Usage section: the turns and their tokens in a two-column grid, then the cost rows (`costRows`, null for a
 * chat Claude Code can't price) and the last turn's cost, or why there are no dollars.
 */
function UsageRows({ session, withSubagents, costRows }: { session: SessionUsage; withSubagents: boolean; costRows: React.ReactNode }) {
  const { turns, counted, tokens, cacheHit, lastTurnUsd, unpriced } = session;
  const known = counted > 0;
  const tok = (n: number) => (known ? formatTokens(n) : '—');
  // Which turns the tokens are of: an older box agent's turns didn't say theirs, and a subagent's are never in them.
  const of = [
    counted < turns ? (known ? `Tokens from ${counted} of ${turns} turns` : 'Tokens from the next turn on') : null,
    known && withSubagents ? 'main thread only' : null,
  ].filter(Boolean).join(' · ');
  return (
    <>
      <hr className="chat-ring-sep" />
      <div className="chat-ring-head">Usage</div>
      <div className="chat-ring-grid">
        <UsageCell label="Turns" value={String(turns)} />
        <UsageCell label="Cache hit" value={cacheHit != null ? `${cacheHit}%` : '—'} />
        <UsageCell label="Input" value={tok(tokens.input)} />
        <UsageCell label="Output" value={tok(tokens.output)} />
        <UsageCell label="Cache read" value={tok(tokens.cacheRead)} />
        <UsageCell label="Cache write" value={tok(tokens.cacheWrite)} />
      </div>
      {of && <div className="chat-ring-note">{of}</div>}
      {costRows}
      {lastTurnUsd != null && (
        <div className="chat-ring-row chat-ring-last">
          <RowLabel text="Last turn" />
          <b>{session.lastTurnEstimated ? '≈' : ''}{formatCost(lastTurnUsd)}</b>
        </div>
      )}
      {unpriced && <div className="chat-ring-note chat-ring-unpriced" title={unpriced}>{unpriced}</div>}
    </>
  );
}

/** The popover's actions: shown only when the session offers them (chat/sdkChat.ts contextActions). */
export interface ContextControls {
  /** null: this chat can never do it, so it is not shown. */
  clear: ActionState | null;
  compact: ActionState | null;
  /** Resume previous context is on offer: a clear, and no message since. */
  resume: boolean;
  /** The action on its way to the box. */
  /** The context change on its way: one of the ring's actions, or a handoff's write turn not yet seen. */
  busy?: ContextAction | 'handoff' | null;
  onAction: (action: ContextAction) => void;
  /** Hand off… (chat-handoff-ui-enabled): null or absent where this chat never can. */
  handoff?: ActionState | null;
  /** Opens the Hand off dialog (pages/chat/HandoffDialog.tsx); the popover closes as it opens. */
  onHandoff?: () => void;
}

export function ContextRing({ usage = emptyUsage, costUsd, sinceClearedUsd = null, compactedFrom = null, breakdown = null, claudeCode = true, reading = null, autoBreakdown = false, codex = false, withSubagents = false, split = null, session = null, actions = null, autoCompacts = false, now = Date.now }: {
  /** Claude Code runs the chat, so it compacts by itself as the context fills: the popover says when. */
  autoCompacts?: boolean;
  usage?: ChatUsage;
  /** Claude's breakdown after the newest reply (chat/contextReading.ts); null without one. */
  reading?: ContextReading | null;
  /** The box sends a breakdown after every reply (chat-context-breakdown-enabled): before the first, the hint says it's coming. */
  autoBreakdown?: boolean;
  /** A Codex chat, which reports how full its context is and never what fills it. */
  codex?: boolean;
  /** The chat's Usage rows (chat/sessionUsage.ts); null before its first turn. */
  session?: SessionUsage | null;
  /** The whole chat, across clears: it never goes down. */
  costUsd: number | null;
  /**
   * The chat ran subagents, which its cost includes: it's Claude's own total for the session, and Claude counts a
   * subagent's calls in it (checked against the transcripts). The row says so.
   */
  withSubagents?: boolean;
  /**
   * The chat's main thread's own cost beside its total (chat/sdkChat.ts chatCostSplit):
   * the two rows replace the one. Null keeps the one row (an older box agent).
   */
  split?: { mainUsd: number; totalUsd: number } | null;
  /** Since the context was last cleared (chat/sdkChat.ts costSinceCleared); null when it never was. */
  sinceClearedUsd?: number | null;
  /** The context the last compaction started from, until a reply says the new size. */
  compactedFrom?: number | null;
  /** Claude's own breakdown, from the chat's latest `/context` (chat/contextBreakdown.ts); null with none since its last clear. */
  breakdown?: ContextBreakdown | null;
  claudeCode?: boolean;
  actions?: ContextControls | null;
  /** The clock, for the reset times (tests pass a fixed one). */
  now?: () => number;
}) {
  const ctx = contextView(usage);
  const windows = shownWindows(usage.limits);
  const costLabel = (usd: number) => `${session?.estimated ? '≈' : ''}${formatCost(usd)}`;
  // What the chat cost: one row, or the main thread's beside the total (the split). In Usage when there is one.
  const costRows = (
    <>
      {costUsd != null && split && formatCost(split.totalUsd) !== formatCost(split.mainUsd) ? (
        <>
          <div className="chat-ring-row chat-ring-cost-main">
            <RowLabel text="This chat (main thread)" />
            <b>{costLabel(split.mainUsd)}</b>
          </div>
          <div className="chat-ring-row chat-ring-cost-total">
            {/* Since cleared is whole turns' cost, subagents' included (costSinceCleared), so it goes with the total. */}
            <RowLabel text={['With subagents', sinceClearedUsd != null ? `${costLabel(sinceClearedUsd)} since cleared` : null].filter(Boolean).join(' · ')} />
            <b>{costLabel(split.totalUsd)}</b>
          </div>
        </>
      ) : costUsd != null && (
        <div className="chat-ring-row">
          <RowLabel text={[session?.estimated ? 'This chat (includes estimates)' : 'This chat', withSubagents ? 'includes subagents' : null, sinceClearedUsd != null ? `${costLabel(sinceClearedUsd)} since cleared` : null].filter(Boolean).join(' · ')} />
          <b>{costLabel(costUsd)}</b>
        </div>
      )}
    </>
  );

  return (
    <div className="chat-ring">
      <DialogTrigger>
        {/* termag's own round button (its two rings), made the trigger by LaunchPad's Pressable. */}
        <Pressable>
          <button type="button" className="chat-icon-btn chat-ring-btn" aria-label={ringLabel(usage)} data-tip={ringLabel(usage)}>
            <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true">
              <Ring r={OUTER_R} kind="context" percent={ctx?.percent ?? null} tone={ringTone(ctx?.percent ?? null)} />
              {windows.length > 0 && <Ring r={INNER_R} kind="plan" percent={planPercent(usage)} tone={planTone(usage)} />}
            </svg>
          </button>
        </Pressable>
        <Popover className={`${LP_THEME} chat-ring-pop`} placement="top" offset={10} containerPadding={8}>
          <OverlayArrow />
          {/* data-tips: portalled out of .chat-root, so the simple UI's tooltips show its buttons' data-tip only with it (pages/chat/Tooltips.tsx). */}
          <Dialog className="chat-ring-dialog" aria-label="Context and usage" data-tips="">
          <div className="chat-ring-head">Context</div>
          <div className="chat-ring-sub">
            {ctx ? `${formatTokens(ctx.used)} of ${formatTokens(ctx.window)} tokens · ${ctx.percent}%`
              : compactedFrom != null ? `Compacted from ${formatTokens(compactedFrom)} tokens` : 'Fills in with the next reply'}
          </div>
          {ctx && autoCompacts ? (
            // What happens when it fills: Claude Code compacts by itself a little short of the window, so "near".
            <div className="chat-ring-note chat-ring-autocompact">
              {`Claude compacts this chat on its own near ${formatTokens(ctx.window)}`}
              {ctx.window < ctx.modelWindow ? `, before the model's ${formatTokens(ctx.modelWindow)} window fills` : ''}
            </div>
          ) : ctx && ctx.window < ctx.modelWindow && (
            <div className="chat-ring-note">{`Compacts at ${formatTokens(ctx.window)} · the model's window is ${formatTokens(ctx.modelWindow)}`}</div>
          )}
          <Meter kind="context" percent={ctx?.percent ?? 0} tone={ringTone(ctx?.percent ?? null)} />
          {session ? <UsageRows session={session} withSubagents={withSubagents} costRows={session.unpriced && !session.estimated ? null : costRows} /> : costRows}
          {/* Codex's own measure first: a breakdown Claude made before a switch to Codex is another context's (Devin, #2298). */}
          {codex ? <div className="chat-ring-note">Codex reports how full the context is, not what fills it</div> : reading && readingView(reading) ? <ReadingRows view={readingView(reading)!} /> : claudeCode && (breakdown ? (
            <>
              <hr className="chat-ring-sep" />
              <div className="chat-ring-head">{"Claude's breakdown"}</div>
              <div className="chat-ring-sub">{['From /context', breakdown.tokens].filter(Boolean).join(' · ')}</div>
              {breakdown.categories.map(c => (
                // What isn't in the context it counts (deferred tools, free space) reads quieter, as in /context's own total.
                <div key={c.category} className="chat-ring-row chat-ring-part" data-muted={/\(deferred\)|^free space$/i.test(c.category) || undefined}>
                  <RowLabel text={c.category} />
                  <b>{c.tokens} · {c.percent}</b>
                </div>
              ))}
            </>
          ) : costUsd != null && <div className="chat-ring-note">{autoBreakdown ? "Claude's breakdown fills in after the next reply, or type /context" : "Type /context for Claude's breakdown"}</div>)}
          {actions && <ContextActions actions={actions} />}
          {windows.length > 0 && (
            <>
              <hr className="chat-ring-sep" />
              <div className="chat-ring-head">Plan usage</div>
              {windows.map(([type, w]) => {
                const p = windowPercent(w);
                const said = statusTone(w);
                return (
                  <div key={type} className="chat-ring-window">
                    <div className="chat-ring-row">
                      <RowLabel text={windowLabel(type)} />
                      <b data-tone={said === 'ok' ? undefined : said}>{windowValue(w)}</b>
                    </div>
                    {p != null && <Meter kind="plan" percent={p} tone={said === 'danger' ? 'danger' : ringTone(p)} />}
                    {(w.detail || w.resetsAt != null) && (
                      <div className="chat-ring-note">{[w.detail, w.resetsAt != null ? resetText(w.resetsAt, now()) : null].filter(Boolean).join(' · ')}</div>
                    )}
                  </div>
                );
              })}
            </>
          )}
          </Dialog>
        </Popover>
      </DialogTrigger>
    </div>
  );
}

const COMPACT_TIP = 'Summarise the conversation now and go on from the summary (uses a turn; the transcript shows Context compacted)';
const CLEAR_TIP = 'Start the next message with an empty context';
const RESUME_TIP = 'Resume previous context: undo the clear (until you send a message)';
const HANDOFF_TIP = 'Have the agent write a handoff (goal, state, decisions, next steps), then start fresh from it';

/**
 * One row: Compact and Clear, then Resume while a clear can be taken back.
 * Resume comes last, so the other two never move under the pointer when it
 * comes or goes; it hides while another action is on its way. Labels never
 * change; a busy action disables Compact and Clear.
 */
function ContextActions({ actions }: { actions: ContextControls }) {
  const { clear, compact, resume, busy, onAction, handoff, onHandoff } = actions;
  const tip = (a: ActionState, why: string) => (a.enabled ? why : a.reason ?? why);
  // The pressed button disables itself while its action is on its way, which would drop focus to the page and leave
  // Escape nothing to close: focus goes back to the popover's dialog first.
  const run = (action: ContextAction) => (e: { target: Element }) => {
    e.target.closest<HTMLElement>('[role="dialog"]')?.focus();
    onAction(action);
  };
  if (!clear && !compact && !resume && !handoff) return null;
  return (
    <>
      <hr className="chat-ring-sep" />
      <div className={`chat-ring-actions ${LP_THEME}`} aria-busy={busy != null || undefined}>
        {compact && (
          <Button variant="default" size="small" className="chat-ring-compact" isDisabled={!compact.enabled || busy != null} data-tip={tip(compact, COMPACT_TIP)} onPress={run('compact')}>Compact now</Button>
        )}
        {clear && (
          <Button variant="default" size="small" className="chat-ring-clear" isDisabled={!clear.enabled || busy != null} data-tip={tip(clear, CLEAR_TIP)} onPress={run('clear')}>Clear</Button>
        )}
        {handoff && onHandoff && (
          // slot="close": the popover closes as the dialog opens, rather than sitting over it.
          <Button variant="default" size="small" className="chat-ring-handoff" slot="close" isDisabled={!handoff.enabled || busy != null} data-tip={tip(handoff, HANDOFF_TIP)} onPress={onHandoff}>Hand off…</Button>
        )}
        {resume && busy == null && (
          <Button variant="default" size="small" className="chat-ring-resume" data-tip={RESUME_TIP} onPress={run('resume')}>Resume</Button>
        )}
      </div>
      {handoff && <div className="chat-ring-note chat-ring-handoff-when">{HANDOFF_WHEN}</div>}
    </>
  );
}
