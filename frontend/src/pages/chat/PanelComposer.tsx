// The side panel's composer for the file it shows: docked under
// the file tab, beside the conversation it sends to. The panel's Comments puts threads in the message (Add, or Add N
// here); they show as comment cards, numbered, and Send takes them, with what's typed, to the chat beside the panel
// ("To: This chat"), or to another of your sessions in the file's space picked in To:. It sends through that chat's
// handle (pageComments/sendBatch.ts useBesideChat, published by SdkChatView), and to another session through the chat
// API under the batch's id (CommentsCard.tsx useSessionCommentsChat): never a second SdkComposer or useSdkChat on a
// chat, as their drafts, Queue and edit pause are per instance (#2745). The sent bubble shows in that chat, as any
// send does. Quote (R) in the page's selection chip puts the page's words here too, as quote cards with a reply each
// (6/7), numbered before the comments; a message sends them, then what's typed, then the comments block.
// They're this composer's own quotes, kept with its draft, never the conversation's (whose quotes stay there).
import { Button, Menu, MenuItem, MenuTrigger, Popover } from '@launchpad-ui/components';
import { useCallback, useEffect, useState } from 'react';
import { isSendKey } from '../../chat/compose';
import { SendIcon } from '../../chat/ComposerIcons';
import { useAutoGrow } from '../../chat/useAutoGrow';
import { clearSentPanelDraft, panelDraftKey, resetPanelDraftMemory, usePanelDraft } from '../../chat/panelDrafts';
import { fileChatTargetKey } from '../../chat/fileChat';
import { useQuoteReplies } from '../../chat/quoteComposer';
import { composeQuoted } from '../../chat/quoteReply';
import { useAuth } from '../../contexts/AuthContext';
import { LP_THEME } from '../../launchpad/theme';
import { batchSending, onBatchComposer, onPageQuote, setBatchError, setBatchSending, useBatch, useBatchError, useBatchSending, useBesideChat, type CommentsChat, type PanelFile } from '../../pageComments/sendBatch';
import { useCommentsCard, useSessionCommentsChat } from './CommentsCard';
import { useFileChatTargets, type Target } from './FileChat';
import { CommentOffer, QuoteCards } from './QuoteReply';
import { MAX_TEXT, newBrowserSendId } from './useSdkChat';

// Page quotes taken in this page, so each gets a key of its own, a reload included (sameQuote finds a repeat by key and words).
let pageQuotes = 0;

// Who To: names, per person, chat and file (the draft's key), kept while the panel switches tabs; none is This chat.
const picks = new Map<string, string>();
const HERE = 'this-chat';

/** For tests. */
export function resetPanelDrafts(): void { resetPanelDraftMemory(); picks.clear(); }

// No chat beside to send to: the card's hooks still run, with nothing to send through.
const NO_CHAT: CommentsChat = { name: '', running: false, ready: false, send: async () => false };
// A failed send's text to put back: the box here still holds it (see the card below).
const KEEP = () => {};

/**
 * Shown while the chat beside takes this file's comments (its handle is there) and something is or may be in the
 * message: the cards, or the open threads the Comments panel offers. Nothing else to send yet, so nothing shows.
 * Its textarea and Send are the conversation composer's own (FileChat.tsx FileChatNew does the same), not LaunchPad's,
 * so the box reads as the composer it sits beside.
 */
export function PanelComposer({ projectId, workstream, file }: { projectId: string; workstream: string; file: PanelFile }) {
  const chat = useBesideChat(projectId, workstream);
  const { space, path } = file;
  const live = !!chat;
  // Only now does the panel's Comments offer its threads: this composer will carry them.
  useEffect(() => (live ? onBatchComposer(space) : undefined), [live, space]);
  const batch = useBatch(space, path);
  // What's typed here, the person's own (chat/panelDrafts.ts).
  const userId = useAuth().user?.id ?? '';
  const key = panelDraftKey(userId, projectId, workstream, space, path);
  const [text, setText] = usePanelDraft(key, MAX_TEXT);
  const composer = useAutoGrow<HTMLTextAreaElement>(text);
  // To: the chat beside, or another of your sessions in the file's space (the file view's To: has the same list).
  const others = useFileChatTargets(space).filter(t => t.projectId !== projectId || t.workstream !== workstream);
  const [pickedKey, setPickedKey] = useState(() => picks.get(key) ?? null);
  // A session gone from the space's list since: back to This chat.
  const picked: Target | null = others.find(t => fileChatTargetKey(t) === pickedKey) ?? null;
  const elsewhere = useSessionCommentsChat(picked);
  const sendTo = picked ? elsewhere : chat;
  // A send here never empties the box before it goes, so one that fails has nothing to put back: putting back what it
  // sent would undo what another tab of this file typed meanwhile (Devin, #2807).
  const { card, offer, setError } = useCommentsCard(sendTo ?? NO_CHAT, { composer, setText: KEEP }, {
    space, path, batch: live ? batch : null, beside: true, live,
    to: picked ? { projectId: picked.projectId, workstream: picked.workstream, name: picked.name } : { projectId, workstream, name: chat?.name ?? '' },
  });
  // The page's quotes (Quote, R, in its selection chip), kept with the draft under the same key (chat/panelDrafts.ts
  // forgets both at sign-out), and following other tabs as it does. A send keeps them in the draft (its replies
  // and × disabled) until the chat takes it, so a reload mid-send still has them, then drops just the ones it sent, as
  // sent, from their own file's draft, whichever file shows by then: a quote added or edited meanwhile stays for the next,
  // and a failed send leaves them all (Devin, Bugbot, #2811). Each is its own card:
  // the same words quoted twice are two replies, as there's no message to tell them apart by (Bugbot, #2811).
  const replies = useQuoteReplies(key, { otherTabs: true });
  const { add: addQuote } = replies;
  const takeQuote = useCallback((words: string) => { addQuote({ key: `page:${path}:${Date.now().toString(36)}.${++pageQuotes}`, text: words }); }, [addQuote, path]);
  useEffect(() => (live ? onPageQuote(space, path, takeQuote) : undefined), [live, space, path, takeQuote]);
  const quotes = replies.quotes;
  // A message of quotes alone has no batch: its send on its way and why one didn't go are kept as a batch's are, by
  // file and the session it's for (sendBatch.ts), so a tab shown again mid-send waits for it and says why.
  const toKey = picked ? `${picked.projectId}\u0000${picked.workstream}` : `${projectId}\u0000${workstream}`;
  const quoteError = useBatchError(space, path, toKey);
  const sendingHere = useBatchSending(space, path);
  const pick = (id: string) => {
    const next = id === HERE ? null : id;
    if (next) picks.set(key, next); else picks.delete(key);
    setPickedKey(next);
    setError(null);
  };
  if (!chat || (!card && !offer && !quotes.length)) return null;
  const toName = picked ? picked.name : 'This chat';
  const toWhom = picked ? picked.name : chat.name;
  const busy = !!card?.busy || sendingHere;
  const error = card ? card.error : quoteError;
  /** A message of quotes alone, to the session To: names: whether it went. */
  const sendQuotes = async (message: string): Promise<boolean> => {
    const to = sendTo;
    if (!to || batchSending(space, path)) return false;
    // As a batch's: a turn of its own, once the session is ready, never into one running (useCommentsCard).
    if (to.running) { setBatchError(space, path, toKey, `${to.name} is still working. Send this once it's done.`); return false; }
    if (!to.ready) { setBatchError(space, path, toKey, `${to.name} isn't ready yet. Send this once it's ready.`); return false; }
    const id = newBrowserSendId();
    if (!id) { setBatchError(space, path, toKey, `Couldn't send to ${to.name}. Try again.`); return false; }
    setBatchSending(space, path, true);
    setBatchError(space, path, toKey, null);
    try {
      const went = await to.send(undefined, message, id);
      if (!went) setBatchError(space, path, toKey, `Couldn't send to ${to.name}. Try again.`);
      return went;
    } finally {
      setBatchSending(space, path, false);
    }
  };
  const send = async () => {
    if (busy || (!card && !quotes.length)) return;
    // The quotes and their replies, then what's typed; the comments block after them (useCommentsCard).
    const sent = text;
    const lead = composeQuoted(quotes, sent);
    const sentQuotes = quotes;
    const from = key;
    const went = card ? await card.send(lead, undefined, sent) : await sendQuotes(lead);
    if (!went) return;
    clearSentPanelDraft(from, sent);
    if (sentQuotes.length) replies.drop(from, sentQuotes);
  };
  return (
    <div className={`chat-panel-composer ${LP_THEME}`}>
      {offer && <CommentOffer {...offer} disabled={busy} />}
      {(card || quotes.length > 0) && (
        <form className="chat-composer" aria-label={`Message ${toWhom} about ${path}`} onSubmit={e => { e.preventDefault(); void send(); }}>
          {/* One numbered stack: the page's quotes, then the comments. A quote's line has nowhere to jump to here: its
              words are on the page beside it. */}
          <QuoteCards replies={replies} comments={card?.comments} onSend={() => { void send(); }} main={composer} disabled={busy} lockRemove={busy} />
          {error && <div className="chat-composer-note" data-error="" role="alert">{error}</div>}
          <textarea
            ref={composer}
            className="chat-input"
            rows={1}
            value={text}
            aria-label="Anything else for the agent"
            placeholder={card?.prompt ?? 'Anything else…'}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => {
              if (isSendKey({ key: e.key, shiftKey: e.shiftKey, isComposing: e.nativeEvent.isComposing })) { e.preventDefault(); void send(); }
            }}
            disabled={busy}
          />
          <div className="chat-composer-bar">
            {others.length ? (
              <MenuTrigger>
                <Button variant="minimal" size="small" className="chat-panel-composer-to" aria-label={`To: ${toName}`} isDisabled={busy}>
                  To: <b>{toName}</b><span className="chat-compose-caret" aria-hidden="true" />
                </Button>
                <Popover className={`${LP_THEME} chat-menu-popover`} placement="top start">
                  <Menu aria-label={`Send the comments on ${path} to`} onAction={id => pick(String(id))}>
                    <MenuItem id={HERE} textValue="This chat">{`${picked ? '' : '✓ '}This chat`}</MenuItem>
                    {others.map(t => (
                      <MenuItem key={fileChatTargetKey(t)} id={fileChatTargetKey(t)} textValue={t.name}>
                        {`${fileChatTargetKey(t) === pickedKey ? '✓ ' : ''}${t.titled ? `${t.name} · ${t.where}` : t.name} · ${t.state}`}
                      </MenuItem>
                    ))}
                  </Menu>
                </Popover>
              </MenuTrigger>
            ) : (
              // The chat beside is the only one of your sessions here: nothing to pick.
              <span className="chat-panel-composer-to">To: <b>This chat</b></span>
            )}
            <div className="chat-compose-actions">
              <div className="chat-compose-end">
                <button type="submit" className="chat-send-btn" aria-label="Send (Enter)" title={`Send to ${toWhom} (Enter)`} disabled={busy}>
                  <SendIcon />
                </button>
              </div>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}
