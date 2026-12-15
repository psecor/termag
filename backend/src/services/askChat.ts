/**
 * An ask thread's chat on its target project. A thread run on a box with ask-chat-v1 gets a workstream
 * of its own, `ask-<thread>`, with a claude-chat agent workflow: the simple
 * UI lists it beside the project's other chats and opens it like one. It
 * has no git worktree; its turns run in the thread's clone on the box
 * (agent/ask-chat.js), so the paths that manage worktrees and panes skip it
 * (isAskChatWorkstream).
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../db';
import { askChatWorkstreamName } from './agentMessages';
import { chatKeyFor } from './chatRunner';
import { askModelOf, type AskModel } from './askModel';
import { chatTurnChoice, defaultLaunchTier, parseClaudeChatModel, resolvedChatTier, storedChatChoice, type ChatChoice, type ClaudeChatTier } from './claudeChatModel';
import { CODEX_CHAT_BACKEND, CODEX_CHAT_PROVIDER_ID, defaultCodexChatModel, storedCodexModel, type CodexBedrockConfig } from './codexChatModel';
import { isVercelCodexModel } from './vercelCodex';
import { chatEngineOf, PROVIDERS } from '../providers/registry';
import { SELFHOST_BACKEND } from './selfhost';

export const ASK_CHAT_PROVIDER = 'claude-chat';
/** The clone's branch (deploy/termag-subagent-run); never a branch of the project's checkout. */
const ASK_CHAT_BRANCH = 'ask';

export interface AskChat { chatKey: string; projectId: string; workstream: string; workstreamId: string }

/**
 * An ask with model choice off still keeps its backend so the caller can refuse an unavailable launch.
 * A Self-hosted choice is never one an ask can run (routes/chat.ts turnTarget refuses it in an ask's chat), so it
 * falls back to none, the box's default, rather than being copied onto the thread and refusing every send.
 */
export function storedAskChatChoice(backend: string | null | undefined, model: string | null | undefined, modelChoiceOn = true): ChatChoice {
  if (backend === SELFHOST_BACKEND) return { backend: null, model: null };
  const choice = storedChatChoice(backend, model);
  return modelChoiceOn || choice.backend ? choice : { backend: null, model: null };
}

/**
 * What a new thread's chat starts on: the project's own model, main's agent row (`termag project create
 * --model`, the New project form, a chat's pick), as a chat or a run's workstream copies main's. Only what an
 * ask can run: a Claude tier or a Fireworks or Vercel model, checked for the asker and box at submission
 * and dispatch. The project's Codex row leaves the ask on the box's default. Null when main has none.
 */
export async function projectAskChoice(projectId: string): Promise<ChatChoice | null> {
  const wf = await prisma.workflow.findFirst({
    where: { projectId, type: 'agent', workstream: { name: 'main' } }, select: { provider: true, backend: true, model: true },
  });
  if (!wf || wf.provider === 'codex-chat') return null;
  const choice = storedAskChatChoice(wf.backend, wf.model);
  return choice.backend || choice.model ? choice : null;
}

/** projectAskChoice as an ask model (a tier, or `fireworks:<id>`), for the checks a new thread's first ask gets. */
export async function projectAskModel(projectId: string): Promise<AskModel | null> {
  return askModelOf(await projectAskChoice(projectId));
}

/** The thread's chat, made on its first run there, on the project's model. Safe against two first runs at once. */
export async function ensureAskChat(thread: { id: string; projectId: string; chatWorkstreamId: string | null }): Promise<AskChat> {
  const name = askChatWorkstreamName(thread.id);
  let ws = thread.chatWorkstreamId
    ? await prisma.workstream.findUnique({ where: { id: thread.chatWorkstreamId }, select: { id: true, name: true } })
    : null;
  if (!ws) {
    const seed = await projectAskChoice(thread.projectId);
    // And its effort, as main's row keeps it (services/effortChoice.ts); a turn re-checks it against its model.
    const seedEffort = (await prisma.workflow.findFirst({
      where: { projectId: thread.projectId, type: 'agent', workstream: { name: 'main' } }, select: { effort: true },
    }))?.effort ?? null;
    try {
      ws = await prisma.workstream.create({
        data: {
          projectId: thread.projectId, name, branch: ASK_CHAT_BRANCH,
          workflows: { create: { type: 'agent', provider: ASK_CHAT_PROVIDER, projectId: thread.projectId, ...(seed ? { backend: seed.backend, model: seed.model } : {}), ...(seedEffort ? { effort: seedEffort } : {}) } },
        },
        select: { id: true, name: true },
      });
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002')) throw e;
      ws = await prisma.workstream.findUniqueOrThrow({ where: { projectId_name: { projectId: thread.projectId, name } }, select: { id: true, name: true } });
    }
    await prisma.agentThread.update({ where: { id: thread.id }, data: { chatWorkstreamId: ws.id } });
  }
  return { chatKey: chatKeyFor(thread.projectId, ws.id), projectId: thread.projectId, workstream: ws.name, workstreamId: ws.id };
}

/**
 * What an ask's turn in the thread's chat runs on
 * : `requested` (`termag ask --model`, a tier or a
 * Fireworks model already resolved to its full id), which becomes the chat's
 * stored choice from this turn on as a chat send's does (chatTurnChoice),
 * else the choice the chat has stored (an earlier --model, or a pick in the
 * simple UI), else null: no `--model`, so the turn runs on the box's default,
 * as asks always have. `stored` is what the chat had, for a caller that must
 * refuse a stored Fireworks choice it cannot run rather than drop it.
 */
export async function askTurnChoice(workstreamId: string, requested: ChatChoice | null): Promise<{ choice: ChatChoice | null; stored: ChatChoice | null; save: () => Promise<void> }> {
  const wf = await prisma.workflow.findFirst({ where: { workstreamId, type: 'agent' }, select: { id: true, provider: true, backend: true, model: true, defaultBackend: true } });
  // A pick makes the choice explicit: the thread's default (Workflow.defaultBackend, services/askDefault.ts) no longer applies.
  const clearDefault = wf?.defaultBackend ? { defaultBackend: null } : {};
  // A thread on Codex (its chat is a codex-chat row, `termag ask` on a Codex chat's GPT model): a choice of its own,
  // as routes/chat.ts codexTurn keeps it. A --model on Codex, or back to Claude, moves the row's provider with it.
  const onCodex = wf?.provider === CODEX_CHAT_PROVIDER_ID;
  if (onCodex || requested?.backend === CODEX_CHAT_BACKEND) {
    const had: ChatChoice = onCodex ? { backend: CODEX_CHAT_BACKEND, model: storedCodexModel(wf?.model) ?? wf?.model ?? null } : storedAskChatChoice(wf?.backend, wf?.model);
    const stored = had.backend || had.model ? had : null;
    const choice = requested ?? had;
    const changed = !!requested && (requested.backend !== had.backend || requested.model !== had.model);
    return {
      choice: choice.backend || choice.model ? choice : null,
      stored,
      save: async () => {
        if (!changed || !wf) return;
        await prisma.workflow.update({
          where: { id: wf.id },
          data: choice.backend === CODEX_CHAT_BACKEND
            ? { provider: CODEX_CHAT_PROVIDER_ID, backend: null, model: choice.model, ...clearDefault }
            : { provider: ASK_CHAT_PROVIDER, backend: choice.backend, model: choice.model, ...clearDefault },
        });
      },
    };
  }
  const had = storedAskChatChoice(wf?.backend, wf?.model);
  const stored = had.backend || had.model ? had : null;
  // The caller checks the requested backend and validates its launch before saving the choice.
  const fireworks = requested?.backend === 'fireworks' && requested.model ? { models: [{ id: requested.model, label: requested.model, context: null }], defaultModel: requested.model, fastModel: requested.model } : null;
  const turn = chatTurnChoice(had, requested ? { model: requested.model, ...(requested.backend ? { backend: requested.backend } : {}) } : {}, fireworks, requested?.backend === 'vercel');
  if (!turn.ok) return { choice: null, stored, save: async () => {} };
  const choice = turn.choice.backend || turn.choice.model ? turn.choice : null;
  return {
    choice,
    stored,
    // Run only once the box took the turn, as a chat send saves its choice only once the send went in.
    save: async () => {
      if (turn.changed && wf) await prisma.workflow.update({ where: { id: wf.id }, data: { backend: turn.choice.backend, model: turn.choice.model, ...clearDefault } });
    },
  };
}

/** The Claude tier askTurnChoice settles, for callers that only run tiers: null for none or a Fireworks choice. */
export async function askTurnTier(workstreamId: string, requested: ClaudeChatTier | null): Promise<{ tier: ClaudeChatTier | null; save: () => Promise<void> }> {
  const { choice, save } = await askTurnChoice(workstreamId, requested ? { backend: null, model: requested } : null);
  const tier = choice && !choice.backend ? parseClaudeChatModel(choice.model) : null;
  return { tier: tier?.ok ? tier.model : null, save };
}

/**
 * The model an ask's chat reports to the simple UI's picker (routes/chat.ts):
 * the tier it keeps, else the box's default (defaultLaunchTier), which its ask
 * turns, naming no `--model`, ran on. A person's message there names none
 * either (routes/chat.ts turnTarget), so it runs where they did even on a box
 * that skipped the gateway, whose default the orchestrator cannot see.
 */
export function askReportedTier(tier: string | null | undefined, ownerOnGateway: boolean, env: NodeJS.ProcessEnv = process.env): ClaudeChatTier {
  const parsed = parseClaudeChatModel(storedChatChoice(null, tier).model);
  return (parsed.ok ? parsed.model : null) ?? defaultLaunchTier(ownerOnGateway, env);
}

/**
 * What the thread's chat has stored, read only, as an ask model
 * (services/askModel.ts): a tier, or `fireworks:<id>`; null for none, or no
 * chat yet.
 */
export async function askChatStoredModel(workstreamId: string | null): Promise<AskModel | null> {
  if (!workstreamId) return null;
  const wf = await prisma.workflow.findFirst({ where: { workstreamId, type: 'agent' }, select: { provider: true, backend: true, model: true } });
  if (wf?.provider === CODEX_CHAT_PROVIDER_ID) return askModelOf({ backend: CODEX_CHAT_BACKEND, model: wf.model ?? null });
  return askModelOf(storedAskChatChoice(wf?.backend, wf?.model));
}

/**
 * What a new thread asked from a chat inherits: the asking chat's
 * effective model, as its own picker shows it (routes/chat.ts reportedModel), with its engine. `model` is an ask
 * model: a Claude tier (a chat with no pick runs on Sonnet; an ask's own chat with none on the box's default tier),
 * `fireworks:<id>` (or `fireworks`, the flag's default), `vercel:<provider/model>`, or `codex:<id>` (a chat on Codex with none: Codex's
 * default). `unsupported` says why it has none an ask can run: a chat on another engine (pi, Cursor, Devin), a
 * Codex chat on Vercel AI Gateway, or a Codex chat on a termag with no GPT models. null for a session that is not a chat (a pane, a ctrl shell), whose
 * asks start on the target's model as before. `label` names the chat's engine for a note.
 */
export type ParentChatModel = { model: AskModel; label: string } | { model: null; label: string; unsupported: string } | null;

export function parentChatModelOf(
  wf: { provider: string; backend: string | null; model: string | null; askChat: boolean; ownerOnGateway: boolean } | null,
  env: NodeJS.ProcessEnv = process.env,
  codexDefault?: string | null,
): ParentChatModel {
  if (!wf) return null;
  const engine = chatEngineOf(wf.provider);
  if (!engine) return null;
  const label = (PROVIDERS[wf.provider]?.displayName ?? wf.provider).replace(/ \(chat\)$/, '');
  if (wf.provider === CODEX_CHAT_PROVIDER_ID) {
    // Codex on Vercel stores a qualified model id, which an ask can't run (askModel.ts resolveCodexAskModel
    // knows only this termag's Bedrock GPT models): say so, never fall through to the Bedrock default.
    if (isVercelCodexModel(wf.model)) {
      return { model: null, label: 'Codex on Vercel AI Gateway', unsupported: "the asking chat runs on Codex on Vercel AI Gateway, which an ask can't run" };
    }
    const id = storedCodexModel(wf.model, env) ?? (codexDefault === undefined ? defaultCodexChatModel(env) : codexDefault);
    if (!id) return { model: null, label, unsupported: "the asking chat runs on Codex, and this termag has no GPT models set up for it (CODEX_BEDROCK_MODELS)" };
    return { model: `codex:${id}`, label };
  }
  if (wf.provider !== ASK_CHAT_PROVIDER) return { model: null, label, unsupported: `the asking chat runs on ${label}, which an ask can't run (asks run on Claude or Codex)` };
  const choice = storedAskChatChoice(wf.backend, wf.model);
  if (choice.backend) return { model: askModelOf(choice)!, label: choice.backend === 'vercel' ? 'Vercel AI Gateway' : label };
  return { model: wf.askChat ? askReportedTier(choice.model, wf.ownerOnGateway, env) : resolvedChatTier(choice.model), label };
}

/** parentChatModelOf for the session a new thread was asked from (askService askSession, checked), read from its row. */
export async function parentChatModel(parent: { projectId: string; workstream: string }, codexConfig: () => Promise<CodexBedrockConfig | null>): Promise<ParentChatModel> {
  const wf = await prisma.workflow.findFirst({
    where: { projectId: parent.projectId, type: 'agent', workstream: { name: parent.workstream } },
    select: { provider: true, backend: true, model: true, workstream: { select: { askThread: { select: { id: true } } } }, project: { select: { user: { select: { claudeGatewayEnabled: true } } } } },
  });
  if (!wf?.provider) return null;
  const codexDefault = wf.provider === CODEX_CHAT_PROVIDER_ID && !isVercelCodexModel(wf.model) && !storedCodexModel(wf.model)
    ? (await codexConfig())?.defaultModel ?? null
    : undefined;
  return parentChatModelOf({
    provider: wf.provider, backend: wf.backend ?? null, model: wf.model ?? null,
    askChat: !!wf.workstream?.askThread, ownerOnGateway: !!wf.project?.user?.claudeGatewayEnabled,
  }, process.env, codexDefault);
}

/** Workstreams that are ask chats, among these ids: they have no worktree and no pane. */
export async function askChatWorkstreamIds(workstreamIds: readonly string[]): Promise<Set<string>> {
  if (!workstreamIds.length) return new Set();
  const rows = await prisma.agentThread.findMany({
    where: { chatWorkstreamId: { in: [...workstreamIds] } },
    select: { chatWorkstreamId: true },
  });
  return new Set(rows.map(r => r.chatWorkstreamId!).filter(Boolean));
}

export async function isAskChatWorkstream(workstreamId: string): Promise<boolean> {
  return (await askChatWorkstreamIds([workstreamId])).has(workstreamId);
}

/** The effort the thread's chat keeps (termag ask --effort, or its project's), with its row, to read and to set. */
export async function askChatEffort(workstreamId: string | null): Promise<{ id: string; effort: string | null } | null> {
  if (!workstreamId) return null;
  return prisma.workflow.findFirst({ where: { workstreamId, type: 'agent' }, select: { id: true, effort: true } });
}
