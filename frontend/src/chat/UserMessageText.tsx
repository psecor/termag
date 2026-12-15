// A message the person sent, as its bubble shows it. A message sent from a
// space file's composer ends with a "(viewing space:path)" line
// (chat/fileChat.ts fileChatMessage): the conversation draws that line
// quieter than what was typed, live and from the history alike. Where the
// conversation offers quote-replies (QuoteJumpContext),
// its `>` quotes draw as quotes (BubbleQuote), each with the reply under it.
import React, { useContext } from 'react';
import { splitViewingLine } from './fileChat';
import { BubbleQuote, QuoteJumpContext } from './BubbleQuote';
import { quoteSegments } from './quoteReply';
import '../pages/chat/fileChat.css';

/** `from`: the message's own item key, so a quote's source is looked for before it. */
export function UserMessageText({ text, from = null }: { text: string; from?: string | null }) {
  const quotes = useContext(QuoteJumpContext) != null;
  const { body, viewing } = splitViewingLine(text);
  const segments = quotes ? quoteSegments(body) : null;
  let n = 0;
  const drawn = segments?.some(s => s.kind === 'quote')
    ? segments.map((s, i) => (s.kind === 'quote'
      ? <BubbleQuote key={i} n={++n} text={s.text} code={s.code} from={from} />
      : <div key={i} className="sdk-quote-reply">{s.text}</div>))
    : null;
  if (drawn) return <>{drawn}{viewing && <span className="sdk-user-context">{viewing}</span>}</>;
  if (!viewing) return <>{text}</>;
  return <>{body}{body && '\n'}<span className="sdk-user-context">{viewing}</span></>;
}
