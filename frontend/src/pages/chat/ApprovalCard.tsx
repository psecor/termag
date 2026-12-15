// What a review chat's agent asked before it ran something (agent/chat-approvals.js), as a
// card in the transcript: what it would do (its title, the command or file it leads with, and the rest of its input,
// all of it: an Allow runs exactly that), Allow and Deny for the session's owner while the turn waits, and how it was
// answered after. LaunchPad's Button; the words are in the UI font, and only the command, path and input are code.
import React, { createContext, useContext, useState } from 'react';
import { Button, ButtonGroup } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { chatApi } from '../../services/api';
import type { ApprovalItem } from '../../chat/sdkChat';
import { firstName } from '../../chat/chatPeople';
import { useAuth } from '../../contexts/AuthContext';

/**
 * Whether the viewer owns the session. Only the owner answers: an Allow runs the command as them, on their box, and
 * the route refuses anyone else (403 not-owner). Off by default, so a view that never says shows no buttons.
 */
export const ChatOwnerContext = createContext(false);

/**
 * The card's notes in a multiplayer chat, where the viewer may be a member: what an Allow
 * runs as, and whom the card waits on. Null everywhere else, which keeps the owner's own words.
 */
export const ChatApprovalNotesContext = createContext<{ answers: boolean; allow: string; wait: string } | null>(null);

const AGENT_NAMES: Record<string, string> = { claude: 'Claude', devin: 'Devin', cursor: 'Cursor', pi: 'pi' };

/**
 * How an answered request reads, or null while it waits: by whoever gave the answer, named unless it's the viewer. A
 * viewer not known (signed-out render) never turns someone else's answer into "you" (Bugbot, #2687).
 */
export function approvalOutcome(item: Pick<ApprovalItem, 'state' | 'by' | 'answeredBy'>, viewerId?: string | null): string | null {
  const who = item.answeredBy && item.answeredBy.userId !== viewerId ? firstName(item.answeredBy.name) : 'you';
  if (item.state === 'allowed') return `Allowed by ${who}`;
  if (item.state !== 'denied') return null;
  switch (item.by) {
    case 'timeout': return 'Denied: no answer within 15 minutes';
    case 'stopped': return 'Denied: the turn was stopped';
    case 'ended': return 'Denied: the turn ended first';
    case 'cancelled': return 'Withdrawn';
    case 'oversize': return 'Denied: too large to show here, so it never came to you';
    // Devin asked without saying what it would run (agent/devin-acp.js), so there was nothing to put to you.
    case 'unseen': return 'Denied: it said nothing of what it would run, so it never came to you';
    // Devin offered no way to allow it just once (no allow_once): an Allow would have let later calls run unasked.
    case 'always-only': return 'Denied: it could only be allowed from now on, not just once, so it never came to you';
    default: return `Denied by ${who}`;
  }
}

/**
 * The tool's whole input, laid out, when it holds more than the line the card leads with (a Write's content, an
 * Edit's strings, a background flag): null when the command and its description are all there is.
 */
export function approvalInput(item: Pick<ApprovalItem, 'input' | 'command' | 'path'>): string | null {
  if (!item.input) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(item.input); } catch { return item.input; }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const o = parsed as Record<string, unknown>;
    const keys = Object.keys(o);
    if (item.command && o.command === item.command && keys.every(k => k === 'command' || k === 'description')) return null;
  }
  return JSON.stringify(parsed, null, 2);
}

/**
 * Characters that would make the card read differently from what runs: bidirectional overrides and isolates, which
 * reorder the glyphs around them (U+202A–U+202E, U+2066–U+2069, U+200E, U+200F, U+061C), invisible ones
 * (U+200B–U+200D, U+2060, U+FEFF, U+00AD), and other control characters. Line feeds and tabs stay as they are.
 */
// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

export function hasHidden(text: string): boolean {
  HIDDEN.lastIndex = 0;
  return HIDDEN.test(text);
}

/**
 * The text as the card paints it: each hidden or reordering character shown as its code point (⟨U+202E⟩), so what
 * the person reads is every character the agent asked to run, in its order. An Allow runs the original bytes, which
 * are exactly these.
 */
export function visibleText(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let last = 0;
  HIDDEN.lastIndex = 0;
  for (let m = HIDDEN.exec(text); m; m = HIDDEN.exec(text)) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const code = m[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
    out.push(<span key={m.index} className="sdk-approval-hidden">{`⟨U+${code}⟩`}</span>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function errorText(err: unknown): string {
  return (err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? "Couldn't send the answer. Try again.";
}

export function ApprovalCard({ item, projectId, workstream }: { item: ApprovalItem; projectId: string; workstream: string }) {
  const notes = useContext(ChatApprovalNotesContext);
  // In a multiplayer chat, whether this viewer answers is the history's word (approvalsYou), not ownership alone.
  const isOwner = useContext(ChatOwnerContext);
  const owner = notes ? notes.answers : isOwner;
  // The answer sent: the card waits for the turn's own word (permission-answer) before it says how it went.
  const [sent, setSent] = useState<null | 'allow' | 'deny'>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agent = AGENT_NAMES[item.engine] ?? 'The agent';
  const code = item.command ?? item.path ?? null;
  const input = approvalInput(item);
  // Devin's title is often the command itself: say it once.
  const title = code && item.title.trim() === code.trim() ? null : item.title;
  // Who's looking, from the sign-in: People's directory is null while it loads, with the flag off, or once the others left.
  const { user } = useAuth();
  const outcome = approvalOutcome(item, user?.id);
  const hidden = [item.title, item.command, item.path, item.input].some(t => typeof t === 'string' && hasHidden(t));
  const answer = async (allow: boolean) => {
    if (!item.turnId || sending || sent) return;
    setSending(true);
    setError(null);
    try {
      await chatApi.answerApproval(projectId, workstream, item.turnId, item.id, allow);
      setSent(allow ? 'allow' : 'deny');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };
  return (
    <div className={`sdk-approval ${LP_THEME}`} role="group" aria-label={`${agent} asks before it runs this`} data-state={item.state}>
      <div className="sdk-approval-head">{agent} asks before it runs this</div>
      {title && <div className="sdk-approval-title">{visibleText(title)}</div>}
      {hidden && <div className="sdk-approval-warning" role="note">It holds hidden or direction-changing characters, shown here as ⟨U+…⟩. Read it closely.</div>}
      {code && <pre className="sdk-approval-code"><code>{visibleText(code)}</code></pre>}
      {input && (
        <>
          <div className="sdk-approval-label">All of what it would run with</div>
          <pre className="sdk-approval-code sdk-approval-input"><code>{visibleText(input)}</code></pre>
        </>
      )}
      {outcome
        ? <div className="sdk-approval-outcome">{outcome}</div>
        : owner
          ? (
            <>
              <ButtonGroup className="sdk-approval-actions">
                <Button size="small" variant="primary" isDisabled={sending || sent !== null || !item.turnId} onPress={() => { void answer(true); }}>Allow</Button>
                <Button size="small" variant="default" isDisabled={sending || sent !== null || !item.turnId} onPress={() => { void answer(false); }}>Deny</Button>
              </ButtonGroup>
              <div className="sdk-approval-note">{sent ? (sent === 'allow' ? 'Allowed. Waiting for it to go on…' : 'Denied. Waiting for it to go on…') : notes?.allow ?? 'Allow runs it as you, on your box.'}</div>
            </>
          )
          : <div className="sdk-approval-note">{notes?.wait ?? "Waiting for the session's owner to answer."}</div>}
      {error && <div className="sdk-approval-error" role="alert">{error}</div>}
    </div>
  );
}
