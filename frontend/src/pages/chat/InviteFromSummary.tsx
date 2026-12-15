// A new shared chat from a summary: the Invite dialog's second way in, its steps, and the new chat's
// opening card. The dialog itself is ChatPeople.tsx's InviteDialog, which draws these. LaunchPad's RadioGroup, Radio,
// TextField, TextArea, Input, Label, Button and Link; the skeleton lines while the summary is written are hand-rolled,
// since LaunchPad has no skeleton.
import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react';
import { Button, Input, Label, Link as LpLink, Radio, RadioGroup, Text, TextArea, TextField } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { Markdown } from '../../chat/Markdown';
import { wordCount } from '../../chat/summarySeed';
import { PersonAv } from './ChatPeople';
import type { ChatSenders } from '../../chat/useChatPeople';
import './inviteFromSummary.css';

/** How the people picked come in: into this chat, as today, or into a new chat from a summary. */
export type InviteWay = 'chat' | 'summary';

/** The two ways in, as two flat tiles; each description sits right under its label, whatever the other tile's height. */
export function InviteWays({ way, onChange, isDisabled }: { way: InviteWay; onChange: (w: InviteWay) => void; isDisabled?: boolean }) {
  return (
    <RadioGroup className="ifs-ways" aria-label="How they join" orientation="horizontal" value={way} isDisabled={isDisabled}
      onChange={v => onChange(v === 'summary' ? 'summary' : 'chat')}>
      <Radio value="chat" className="ifs-way">
        <span className="ifs-way-text">
          <span className="ifs-way-h">Invite into this chat</span>
          <span className="ifs-way-d">They see the whole chat, from the first message.</span>
        </span>
      </Radio>
      <Radio value="summary" className="ifs-way">
        <span className="ifs-way-text">
          <span className="ifs-way-h">Start a new chat from a summary</span>
          <span className="ifs-way-d">They see only a summary you read first. This chat stays yours.</span>
        </span>
      </Radio>
    </RadioGroup>
  );
}

/** The owner's steer for the summary: optional. */
export function SummaryFocusField({ value, onChange, isDisabled }: { value: string; onChange: (v: string) => void; isDisabled?: boolean }) {
  return (
    <TextField className="ifs-focus" value={value} onChange={onChange} isDisabled={isDisabled} maxLength={1000}>
      <Label>What should the summary focus on? <span className="ifs-hint">Optional</span></Label>
      <TextArea rows={2} placeholder="For example: the auth bug, what we tried, and where it stands" />
      <Text slot="description" className="ifs-help">termag writes it from this chat. You read and edit it before anyone sees it.</Text>
    </TextField>
  );
}

/** Who the new chat is with, for its heading: "Sammy Lee", "Sammy Lee and Priya Raman", "Sammy Lee and 2 others". */
export function withWhom(names: string[]): string {
  if (names.length <= 1) return names[0] ?? 'them';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]} and ${names.length - 1} others`;
}

/** The steer, as one line above the summary. */
export function FocusLine({ focus, onRewrite }: { focus: string; onRewrite?: () => void }) {
  if (!focus) return null;
  return (
    <div className="ifs-focus-line">
      <span>Focus:</span> <b title={focus}>{focus}</b>
      {onRewrite && <LpLink className={`ifs-rewrite ${LP_THEME}`} onPress={onRewrite}>Rewrite</LpLink>}
    </div>
  );
}

/** The summary being written: the box is reading the chat, which isn't a turn. */
export function SummaryWriting({ boxName }: { boxName: string }) {
  return (
    <>
      <div className="ifs-writing" role="status" aria-live="polite">
        <div className="ifs-writing-h"><span className="ifs-spin" aria-hidden="true" />Writing a summary of this chat…</div>
        {[42, 94, 88, 70, 36, 91, 64].map((w, i) => <div key={i} className="ifs-shim" data-gap={i === 4 || undefined} style={{ width: `${w}%` }} aria-hidden="true" />)}
      </div>
      <p className="ifs-help">A separate read of this chat on {boxName}. It isn't a turn, and doesn't add to this chat.</p>
    </>
  );
}

/** The summary, ready to read and edit, with the new chat's name. */
export function SummaryReview({ title, onTitle, summary, onSummary, who, focus, onRewrite, isDisabled }: {
  title: string; onTitle: (v: string) => void; summary: string; onSummary: (v: string) => void;
  /** Who is invited, for the field's label. */
  who: string; focus: string;
  /** Absent once the chat has started from this summary: a rewrite could no longer change it. */
  onRewrite?: () => void; isDisabled?: boolean;
}) {
  return (
    <>
      <TextField className="ifs-name" value={title} onChange={onTitle} isDisabled={isDisabled} maxLength={80} aria-label="Chat name">
        <Label>Chat name</Label>
        <Input />
      </TextField>
      <TextField className="ifs-summary" value={summary} onChange={onSummary} isDisabled={isDisabled} maxLength={16_000}>
        <Label>Summary <span className="ifs-hint">· what {who} and the agent start with</span></Label>
        <TextArea rows={11} />
      </TextField>
      <div className="ifs-meta">
        <span>{focus ? <>Focus: {focus}{onRewrite ? ' · ' : ''}</> : null}{onRewrite && <LpLink className={`ifs-rewrite ${LP_THEME}`} onPress={onRewrite} isDisabled={isDisabled}>Rewrite</LpLink>}</span>
        <span>{wordCount(summary)} words</span>
      </div>
    </>
  );
}

/**
 * The new chat's opening card: who started it from a summary, the summary (folded to a few lines until Show all), and,
 * for the owner only, the chat it started from. A member's history never names that chat (`continues`).
 */
export function SummaryStartCard({ summary, told = null, starter, mine, source }: {
  summary: string;
  /** The name the seed's instruction line gave the agent, shown so the card leaves nothing typed out of sight. */
  told?: string | null;
  /** Whoever sent the seed message: the chat's owner. */
  starter: { id: string; name: string } | null;
  mine: boolean;
  /** The chat it started from, for its owner: its name and how to open it. */
  source: { name: string; onOpen: () => void } | null;
}) {
  const [open, setOpen] = useState(false);
  // Folded only when it doesn't fit: a short summary shows whole, with no fade and no Show all.
  const body = useRef<HTMLDivElement>(null);
  const [overflows, setOverflows] = useState(false);
  const inner = useRef<HTMLDivElement>(null);
  // Measured again whenever either box changes size (a narrower chat, a font load, a diagram drawn, a details opened),
  // not just when the text does, so a summary that stops fitting gets its Show all (Bugbot and Devin, #2799).
  useLayoutEffect(() => {
    const el = body.current;
    if (!el || open) return;
    const measure = () => setOverflows((inner.current?.scrollHeight ?? el.scrollHeight) > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    if (inner.current) ro.observe(inner.current);
    return () => ro.disconnect();
  }, [summary, open]);
  return (
    <div className="ifs-start" role="note" aria-label="Started from a summary">
      <div className="ifs-start-h">
        {starter && <PersonAv userId={starter.id} name={starter.name} />}
        <span><b>{mine ? 'You' : starter?.name ?? 'The owner'}</b> started this chat from a summary</span>
        {(overflows || open) && (
          <Button variant="minimal" size="small" className="ifs-start-more" onPress={() => setOpen(o => !o)} aria-expanded={open}>{open ? 'Show less' : 'Show all'}</Button>
        )}
      </div>
      <div ref={body} className="ifs-start-body" data-open={open || undefined} data-fits={!overflows || undefined}>
        <div ref={inner}><Markdown text={summary} streaming={false} /></div>
      </div>
      {told && <div className="ifs-start-told">The agent was told {told} read and edited this summary before the chat started.</div>}
      {source && (
        <div className="ifs-back">
          <LpLink className={`ifs-back-link ${LP_THEME}`} onPress={source.onOpen}>↩ Started from “{source.name}”</LpLink>
          <span className="ifs-back-only">· only you see this</span>
        </div>
      )}
    </div>
  );
}

/** The chat a summary chat started from, for its owner (the history's `continues`), as the transcript's card links it. */
/** The chat's seed (seedKeyOf) and, for its owner only, where the chat came from: the card's link back. */
export const SummarySourceContext = createContext<{ seedKey: string | null; source: { name: string; onOpen: () => void } | null }>({ seedKey: null, source: null });

/**
 * The seed (chat/summarySeed.ts seedKeyOf) as the transcript draws it: the card, named for the owner, who sent it. The
 * link back is in the context for the owner alone (SdkChatView): only their history says where the chat came from.
 */
export function SummarySeedCard({ summary, told = null, head, senders }: {
  summary: string; told?: string | null; head: { userId: string; name: string; mine: boolean } | null; senders: ChatSenders | null;
}) {
  const { source } = useContext(SummarySourceContext);
  const ownerId = senders?.ownerId ?? null;
  const starter = head
    ? { id: head.userId, name: head.name }
    : ownerId ? { id: ownerId, name: senders?.names.get(ownerId) ?? 'The owner' } : null;
  // "You" whenever the viewer sent it: by its sender line, else as the owner People names (or, before People
  // loads, the owner the link back was handed to).
  const mine = head ? head.mine : senders ? senders.viewerId != null && senders.viewerId === ownerId : !!source;
  // The link back only on the owner's own view, and only when the history said where the chat came from.
  return <SummaryStartCard summary={summary} told={told} starter={starter} mine={mine} source={mine ? source : null} />;
}
