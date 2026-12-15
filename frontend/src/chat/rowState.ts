// What a session's row says about its agent under the chrome refresh:
// one of six states, from the same live:
// one of six marks, from the same live
// status the sidebar's words come from (simpleChat.sidebarLine), so the mark
// and the words never disagree: each mark has one status word
// (chat/statusWords.ts statusWordFor).
//
//   working   a spinner            Working: a turn, a tool, a review, or the box sets it up
//   approval  an amber dot         Needs you: it waits for a permission
//   unread    a blue dot           Needs you: it asked something, or a review is ready
//   error     a red dot            Needs you: the turn stopped on an error (rate limited, failed)
//   done      nothing              Idle: it finished its turn
//   off       nothing (dimmed)     Not running: the agent isn't running
//
// Unseen is a dot, not a state: a session that came to rest after this browser
// last had it on screen (pages/chat/simpleData.tsx) keeps
// its kind (done or off) and its word, with " · unread" and the blue dot.
import type { ChatLiveStatus } from './chatLiveStatus';
import type { InboxRow } from '../mobile/inbox';
import type { Instance } from '../types';
import { reviewRingLabel } from '../mobile/inbox';
import { sidebarLine } from './simpleChat';
import { boxDownLine, boxIsDown } from './storedOpen';

export type RowStateKind = 'working' | 'approval' | 'unread' | 'error' | 'done' | 'off';

export interface RowState {
  kind: RowStateKind;
  /** The words for it: one of the four status words, then why. */
  text: string;
  /** The agent's last words, when there are any. */
  message: string | null;
  /** It came to rest since this browser last showed it: the mark draws the blue dot. Only a done or off row is unseen. */
  unseen: boolean;
  /**
   * The session's review pane leads it (its words are the review's: "Needs you · review #12 ready", "Working ·
   * reviewing #12"), so its card's clock counts from the review (chat/sessionCard.ts chipSince), open or not. Absent:
   * the session's own status leads, the open chat's error or approval included.
   */
  reviewLed?: true;
}

type Row = Pick<InboxRow, 'status' | 'waitingReason' | 'band' | 'ring' | 'review' | 'message'>;

/**
 * The live status the redesigned sidebar reads a row by: the open chat's, unless its box
 * is down while the session waits on you. A box that parks leaves the hooks' last word standing (nothing moves a
 * waiting status when it stops), and a chat on a stopped box knows nothing newer, so a question, an approval or a
 * review that's ready still needs you there: the open session never reads, or files under, Not running. With the box
 * up the live chat still decides alone, as it knows better than the hooks (chatRowState).
 */
export function liveUnlessWaiting(row: Pick<Row, 'status' | 'band'>, live: ChatLiveStatus | undefined): ChatLiveStatus | undefined {
  return live?.tone === 'off' && (row.status === 'waiting' || row.band === 'attention') ? undefined : live;
}

/**
 * `box` (the redesigned sidebar's): the session's box, when this browser lists it. A session
 * whose box is down reads Not running, as its chat says once it's open (useSdkChat's boxDownLine), unless it waits on
 * you. Nothing moves a session's status when its box parks, so the hooks' last word (Idle, or a Working the box never
 * finished) still stood: the card read Idle until it was opened, then Not running, and Group by Status re-filed it at
 * the end of the list on a click.
 */
/**
 * The live status the redesigned sidebar reads a row by (liveUnlessWaiting), given its box: while the box is down only
 * a start the open chat is making (Working: starting the box, bringing the session back; setting up) is newer than
 * that. Anything else the open chat says then is about the box being down ("Not running · box is stopped", or "Needs
 * you · the box's agent is offline" when it couldn't read it), so the row reads Not running from its box, as it does
 * when it isn't open (chatRowState's `box`), and opening it moves nothing.
 */
export function sidebarLive(
  row: Pick<Row, 'status' | 'band'>, live: ChatLiveStatus | undefined, box: Pick<Instance, 'id' | 'kind' | 'status' | 'ec2InstanceId'> | null | undefined,
): ChatLiveStatus | undefined {
  const starting = live?.tone === 'working' || live?.tone === 'setup';
  return liveUnlessWaiting(row, box && boxIsDown(box) && !starting ? undefined : live);
}

export function chatRowState(
  row: Row, live: ChatLiveStatus | undefined, setupStatus: string | null | undefined, unseen = false,
  box: Pick<Instance, 'id' | 'kind' | 'status' | 'ec2InstanceId'> | null = null,
): RowState {
  const line = sidebarLine(row as InboxRow, live, setupStatus);
  const text = line.state;
  const message = line.message ?? null;
  const state = (kind: RowStateKind): RowState => ({ kind, text, message, unseen: false });
  // An open chat's live status is where the words come from, so it decides the
  // mark too, whatever the hooks last said: it knows its own turn better.
  if (live) {
    if (live.tone === 'error') return state('error');
    // An approval card waits on the person: needing them, as a pane's permission prompt does (amber, not a failure).
    if (live.tone === 'approval') return state('approval');
    // A review pane beside the chat (Review with Devin's) is the one thing it knows nothing
    // of, so the review decides here exactly as it does for the row when it isn't open (below): a card never changes
    // section because you opened it or left it (from review: "if I have a session in Idle and i click to a different
    // session, that section header changes to Needs you"). A finished review stops needing you once it's looked at
    // (the side panel's Review tab marks it seen, as the phone's tab and the lab's dock do), open or not.
    const review = (kind: RowStateKind, ring: NonNullable<Row['ring']>): RowState => ({ kind, text: reviewRingLabel(row, ring), message, unseen: false, reviewLed: true });
    if (row.ring === 'waiting' || row.ring === 'done') return review('unread', row.ring);
    if (line.glyph === 'not_running') return state('off');
    if (line.glyph === 'working') return state('working');
    return row.ring === 'reviewing' ? review('working', 'reviewing') : state('done');
  }
  // The order statusLabel's words take (mobile/inbox.ts): needing you first,
  // a finished review included, then working, a Devin review included.
  if (row.status === 'waiting') return state(row.waitingReason === 'approval' ? 'approval' : 'unread');
  // Not waiting, so in the attention band for its review alone (mobile/inbox.ts bandFor).
  if (row.band === 'attention') return { ...state('unread'), reviewLed: true };
  const down = box && boxIsDown(box) ? boxDownLine(box.status) : null;
  if (down) return unseen ? { kind: 'off', text: `${down} · unread`, message, unseen: true } : { kind: 'off', text: down, message, unseen: false };
  if (line.glyph === 'working') return state('working');
  if (row.ring === 'reviewing') return { ...state('working'), reviewLed: true };
  const kind: RowStateKind = line.glyph === 'not_running' ? 'off' : 'done';
  return unseen ? { kind, text: `${text} · unread`, message, unseen: true } : state(kind);
}
