/**
 * A new shared chat from a summary: instead of
 * inviting people into the whole chat, its owner has termag write a summary, reads and edits it, and starts a new
 * chat from it with the people they picked. The original chat stays as it is, private to whoever is in it already.
 *
 *   POST /api/projects/:id/chat/summary       { workstream, focus? }; the owner. The box writes it (chat-summary-v1)
 *   POST /api/projects/:id/chat/from-summary  { workstream, title, summary, emails, fullAccessAck? }; the owner
 *
 * Read for the owner's chat-multiplayer-enabled, as every people route is: off, 404. Same-origin JSON only.
 */
import { Prisma } from '@prisma/client';
import { Router } from 'express';
import { prisma } from '../db';
import { requireAuth } from '../middleware/auth';
import { AgentNotConnectedError, AgentTransportError, isProjectAgentConnected, projectAgentCapabilities, sendForProject, type ProjectHost } from '../services/agentRegistry';
import { chatKeyFor } from '../services/chatRunner';
import {
  CHAT_SUMMARY_CAPABILITY, SUMMARY_RPC_TIMEOUT_MS, seedNameOf, summarySeedSendId, summaryFocusOf, summaryRefusal, summarySeedText, summaryTextOf, summaryTitleOf,
} from '../services/chatFromSummary';
import { CHAT_OWNER_LD_SELECT, chatMultiplayerOn } from '../services/chatMembers';
import { validateWorkstreamRename } from '../services/workstreamRename';
import type { FlagUser } from '../services/featureFlags';
import { chatFor, chatInviteFor, chatTakesMembers, emailsOf, fullAccessOf, guarded, inviteeOf, MAX_INVITE_EMAILS, type Chat } from './chatMembers';
import { chatSendFor } from './chat';

type Result = { status: number; body: unknown };

const NOT_FOUND: Result = { status: 404, body: { error: 'Not found' } };
const NOT_SHAREABLE: Result = { status: 409, body: { error: "This chat can't have people in it.", code: 'not-shareable' } };
const ACK: Result = { status: 409, body: { error: 'This chat runs on Full access: confirm the people you invite may run commands on your box.', code: 'full-access-ack' } };

/** The chat, when the caller is its owner and it can have people in it; else the route's answer. */
async function ownersChat(userId: string, projectId: string, workstream: unknown): Promise<Chat | Result> {
  const c = await chatFor(projectId, workstream);
  if (!c || c.project.userId !== userId) return NOT_FOUND;
  if (!chatTakesMembers(c)) return NOT_SHAREABLE;
  return c;
}

function isChat(v: Chat | Result): v is Chat {
  return 'ws' in v;
}

function hostOf(c: Chat): ProjectHost {
  return { userId: c.project.userId, instanceId: c.project.instanceId };
}

/** What the box being away (or older) means for a summary, said in the dialog. */
function boxAway(c: Chat): Result {
  const box = c.project.instance?.name ?? 'Your box';
  return { status: 409, body: { error: `${box} is stopped. Start it, then write the summary.`, code: 'box-offline' } };
}

/**
 * Write the summary: one call on the owner's box (agent/chat-summary.js), never a turn, so the chat's session and
 * context stay as they are. Answers `{ title, summary, messages, earlierLeftOut }`; nothing is kept here.
 */
export async function chatSummaryFor(userId: string, projectId: string, body: Record<string, unknown>): Promise<Result> {
  const c = await ownersChat(userId, projectId, body.workstream);
  if (!isChat(c)) return c;
  const focus = summaryFocusOf(body.focus);
  if (focus == null) return { status: 400, body: { error: 'The focus is too long.', code: 'bad-focus' } };
  const host = hostOf(c);
  if (!isProjectAgentConnected(host)) return boxAway(c);
  if (!projectAgentCapabilities(host).includes(CHAT_SUMMARY_CAPABILITY)) {
    return { status: 409, body: { error: "This box's agent needs an update before it can write a summary.", code: 'runner-update' } };
  }
  try {
    const r = await sendForProject(host, 'chat-summary', {
      chatKey: chatKeyFor(projectId, c.ws.id), focus, project: c.project.name, workstream: c.ws.name,
    }, SUMMARY_RPC_TIMEOUT_MS) as { title?: unknown; summary?: unknown; messages?: unknown; earlierLeftOut?: unknown } | null;
    const summary = summaryTextOf(r?.summary);
    if (!summary) return { status: 502, body: { error: "The summary didn't come back. Try again.", code: 'summary-failed' } };
    return {
      status: 200,
      body: {
        title: summaryTitleOf(r?.title), summary,
        messages: typeof r?.messages === 'number' ? r.messages : null, earlierLeftOut: r?.earlierLeftOut === true,
      },
    };
  } catch (err) {
    if (err instanceof AgentNotConnectedError) return boxAway(c);
    const refusal = err instanceof Error && !(err instanceof AgentTransportError) ? summaryRefusal(err.message) : null;
    if (refusal) return refusal;
    console.error('[CHAT] summary failed:', err instanceof Error ? err.message : String(err));
    return { status: 502, body: { error: "The summary didn't come back. Try again.", code: 'summary-failed' } };
  }
}

/** How much of the title the name's stem keeps, leaving room for a `-<n>` within the relay's 64 (WORKSTREAM_NAME_REGEX). */
const MAX_SUMMARY_NAME_STEM = 48;

/** The new chat's name stem: its title in lower case, as letters, digits and single dashes, or '' when none is left. */
export function summaryNameStem(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, MAX_SUMMARY_NAME_STEM).replace(/-+$/, '');
}

/** How far `<stem>-<n>` counts before the name falls back on `chat-<n>`. */
const MAX_STEM_NUMBER = 100;

/**
 * The new chat's name, from its own title and never from the source's (the Security Agent, #2799): people invited
 * into it see its name in their invites, memberships and links, and the source is private from them. `<stem>`, else
 * `<stem>-2` … `-100`, the first that no workstream of the project has (`taken`) and a person could name a
 * workstream (validateWorkstreamRename: not main, a run's, an ask's or a thread's); else, and when the title leaves no
 * stem, `chat-<n>` from 1, which is never reserved, so the search always ends (Devin and Bugbot, #2799: a run-shaped
 * title such as `run-20261020-0900` is reserved with every number after it). The only link to the source is the
 * owner-only Workstream.handoffFromWorkstreamId.
 */
export function summaryChatName(title: string | null, taken: ReadonlySet<string>): string {
  const stem = summaryNameStem(title ?? '');
  const free = (name: string) => !taken.has(name) && validateWorkstreamRename('', name).ok;
  if (stem && free(stem)) return stem;
  if (stem) for (let n = 2; n <= MAX_STEM_NUMBER; n++) if (free(`${stem}-${n}`)) return `${stem}-${n}`;
  for (let n = 1; ; n++) if (!taken.has(`chat-${n}`)) return `chat-${n}`;
}

/** Tries at a free name before a start gives up, each past the names other starts took meanwhile. */
const NAME_TRIES = 5;

/**
 * The new chat (Hand off with Restart's continuation: Workstream.handoffFrom, so it runs in the source's
 * checkout, on its box, with its access ceiling, agent, model and effort), named from its own title (summaryChatName)
 * and titled as the owner named it, or untitled (shown by its name) when they gave none. Answers its kept effort too, which its first message runs at.
 */
async function makeSummaryChat(c: Chat, title: string | null): Promise<{ id: string; name: string; effort: string | null }> {
  const src = await prisma.workstream.findUniqueOrThrow({
    where: { id: c.ws.id },
    select: {
      branch: true, spaceId: true, chatReadOnly: true, chatOrchestrator: true,
      workflows: { where: { type: 'agent' }, select: { provider: true, backend: true, model: true, effort: true } },
    },
  });
  const flow = src.workflows[0] ?? { provider: 'claude-chat', backend: null, model: null, effort: null };
  // Every name of the project, so `chat-<n>` is checked as well as the title's stem.
  const taken = new Set((await prisma.workstream.findMany({ where: { projectId: c.project.id }, select: { name: true } })).map(w => w.name));
  for (let attempt = 1; ; attempt++) {
    const name = summaryChatName(title, taken);
    try {
      const made = await prisma.workstream.create({
        data: {
          projectId: c.project.id, name, branch: src.branch, handoffFromWorkstreamId: c.ws.id,
          spaceId: src.spaceId, spaceFixedAt: new Date(),
          chatReadOnly: src.chatReadOnly, chatOrchestrator: src.chatOrchestrator,
          // No title, no session title: the chat is shown by its name, never by the source's title (Bugbot, #2799).
          ...(title ? { sessionTitle: title, sessionTitleSource: 'person' } : {}),
          workflows: { create: { type: 'agent', provider: flow.provider, projectId: c.project.id, model: flow.model, backend: flow.backend, effort: flow.effort } },
        },
        select: { id: true, name: true },
      });
      return { ...made, effort: flow.effort ?? null };
    } catch (err) {
      // Another start (or any create) took this name between the read and the create: take the next (Bugbot, #2799).
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') || attempt >= NAME_TRIES) throw err;
      taken.add(name);
    }
  }
}

async function dropSummaryChat(id: string): Promise<void> {
  await prisma.workstream.delete({ where: { id } }).catch(() => {});
}

type Refused = { email: string; code: 'unknown-user' | 'self' | 'shared' | 'not-enabled' };

/**
 * Who of the people named the invite can take into a new chat of this project, and why each other one can't, as
 * chatInviteFor reads them (the same inviteeOf): no termag account, or one that only casing tells apart, the owner themselves, a project share (which already reaches every
 * chat of the project), or someone chat-multiplayer-enabled is off for, who couldn't open it (`not-enabled`; the
 * same chatMultiplayerOn read, with their own context). Worked out before anything is made, so a refusal leaves no chat and runs no turn.
 */
async function invitableOf(userId: string, projectId: string, emails: string[]): Promise<{ invitable: string[]; refused: Refused[] }> {
  const users = await prisma.user.findMany({ where: { googleEmail: { in: emails, mode: 'insensitive' } }, select: CHAT_OWNER_LD_SELECT });
  const enabled = new Set((await Promise.all(users.map(async u => (await chatMultiplayerOn(u) ? u.id : null)))).filter((id): id is string => id !== null));
  const shares = new Set((await prisma.projectShare.findMany({ where: { projectId, userId: { in: users.map(u => u.id) } }, select: { userId: true } })).map(s => s.userId));
  const invitable: string[] = [];
  const refused: Refused[] = [];
  for (const email of emails) {
    // The account the invite itself will name (chatMembers.ts inviteeOf): exact first, else the only one without casing.
    const who = inviteeOf(users, email);
    if (!who) refused.push({ email, code: 'unknown-user' });
    else if (who.id === userId) refused.push({ email, code: 'self' });
    else if (shares.has(who.id)) refused.push({ email, code: 'shared' });
    else if (!enabled.has(who.id)) refused.push({ email, code: 'not-enabled' });
    else invitable.push(email);
  }
  return { invitable, refused };
}

/** Why nobody named could be invited, in one line for the dialog. */
function nobodyInvited(refused: Refused[]): Result {
  const codes = new Set(refused.map(r => r.code));
  const error = codes.size === 1 && codes.has('shared') ? 'Everyone named already has this project shared with them, so they can open this chat already.'
    : codes.size === 1 && codes.has('self') ? "You can't invite yourself."
    : codes.size === 1 && codes.has('not-enabled') ? "Shared chats aren't on yet for anyone named, so they couldn't open this chat."
    : codes.size === 1 ? 'Nobody named has a termag account yet: they must sign in to termag once first.'
    : 'Nobody named could be invited.';
  return { status: 409, body: { error, code: 'nobody-invited', refused } };
}

/**
 * Start the new chat. Who can be invited is worked out first (invitableOf), and nothing is made when nobody can. Then
 * the chat is made beside the source (makeSummaryChat) and its first message, the owner's own, is the summary
 * (summarySeedText), at the chat's kept effort. A send the box took nothing of (a refusal, `notStarted`) takes the
 * chat back before anyone is invited. One that may have reached the box (a 5xx, a timeout) keeps it, said with
 * its name, since its turn may be running. One held for the box (a 202 `held`: it parked while the owner read the
 * summary, or its agent is reconnecting) has started too: it is sent when the box is up, as New session's first
 * message is (holdIfContinuing, holdUntilReady), and a refusal then hands it back to the owner with the reason
 * (chatHeld.ts takeRefused), to send again in this chat (Bugbot, #2799). Last, the people are invited through the invite route, Full access
 * confirm included; an invite that fails then keeps the chat too, whose turn has started, and says so.
 * Answers `{ workstream, title, invited, refused }`.
 */
export async function chatFromSummaryFor(userId: string, projectId: string, body: Record<string, unknown>, ldUser: FlagUser): Promise<Result> {
  const c = await ownersChat(userId, projectId, body.workstream);
  if (!isChat(c)) return c;
  const summary = summaryTextOf(body.summary);
  if (!summary) return { status: 400, body: { error: 'Write the summary the new chat starts with.', code: 'bad-summary' } };
  const emails = emailsOf(body.emails);
  if (!emails) return { status: 400, body: { error: `Name 1 to ${MAX_INVITE_EMAILS} people by email.`, code: 'bad-emails' } };
  // The new chat keeps the source's access ceiling, so it runs on Full access exactly when the source does.
  if (fullAccessOf(c) && body.fullAccessAck !== true) return ACK;
  const { invitable, refused: refusedFirst } = await invitableOf(userId, projectId, emails);
  if (!invitable.length) return nobodyInvited(refusedFirst);
  // The owner's title, or none: never the source's, which is private from the people invited (Bugbot and the
  // Security Agent, #2799). With none the chat is `chat-<n>` and shown by that name.
  const title = summaryTitleOf(body.title);
  const made = await makeSummaryChat(c, title);
  const owner = seedNameOf(c.project.user.displayName, c.project.user.googleEmail);
  const seed = {
    workstream: made.name, text: summarySeedText(owner, summary), holdUntilReady: true, sendId: summarySeedSendId(made.id),
    ...(made.effort ? { effort: made.effort } : {}),
  };
  const sent = await chatSendFor(userId, projectId, seed, ldUser, { summarySeed: true }).catch((err: unknown): Result => {
    console.error('[CHAT] summary chat first message failed:', err instanceof Error ? err.message : String(err));
    return { status: 502, body: { error: "The new chat didn't start. Try again.", code: 'not-started' } };
  });
  const tookNothing = (sent.status >= 400 && sent.status < 500) || (sent.body as { notStarted?: unknown } | null)?.notStarted === true;
  if (tookNothing) {
    await dropSummaryChat(made.id);
    return sent.status >= 300 ? sent : { status: 502, body: { error: "The new chat didn't start. Try again.", code: 'not-started' } };
  }
  if (sent.status >= 300) {
    return { status: 502, body: { error: `The new chat ${made.name} may not have started, and nobody was invited. Open it to check.`, code: 'not-started', workstream: made.name } };
  }
  // An invite that throws (the database, a Slack DM) is answered as one that failed: with the chat's name, which has
  // started, so the dialog opens it rather than offering Start chat again and making a second one (Bugbot, #2799).
  const inv = await chatInviteFor(userId, projectId, { workstream: made.name, emails: invitable, fullAccessAck: body.fullAccessAck === true }).catch((err: unknown): Result => {
    console.error('[CHAT] summary chat invite failed:', err instanceof Error ? err.message : String(err));
    return { status: 502, body: { error: "The invite didn't go through." } };
  });
  const answer = inv.body as { invited?: unknown[]; refused?: unknown[]; error?: unknown } | null;
  if (inv.status !== 200 || !answer?.invited?.length) {
    const why = typeof answer?.error === 'string' ? answer.error : 'Nobody named could be invited.';
    return { status: inv.status !== 200 ? inv.status : 409, body: { error: `${why} The new chat ${made.name} started without them: invite them from it.`, code: 'not-invited', workstream: made.name, refused: [...refusedFirst, ...(answer?.refused ?? [])] } };
  }
  return { status: 200, body: { workstream: made.name, title: title ?? made.name, invited: answer.invited, refused: [...refusedFirst, ...(answer.refused ?? [])] } };
}

/** Mounted at /api. */
export function chatFromSummaryRouter(): Router {
  const router = Router();
  router.post('/projects/:id/chat/summary', requireAuth, guarded(req => chatSummaryFor(req.user!.id, req.params.id, req.body ?? {})));
  router.post('/projects/:id/chat/from-summary', requireAuth, guarded(req => chatFromSummaryFor(req.user!.id, req.params.id, req.body ?? {}, req.user!)));
  return router;
}
