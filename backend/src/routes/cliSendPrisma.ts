/**
 * `termag send` against the database and the chat (routes/cliSend.ts).
 *
 * A message is the owner's own chat send (routes/chat.ts chatSendFor, as them, with the message id
 * as its sendId), so it runs at the session's normal tier with its approvals, steers or queues as
 * their chat-steer setting says, and wakes a parked box, exactly as a typed message would. What is
 * checked here first: the target is a chat session of the caller's own on a box of theirs (any box:
 * the scope is the owner, not the box that sent it), the sending session is the caller's own live
 * one before it is named in the element or offered as the reply address, and `--re` names a message
 * of theirs. There are no limits.
 */
import { createHash } from 'crypto';
import { Prisma, type SessionMessage } from '@prisma/client';
import { prisma } from '../db';
import { isChatRunnerProvider } from '../providers/registry';
import { senderParentAllowed, type AskSender } from '../services/agentMessages';
import { MAX_CHAT_TEXT } from '../services/chatRunner';
import type { CliUser } from '../services/cliStore';
import { boolVariation } from '../services/featureFlags';
import { isAmbiguousSession, resolveSessionProject } from '../services/sessionResolver';
import {
  defaultLabel,
  messageElement,
  newMessageId,
  noWakeRefusal,
  replyState,
  sendOutcome,
  sessionName,
  wsAddress,
  type SendAddress,
  type SendRequest,
} from '../services/sessionMessages';
import { chatSendFor } from './chat';
import { fullUser } from './cliLifecyclePrisma';
import type { CliSend, SendCredential } from './cliSend';
import type { RouteResult } from './routeResult';

const SESSION_SELECT = {
  id: true, name: true, archived: true, sessionTitle: true, projectId: true,
  project: { select: { name: true, userId: true, archived: true, instance: { select: { name: true, status: true, userId: true } } } },
  workflows: { where: { type: 'agent' }, select: { provider: true } },
  askThread: { select: { id: true, title: true } },
} satisfies Prisma.WorkstreamSelect;

type SessionRow = Prisma.WorkstreamGetPayload<{ select: typeof SESSION_SELECT }>;

/** A session as a send names it. */
export interface Session {
  workstreamId: string;
  workstream: string;
  projectId: string;
  /** `<box>/<project>@<workstream>`. */
  name: string;
  title: string | null;
  box: { name: string; status: string } | null;
  /** Its agent runs in the chat runner (a pane is never a target). */
  chat: boolean;
}

function sessionOf(row: SessionRow): Session {
  const box = row.project.instance;
  return {
    workstreamId: row.id, workstream: row.name, projectId: row.projectId,
    name: sessionName(box?.name ?? null, row.project.name, row.name),
    title: row.askThread?.title ?? row.sessionTitle ?? null,
    box: box ? { name: box.name, status: box.status } : null,
    chat: isChatRunnerProvider(row.workflows[0]?.provider),
  };
}

const fail = (status: number, error: string, code: string): RouteResult => ({ status, body: { error, code } });
const isResult = (v: unknown): v is RouteResult => !!v && typeof v === 'object' && 'status' in v && 'body' in v;

/**
 * The session the CLI runs in, when it is the caller's own live one, on a box of theirs (the sending box,
 * for a box's own credential), else null: the claim is then dropped, as an ask's is (askService askSession).
 */
export async function checkedSender(user: CliUser, credential: SendCredential, sender: AskSender | null): Promise<Session | null> {
  if (!sender) return null;
  const boxId = credential.kind === 'box' ? credential.boxId : null;
  let claim: { projectId: string; workstream: string } | null = null;
  if ('session' in sender) {
    const resolved = await resolveSessionProject(sender.session, boxId ?? undefined);
    if (resolved && !isAmbiguousSession(resolved) && resolved.projectId && resolved.workstream) {
      claim = { projectId: resolved.projectId, workstream: resolved.workstream };
    }
  } else {
    claim = sender;
  }
  if (!claim) return null;
  const project = await prisma.project.findUnique({
    where: { id: claim.projectId },
    select: { userId: true, archived: true, instanceId: true, instance: { select: { userId: true } }, workstreams: { select: { name: true, archived: true } } },
  });
  if (!senderParentAllowed(project, claim.workstream, user.id, boxId)) return null;
  // Only a session termag send could reach back (targetSession): the caller's own project on a box of theirs.
  // Their project on someone else's box is no reply address.
  if (project?.instance && project.instance.userId !== user.id) return null;
  const row = await prisma.workstream.findFirst({ where: { projectId: claim.projectId, name: claim.workstream }, select: SESSION_SELECT });
  return row ? sessionOf(row) : null;
}

/**
 * The chat session an address names, or why it can't be sent to: only the caller's own, on a box of
 * theirs, live, and a chat. A session they can't see at all is the 404 an unknown one is; a shared one,
 * or theirs on someone else's box, is 403 `not_owner`.
 */
async function targetSession(user: CliUser, addr: SendAddress, self: Session | null, what: string): Promise<Session | RouteResult> {
  let row: SessionRow | null = null;
  if (addr.kind === 'self') {
    if (!self) return fail(409, `${what} is self, but this isn't a session termag can check: run it from a chat turn or an agent pane on your box`, 'no_session');
    row = await prisma.workstream.findUnique({ where: { id: self.workstreamId }, select: SESSION_SELECT });
  } else if (addr.kind === 'ws') {
    row = await prisma.workstream.findUnique({ where: { id: addr.workstreamId }, select: SESSION_SELECT });
  } else if (addr.kind === 'ask') {
    const thread = await prisma.agentThread.findUnique({ where: { id: addr.threadId }, select: { chatWorkstreamId: true } });
    row = thread?.chatWorkstreamId ? await prisma.workstream.findUnique({ where: { id: thread.chatWorkstreamId }, select: SESSION_SELECT }) : null;
  } else {
    const { box, project, workstream } = addr.ref;
    const projects = await prisma.project.findMany({
      where: { archived: false, name: project, instance: { name: box }, OR: [{ userId: user.id }, { shares: { some: { userId: user.id } } }] },
      select: { id: true, userId: true },
    });
    const picked = projects.find(p => p.userId === user.id) ?? projects[0];
    row = picked ? await prisma.workstream.findFirst({ where: { projectId: picked.id, name: workstream ?? 'main' }, select: SESSION_SELECT }) : null;
  }
  if (!row) return fail(404, `No session ${describe(addr)} of yours`, 'not_found');
  if (row.project.userId !== user.id) {
    const shared = await prisma.project.count({ where: { id: row.projectId, shares: { some: { userId: user.id } } } });
    if (!shared) return fail(404, `No session ${describe(addr)} of yours`, 'not_found');
  }
  // Asks' rule (agentMessages.ts ownerOnlyRefusal): the project and the box it is on are both the caller's.
  const box = row.project.instance;
  if (row.project.userId !== user.id) return fail(403, `${row.project.name} is not your project; termag send reaches only your own sessions`, 'not_owner');
  if (box && box.userId !== user.id) return fail(403, `${box.name} is not your box; termag send reaches only sessions on your own boxes`, 'not_owner');
  const s = sessionOf(row);
  if (row.archived || row.project.archived) return fail(409, `${s.name} is archived`, 'archived');
  if (!s.chat) return fail(409, `${s.name} runs its agent in a terminal pane; termag send reaches chat sessions only`, 'not_a_chat');
  return s;
}

function describe(addr: SendAddress): string {
  switch (addr.kind) {
    case 'self': return 'self';
    case 'ws': return wsAddress(addr.workstreamId);
    case 'ask': return `ask:${addr.threadId}`;
    default: return `${addr.ref.box}/${addr.ref.project}@${addr.ref.workstream ?? 'main'}`;
  }
}

const OUTCOMES_KEPT = new Set(['sent', 'queued', 'live', 'held']);

function accepted(m: SessionMessage, target: Session, replayed: boolean): RouteResult {
  return {
    status: 202,
    body: {
      id: m.id, conversation: m.conversationId, hop: m.hop, re: m.inReplyToId,
      target: { address: wsAddress(target.workstreamId), name: target.name, title: target.title },
      outcome: m.outcome, reply: replyState({ replyExpected: m.replyExpected, sender: m.replyTo }), replyTo: m.replyTo,
      ...(replayed ? { replayed: true } : {}),
    },
  };
}

async function send(user: CliUser, credential: SendCredential, req: SendRequest): Promise<RouteResult> {
  const self = await checkedSender(user, credential, req.sender);
  const target = await targetSession(user, req.target, self, 'The target');
  if (isResult(target)) return target;
  const wakeRefusal = noWakeRefusal(req.wake, target.box);
  if (wakeRefusal) return fail(wakeRefusal.status, wakeRefusal.error, wakeRefusal.code);

  // Where a reply goes: `--reply-to`, else the sending session when it is a chat (a pane can't take one).
  let replyTo: string | null = null;
  if (req.replyTo) {
    const to = await targetSession(user, req.replyTo, self, '--reply-to');
    if (isResult(to)) return to;
    replyTo = wsAddress(to.workstreamId);
  } else if (self?.chat) {
    replyTo = wsAddress(self.workstreamId);
  }

  const id = req.id ?? newMessageId();
  let conversationId = id;
  let hop = 1;
  if (req.re) {
    const parent = await prisma.sessionMessage.findUnique({ where: { id: req.re }, select: { senderUserId: true, conversationId: true, hop: true } });
    if (!parent || parent.senderUserId !== user.id) return fail(404, `No message ${req.re} of yours to reply to`, 're_not_found');
    conversationId = parent.conversationId;
    hop = parent.hop + 1;
  }

  const boxName = credential.boxId ? (await prisma.instance.findUnique({ where: { id: credential.boxId }, select: { name: true } }))?.name ?? null : null;
  const label = req.from ?? defaultLabel({ session: self, credential: credential.kind, boxName });
  const text = messageElement({ id, from: label, sender: replyTo, replyExpected: req.replyExpected, re: req.re, conversation: req.re ? conversationId : null, body: req.text });
  if (text.length > MAX_CHAT_TEXT) return fail(413, `The message is too long for one chat message (${text.length} of ${MAX_CHAT_TEXT} characters with its frame)`, 'too_long');
  const textBytes = Buffer.byteLength(req.text, 'utf8');
  // What the chat checks a user message against before it draws the bubble (chatSessionMessages.ts).
  const textSha256 = createHash('sha256').update(text, 'utf8').digest('hex');

  // What the row says about the message: written on create, and again with what is sent on a retry, so the
  // bubble's sender, label and thread always match the element it confirms (textSha256).
  const fields = {
    label, credential: credential.kind, senderInstanceId: credential.boxId,
    senderProjectId: self?.projectId ?? null, senderWorkstreamId: self?.workstreamId ?? null, replyTo,
    conversationId, inReplyToId: req.re, hop, replyExpected: req.replyExpected, textSha256,
  };

  // A retry of a send (same id, sender, session and size) is answered with what the first got, and one the chat
  // never answered or refused is sent again with the same id, which the box and the held store take once.
  const existing = await prisma.sessionMessage.findUnique({ where: { id } });
  if (existing) {
    if (existing.senderUserId !== user.id || existing.workstreamId !== target.workstreamId || existing.textBytes !== textBytes) {
      return fail(409, `Message id ${id} is already used for another message`, 'id_reused');
    }
    if (OUTCOMES_KEPT.has(existing.outcome)) return accepted(existing, target, true);
  } else {
    try {
      await prisma.sessionMessage.create({
        data: { id, senderUserId: user.id, workstreamId: target.workstreamId, projectId: target.projectId, textBytes, ...fields },
      });
    } catch (err) {
      // A second request with this id got there first: answer it as a retry.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return send(user, credential, { ...req, id });
      throw err;
    }
  }

  const owner = await fullUser(user);
  // As typed: queue behind a running turn when the owner's chat-steer setting says queue, else steer (live input).
  const queue = owner.chatSendMode === 'queue';
  const r = await chatSendFor(owner.id, target.projectId, { workstream: target.workstream, text, sendId: id }, owner, queue ? { noLive: true } : {});
  const out = sendOutcome(r);
  const row = await prisma.sessionMessage.update({
    where: { id },
    // What was just sent: a retry of a refused one may carry another label, --re or sending session.
    data: 'outcome' in out
      ? { outcome: out.outcome, outcomeDetail: null, ...fields }
      : { outcome: 'refused', outcomeDetail: `${out.refused.code}: ${out.refused.error}`.slice(0, 500), ...fields },
  });
  console.log('[SEND] message %s from %s (%s) → %s %s: %s', id, self ? wsAddress(self.workstreamId) : credential.kind, user.unixUsername,
    wsAddress(target.workstreamId), target.name, 'outcome' in out ? out.outcome : `refused ${out.refused.code}`);
  if (!('outcome' in out)) return { status: out.refused.status, body: { error: out.refused.error, code: out.refused.code, id } };
  return accepted(row, target, false);
}

async function address(user: CliUser, credential: SendCredential, sender: AskSender | null): Promise<RouteResult> {
  const self = await checkedSender(user, credential, sender);
  if (!self) return fail(404, "This isn't a session termag can check: run it from a chat turn or an agent pane on your box", 'no_session');
  return { status: 200, body: { address: wsAddress(self.workstreamId), name: self.name, title: self.title, chat: self.chat } };
}

/** Every chat session of the caller's own, on their own boxes, newest first. */
async function targets(user: CliUser): Promise<RouteResult> {
  const rows = await prisma.workstream.findMany({
    where: { archived: false, project: { userId: user.id, archived: false, instance: { userId: user.id } } },
    select: { ...SESSION_SELECT, updatedAt: true },
    orderBy: { updatedAt: 'desc' },
    take: 2000,
  });
  const sessions = rows.map(r => ({ s: sessionOf(r), r })).filter(({ s }) => s.chat).map(({ s, r }) => ({
    address: wsAddress(s.workstreamId), name: s.name, title: s.title, box: s.box,
    ask: r.askThread ? { thread: r.askThread.id } : null,
  }));
  return { status: 200, body: { sessions } };
}

export const prismaCliSend: CliSend = {
  async enabled(user) {
    const row = await prisma.user.findUnique({ where: { id: user.id } });
    return !!row && await boolVariation('session-messages-enabled', row, false);
  },
  send,
  address,
  targets,
};
