// What a Codex turn asked the person and waits on (request_user_input, agent/chat-questions.js), as a card in the
// transcript: each question with the agent's options and a free-text answer (Codex tells the model the client adds
// one), Send and Skip for the session's owner while the turn waits, and how it was settled after. LaunchPad's
// RadioGroup, TextField and Button; the words are in the UI font.
import React, { useContext, useState } from 'react';
import { Button, ButtonGroup, Input, Radio, RadioGroup, TextField } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { chatApi } from '../../services/api';
import type { Question, QuestionItem } from '../../chat/sdkChat';
import { ChatOwnerContext } from './ApprovalCard';

const AGENT_NAMES: Record<string, string> = { codex: 'Codex' };
/** The radio value of a question's free-text answer; never an option's label, which is the agent's words. */
const OTHER = '\u0000other';
/**
 * The most an answer may hold, in UTF-16 code units: the backend refuses the whole answer set past it
 * (backend/src/services/chatRunner.ts QUESTION_ANSWER_LIMITS.chars). Said on the field, so Send isn't a mystery.
 */
const ANSWER_MAX = 4000;

/** How a settled question reads, or null while it waits. */
export function questionOutcome(item: Pick<QuestionItem, 'state' | 'by'>): string | null {
  if (item.state !== 'answered') return null;
  switch (item.by) {
    case 'skipped': return 'Skipped by you';
    case 'timeout': return 'No answer within 15 minutes, so it went on without one';
    case 'stopped': return 'The turn was stopped before you answered';
    case 'ended': return 'The turn ended before you answered';
    case 'cancelled': return 'Withdrawn';
    case 'superseded': return 'You sent a message instead, so it went on with that';
    default: return 'Answered by you';
  }
}

/**
 * A question id is any string the agent picks — `constructor` and `__proto__` included — so a plain object literal
 * would answer from its prototype (`picked['constructor']` is `Object`) instead of the person's own answer.
 */
function own<T>(rec: Record<string, T> | undefined, key: string): T | undefined {
  return rec && Object.prototype.hasOwnProperty.call(rec, key) ? rec[key] : undefined;
}

/**
 * The answers to send: a picked option's label, or the free text when "Other" is picked or there are no options.
 * A secret question's free text is kept as typed (a password may end in a space); for the rest, and for a picked
 * label, the answer is trimmed, and trim alone decides whether a secret answer was left empty.
 */
export function questionAnswers(questions: readonly Question[], picked: Record<string, string>, typed: Record<string, string>): Record<string, string[]> {
  const out: Record<string, string[]> = Object.create(null);
  for (const q of questions) {
    const choice = own(picked, q.id) ?? (q.options.length ? q.options[0].label : OTHER);
    const text = choice === OTHER ? (own(typed, q.id) ?? '') : choice;
    const answer = q.secret ? text : text.trim();
    if (answer.trim()) out[q.id] = [answer];
  }
  return out;
}

function errorText(err: unknown): string {
  return (err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? "Couldn't send the answer. Try again.";
}

function QuestionField({ q, picked, typed, disabled, over, onPick, onType }: {
  q: Question; picked: string; typed: string; disabled: boolean; over: boolean; onPick: (v: string) => void; onType: (v: string) => void;
}) {
  const free = (
    <>
      <TextField value={typed} onChange={onType} isDisabled={disabled} aria-label={q.options.length ? `Your own answer to: ${q.question}` : q.question} className="sdk-question-text">
        <Input type={q.secret ? 'password' : 'text'} placeholder={q.options.length ? 'Something else…' : 'Your answer'} autoComplete="off"
          onFocus={() => { if (q.options.length) onPick(OTHER); }} />
      </TextField>
      {over && <div className="sdk-question-limit" role="status">An answer can be at most {ANSWER_MAX} characters: shorten it to send.</div>}
    </>
  );
  if (!q.options.length) return free;
  return (
    <RadioGroup value={picked} onChange={onPick} isDisabled={disabled} aria-label={q.question} className="sdk-question-options">
      {q.options.map(o => (
        <Radio key={o.label} value={o.label} className="sdk-question-option">
          <span className="sdk-question-label">{o.label}</span>
          {o.description && <span className="sdk-question-desc">{o.description}</span>}
        </Radio>
      ))}
      <Radio value={OTHER} className="sdk-question-option">
        <span className="sdk-question-label">Something else</span>
      </Radio>
      {picked === OTHER && free}
    </RadioGroup>
  );
}

export function QuestionCard({ item, projectId, workstream }: { item: QuestionItem; projectId: string; workstream: string }) {
  const owner = useContext(ChatOwnerContext);
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  // Sent: the card waits for the turn's own word (question-answer) before it says how it went.
  const [sent, setSent] = useState<null | 'answer' | 'skip'>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const agent = AGENT_NAMES[item.engine] ?? 'The agent';
  const outcome = questionOutcome(item);
  const waiting = item.state === 'waiting';
  const answers = questionAnswers(item.questions, picked, typed);
  const complete = item.questions.every(q => answers[q.id]);
  // The backend refuses the whole set when one answer passes ANSWER_MAX: Send stays off (Skip doesn't) and the
  // affected free-text field says why. Nothing is truncated.
  const overLimit = (q: Question) => (answers[q.id] ?? []).some(a => a.length > ANSWER_MAX);
  const tooLong = item.questions.some(overLimit);
  const disabled = sending || sent !== null || !item.turnId || !owner || !waiting;
  const send = async (skip: boolean) => {
    if (!item.turnId || sending || sent) return;
    setSending(true);
    setError(null);
    try {
      await chatApi.answerQuestion(projectId, workstream, item.turnId, item.id, skip ? null : answers);
      setSent(skip ? 'skip' : 'answer');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSending(false);
    }
  };
  return (
    <div className={`sdk-question ${LP_THEME}`} role="group" aria-label={`${agent} asks you`} data-state={item.state}>
      <div className="sdk-question-head">{agent} asks you</div>
      {item.questions.map(q => {
        const given = own(item.answers, q.id);
        return (
          <div key={q.id} className="sdk-question-one">
            {q.header && <div className="sdk-question-header">{q.header}</div>}
            <div className="sdk-question-q">{q.question}</div>
            {waiting
              ? <QuestionField q={q} disabled={disabled} over={overLimit(q)} picked={own(picked, q.id) ?? (q.options.length ? q.options[0].label : OTHER)} typed={own(typed, q.id) ?? ''}
                onPick={v => setPicked(p => ({ ...p, [q.id]: v }))} onType={v => setTyped(t => ({ ...t, [q.id]: v }))} />
              : given && <div className="sdk-question-answer">{given.join(', ')}</div>}
          </div>
        );
      })}
      {outcome
        ? <div className="sdk-question-outcome">{outcome}</div>
        : owner
          ? (
            <>
              <ButtonGroup className="sdk-question-actions">
                <Button size="small" variant="primary" isDisabled={disabled || !complete || tooLong} onPress={() => { void send(false); }}>Send answer</Button>
                <Button size="small" variant="default" isDisabled={disabled} onPress={() => { void send(true); }}>Skip</Button>
              </ButtonGroup>
              <div className="sdk-question-note">{sent ? (sent === 'answer' ? 'Sent. Waiting for it to go on…' : 'Skipped. Waiting for it to go on…') : `${agent} waits for your answer.`}</div>
            </>
          )
          : <div className="sdk-question-note">Waiting for the session's owner to answer.</div>}
      {error && <div className="sdk-question-error" role="alert">{error}</div>}
    </div>
  );
}
