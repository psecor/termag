// What's new's Try early tab: a row per in-flight feature
// this person can switch on or off for themselves, with what it includes.
// LaunchPad's Switch and Button, in termag's colours (whatsNew.css).
import React, { useState } from 'react';
import { Button, Heading, IconButton, Switch, TextArea, TextField } from '@launchpad-ui/components';
import type { FlagKey } from '../flags';
import { tryEarlyApi } from '../services/api';
import { changeNote, includedEntries, statusLine, type TryEarlyRow } from './tryEarly';
import { useTryEarlySwitch } from './useTryEarly';
import type { WhatsNewEntry } from './whatsNew';

/** What a refused or failed switch says (routes/tryEarly.ts answers 409 with a code, and the flag that wouldn't move). */
export function switchError(err: unknown, row: TryEarlyRow, on: boolean, rows: readonly TryEarlyRow[]): string {
  const data = (err as { response?: { status?: number; data?: { code?: string; flag?: string } } }).response?.data;
  if (data?.code === 'try_early_busy') return 'Your choices changed in another tab while this was saving. Try again.';
  if (data?.code === 'try_early_unavailable') {
    const other = data.flag && data.flag !== row.flag ? rows.find(r => r.flag === data.flag)?.title : undefined;
    return other
      ? `It can't be switched ${on ? 'on' : 'off'} for you right now: ${other} can't be.`
      : `It can't be switched ${on ? 'on' : 'off'} for you right now. The team may have paused it, or set it for you themselves.`;
  }
  return "Couldn't switch it. Try again in a moment.";
}

const INTRO = 'Features the team is still rolling out. Switch one on to try it before everyone has it, and off again anytime. The team sees who tries what, and if they turn a feature off, it goes off for you too.';

/**
 * Send feedback about one feature: a box for the text, Send and Cancel, then a
 * thank-you. It goes to the feedback store, tagged with the feature,
 * where admins read it at /admin/feedback.
 */
function Feedback({ row, onDone }: { row: TryEarlyRow; onDone: (sent: boolean) => void }) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const send = async () => {
    setSending(true);
    setError(null);
    try {
      await tryEarlyApi.feedback(row.flag, text.trim());
      onDone(true);
    } catch (err) {
      const response = (err as { response?: { status?: number; data?: { error?: unknown } } }).response;
      // A 400 is the text itself (too long, say): retrying it as is won't help, so say what the server said.
      setError(response?.status === 429 ? "That's a lot of feedback this hour. Try again later."
        : response?.status === 400 && typeof response.data?.error === 'string' ? `Couldn't send it: ${response.data.error}.`
        : "Couldn't send it. Try again in a moment.");
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="try-early-feedback">
      <TextField aria-label={`Feedback about ${row.title}`} value={text} onChange={setText} isDisabled={sending}>
        <TextArea rows={3} placeholder="What worked, what broke, what you expected…" className="try-early-feedback-text" />
      </TextField>
      {error && <div className="try-early-error" role="alert">{error}</div>}
      <div className="try-early-feedback-actions">
        <span className="try-early-feedback-hint">Goes to the termag team, tagged with {row.title}.</span>
        <Button variant="minimal" size="small" isDisabled={sending} onPress={() => onDone(false)}>Cancel</Button>
        <Button variant="primary" size="small" isDisabled={sending || !text.trim()} onPress={() => void send()}>Send</Button>
      </div>
    </div>
  );
}

function Row({ row, rows, entries, fresh, busy, note, error, onSwitch, onDismissNote }: {
  row: TryEarlyRow;
  rows: readonly TryEarlyRow[];
  entries: readonly WhatsNewEntry[];
  fresh: boolean;
  busy: boolean;
  note: string | null;
  error: string | null;
  onSwitch: (on: boolean) => void;
  onDismissNote: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState<'closed' | 'open' | 'sent'>('closed');
  const titleOf = (f: FlagKey) => rows.find(r => r.flag === f)?.title ?? f;
  const status = statusLine(row, rows, titleOf);
  const included = includedEntries(row, entries);
  // Switched on: they chose it, so a paused one shows on until they let it go.
  const chosen = row.state === 'on' || row.state === 'paused';
  return (
    <li className="whats-new-entry try-early-row" data-fresh={fresh || undefined} data-state={row.state} data-flag={row.flag}>
      <span className="whats-new-dot" aria-hidden="true" />
      <div className="whats-new-text">
        <Heading level={4} className="whats-new-title">
          {row.title}
          {fresh && <span className="whats-new-visually-hidden"> (new to try)</span>}
        </Heading>
        <div className="whats-new-body">{row.line}</div>
        {status && (
          <div className="try-early-status" data-tone={status.tone}>
            {status.lead && <strong>{status.lead}</strong>}
            {status.lead ? ` · ${status.text}` : status.text}
          </div>
        )}
        <div className="try-early-meta">
          {/* LaunchPad's minimal Button, as a disclosure for the list below. */}
          {included.length > 1 && (
            <Button variant="minimal" size="small" className="try-early-link" aria-expanded={open} onPress={() => setOpen(o => !o)}>
              {open ? 'Hide' : 'Includes'} {included.length} changes
            </Button>
          )}
          {feedback === 'closed' && (
            <Button variant="minimal" size="small" className="try-early-link" onPress={() => setFeedback('open')}>Send feedback</Button>
          )}
        </div>
        {open && (
          <ul className="try-early-includes">
            {included.map(e => <li key={e.id}>{e.title}</li>)}
          </ul>
        )}
        {note && (
          <div className="try-early-note" role="status">
            <span>{note}</span>
            <IconButton icon="cancel" aria-label="Dismiss" variant="minimal" size="small" onPress={onDismissNote} />
          </div>
        )}
        {error && <div className="try-early-error" role="alert">{error}</div>}
        {feedback === 'open' && <Feedback row={row} onDone={sent => setFeedback(sent ? 'sent' : 'closed')} />}
        {feedback === 'sent' && <div className="try-early-thanks" role="status">Thanks: the team will read it.</div>}
      </div>
      <div className="try-early-control">
        {row.state === 'team' ? (
          <Button size="small" isDisabled={busy} onPress={() => onSwitch(false)}>Turn off for me</Button>
        ) : (
          <Switch aria-label={row.title} switchLabels={false} isSelected={chosen} isDisabled={busy} onChange={onSwitch} />
        )}
      </div>
    </li>
  );
}

export function TryEarlyPanel({ rows, entries, fresh, failed, onRetry }: {
  /** Null while loading. */
  rows: readonly TryEarlyRow[] | null;
  entries: readonly WhatsNewEntry[];
  fresh: ReadonlySet<string>;
  failed: boolean;
  onRetry: () => void;
}) {
  const setFlag = useTryEarlySwitch();
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});

  if (!rows) {
    return (
      <div className="whats-new-empty">
        {failed ? (
          <>
            <p>Couldn't load what you can try early.</p>
            <p className="whats-new-empty-sub"><Button size="small" onPress={onRetry}>Try again</Button></p>
          </>
        ) : <p className="whats-new-empty-sub">Loading…</p>}
      </div>
    );
  }
  if (!rows.length) {
    return (
      <div className="whats-new-empty">
        <p>Nothing to try early right now.</p>
        <p className="whats-new-empty-sub">When the team is rolling something out, it shows up here and you can switch it on for yourself.</p>
      </div>
    );
  }

  const onSwitch = async (row: TryEarlyRow, on: boolean) => {
    setBusy(row.flag);
    setErrors(e => ({ ...e, [row.flag]: '' }));
    // The last switch's note is about that switch, not this one.
    setNotes(n => ({ ...n, [row.flag]: '' }));
    try {
      const answer = await setFlag(row.flag, on);
      const note = changeNote(row.flag, rows, answer.rows);
      setNotes(n => ({ ...n, [row.flag]: note ?? '' }));
    } catch (err) {
      setErrors(e => ({ ...e, [row.flag]: switchError(err, row, on, rows) }));
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <p className="try-early-intro">{INTRO}</p>
      <ul className="whats-new-list">
        {rows.map(row => (
          <Row
            key={row.flag}
            row={row}
            rows={rows}
            entries={entries}
            fresh={fresh.has(row.flag)}
            busy={busy !== null}
            note={notes[row.flag] || null}
            error={errors[row.flag] || null}
            onSwitch={on => void onSwitch(row, on)}
            onDismissNote={() => setNotes(n => ({ ...n, [row.flag]: '' }))}
          />
        ))}
      </ul>
    </>
  );
}
