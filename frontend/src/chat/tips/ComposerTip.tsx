// Composer tips: the card above the chat composer. One component for every tip: the tip's
// copy and primary button, Snooze (a day, a week, a month, or a date from a calendar) and Dismiss, then the tip's
// confirm with Undo, or one line after a dismiss. Which tip shows is pickTip's call; the tips are registry.ts.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Button, ButtonGroup, Calendar, CalendarCell, CalendarGrid, Dialog, Heading, IconButton, Menu, MenuItem, MenuTrigger, Popover, Text,
} from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { getLocalTimeZone, today, type DateValue } from '@internationalized/date';
import { LP_THEME } from '../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { FLAGS, useFlag } from '../../flags';
import type { TipSnooze } from '../../services/api';
import { pickTip, snoozeUntilDay, type Picked } from './pickTip';
import { TIPS } from './registry';
import { tipStates, useTipStates, type TipAnswer } from './tipStates';
import type { Tip, TipContext, TipMoment } from './types';
import './tips.css';

/** How long the confirm stays, and the line after a dismiss. */
export const DONE_MS = 8000;
export const DISMISSED_MS = 4000;
/** How often the card's clock moves, for the day cap and a snooze's end (a memoized `now` never would; Bugbot, #2661). */
export const CLOCK_MS = 60_000;

type Phase =
  | { kind: 'tip' }
  | { kind: 'done'; tip: Tip<TipMoment>; ctx: TipContext }
  | { kind: 'dismissed'; tip: Tip<TipMoment> };

export interface ComposerTipProps {
  /** What the tips read, but the time, which the card keeps; null while the chat can't have one (still loading). */
  ctx: Omit<TipContext, 'now'> | null;
  /** A card that needs the person is showing: no tip. */
  blocked: boolean;
  /** The phone layout: shorter copy, Snooze and Dismiss in a ⋯ menu. */
  phone: boolean;
  /** Tests: the registry. */
  tips?: readonly Tip<TipMoment>[];
}

export function ComposerTip({ ctx, blocked, phone, tips = TIPS }: ComposerTipProps) {
  const on = useFlag(FLAGS.chatComposerTips, false);
  const states = useTipStates(on && tips.length > 0);
  const [phase, setPhase] = useState<Phase>({ kind: 'tip' });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => clearInterval(t);
  }, [on]);
  const full: TipContext | null = useMemo(() => (ctx ? { ...ctx, now } : null), [ctx, now]);
  const picked: Picked | null = useMemo(
    () => (on && full ? pickTip({ tips, ctx: full, states, blocked }) : null),
    [on, full, tips, states, blocked],
  );
  const shownId = picked?.tip.id ?? null;

  useEffect(() => { if (shownId) { void ensureLaunchPadSprite(); void tipStates.shown(shownId); } }, [shownId]);
  // A different tip starts over: a stale error doesn't carry to it. The same tip coming back (a failed save puts it
  // back after hiding it) keeps its error, so the person sees why (Bugbot, #2661).
  const lastId = useRef<string | null>(null);
  useEffect(() => {
    if (shownId && shownId !== lastId.current) { lastId.current = shownId; setError(null); }
  }, [shownId]);

  // The confirm goes after DONE_MS or on the next send; the dismissed line after DISMISSED_MS.
  const running = ctx?.chat.running ?? false;
  useEffect(() => {
    if (phase.kind === 'tip') return;
    if (phase.kind === 'done' && running) { setPhase({ kind: 'tip' }); return; }
    const t = setTimeout(() => setPhase({ kind: 'tip' }), phase.kind === 'done' ? DONE_MS : DISMISSED_MS);
    return () => clearTimeout(t);
  }, [phase, running]);

  if (phase.kind === 'done') {
    const { tip } = phase;
    const undo = async () => {
      setBusy(true);
      try {
        await tip.undo(phase.ctx);
        // Undo is a no: the tip doesn't ask again.
        await tipStates.answer(tip.id, { dismiss: true }).catch(() => {});
        setPhase({ kind: 'tip' });
      } catch { setError("Couldn't undo it. Change it in Settings."); } finally { setBusy(false); }
    };
    return (
      <aside className={`composer-tip ${LP_THEME}`} role="status" data-done="">
        <span className="composer-tip-mark" data-ok="" aria-hidden="true"><Icon name="check-circle" size="medium" /></span>
        <div className="composer-tip-text">
          <div className="composer-tip-title">{tip.done.title}</div>
          <div className="composer-tip-body">
            {tip.done.body} Change it in <Link className="composer-tip-link" to={tip.done.settings.href}>{tip.done.settings.label}</Link>.
            {error && <span className="composer-tip-error"> {error}</span>}
          </div>
        </div>
        <ButtonGroup className="composer-tip-actions">
          <Button size="small" variant="minimal" isDisabled={busy} onPress={() => { void undo(); }}>Undo</Button>
        </ButtonGroup>
        <span className="composer-tip-timer" aria-hidden="true" style={{ animationDuration: `${DONE_MS}ms` }} />
      </aside>
    );
  }
  if (phase.kind === 'dismissed') {
    return (
      <div className="composer-tip-gone" role="status">
        <Icon name="check" size="small" />
        <span>Won't show this again. {phase.tip.done.settings.label} has the setting.</span>
      </div>
    );
  }
  if (!picked || !full) return null;

  const { tip, moment } = picked;
  const copy = tip.copy(moment, phone);
  const act = async () => {
    setBusy(true); setError(null);
    try { await tip.act(full); setPhase({ kind: 'done', tip, ctx: full }); } catch { setError(`Couldn't ${copy.action.toLowerCase()}. Try again, or use Settings.`); } finally { setBusy(false); }
  };
  const answer = async (a: TipAnswer) => {
    setError(null);
    if ('dismiss' in a) setPhase({ kind: 'dismissed', tip });
    try { await tipStates.answer(tip.id, a); } catch { setPhase({ kind: 'tip' }); setError("Couldn't save that. Try again."); }
  };
  return (
    <aside className={`composer-tip ${LP_THEME}`} aria-label="Tip" data-phone={phone || undefined}>
      <span className="composer-tip-mark" aria-hidden="true"><Icon name="lightbulb" size="medium" /></span>
      <div className="composer-tip-text">
        <div className="composer-tip-title">{copy.title}</div>
        <div className="composer-tip-body">{copy.body}</div>
        {error && <div className="composer-tip-error" role="alert">{error}</div>}
      </div>
      <ButtonGroup className="composer-tip-actions">
        <Button size="small" variant="primary" isDisabled={busy} onPress={() => { void act(); }}>{copy.action}</Button>
        <SnoozeMenu phone={phone} onAnswer={a => { void answer(a); }} />
        {!phone && <Button size="small" variant="minimal" onPress={() => { void answer({ dismiss: true }); }}>Dismiss</Button>}
      </ButtonGroup>
    </aside>
  );
}

const LENGTHS: { id: TipSnooze; label: string }[] = [
  { id: 'day', label: 'For a day' },
  { id: 'week', label: 'For a week' },
  { id: 'month', label: 'For a month' },
];

/** Snooze's menu, with a date of the person's own from a calendar; on the phone, ⋯ with Dismiss in it too. */
function SnoozeMenu({ phone, onAnswer }: { phone: boolean; onAnswer: (a: TipAnswer) => void }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [picking, setPicking] = useState(false);
  const now = today(getLocalTimeZone());
  const pick = (d: DateValue) => {
    setPicking(false);
    onAnswer({ snoozeUntil: snoozeUntilDay(d.year, d.month, d.day).toISOString() });
  };
  return (
    <>
      <MenuTrigger>
        {phone
          ? <IconButton ref={trigger} icon="more-horiz" variant="minimal" size="small" aria-label="Snooze or dismiss this tip" />
          : <Button ref={trigger} size="small" variant="minimal" className="composer-tip-snooze">Snooze<Icon name="chevron-down" size="small" /></Button>}
        <Popover placement={phone ? 'top end' : 'top start'} className={`${LP_THEME} chat-menu-popover composer-tip-menu`}>
          <Menu aria-label="Snooze this tip" onAction={key => {
            if (key === 'date') setPicking(true);
            else if (key === 'dismiss') onAnswer({ dismiss: true });
            else onAnswer({ snooze: key as TipSnooze });
          }}>
            {LENGTHS.map(l => (
              <MenuItem key={l.id} id={l.id} textValue={l.label}>
                <Icon name="clock" size="medium" aria-hidden="true" /><Text slot="label">{l.label}</Text>
              </MenuItem>
            ))}
            <MenuItem id="date" textValue="Until a date">
              <Icon name="calendar" size="medium" aria-hidden="true" /><Text slot="label">Until a date…</Text>
            </MenuItem>
            {phone ? (
              <MenuItem id="dismiss" textValue="Dismiss">
                <Icon name="cancel" size="medium" aria-hidden="true" /><Text slot="label">Dismiss</Text>
                <Text slot="description">Don't show this tip again</Text>
              </MenuItem>
            ) : null}
          </Menu>
        </Popover>
      </MenuTrigger>
      <Popover triggerRef={trigger} isOpen={picking} onOpenChange={setPicking} placement="top start" className={`${LP_THEME} composer-tip-date`}>
        <Dialog aria-label="Snooze until">
          <Calendar aria-label="Snooze until" minValue={now.add({ days: 1 })} maxValue={now.add({ days: 365 })} onChange={pick} autoFocus>
            <header className="composer-tip-date-head">
              <IconButton slot="previous" icon="chevron-left" aria-label="Previous month" variant="minimal" size="small" />
              <Heading level={6} size="small" />
              <IconButton slot="next" icon="chevron-right" aria-label="Next month" variant="minimal" size="small" />
            </header>
            <CalendarGrid>{date => <CalendarCell date={date} />}</CalendarGrid>
          </Calendar>
          <p className="composer-tip-date-note">It comes back after 9 AM that day, the next time it would help.</p>
        </Dialog>
      </Popover>
    </>
  );
}
