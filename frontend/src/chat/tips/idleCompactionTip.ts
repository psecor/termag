// The idle compaction tip ("The tips"): right after a long Claude
// chat's message re-read its whole context cold, it says what that cost and what it would have cost compacted first,
// with the chat's own numbers, and offers to turn Idle compaction on.
import type { ChatState, TurnCost } from '../sdkChat';
import type { Tip, TipContext, TipMoment } from './types';

/** The sweep compacts chats from 150k tokens (services/idleCompaction.ts); a smaller one never gets it. */
export const COLD_MIN_TOKENS = 150_000;
/** The one-hour cache: a turn that starts an hour after the one before rewrites it all. */
export const COLD_MIN_IDLE_MS = 60 * 60 * 1000;
/** Its cache write took most of the context: a cold re-read, not a turn that only added to it. */
export const COLD_MIN_SHARE = 0.8;
/**
 * The summary a compact leaves, in tokens, which the next message writes into the cache instead. About 13k makes a
 * 240k chat's compacted next message cost about $0.53 against $2.40 cold, as measured on Opus.
 */
export const SUMMARY_TOKENS = 13_000;

/**
 * Token weights against an input token, by Anthropic's list prices (agent/chat-runner.js tokenWeights): output 5x,
 * a one-hour cache write 2x, a cache read 0.1x (0.05x on Opus 5.5). A cold turn's writes are taken as one-hour ones:
 * the browser has cache writes as one count.
 */
const weights = (model: string) => ({ input: 1, output: 5, cacheRead: /opus-5-5/.test(model) ? 0.05 : 0.1, cacheWrite: 2 });

export interface ColdReRead extends TipMoment {
  /** How long the chat sat before the message (ms). */
  idleMs: number;
  /** The context it re-read (tokens): the turn's cache write. */
  tokens: number;
  /** What re-reading it cold cost (USD). */
  coldUsd: number;
  /** About what the message would have cost compacted first: a cached read of the old context, the summary written and read back. */
  compactedUsd: number;
}

const ended = (t: TurnCost): number | null => {
  const at = t.endedAt ? Date.parse(t.endedAt) : NaN;
  return Number.isFinite(at) ? at : null;
};

/**
 * The chat's newest turn, if it paid a cold re-read: it started COLD_MIN_IDLE_MS or more after the turn before it
 * ended, the context before it was COLD_MIN_TOKENS or more (what the idle sweep reads, services/idleCompaction.ts),
 * its first call rewrote at least COLD_MIN_SHARE of that context to the cache, and it was a Claude model's. Only that
 * old context counts as re-read cold: the new message and what later calls cached would be written either way
 * (Devin, #2667). Priced from the turn's own main-thread cost: its tokens at the list weights give the price of one
 * input token, so no price is assumed, only the weights' ratios. Null otherwise, and when there's no cost, tokens or
 * first call to tell.
 */
export function coldReRead(chat: Pick<ChatState, 'costs' | 'lastTurn' | 'turnFirstCall' | 'unplacedCosts' | 'turnEnds'>): ColdReRead | null {
  const last = chat.lastTurn;
  const tokens = last?.tokens;
  const model = last?.model ?? '';
  const lastEnd = last ? ended(last) : null;
  // A turn with no duration can't say when it started, so how long the chat sat before it (Bugbot, #2667).
  if (!last || !tokens || lastEnd == null || last.durationMs == null || !/claude|opus|sonnet|haiku/i.test(model)) return null;
  const start = lastEnd - last.durationMs;
  // Turns whose prompts are past the loaded transcript keep their ends on unplacedCosts (Bugbot, #2667), and every
  // recorded turn's end, priced or not, is on turnEnds: a stopped turn just before counts too (Devin, #2667).
  const older = [...(chat.unplacedCosts ?? []).map(c => c.at), ...(chat.turnEnds ?? [])]
    .map(at => (at ? Date.parse(at) : NaN)).filter(Number.isFinite);
  const before = [...Object.values(chat.costs).map(ended), ...older].filter((t): t is number => t != null && t < start);
  if (!before.length) return null;
  const idleMs = start - Math.max(...before);
  if (idleMs < COLD_MIN_IDLE_MS) return null;
  // The first call must be this turn's: its prompt's key is the one the turn's cost is filed under (Bugbot, #2667).
  const lastKey = Object.entries(chat.costs).find(([, c]) => c.endedAt === last.endedAt)?.[0];
  const first = chat.turnFirstCall;
  const context = first?.before ?? null;
  if (!first || !lastKey || !(first.keys ?? [first.key]).includes(lastKey) || context == null || context < COLD_MIN_TOKENS || first.cacheWrite < COLD_MIN_SHARE * context) return null;
  const old = Math.min(first.cacheWrite, context);
  const cost = last.mainCostUsd ?? last.costUsd;
  const w = weights(model);
  const weighed = tokens.input * w.input + tokens.output * w.output + tokens.cacheRead * w.cacheRead + tokens.cacheWrite * w.cacheWrite;
  if (cost == null || !(cost > 0) || !(weighed > 0)) return null;
  const perInput = cost / weighed;
  const coldUsd = old * w.cacheWrite * perInput;
  // Compacting reads the whole old context, even when the cold call rewrote only most of it (Devin, #2667).
  const compactedUsd = (context * w.cacheRead + SUMMARY_TOKENS * (w.output + w.cacheWrite)) * perInput;
  if (!(coldUsd > compactedUsd)) return null;
  return { at: lastEnd, idleMs, tokens: old, coldUsd, compactedUsd };
}

/** Whether the person is one the tip is for: has the setting, hasn't chosen, it's off, and it would apply to this chat. */
export function idleTipFor(ctx: TipContext): boolean {
  const u = ctx.user;
  if (u.idleCompaction !== false || u.idleCompactionChosen !== false) return false;
  if (!ctx.claudeCode || ctx.project.role === 'collaborator' || !ctx.trust) return false;
  // A Full access chat isn't compacted while idle unless theirs are too.
  return ctx.trust.mode !== 'bypassPermissions' || u.idleCompactionFullAccess === true;
}

export const usd = (n: number): string => (n >= 10 ? `$${Math.round(n)}` : `$${n.toFixed(2)}`);
const tok = (n: number): string => `${Math.round(n / 1000)}k`;
export function idle(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 120) return m % 60 ? `${Math.floor(m / 60)} h ${m % 60} m` : `${m / 60} h`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`;
}

export const IDLE_COMPACTION_TIP: Tip<ColdReRead> = {
  id: 'idle-compaction',
  priority: 50,
  when: ctx => (idleTipFor(ctx) ? coldReRead(ctx.chat) : null),
  copy: (m, phone) => {
    const saved = usd(m.coldUsd - m.compactedUsd);
    return phone
      ? {
        title: `Save about ${saved} next time`,
        body: `Your last message re-read ${tok(m.tokens)} tokens cold (about ${usd(m.coldUsd)}). Idle compaction would have made it about ${usd(m.compactedUsd)}.`,
        action: 'Turn it on',
      }
      : {
        title: `Idle compaction would have saved about ${saved} here`,
        body: `This chat sat ${idle(m.idleMs)}, so your last message re-read its ${tok(m.tokens)} tokens cold: about ${usd(m.coldUsd)}. Idle compaction compacts long Claude chats before the cache goes cold, which would have made it about ${usd(m.compactedUsd)}.`,
        action: 'Turn it on',
      };
  },
  act: async ctx => { await ctx.savePreferences({ idleCompaction: true }); },
  undo: async ctx => { await ctx.savePreferences({ idleCompaction: false }); },
  done: {
    title: 'Idle compaction is on',
    body: 'Your long Claude chats are compacted just before their cache goes cold, starting with this one.',
    settings: { label: 'Settings › Chat', href: '/settings#chat' },
  },
};
