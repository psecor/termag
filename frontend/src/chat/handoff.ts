// Hand off a chat (chat-handoff-ui-enabled): the chat's agent writes a handoff in a turn of its own, then the
// box clears the context and the next turn starts from it (agent/chat-handoff.js). What the browser reads of it: the
// write turn's prompt (drawn as a divider, not the person's words), its answer (drawn as the handoff's card) and
// whether the button is on offer.
import { isStopNote, type ActionState, type ChatGroup, type ChatItem } from './sdkChat';

/** The write turn's prompt, as the box's runner makes it (agent/chat-handoff.js requestPrompt). */
const REQUEST_RE = /^<termag-handoff-request id="(ho_[a-z0-9]{8,40})">\n([\s\S]*?)<\/termag-handoff-request>\s*$/;
const NOTE_RE = /\nThe person's note for it: ([\s\S]*)\n?$/;

export interface HandoffRequest { id: string; note: string | null }

/**
 * A user message that is a handoff's write request, with the person's note, or null. Only the runner's own: a sender
 * who typed the tag had it defused on the box (a zero-width space ahead of it), so it never matches here.
 */
export function handoffRequestOf(text: string | null | undefined): HandoffRequest | null {
  if (typeof text !== 'string') return null;
  const m = REQUEST_RE.exec(text);
  if (!m) return null;
  const note = NOTE_RE.exec(m[2]);
  return { id: m[1], note: note ? note[1].trim() || null : null };
}

/** The card's lines: each heading's first line, for the ones a reader looks for first. */
export interface HandoffSummary { goal: string | null; state: string | null; next: string | null }

/** The handoff's markdown, read for its card: the first non-empty line under Goal, State and Next steps. */
export function handoffSummary(markdown: string): HandoffSummary {
  const sections = new Map<string, string>();
  let current: string | null = null;
  for (const raw of markdown.split('\n')) {
    const heading = /^#{1,4}\s+(.+?)\s*$/.exec(raw);
    if (heading) { current = heading[1].replace(/[:：].*$/, '').trim().toLowerCase(); continue; }
    const line = raw.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim();
    if (current && line && !sections.has(current)) sections.set(current, line);
  }
  const pick = (...names: string[]) => names.map(n => sections.get(n)).find(Boolean) ?? null;
  return { goal: pick('goal'), state: pick('state', 'status'), next: pick('next steps', 'next') };
}

/**
 * Hand off… in the popover and the ⋯ menu: hidden (null) where the chat never can (the server's `handoff` offer is
 * absent), else enabled, or disabled with why. Only an idle chat with a context hands off; the box refuses otherwise.
 */
export function handoffAction(i: {
  offered: 'ready' | 'update' | null | undefined;
  agentName?: string;
  runnerReady: boolean;
  running: boolean;
  held: boolean;
  busy: boolean;
  sessionId: string | null;
}): ActionState | null {
  if (!i.offered) return null;
  const off = (reason: string): ActionState => ({ enabled: false, reason });
  if (i.offered === 'update') return off("This box's agent needs an update before it can hand off.");
  const name = i.agentName ?? 'Claude';
  if (!i.runnerReady) return off(`${name} is still starting.`);
  if (i.running) return off(`Wait for ${name} to finish, or stop it, first.`);
  if (i.held) return off(`${name} is open in Lab. Return it to this chat first.`);
  if (i.busy) return off('Wait for the context change to finish.');
  if (!i.sessionId) return off('Nothing to hand off yet.');
  return { enabled: true, reason: null };
}

/** When to hand off rather than compact, said once beside the buttons. */
export const HANDOFF_WHEN = 'Compact keeps going here on a summary. Hand off has the agent write a handoff first, then starts fresh from it.';

/** A handoff's write turn in the transcript: its request, and whether it went through or not. */
export interface HandoffTurn {
  request: HandoffRequest;
  /** Its clear came (a `cleared` divider naming it, undone or not): what the card shows is the handoff the next turn got. */
  written: boolean;
  /** It ended without one: stopped, failed, or the chat went on without its clear. The context stayed as it was. */
  failed: boolean;
}

// Still waiting: pending. A queued message keeps `queued` after its turn starts (sdkChat foldEvent), so that alone isn't
// waiting (Devin, #2323).
const waitingUser = (g: ChatGroup): boolean => g.kind === 'user' && g.item.pending === true;

/**
 * The transcript's groups with each handoff's write turn, by group key: its request's user group and its
 * reply. A message sent while it wrote (the box holds it until the handoff is done, so nothing else can come between a
 * request and its reply) is drawn after the reply, and after the handoff's divider once that came, rather than taking
 * the reply over or sitting in the old context (Devin, Bugbot, #2323).
 */
/**
 * A message sent while the write turn streams is folded in at the end, so the turn's later output lands in a reply of
 * its own after it. A message still waiting has no reply of its own yet, so a reply after it is still the write turn's;
 * so is one the handoff's own clear follows, once the box has taken the message and it no longer waits (its turn starts
 * after the clear, Devin #2323). Fold it back into the turn's reply, and put the message with those held through the
 * handoff (Bugbot, #2323).
 */
function foldStreamed(gs: ChatGroup[], request: number, id: string): void {
  let j = request + 1;
  while (j < gs.length && gs[j].kind === 'user') j++;
  if (j >= gs.length || gs[j].kind !== 'reply') return;
  const clearedAt = (k: number) => k < gs.length && gs[k].kind === 'divider' && (gs[k] as Extract<ChatGroup, { kind: 'divider' }>).item.handoff === id;
  for (;;) {
    let k = j + 1;
    const waits: ChatGroup[] = [];
    while (k < gs.length && gs[k].kind === 'user') waits.push(gs[k++]);
    const more = k < gs.length ? gs[k] : null;
    if (!waits.length || !more || more.kind !== 'reply') return;
    if (!waits.every(waitingUser) && !clearedAt(k + 1)) return;
    const reply = gs[j] as Extract<ChatGroup, { kind: 'reply' }>;
    gs.splice(j, k - j + 1, ...waits, { ...reply, items: [...reply.items, ...more.items] });
    j += waits.length;
  }
}

const isPeopleOnly = (g: ChatGroup) => g.kind === 'user' && g.item.peopleOnly === true;
const keyOf = (g: ChatGroup) => (g.kind === 'reply' ? g.key : g.item.key);

/**
 * People-only messages (chat/peopleOnly.ts) take no part in a handoff: never its request, never a message that moved the
 * chat on or one held through it (Bugbot, #2800). They're set aside, and put back where they were: each ahead of the
 * group that came after it.
 */
export function handoffGroups(groups: readonly ChatGroup[], continuedBy: string | null = null): { groups: ChatGroup[]; turns: Map<string, HandoffTurn> } {
  if (!groups.some(isPeopleOnly)) return handoffGroupsOf(groups, continuedBy);
  const r = handoffGroupsOf(groups.filter(g => !isPeopleOnly(g)), continuedBy);
  const out = [...r.groups];
  for (let i = groups.length - 1; i >= 0; i--) {
    if (!isPeopleOnly(groups[i])) continue;
    const next = groups.slice(i + 1).find(g => !isPeopleOnly(g) || out.includes(g));
    const at = next ? out.findIndex(g => keyOf(g) === keyOf(next)) : -1;
    out.splice(at >= 0 ? at : out.length, 0, groups[i]);
  }
  return { groups: out, turns: r.turns };
}

function handoffGroupsOf(groups: readonly ChatGroup[], continuedBy: string | null): { groups: ChatGroup[]; turns: Map<string, HandoffTurn> } {
  const turns = new Map<string, HandoffTurn>();
  // A people-only message is never a runner's write turn, whatever its text (Cursor's security review, #2800): only the
  // agent's own chat-send path defuses a typed handoff tag, and a people-only post never takes it.
  const requestOf = (g: ChatGroup) => (g.kind === 'user' && !g.item.peopleOnly ? handoffRequestOf(g.item.text) : null);
  if (!groups.some(g => requestOf(g))) return { groups: [...groups], turns };
  const out: ChatGroup[] = [];
  // A copy: a failed write turn's reply can be split from the follow-up's answer below.
  const gs: ChatGroup[] = [...groups];
  for (let i = 0; i < gs.length; i++) {
    const g = gs[i];
    const request = requestOf(g);
    out.push(g);
    if (!request || g.kind !== 'user') continue;
    foldStreamed(gs, i, request.id);
    let j = i + 1;
    const between: ChatGroup[] = [];
    while (j < gs.length && gs[j].kind === 'user') between.push(gs[j++]);
    const nextReply = j < gs.length && gs[j].kind === 'reply' ? gs[j] as Extract<ChatGroup, { kind: 'reply' }> : null;
    const clearedAfter = (k: number) => k < gs.length && gs[k].kind === 'divider' && (gs[k] as Extract<ChatGroup, { kind: 'divider' }>).item.handoff === request.id;
    // Held through the handoff: messages still waiting, or any once the handoff's own clear follows the next reply (the
    // reply was the handoff's). A message of its own otherwise means the write turn ended with no reply (stopped before
    // any output, a reload): that message and its reply are its own (Devin, #2323).
    const own = nextReply && clearedAfter(j + 1) ? -1 : between.findIndex(x => !waitingUser(x));
    const held = own < 0 ? between : between.slice(0, own);
    const reply = own < 0 ? nextReply : null;
    // No clear, and a message of its own started while it wrote (queued, then taken): the write turn's output and that
    // message's answer can sit in one reply below it. Split at the write turn's end (its error or stop): what came before
    // is the handoff's (Devin, #2323).
    let failedReply: Extract<ChatGroup, { kind: 'reply' }> | null = null;
    if (own >= 0 && nextReply) {
      // The box's own word first (handoff-not-written), else the turn's error or stop, which come before a message's taken
      // after it: a write turn with neither left nothing to split.
      const said = nextReply.items.findIndex(it => it.kind === 'note' && it.key.startsWith('handoff-not-written:'));
      const end = said >= 0 ? said : nextReply.items.findIndex(it => it.kind === 'error' || isStopNote(it));
      if (end >= 0) {
        failedReply = { ...nextReply, key: `${nextReply.key}:handoff`, userKey: g.item.key, items: nextReply.items.slice(0, end + 1) };
        // Nothing after it yet (the follow-up started but said nothing): no empty reply left behind (Bugbot, #2323).
        const rest = nextReply.items.slice(end + 1);
        if (rest.length) gs[j] = { ...nextReply, items: rest };
        else gs.splice(j, 1);
      }
    }
    if (own >= 0) j = i + 1 + own;
    else if (reply) j++;
    const divider = reply && clearedAfter(j) ? gs[j] : null;
    if (divider) j++;
    const later = gs.slice(j);
    // A Restart has no clear: it went through once the box says where this session continued (`continuedBy`, its id).
    const written = divider != null || later.some(x => x.kind === 'divider' && x.item.handoff === request.id) || continuedBy === request.id;
    // Its end without a handoff: an error, a stop, or the box's own word that none was written (Bugbot, Devin, #2323).
    const ended = (reply?.items ?? []).some(it => it.kind === 'error' || isStopNote(it) || (it.kind === 'note' && it.key.startsWith('handoff-not-written:')));
    // The chat went on without its clear: a message of its own (not one held through it) started a turn after it.
    const movedOn = !written && later.some(x => x.kind === 'user' && !waitingUser(x));
    const turn: HandoffTurn = { request, written, failed: !written && (ended || movedOn) };
    turns.set(g.item.key, turn);
    if (reply) { turns.set(reply.key, turn); out.push(reply); }
    if (failedReply) { turns.set(failedReply.key, { ...turn, failed: true }); out.push(failedReply); }
    if (divider) out.push(divider);
    out.push(...held);
    i = j - 1;
  }
  return { groups: out, turns };
}

/** The reply's items drawn as any reply's, above the card: all but its last text (the handoff), so prose still splits tool runs. */
export function handoffShown(items: readonly ChatItem[]): ChatItem[] {
  let last = -1;
  items.forEach((it, k) => { if (it.kind === 'text') last = k; });
  // The box's "no handoff written" is the card's own line ("didn't finish"): not said twice.
  return items.filter((it, k) => k !== last && !(it.kind === 'note' && it.key.startsWith('handoff-not-written:')));
}

/** The handoff a write turn's reply holds: its last text, which is what the box keeps (the turn's result). */
export function handoffBody(items: readonly ChatItem[]): string {
  const texts = items.filter((it): it is Extract<ChatItem, { kind: 'text' }> => it.kind === 'text');
  return texts.length ? texts[texts.length - 1].text.trim() : '';
}

/**
 * What a Restart's continuation's Continue sends as the owner's first message there: the box tells that turn
 * the handoff ahead of it, so it needs no more than this.
 */
export const CONTINUE_TEXT = 'Continue the work from the handoff.';
