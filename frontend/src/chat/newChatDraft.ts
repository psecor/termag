// New session's unsent draft (pages/chat/NewChat.tsx): the message typed and the session choices made on the page that
// live only in its React state, kept in this browser's localStorage per signed-in account, so going to a conversation
// and back, or a reload, finds them as they were. The model, effort, repository and space are kept already, as they are
// picked (chat/newChat.ts readLastPick, rememberStartPick); this is the rest.
//
// What comes back is a draft to look at, never a decision: every value goes through the page's own checks again (a
// project or box no longer offered falls back as it does today, names are checked at Send). Nothing here is an effect:
// no Send, no permission or trust tick (Full access is the person's to pick on each visit), no attachment's bytes.
// A failed start's own way back (the starting page's Back to New session) and the URL's ?project=, ?environment= and
// ?schedule= take precedence over it.
import type { AutomationDraft } from '../utils/automationDraft';
import { emptyDraft } from '../utils/automationDraft';
import type { SizePick } from '../utils/boxSize';
import type { ListedPick } from '../utils/multiRepo';
import type { WorktreeBase } from '../pages/chat/CheckoutPicker';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null | undefined;

const PREFIX = 'termag-chat-new-draft:';
const VERSION = 1;
/** Longer than any message New session takes (chat/chatTextFiles.ts MAX_CHAT_TEXT); a longer one is not restored. */
const MAX_MESSAGE = 100_000;
const MAX_FIELD = 200;
const MAX_MORE = 50;
const SIZES: readonly SizePick[] = ['small', 'medium', 'large', 'repo'];

/** The automation fields a schedule's draft keeps: all but the prompt (the message is) and the tier (a trust choice). */
export type ScheduleDraft = Omit<AutomationDraft, 'tier' | 'prompt'>;

export interface NewChatDraft {
  message: string;
  /** The project picked in the project pill, by id; null follows the default. */
  project: string | null;
  fromRepository: boolean;
  /** Repositories ticked beside the first (multi-repo-projects-enabled). */
  more: ListedPick[];
  /** An environment picked on the page, by name; null when none was, or the URL's own. */
  environment: string | null;
  /** Runs on: AUTO, NEW_BOX or a box id; null follows the default. */
  box: string | null;
  name: string | null;
  boxName: string | null;
  checkout: { box: string | null; choice: string } | null;
  worktreeBase: WorktreeBase;
  orchestrate: boolean;
  /** On a schedule picked on the page; null when the page follows ?schedule=. */
  scheduled: boolean | null;
  schedule: ScheduleDraft | null;
  /** New box's size and disk, each with the repositories (useBoxSizes' key) they were picked for. */
  size: { for: string | null; value: SizePick } | null;
  disk: { for: string | null; value: string } | null;
}

export const EMPTY_NEW_CHAT_DRAFT: NewChatDraft = {
  message: '', project: null, fromRepository: false, more: [], environment: null, box: null, name: null, boxName: null,
  checkout: null, worktreeBase: 'origin', orchestrate: false, scheduled: null, schedule: null, size: null, disk: null,
};

/** The storage key for an account's draft; null without one, so a signed-out page keeps nothing. */
export function newChatDraftKey(userId: string | null | undefined): string | null {
  return userId ? PREFIX + userId : null;
}

const str = (v: unknown, max = MAX_FIELD): string | null => (typeof v === 'string' && v.length <= max ? v : null);

function scheduleOf(v: unknown): ScheduleDraft | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const base = emptyDraft();
  const s = (o.schedule ?? {}) as Record<string, unknown>;
  const presets = ['hourly', 'daily', 'weekdays', 'weekly', 'custom'];
  const num = (x: unknown, d: number) => (typeof x === 'number' && Number.isFinite(x) ? x : d);
  const bool = (x: unknown, d: boolean) => (typeof x === 'boolean' ? x : d);
  return {
    schedule: {
      preset: typeof s.preset === 'string' && presets.includes(s.preset) ? s.preset as AutomationDraft['schedule']['preset'] : base.schedule.preset,
      time: str(s.time, 16) ?? base.schedule.time,
      weekday: Math.min(Math.max(Math.trunc(num(s.weekday, base.schedule.weekday)), 0), 6),
      cron: str(s.cron) ?? base.schedule.cron,
    },
    timezone: str(o.timezone, 64) || base.timezone,
    prOnChange: bool(o.prOnChange, base.prOnChange),
    wakeBox: bool(o.wakeBox, base.wakeBox),
    ...(str(o.runBox, 128) ? { runBox: str(o.runBox, 128) ?? undefined } : {}),
    maxRunMinutes: num(o.maxRunMinutes, base.maxRunMinutes),
    keepRuns: num(o.keepRuns, base.keepRuns),
    enabled: bool(o.enabled, base.enabled),
    spaceName: o.spaceName === null ? null : str(o.spaceName) ?? base.spaceName,
    notifySlack: bool(o.notifySlack, base.notifySlack),
    alertPrefix: str(o.alertPrefix) ?? base.alertPrefix,
    alertRegex: str(o.alertRegex) ?? base.alertRegex,
    alertTarget: str(o.alertTarget) || base.alertTarget,
    healthAlerts: bool(o.healthAlerts, base.healthAlerts),
    // Where its notes go: one of the choices, else unset (the default for its project; Devin, #2353).
    ...(o.notes === 'project' || o.notes === 'mine' || o.notes === 'box' ? { notes: o.notes } : {}),
  };
}

/** What a draft read back is, field by field: anything malformed is left as if never picked. */
export function parseNewChatDraft(raw: string | null): NewChatDraft | null {
  if (!raw) return null;
  let v: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || (parsed as { v?: unknown }).v !== VERSION) return null;
    v = parsed as Record<string, unknown>;
  } catch { return null; }
  const more = Array.isArray(v.more)
    ? v.more.slice(0, MAX_MORE).flatMap((r): ListedPick[] => {
      const o = (r ?? {}) as Record<string, unknown>;
      const fullName = str(o.fullName);
      const defaultBranch = str(o.defaultBranch);
      return fullName && /^[A-Za-z0-9][\w-]*\/(?!\.\.?$)[\w.-]+$/.test(fullName) && defaultBranch !== null ? [{ kind: 'listed', fullName, defaultBranch }] : [];
    })
    : [];
  const c = v.checkout as Record<string, unknown> | null | undefined;
  const checkout = c && typeof c === 'object' && str(c.choice) && (c.box === null || str(c.box))
    ? { box: c.box === null ? null : str(c.box), choice: str(c.choice)! } : null;
  const size = v.size as Record<string, unknown> | null | undefined;
  const disk = v.disk as Record<string, unknown> | null | undefined;
  const pickFor = (o: Record<string, unknown>) => (o.for === null ? null : str(o.for, 4_000));
  return {
    message: str(v.message, MAX_MESSAGE) ?? '',
    project: str(v.project),
    fromRepository: v.fromRepository === true,
    more,
    environment: str(v.environment) || null,
    box: str(v.box),
    name: str(v.name),
    boxName: str(v.boxName),
    checkout,
    worktreeBase: v.worktreeBase === 'checkout' ? 'checkout' : 'origin',
    orchestrate: v.orchestrate === true,
    scheduled: typeof v.scheduled === 'boolean' ? v.scheduled : null,
    schedule: scheduleOf(v.schedule),
    size: size && typeof size === 'object' && SIZES.includes(size.value as SizePick) && (size.for === null || pickFor(size) !== null)
      ? { for: pickFor(size), value: size.value as SizePick } : null,
    disk: disk && typeof disk === 'object' && str(disk.value, 16) !== null && (disk.for === null || pickFor(disk) !== null)
      ? { for: pickFor(disk), value: str(disk.value, 16)! } : null,
  };
}

export function readNewChatDraft(store: Store, userId: string | null | undefined): NewChatDraft | null {
  const key = newChatDraftKey(userId);
  if (!key) return null;
  try { return parseNewChatDraft(store?.getItem(key) ?? null); } catch { return null; }
}

/** Whether a draft holds nothing the page would not open on anyway. */
export function isEmptyNewChatDraft(d: NewChatDraft): boolean {
  return !d.message && d.project === null && !d.fromRepository && d.more.length === 0 && d.environment === null && d.box === null
    && d.name === null && d.boxName === null && d.checkout === null && d.worktreeBase === 'origin' && !d.orchestrate
    && d.scheduled === null && d.schedule === null && d.size === null && d.disk === null;
}

/** The draft as stored, or null for an empty one (which is removed instead). */
export function serializeNewChatDraft(d: NewChatDraft): string | null {
  return isEmptyNewChatDraft(d) ? null : JSON.stringify({ v: VERSION, ...d });
}

/** Keep the account's draft; an empty one is removed. A full or blocked store keeps nothing, and says nothing. */
export function writeNewChatDraft(store: Store, userId: string | null | undefined, d: NewChatDraft): void {
  const key = newChatDraftKey(userId);
  if (!key || !store) return;
  try {
    const text = serializeNewChatDraft(d);
    if (text) store.setItem(key, text);
    else store.removeItem(key);
  } catch { /* the draft lives only on the page */ }
}

export function clearNewChatDraft(store: Store, userId: string | null | undefined): void {
  const key = newChatDraftKey(userId);
  if (!key) return;
  try { store?.removeItem(key); } catch { /* ignore */ }
}

/** A schedule's draft fields from the page's automation draft. */
export function scheduleDraftOf(d: AutomationDraft): ScheduleDraft {
  const { tier: _tier, prompt: _prompt, ...rest } = d;
  return rest;
}
