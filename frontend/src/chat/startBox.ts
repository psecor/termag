// A Start box button where a view used to say "This box is stopped. Start it from the Boxes list first.".
// The simple UI has no Boxes list, and the full UI's is a sidebar away, so the view the person is looking at offers the
// start itself, behind box-wake-on-action-enabled. The start is the box menu's: POST /api/instances/:id/start, whose
// owner check (powerRequestError in backend/src/services/boxPowerPolicy.ts) stands. Someone else's box is never in the
// caller's box list (boxFeed), so they are told whose it is instead. Once asked, the view says "Waking <box>…" from
// the box list's status, and goes live on its own when the box is up (the terminal reconnects, the chat's agent posts).
import type { Instance, InstanceStatus } from '../types';
import { canStartBox } from '../utils/boxPower';

type OwnBox = Pick<Instance, 'id' | 'name' | 'kind' | 'status' | 'ec2InstanceId'>;

/** On its way up: what a Start box turns into, said "Waking <box>…". */
const WAKING: ReadonlySet<InstanceStatus> = new Set(['starting', 'awaiting-agent', 'provisioning']);

export type StartBoxOffer =
  /** The caller's own parked box: offer the start. `asleep` is the line beside the button. */
  | { kind: 'start'; boxId: string; asleep: string }
  /** On its way up, whoever started it. */
  | { kind: 'waking'; text: string }
  /** Someone else's box, down: only they can start it. */
  | { kind: 'owner-only'; text: string }
  /** Nothing to offer: up, gone, going down, not an EC2 box, or not known yet. */
  | { kind: 'none' };

export interface StartBoxInput {
  /** The box from the caller's own box list (boxFeed), or null when it isn't there (someone else's, or not loaded). */
  own: OwnBox | null | undefined;
  /** The box's status as the view knows it, for a box not in the caller's list (a terminal's parked notice, say). */
  status?: InstanceStatus | string | null;
  /** The box's name, for a box not in the caller's list. */
  boxName?: string | null;
  /** Whose box it is, for "Only <owner> can start this box.": the project's owner. */
  ownerName?: string | null;
  /** The caller is a collaborator on the project: the box is someone else's even before the box list has loaded. */
  collaborator?: boolean;
}

/** "Waking termag-18…" */
export function wakingText(name: string | null | undefined): string {
  return `Waking ${name || 'the box'}…`;
}

export function ownerOnlyText(owner: string | null | undefined): string {
  return owner ? `Only ${owner} can start this box.` : 'Only its owner can start this box.';
}

function asleepText(box: OwnBox): string {
  return `${box.name} is ${box.status === 'hibernated' ? 'hibernated' : 'stopped'}.`;
}

const DOWN = new Set(['stopped', 'hibernated', 'stopping', 'hibernating']);
const ASLEEP = new Set(['stopped', 'hibernated']);

/**
 * The view's word over the box list's when the view saw the box asleep and the list still says it's up: the list
 * polls only while a box is settling, so a box that parked while the app stayed open (the idle stop, another tab, the
 * CLI) can read `ready` there for a while (Bugbot on #2370). The start route checks again, so a wrong guess costs a
 * refusal shown beside the button.
 */
export function listIsBehind(own: Pick<Instance, 'status'>, status: string | null | undefined): boolean {
  return own.status === 'ready' && status != null && ASLEEP.has(status);
}

/**
 * The view saw the box going down or down, and the list still says it's up: read the list again. Wider than
 * listIsBehind, whose override is only for asleep: a pane that saw `stopping` keeps showing that, and the list, once
 * read, polls the box while it settles, so it says `stopped` (and the view offers Start box) when the stop lands
 * (Devin on #2370).
 */
export function listNeedsReload(own: Pick<Instance, 'status'>, status: string | null | undefined): boolean {
  return own.status === 'ready' && status != null && DOWN.has(status);
}

/** What a view should offer for a box that may be down. */
export function startBoxOffer(input: StartBoxInput): StartBoxOffer {
  const { own } = input;
  if (own && !input.collaborator) {
    const box = listIsBehind(own, input.status) ? { ...own, status: input.status as InstanceStatus } : own;
    if (canStartBox(box)) return { kind: 'start', boxId: box.id, asleep: asleepText(box) };
    if (WAKING.has(box.status)) return { kind: 'waking', text: wakingText(box.name) };
    return { kind: 'none' };
  }
  const status = input.status ?? null;
  if (status && WAKING.has(status as InstanceStatus)) return { kind: 'waking', text: wakingText(input.boxName) };
  // Down, and not in the caller's own list: someone else's (a collaborator's view), so only its owner can start it.
  // Not known to be someone else's (no status, or the list hasn't loaded): offer nothing rather than guess.
  if (status && DOWN.has(status) && (input.collaborator || own === null)) return { kind: 'owner-only', text: ownerOnlyText(input.ownerName) };
  return { kind: 'none' };
}

/**
 * Whether the terminal-backed chat (ChatView) draws StartBoxNotice: its box parked (Start box), or, for a Claude
 * pane, on its way up, so the notice says "Waking <box>…" after Start box. That pane's status line only says it is
 * waiting to send (`waitingFor`); another agent's already says it is waking (`waking`), so it doesn't need it.
 * `down` is ChatView's paneDown: its capture offline, or the box list already saying it isn't up.
 */
export function paneChatShowsStartBox(status: InstanceStatus | string | null | undefined, opts: { claudePane: boolean; down: boolean }): boolean {
  if (status === 'stopped' || status === 'hibernated') return true;
  return opts.claudePane && opts.down && status != null && WAKING.has(status as InstanceStatus);
}

/** The start's refusal, said as the route said it. */
export function startBoxError(err: unknown): string {
  const data = (err as { response?: { data?: { error?: unknown } } } | null)?.response?.data;
  return typeof data?.error === 'string' && data.error ? data.error : "Couldn't start the box. Try again.";
}

export interface StartBoxDeps {
  start: (id: string) => Promise<unknown>;
  /** Show it starting at once, before the box list's next poll says so. */
  upsert: (box: Instance) => void;
  reload: () => Promise<void>;
  /** The box as the list has it now. */
  current: (id: string) => Instance | undefined;
}

/**
 * Start one of the caller's boxes from a view's button: the owner-only start, then the box list says `starting` at
 * once (so the view says "Waking <box>…" on the next paint), then a reload for the real status. Rejects with the
 * route's refusal, for the view to show, unless the box turns out to be waking already.
 */
export async function startOwnBox(boxId: string, deps: StartBoxDeps): Promise<void> {
  try {
    await deps.start(boxId);
  } catch (err) {
    // Beaten to it: the open's or a send's start (hooks/useStartParkedBoxOnOpen.ts) is already waking the box, and the
    // route refuses a second start. The list, read again, says so, and the view says "Waking <box>…" with no error.
    await deps.reload().catch(() => {});
    const now = deps.current(boxId);
    if (now && WAKING.has(now.status)) return;
    throw err;
  }
  const box = deps.current(boxId);
  // A stale `ready` (listIsBehind) is left for the reload below to correct, rather than guessed at.
  if (box && canStartBox(box)) deps.upsert({ ...box, status: 'starting' });
  await deps.reload().catch(() => {});
}
