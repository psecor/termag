// Needs-you (plan-v2 Q14), at /chat/needs-you behind agent-processes-enabled:
// what the person's agent processes wait on them for, across their projects, in importance order (chat/needsYou.ts
// orderNeedsYou: priority, highest first, then the deadline). Each item says what it is, the prioritizer's reason when
// it gave one, the process, instance and step it belongs to, what it asks and on what evidence, and offers only the
// actions Q13's API gives it: answer (a question's declared answers, or an agent's ask in words), delegate or give
// back, forward with a note, and resume. Every action is the item's own path (`actions`); the server checks the
// person's role, the flag and the answer again. The list re-reads on the backend's `needs-you` push
// (agentProcesses/needsYouFeed.ts), never on a timer. Everything is LaunchPad's; outside text (evidence, variables,
// notes) is shown as text, never as markup.
import { useEffect, useMemo, useState } from 'react';
import {
  Button, Dialog, DialogTrigger, Form, IconButton, Input, Label, Popover, ProgressBar, TextArea, TextField,
} from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { needsYouApi } from '../../services/api';
import { fmtAge } from '../../utils/format';
import {
  actionOutcome, actionRequest, KIND_LABEL, NEEDS_YOU_LABEL, needsYou, timeMs, useNeedsYou,
  type ActionOutcome, type NeedsYouAction, type NeedsYouItem, type NeedsYouStore,
} from '../../chat/needsYou';
import { ChatHistoryButton } from './chatChrome';

type Act = (item: NeedsYouItem, action: NeedsYouAction) => Promise<ActionOutcome>;

/** What an action that ended its item said: the card is gone, so the page says it (`ended` in useAct). */
export interface EndedNotice { key: string; title: string; where: string; outcome: ActionOutcome }

/** The most ended-item notices the page keeps on screen, newest first. */
const NOTICES_MAX = 5;

/**
 * Run an action: send it, then take the item out if it ended (an answer, a resume, or someone got there first) and
 * read the list again. Its card goes with it, so `ended` hears what the action said (a late answer kept as a record,
 * an item already gone), for the page to show in its place.
 */
export function useAct(store: NeedsYouStore, send: typeof needsYouApi.act = needsYouApi.act, ended?: (item: NeedsYouItem, outcome: ActionOutcome) => void): Act {
  return async (item, action) => {
    const req = actionRequest(item, action);
    if (!req) return { ok: false, late: false, message: "This item doesn't offer that." };
    const res = await send(req.path, req.body);
    const outcome = actionOutcome(action, res.status, res.body);
    // Ended: answered (on time or late), resumed; or someone got there first.
    if ((outcome.ok && (action.kind === 'answer' || action.kind === 'resume')) || outcome.code === 'gone') {
      ended?.(item, outcome);
      store.drop(item.id);
    }
    void store.refresh();
    return outcome;
  };
}

/** When it's due, in words: "due in 12m", "overdue by 3m"; null with no deadline. */
export function dueText(due: string | null, now: number): string | null {
  const ms = timeMs(due);
  if (Number.isNaN(ms)) return null;
  return ms >= now ? `due in ${fmtAge(ms - now)}` : `overdue by ${fmtAge(now - ms)}`;
}

function valueText(v: unknown): string {
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v); } catch { return String(v); }
}

/** Where the item belongs: project, process, instance (its business key, else its id), version and step. */
function Where({ item }: { item: NeedsYouItem }) {
  const parts: Array<{ k: string; v: string; code?: boolean }> = [{ k: 'Project', v: item.project.name }, { k: 'Process', v: item.process.ref, code: true }];
  if (item.instance) {
    parts.push({ k: 'Instance', v: item.instance.businessKey ?? item.instance.id, code: true });
    if (item.instance.version != null) parts.push({ k: 'Version', v: `v${item.instance.version}` });
  }
  if (item.step) parts.push({ k: 'Step', v: item.step.name ?? item.step.activityId });
  return (
    <dl className="ny-where">
      {parts.map(p => (
        <div key={p.k} className="ny-where-part"><dt>{p.k}</dt><dd>{p.code ? <code>{p.v}</code> : p.v}</dd></div>
      ))}
    </dl>
  );
}

/** Delegate to a member, or forward with a note: a small form in a popover. */
function RouteForm({ item, kind, act, onDone }: { item: NeedsYouItem; kind: 'delegate' | 'forward'; act: Act; onDone: (o: ActionOutcome) => void }) {
  const [open, setOpen] = useState(false);
  const [to, setTo] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = kind === 'delegate' ? 'Delegate' : 'Forward';
  const submit = async () => {
    if (!to.trim() || busy) return;
    setBusy(true);
    setError(null);
    const o = await act(item, kind === 'delegate' ? { kind, to } : { kind, to, note });
    setBusy(false);
    if (!o.ok) { setError(o.message); return; }
    setOpen(false); setTo(''); setNote('');
    onDone(o);
  };
  return (
    <DialogTrigger isOpen={open} onOpenChange={setOpen}>
      <Button size="small" variant="minimal">
        <Icon name={kind === 'delegate' ? 'person' : 'share'} size="medium" aria-hidden="true" />{label}…
      </Button>
      <Popover className={`${LP_THEME} ny-route-pop`} placement="bottom start">
        <Dialog aria-label={`${label} "${item.title}"`}>
          <Form onSubmit={e => { e.preventDefault(); void submit(); }} className="ny-route-form">
            <p className="ny-route-help">
              {kind === 'delegate'
                ? 'Hand it to one member who could answer it. Until it is given back, only they or a project owner can answer.'
                : 'Point a member at it with a note. It goes to the top of their list; anyone who could answer still can.'}
            </p>
            <TextField value={to} onChange={setTo} type="email" isDisabled={busy} autoFocus>
              <Label>Their email</Label>
              <Input placeholder="name@example.com" spellCheck={false} />
            </TextField>
            {kind === 'forward' && (
              <TextField value={note} onChange={setNote} isDisabled={busy}>
                <Label>Note</Label>
                <TextArea rows={2} maxLength={4000} />
              </TextField>
            )}
            {error && <p className="ny-error" role="alert">{error}</p>}
            <div className="ny-route-actions">
              <Button size="small" variant="minimal" onPress={() => setOpen(false)} isDisabled={busy}>Cancel</Button>
              <Button type="submit" size="small" variant="primary" isDisabled={busy || !to.trim()}>{busy ? 'Sending…' : label}</Button>
            </div>
          </Form>
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}

/** One item: what it is, why it ranks where it does, where it belongs, what it asks, and its actions. */
export function NeedsYouCard({ item, act, now }: { item: NeedsYouItem; act: Act; now: number }) {
  const [note, setNote] = useState('');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<ActionOutcome | null>(null);
  const due = dueText(item.due, now);
  const answerable = Boolean(item.actions.answer);
  const run = async (action: NeedsYouAction) => {
    setBusy(true);
    setOutcome(null);
    const o = await act(item, action);
    setBusy(false);
    setOutcome(o);
  };
  const vars = Object.entries(item.variables ?? {});
  const headingId = `ny-${item.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
  return (
    <li className="ny-item" data-kind={item.kind} aria-labelledby={headingId}>
      <div className="ny-item-top">
        <span className="ny-pill" data-kind={item.kind}>{KIND_LABEL[item.kind]}</span>
        {item.forwardedToYou && <span className="ny-pill" data-tone="info">Forwarded to you</span>}
        <span className="ny-meta" title="Priority, 0–100: how much waits on it">Priority {item.priority}</span>
        {due && <span className="ny-meta" data-overdue={due.startsWith('overdue') || undefined}>{due}</span>}
        <span className="ny-meta">opened {fmtAge(Math.max(0, now - (timeMs(item.createdAt) || now)))} ago</span>
      </div>
      <h3 id={headingId} className="ny-title">{item.title}</h3>
      {item.priorityReason && <p className="ny-reason"><Icon name="info" size="medium" aria-hidden="true" />{item.priorityReason}</p>}
      <Where item={item} />
      {item.question && item.question !== item.title && <p className="ny-question">{item.question}</p>}
      {item.evidence && <div className="ny-evidence">{item.evidence}</div>}
      {vars.length > 0 && (
        <dl className="ny-vars" aria-label="Process data">
          {vars.map(([k, v]) => <div key={k} className="ny-var"><dt><code>{k}</code></dt><dd>{valueText(v)}</dd></div>)}
        </dl>
      )}
      {item.recommendation && <p className="ny-recommendation">{item.recommendation}</p>}
      {item.assignee && <p className="ny-routing">Delegated to {item.assignee.name}</p>}
      {item.forwards.map((f, n) => (
        <p key={`${f.at}-${n}`} className="ny-routing">
          {f.by.name} forwarded it to {f.toYou ? 'you' : f.to.name}{f.note ? `: ${f.note}` : ''}
        </p>
      ))}
      {answerable && (
        <div className="ny-answer">
          {item.kind === 'needs_person' && (
            <TextField value={text} onChange={setText} isDisabled={busy || !item.canAnswer} className="ny-text">
              <Label>Your answer</Label>
              <TextArea rows={2} maxLength={8000} placeholder="In your own words" />
            </TextField>
          )}
          {item.kind === 'question' && item.choices.length > 0 && (
            <TextField value={note} onChange={setNote} isDisabled={busy || !item.canAnswer} className="ny-note">
              <Label>Note (optional, kept with your answer)</Label>
              <Input maxLength={4000} />
            </TextField>
          )}
          <div className="ny-choices" role="group" aria-label="Answers">
            {item.choices.map(c => (
              <Button key={c.id} size="small" variant={item.kind === 'question' ? 'default' : 'minimal'} isDisabled={busy || !item.canAnswer}
                onPress={() => void run({ kind: 'answer', choice: c.id, ...(item.kind === 'question' ? { note } : { text }) })}>
                {c.label}{item.defaultAnswer === c.id ? ' (default)' : ''}
              </Button>
            ))}
            {item.kind === 'needs_person' && (
              <Button size="small" variant="primary" isDisabled={busy || !item.canAnswer || !text.trim()} onPress={() => void run({ kind: 'answer', text })}>
                Send answer
              </Button>
            )}
          </div>
          {!item.canAnswer && item.whyNot && <p className="ny-why-not">{item.whyNot}</p>}
        </div>
      )}
      <div className="ny-actions">
        {item.actions.resume && (
          <Button size="small" variant="primary" isDisabled={busy} onPress={() => void run({ kind: 'resume' })}>
            <Icon name="play" size="medium" aria-hidden="true" />Resume
          </Button>
        )}
        {item.actions.delegate && <RouteForm item={item} kind="delegate" act={act} onDone={setOutcome} />}
        {item.actions.delegate && item.assignee && (
          <Button size="small" variant="minimal" isDisabled={busy} onPress={() => void run({ kind: 'delegate', to: null })}>Give back</Button>
        )}
        {item.actions.forward && <RouteForm item={item} kind="forward" act={act} onDone={setOutcome} />}
      </div>
      {outcome && <p className={outcome.ok ? 'ny-done' : 'ny-error'} role={outcome.ok ? 'status' : 'alert'}>{outcome.message}</p>}
    </li>
  );
}

export function NeedsYouPage({ store = needsYou, send }: { store?: NeedsYouStore; send?: typeof needsYouApi.act }) {
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  const state = useNeedsYou(true, store);
  const [notices, setNotices] = useState<EndedNotice[]>([]);
  const act = useAct(store, send, (item, outcome) => setNotices(n => [{
    key: `${item.id}:${Date.now()}`, title: item.title,
    where: [item.process.ref, item.instance?.businessKey ?? item.instance?.id].filter(Boolean).join(' · '), outcome,
  }, ...n].slice(0, NOTICES_MAX)));
  const [now, setNow] = useState(() => Date.now());
  // The clock words ("due in 12m") move a minute at a time; the list itself only re-reads on a push.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  const list = state.status === 'ready' ? state.list : state.status === 'error' ? state.list : null;
  const items = useMemo(() => list?.items ?? [], [list]);
  return (
    <div className="chat-view">
      <section className={`chat-conv ny-page ${LP_THEME}`}>
        <header className="chat-header">
          <ChatHistoryButton />
          <div className="chat-title">
            <Icon name="notifications" size="medium" aria-hidden="true" className="ny-title-icon" />
            <span className="chat-title-name">{NEEDS_YOU_LABEL}</span>
            {list && <span className="ny-count" aria-label={`${items.length} open`}>{items.length}</span>}
          </div>
        </header>
        <div className="chat-transcript">
          <div className="ny-list-wrap">
            <p className="ny-lede">What your agent processes are waiting on you for, across your projects, most important first.</p>
            {/* What an action that ended its item said, where its card was: the card is gone with the item. */}
            <div className="ny-notices" role="status" aria-live="polite">
              {notices.map(n => (
                <div key={n.key} className="ny-notice" data-tone={n.outcome.ok ? (n.outcome.late ? 'late' : 'ok') : 'error'}>
                  <p className="ny-notice-text"><strong>{n.title}</strong>{n.where && <> <code>{n.where}</code></>}: {n.outcome.message}</p>
                  <IconButton icon="cancel" variant="minimal" size="small" aria-label="Dismiss" onPress={() => setNotices(all => all.filter(x => x.key !== n.key))} />
                </div>
              ))}
            </div>
            {(state.status === 'idle' || state.status === 'loading') && (
              <div className="ny-loading"><ProgressBar isIndeterminate aria-label="Reading what's waiting on you" /><p className="ny-note">Reading what's waiting on you…</p></div>
            )}
            {state.status === 'off' && <p className="ny-note">Agent processes aren't on for you.</p>}
            {state.status === 'error' && (
              <p className="ny-note ny-error" role="alert">
                {list ? `${state.message} This is the list from the last read.` : state.message}{' '}
                <Button size="small" variant="minimal" onPress={() => void store.refresh()}>Try again</Button>
              </p>
            )}
            {list && items.length === 0 && (
              <div className="ny-empty">
                <Icon name="check-circle" size="medium" aria-hidden="true" />
                <p>Nothing is waiting on you.</p>
                <p className="ny-note">When a process asks a question, an agent needs a decision, a step fails or a process is suspended, it shows here.</p>
              </div>
            )}
            {items.length > 0 && (
              <ul className="ny-list" aria-label={NEEDS_YOU_LABEL}>
                {items.map(i => <NeedsYouCard key={i.id} item={i} act={act} now={now} />)}
              </ul>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
