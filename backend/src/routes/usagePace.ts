/**
 * GET /api/usage/pace — the signed-in person's spend pace for the month,
 * behind usage-pace-enabled (404 usage_pace_disabled
 * off). Their own only: the seat's last reading (services/seatReadings.ts,
 * from the box's plan-usage notices, no poller of its own, and its stored
 * samples, seat_spend_samples) and the analytics source's
 * month-to-date spend (its LLM section, services/insights/), which it memoizes, so the
 * sidebar widget asking every few minutes costs one analytics source load per
 * person per two minutes at most. The analytics source down or unconfigured still
 * answers, with the seat alone.
 */
import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { prisma } from '../db';
import { asyncHandler } from '../middleware/errors';
import { rateLimit } from '../middleware/rateLimit';
import { parseRange } from '../services/admin/range';
import { getClaudeGatewayConfig } from '../services/claudeGateway';
import { insightsConfig, loadInsightsSection, type InsightsPayload } from '../services/insightsSource';
import { boolVariation } from '../services/featureFlags';
import { latestSeatReading, seatSamples } from '../services/seatReadings';
import { dailyByProvider, monthWindow, usagePace, type DaySpend, type UsagePace } from '../services/usagePace';
import { CONVERSATION_LIMIT, topConversations, usageTermag } from '../services/usageTermag';

export const USAGE_PACE_FLAG = 'usage-pace-enabled';

const dayKey = (d: Date) => d.toISOString().slice(0, 10);

/** After a failed analytics source load, how long a person's pace answers without asking again (the analytics source forgets a failure at once). */
export const FAILED_BACKOFF_MS = 2 * 60_000;
const failedAt = new Map<string, number>();

/** Month-to-date spend from the analytics source, or why there is none. */
export async function monthSpend(
  userId: string,
  email: string,
  now: Date,
  load: typeof loadInsightsSection = loadInsightsSection,
  cfg = insightsConfig(),
): Promise<{ daily: DaySpend[] | null; insights: UsagePace['insights'] }> {
  if (!cfg) return { daily: null, insights: 'unconfigured' };
  const failed = failedAt.get(userId);
  if (failed !== undefined && now.getTime() - failed < FAILED_BACKOFF_MS) return { daily: null, insights: 'unavailable' };
  const range = parseRange({ from: dayKey(monthWindow(now).start), to: dayKey(now) }, now);
  if ('error' in range) return { daily: null, insights: 'unavailable' };
  const started = Date.now();
  try {
    // Only the analytics source's LLM section (spend), not the whole dashboard.
    const section = await load('llm', range, { kind: 'user', userId, email, own: true }, 'UTC', cfg);
    const spend = section.data.spend;
    if (!spend) throw new Error('no spend in the llm section');
    failedAt.delete(userId);
    return { daily: dailyByProvider(spend.series), insights: 'ok' };
  } catch {
    // From when it failed, not when it was asked: a load can take a minute to time out.
    failedAt.set(userId, now.getTime() + (Date.now() - started));
    return { daily: null, insights: 'unavailable' };
  }
}

/**
 * Whether the person's boxes reach Claude through termag's Bedrock gateway (no claude.ai login there to read the seat
 * with): their setting, on a gateway this orchestrator has (as credential delivery decides, credentialDelivery.ts).
 */
export async function onClaudeGateway(userId: string, gatewayConfigured = getClaudeGatewayConfig() !== null): Promise<boolean> {
  if (!gatewayConfigured) return false;
  try {
    const row = await prisma.user.findUnique({ where: { id: userId }, select: { claudeGatewayEnabled: true } });
    return !!row?.claudeGatewayEnabled;
  } catch {
    // Only the reason the page gives for a missing seat; the rest still answers.
    return false;
  }
}

/**
 * Which of these Claude sessions are the person's own termag sessions, and where: its chat's project and
 * workstream (ChatTranscript, one row per Claude session). Someone else's, or one termag didn't run, isn't linked.
 */
export async function ownSessions(userId: string, sessionIds: readonly string[]): Promise<Map<string, { projectId: string; workstream: string }>> {
  const out = new Map<string, { projectId: string; workstream: string }>();
  if (sessionIds.length === 0) return out;
  try {
    // The chat's live session only: chatHref opens the workstream's current chat, so a cleared session's link would
    // open a different conversation than the one that spent.
    const transcripts = await prisma.chatTranscript.findMany({ where: { sessionId: { in: [...sessionIds] }, current: true }, select: { sessionId: true, workstreamId: true } });
    const workstreams = await prisma.workstream.findMany({
      // Not an archived session or project: the chat doesn't open those, so the link would go nowhere.
      where: { id: { in: transcripts.map(t => t.workstreamId) }, archived: false, project: { userId, archived: false } },
      select: { id: true, name: true, projectId: true },
    });
    const byId = new Map(workstreams.map(w => [w.id, w]));
    for (const t of transcripts) {
      const w = byId.get(t.workstreamId);
      if (w) out.set(t.sessionId, { projectId: w.projectId, workstream: w.name });
    }
  } catch {
    // Only the links: the card still lists the conversations.
  }
  return out;
}

/**
 * The "In termag" card's figures (services/usageTermag.ts): the analytics source's LLM section for the month (the same load the
 * pace makes, so memoized together) and for the last 7 days (its spend against the 7 before), and the month's
 * conversations. Each part that fails is null; the card says the analytics source didn't answer.
 */
export async function termagCard(
  user: { id: string; googleEmail: string },
  now: Date,
  load: typeof loadInsightsSection = loadInsightsSection,
  cfg = insightsConfig(),
  sessions: typeof ownSessions = ownSessions,
) {
  if (!cfg) return usageTermag({ insights: 'unconfigured', month: null, week: null, conversations: null, sessions: new Map() });
  const scope = { kind: 'user' as const, userId: user.id, email: user.googleEmail, own: true };
  const month = parseRange({ from: dayKey(monthWindow(now).start), to: dayKey(now) }, now);
  const week = parseRange({ from: dayKey(new Date(now.getTime() - 6 * 86_400_000)), to: dayKey(now) }, now);
  if ('error' in month || 'error' in week) return usageTermag({ insights: 'unavailable', month: null, week: null, conversations: null, sessions: new Map() });
  const get = <T>(p: Promise<{ data: unknown }>) => p.then(r => r.data as T).catch(() => null);
  const [m, w, c] = await Promise.all([
    get<Pick<InsightsPayload, 'spend' | 'llm'>>(load('llm', month, scope, 'UTC', cfg)),
    get<Pick<InsightsPayload, 'spend'>>(load('llm', week, scope, 'UTC', cfg)),
    get<Pick<InsightsPayload, 'conversations'>>(load('conversations', month, scope, 'UTC', cfg)),
  ]);
  const top = c?.conversations ? topConversations(c.conversations.rows, CONVERSATION_LIMIT) : null;
  return usageTermag({
    insights: m || w || c ? 'ok' : 'unavailable',
    month: m?.spend && m.llm ? m : null,
    week: w?.spend ? w : null,
    conversations: top,
    sessions: top ? await sessions(user.id, top.map(r => r.id)) : new Map(),
  });
}

export function usagePaceRouter(): Router {
  const router = Router();
  router.use(requireAuth, rateLimit({ capacity: 20, perMinute: 30 }));
  router.get('/', asyncHandler(async (req, res) => {
    const user = req.user!;
    if (!(await boolVariation(USAGE_PACE_FLAG, user, false))) {
      res.status(404).json({ error: 'Usage pace is off', code: 'usage_pace_disabled' });
      return;
    }
    const now = new Date();
    const [spend, stored, claudeGateway] = await Promise.all([
      monthSpend(user.id, user.googleEmail, now),
      seatSamples(user.id, monthWindow(now).start),
      onClaudeGateway(user.id),
    ]);
    const samples = stored.map(d => ({ usedUsd: d.usedUsd, readAt: d.readAt.toISOString(), limitReached: d.limitReached, limitUsd: d.limitUsd }));
    res.json(usagePace({ now, seat: latestSeatReading(user.unixUsername, stored), seatSamples: samples, claudeGateway, ...spend }));
  }));
  // Settings › Usage's "In termag" card only (the sidebar widget never asks): termag's own telemetry, termag only.
  router.get('/termag', asyncHandler(async (req, res) => {
    const user = req.user!;
    if (!(await boolVariation(USAGE_PACE_FLAG, user, false))) {
      res.status(404).json({ error: 'Usage pace is off', code: 'usage_pace_disabled' });
      return;
    }
    res.json(await termagCard(user, new Date()));
  }));
  return router;
}

/** Tests only. */
export function clearPaceBackoff(): void {
  failedAt.clear();
}
