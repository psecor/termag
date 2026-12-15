// A chat's own spend on its header (Per chat; T11a), behind
// session-spend-enabled: "This chat: $12", the ledger's whole lifetime for the
// workstream with its asks, or a quiet "This chat: –" when nothing in it is priced
// (usage/sessionSpend.ts). Its first day ("since Nov 28") and what it covers are
// said once, in its tip.
//
// Hand-rolled, not LaunchPad: it is a line of text with a tip, not a control, and
// LaunchPad has no read-only figure. It takes keyboard focus only so the tip
// (Tooltips.tsx) can be read without a pointer.
//
// Off (or for a workstream the route leaves out, such as one on someone else's
// project, or before its first answer) it renders nothing, so the header is as on
// main.
//
// A priced figure opens a popover: where the dollars went by
// token class, and what the same tokens would have cost on each cheaper model the
// person's picker offers, labelled an estimate. Once it opens something it is a
// control, so it is LaunchPad's (DialogTrigger, Button, Popover, Dialog); the quiet
// "–" stays a line of text with a tip.
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Dialog, DialogTrigger, Heading, Popover } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { LP_THEME } from '../../launchpad/theme';
import { moneyFine, pct } from '../../usage/pace';
import { backendWords, compareView, savingWords, type CompareView } from '../../usage/spendCompare';
import { useSessionCompare, type CompareState } from '../../usage/useSessionCompare';
import type { Workstream } from '../../types';
import { FLAGS, useFlag } from '../../flags';
import { sessionSpendView, type SessionSpendView } from '../../usage/sessionSpend';
import { useSessionSpendReader, useSessionSpendSplit } from '../../usage/useSessionSpend';
import type { MenuAction } from './ContextMenu';
import { Tooltips } from './Tooltips';
// The popover's own styles, so Lab, which loads no chat.css, draws the same bar and rows.
import './sessionSpend.css';

/** Whether this person's headers show the ledger's figure (session-spend-enabled). */
export function useSessionSpendOn(): boolean {
  return useFlag<boolean>(FLAGS.sessionSpend, false) === true;
}

/** The ledger figure for a workstream, in words, once the route has one; null otherwise (and while off). */
export function useSessionSpendView(workstream: { id: string; createdAt?: string | null } | null | undefined) {
  const on = useSessionSpendOn();
  const hit = useSessionSpendSplit(workstream?.id, on);
  return on && hit ? sessionSpendView(hit.usd, workstream?.createdAt, new Date(), hit.asksUsd, hit) : null;
}

/** The popover's title and line: the fresh compare read's once it's in, the header's until then (Devin, #2668). */
export function popoverView(view: SessionSpendView, compare: CompareState | null, createdAt: string | null | undefined, now = new Date()): SessionSpendView {
  if (compare?.kind !== 'ready') return view;
  return sessionSpendView(compare.split.usd, createdAt, now, compare.split.asksUsd, compare.split);
}

/**
 * Which per-chat dollar figure a header shows: the ledger's while session-spend-enabled is on, and only it, so the
 * transcript's own total never stands in for a figure still loading or one the route left out (Bugbot, #2541);
 * the transcript's total, as on main, while it is off.
 */
export function headerCostFigure(on: boolean, ledger: SessionSpendView | null, total: number | null): 'ledger' | 'total' | null {
  if (on) return ledger ? 'ledger' : null;
  return total != null ? 'total' : null;
}

/**
 * The phone ⋯ menu's read-only spend row: the figure, with what it covers as the row's quieter line, since a phone
 * has no tip to hover (Devin, #2541).
 */
export function spendMenuAction(view: SessionSpendView): MenuAction {
  return { label: view.quiet ? view.label : view.text, hint: view.tip, disabled: true, onSelect: () => {} };
}

/** Settings › Usage, where the month's figure on each model is. */
export const USAGE_SETTINGS_HREF = '/settings#usage';

/**
 * Whether Settings › Usage shows the month on other models: the redesigned page has a Usage section only with
 * usage-pace-enabled on (SettingsShell), and the month's breakdown card is behind usage-spend-enabled. The classic
 * page has none, so without all three the popover offers no link (Devin, #2668), as Lab's usage link (SpendSummary).
 */
function useMonthOnOtherModels(): boolean {
  const redesign = useFlag(FLAGS.settingsRedesign, false);
  const pace = useFlag(FLAGS.usagePace, false);
  const spend = useFlag(FLAGS.usageSpend, false);
  return redesign && pace && spend;
}

/**
 * `monthHref`: where the popover's "See the month" goes, or null for none (Lab's top bar, whose routes are Lab's).
 */
export function SessionSpend({ workstream, monthHref: wanted = USAGE_SETTINGS_HREF }: { workstream: Pick<Workstream, 'id' | 'createdAt'> | null | undefined; monthHref?: string | null }) {
  const monthOn = useMonthOnOtherModels();
  const monthHref = monthOn ? wanted : null;
  const view = useSessionSpendView(workstream);
  const tipId = React.useId();
  // Open for one chat: switching chats shuts it, so it never reopens by itself on the next one (Bugbot, #2668).
  const [openFor, setOpenFor] = useState<string | null>(null);
  const open = !!workstream?.id && openFor === workstream.id;
  const setOpen = (o: boolean) => setOpenFor(o && workstream?.id ? workstream.id : null);
  const compare = useSessionCompare(workstream?.id, open);
  // The caveat's icon needs LaunchPad's sprite (docs/agents/gotchas.md, LaunchPad); Lab's top bar may not have it yet.
  useEffect(() => { if (open) void ensureLaunchPadSprite(); }, [open]);
  if (!view) return null;
  const shown = popoverView(view, compare, workstream?.createdAt);
  // The tip is the figure's description for a screen reader too: a hidden copy it points at (Devin, #2541).
  if (view.quiet) {
    return (
      <>
        <span className="chat-session-spend" data-quiet="true" data-tip={view.tip} aria-label={view.label} aria-describedby={tipId} tabIndex={0}>
          {view.text}
        </span>
        <span id={tipId} hidden>{view.tip}</span>
      </>
    );
  }
  return (
    <DialogTrigger isOpen={open} onOpenChange={setOpen}>
      {/* Its tip still says whose figure it is on hover and focus; a press opens the popover. */}
      <Button variant="minimal" size="small" className={`${LP_THEME} chat-session-spend chat-session-spend-btn`} data-tip={open ? undefined : view.tip}
        aria-label={view.label} aria-describedby={tipId}>
        {view.text}
      </Button>
      <span id={tipId} hidden>{view.tip}</span>
      <Popover placement="bottom end" className={`${LP_THEME} chat-spend-popover`}>
        <Dialog aria-label="This chat's spend" className="chat-spend-dialog">
          {/* The fresh read's figure and split once it's in, so the title and its line add up with the rows under them
              (Bugbot, Devin, #2668); the header's until then. */}
          <Heading slot="title" level={2} className="chat-spend-title">{shown.text}</Heading>
          <p className="chat-spend-sub">{shown.tip}</p>
          <SpendCompare state={compare} />
          {monthHref && <p className="chat-spend-foot"><Link to={monthHref} onClick={() => setOpen(false)}>See the month on other models</Link></p>}
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}

/** The popover's body: the classes, the models, the caveat; or why there are none. */
function SpendCompare({ state }: { state: CompareState | null }) {
  if (!state || state.kind === 'loading') return <p className="chat-spend-wait">Loading…</p>;
  if (state.kind === 'error') return <p className="chat-spend-wait">Couldn't load where it went. Try again in a minute.</p>;
  const v = compareView(state.usd, state.compare);
  if (!v) return <p className="chat-spend-wait">Nothing to compare yet.</p>;
  return <CompareBody v={v} />;
}

const cents = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** To the cent under $100, so a $1.72 model doesn't read as $2 beside a $2.07 one; the header's own rounding above. */
// From a cent up (moneyFine says "<$0.01" below one, never $0.00 for a real cost; Devin, #2668).
const centsOrFine = (v: number) => (v >= 0.01 && v < 100 ? cents.format(v) : moneyFine(v));

/** A class's share; a real one under half a percent is "<1%", never 0% (Bugbot, #2668). */
export const sharePct = (v: number) => (v > 0 && v < 0.005 ? '<1%' : pct(v));

export function CompareBody({ v }: { v: CompareView }) {
  return (
    <>
      <h3 className="chat-spend-sec">Where it went</h3>
      <div className="chat-spend-bar" aria-hidden="true">
        {v.classes.map(c => <span key={c.key} data-class={c.key} style={{ width: `${c.share * 100}%` }} />)}
      </div>
      <ul className="chat-spend-classes">
        {v.classes.map(c => (
          <li key={c.key}><span><i data-class={c.key} aria-hidden="true" />{c.label}</span><b>{centsOrFine(c.usd)}</b><span className="chat-spend-share">{sharePct(c.share)}</span></li>
        ))}
      </ul>
      <h3 className="chat-spend-sec">The same tokens on <span className="chat-spend-est">Estimate</span></h3>
      {v.alts.length === 0 ? <p className="chat-spend-wait">None of your models would have cost less.</p> : (
        <ul className="chat-spend-alts">
          {v.alts.map(a => (
            <li key={a.model}>
              <span>{a.label}{backendWords(a.backend) && <span className="chat-spend-dim"> {backendWords(a.backend)}</span>}</span>
              <b>{centsOrFine(a.usd)}</b>
              <span className="chat-spend-saving">{savingWords(a.saving)}</span>
            </li>
          ))}
        </ul>
      )}
      <p className="chat-spend-caveat">
        <Icon name="info-circle-outline" size="medium" aria-hidden="true" />
        <span>
          The same tokens aren't the same work: a cheaper model may need more turns, and its cache may miss where this one
          hit. Each model here gets this chat's tokens and cache hits at its list price. Only models your model picker offers.
        </span>
      </p>
    </>
  );
}

/**
 * Lab's top bar (App.tsx): the open chat's own figure, the same component and tip as its header in Chat, picked by
 * the workstream's name; nothing for a name with no row yet. Lab has no Chat app around it, so it mounts the same
 * Tooltips host the Chat app does, and opts the figure in with data-tips (Tooltips.tsx tipTarget): one tooltip, on
 * hover and on keyboard focus, in both (review on #2549).
 */
export function LabChatSpend({ workstreams, name }: { workstreams: ReadonlyArray<Pick<Workstream, 'id' | 'name' | 'createdAt'>>; name: string }) {
  const on = useSessionSpendOn();
  return (
    <span className="lab-chat-spend" data-tips>
      <SessionSpend workstream={workstreams.find(w => w.name === name)} monthHref={null} />
      {on && <Tooltips />}
    </span>
  );
}

/**
 * A sidebar row's own figure (T11b), behind the same flag and from the same batched store as the header: "$12", or
 * a faint "–" when nothing in it is priced, and nothing while it loads or for a row the route leaves out (someone
 * else's project). The row is too narrow for "This chat" and its first day, so they are in its tip, the header's
 * own ("This chat's spend since Nov 28, …"). A sidebar of N rows costs one read per refresh, not N
 * (usage/useSessionSpend.ts).
 */
export function RowSpend({ id, createdAt }: { id: string | null | undefined; createdAt?: string | null }) {
  return <RowSpendFigure view={useSessionSpendView(id ? { id, createdAt } : null)} />;
}

/** RowSpend's figure for a view already read (a session card reads it to put it in its own tip too). */
export function RowSpendFigure({ view }: { view: SessionSpendView | null }) {
  if (!view) return null;
  return (
    <>
      <span className="chat-row-spend" data-quiet={view.quiet ? 'true' : undefined} data-tip={view.tip} aria-hidden="true">{view.figure}</span>
      <span className="chat-sr">, {view.label}</span>
    </>
  );
}

/**
 * For a sidebar list: a row's figure tip by its workstream, or null (off, loading, left out). The list puts it in
 * the row's own tip, which is what keyboard focus shows, since the figure itself takes no focus inside the row's
 * link (Bugbot, Devin on #2552). The row's RowSpend asks for the figure; this only reads it.
 */
export function useRowSpendTip(): (id: string | null | undefined, createdAt?: string | null) => string | null {
  const on = useSessionSpendOn();
  const read = useSessionSpendReader(on);
  return (id, createdAt) => {
    const hit = read(id);
    return hit ? rowSpendTip(sessionSpendView(hit.usd, createdAt, new Date(), hit.asksUsd, hit)) : null;
  };
}

/**
 * A row's own tip line for its figure: whose it is, led by the amount and its first day, then what it covers, since
 * the row's tip is read where the figure is covered (a card's hover actions) or not seen (keyboard focus), and the
 * tip alone names no amount unless it splits one (Devin on #2552). The quiet marker's tip already says there is none.
 */
export function rowSpendTip(view: SessionSpendView): string {
  return view.quiet ? view.tip : `${view.label}, its first day. ${view.about}`;
}
