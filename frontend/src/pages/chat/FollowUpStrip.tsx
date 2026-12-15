// Above a review session's composer while its PR changed since the user's
// review: who pushed, and Check the
// fixes, which brings the session's checkout to the new head and asks the
// session to read it (chat/reviewCard.ts followUpMessage). The Reviews page's
// row has the same button, and a round card whose check read an older head
// has Check the fixes again (FollowUpCard).
import React, { useSyncExternalStore } from 'react';
import { Button } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { checkoutAt, followUpMessage, reviewDiffBlock } from '../../chat/reviewCard';
import { catchUpCheckout } from '../../chat/reviewCheckout';
import { fenceId } from '../../chat/reviewDrafts';
import { prShort, type QueueItem } from '../../chat/reviews';
import { chatApi, prsApi } from '../../services/api';

const ASKED_KEY = 'termag.reviews.followups';
/** Check the fixes again from a round card, by card (againKey): the PR's head it was sent for. */
const AGAIN_KEY = 'termag.reviews.followups-again';

/** Sends the follow-up into the session, a few tries 2 s apart while its chat runner comes up; false if none took. */
async function sendFollowUp(projectId: string, workstream: string, text: string, tries = 5): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    try { await chatApi.send(projectId, workstream, text); return true; } catch { if (i < tries - 1) await new Promise(r => setTimeout(r, 2000)); }
  }
  return false;
}
function readKept(key: string): Record<string, string> { try { return JSON.parse(localStorage.getItem(key) ?? '{}'); } catch { return {}; } }
function keep(key: string, k: string, v: string) { try { localStorage.setItem(key, JSON.stringify({ ...readKept(key), [k]: v })); } catch { /* not kept */ } }
const asked = () => readKept(ASKED_KEY);
// Sends under way, and those that failed, by session and head: the queue's row and the session's strip share them, so
// they don't both send it, and each shows a send the other started (the row's navigates to the strip mid-send).
// A send's step: moving the checkout to the head first, then the message.
const inFlight = new Map<string, 'checkout' | 'sending'>();
const failed = new Set<string>();
let askVersion = 0;
const askListeners = new Set<() => void>();
const notifyAsks = () => { askVersion++; for (const fn of askListeners) fn(); };
const subscribeAsks = (fn: () => void) => { askListeners.add(fn); return () => { askListeners.delete(fn); }; };
/** Draws again on each send's start and end. */
export function useFixesAsks(): number {
  return useSyncExternalStore(subscribeAsks, () => askVersion, () => 0);
}
/**
 * What a follow-up is for: the PR's head now. None while GitHub hasn't said what it is (a blip, the queue standing on
 * what it knew): there's no head to have the session read, so Check the fixes waits for one rather than sending
 * twice, once before the head is known and again after.
 */
export function followedUp(it: QueueItem): string | null {
  return it.round?.now?.headSha ?? null;
}
const askKey = (it: QueueItem) => `${it.session?.projectId}|${it.session?.workstream}|${followedUp(it) ?? ''}`;

/** Whether Check the fixes already went to this session for the PR's current head (or round), or is on its way. */
export function fixesAsked(it: QueueItem): boolean {
  const what = followedUp(it);
  if (!it.session || !what) return false;
  return inFlight.has(askKey(it)) || asked()[`${it.session.projectId}|${it.session.workstream}`] === what;
}

/** A send to this session for the PR's head (or round) under way, wherever it started. */
export function fixesSending(it: QueueItem): boolean {
  return inFlight.has(askKey(it));
}
/** What a send under way is doing: moving the checkout to the head, or sending the message. */
export function fixesStep(it: QueueItem): 'checkout' | 'sending' | null {
  return inFlight.get(askKey(it)) ?? null;
}
/** The last send to it failed, wherever it started. */
export function fixesFailed(it: QueueItem): boolean {
  return failed.has(askKey(it));
}

/**
 * Asks the session to check the fixes; marked sent for this head only once the session has it. It brings the
 * session's checkout to the PR's head first (chat/reviewCheckout.ts), since a review of someone else's PR can't fetch,
 * and the message says where the checkout is and carries the PR's diff. `lastRead`: Check the fixes again,
 * from a round card whose check read that older head.
 */
export async function checkTheFixes(it: QueueItem, lastRead?: string): Promise<boolean> {
  const k = askKey(it);
  const head = followedUp(it);
  if (!it.session || !it.round || !head || inFlight.has(k)) return false;
  inFlight.set(k, 'checkout'); failed.delete(k); notifyAsks();
  let sent = false;
  try {
    const prKey = prShort(it.repo, it.number);
    const [checkout, files] = await Promise.all([
      catchUpCheckout(it.repo, it.number, it.session, head, { again: true }),
      prsApi.files(it.repo, it.number).catch(() => null),
    ]);
    // What the diff leaves out is the PR's code in the checkout only when the checkout is at the head (Devin, Bugbot).
    const diff = files ? reviewDiffBlock(prKey, files, undefined, { checkout: checkoutAt(checkout) }) : null;
    inFlight.set(k, 'sending'); notifyAsks();
    sent = await sendFollowUp(it.session.projectId, it.session.workstream, followUpMessage({
      author: it.author, prKey, head: 'head' in checkout ? checkout.head : head, round: it.round.round, askedAgain: it.round.now?.askedAgain ?? false,
      checkout, diff, lastRead,
    }));
  } finally {
    inFlight.delete(k);
    if (sent) keep(ASKED_KEY, `${it.session.projectId}|${it.session.workstream}`, head);
    else failed.add(k);
    notifyAsks();
  }
  return sent;
}

/**
 * A round card, by its session, round, the head it read and its fence (`card`, the block's text, as reviewDrafts.ts
 * cardKey tells findings cards apart): a second answer that read the same old head (the checkout still couldn't move)
 * is a card of its own, and offers Check the fixes again itself (Devin).
 */
const againKey = (it: QueueItem, round: number, read: string, card: string) =>
  `${it.session?.projectId}|${it.session?.workstream}|${round}|${read.slice(0, 7).toLowerCase()}|${fenceId(card.trim())}`;
/** Whether Check the fixes again already went from this card (`round`, read `read`, fence `card`), for the PR's head now. */
export function fixesAskedAgain(it: QueueItem, round: number, read: string, card: string): boolean {
  const head = followedUp(it);
  return !!it.session && !!head && readKept(AGAIN_KEY)[againKey(it, round, read, card)] === head;
}
/** Check the fixes again, from the card of `round` (fence `card`), whose check read the older head `read`. */
export async function checkTheFixesAgain(it: QueueItem, round: number, read: string, card: string): Promise<boolean> {
  const head = followedUp(it);
  const sent = await checkTheFixes(it, read);
  if (sent && head) { keep(AGAIN_KEY, againKey(it, round, read, card), head); notifyAsks(); }
  return sent;
}

export function FollowUpStrip({ item }: { item: QueueItem }) {
  useFixesAsks();
  const sending = fixesSending(item);
  const step = fixesStep(item);
  const failedLast = !sending && fixesFailed(item);
  if (!sending && fixesAsked(item)) return null;
  return (
    <div className="rv-strip" role="status">
      <Icon name="arrow-merge" size="small" aria-hidden="true" />
      <span>
        {item.author ?? 'The author'} {item.round?.now?.askedAgain ? 'asked for your review again' : 'pushed since your review'}{item.round?.now?.headSha ? ` (now ${item.round.now.headSha.slice(0, 7)})` : ''}.
        {failedLast && ' The session didn\'t take the message: is its box up?'}
      </span>
      {followedUp(item) ? (
        <Button size="small" variant="primary" isDisabled={sending} onPress={() => { void checkTheFixes(item); }}>
          {step === 'checkout' ? 'Moving the checkout…' : sending ? 'Sending…' : failedLast ? 'Try again' : 'Check the fixes'}
        </Button>
      ) : <span className="rv-note">Reading its head from GitHub…</span>}
    </div>
  );
}
