// What a simple-UI chat's turn starts on, from its workstream's stored choice
// (Workflow.backend and Workflow.model): the `--model`, and
// on another backend what chat-send and chat-resume-claim carry for it. The
// chat routes and an automation run's brief both send through here.
import { prisma } from '../db';
import { CHAT_PROVIDER_ID } from '../providers/registry';
import { launchChoice } from './agentRuntime';
import { CHAT_BACKEND_CAPABILITY, type ChatBackend } from './chatRunner';
import { CODEX_CHAT_BACKEND } from './codexChatModel';
import { claudeLaunchModel, claudeModelArg, resolvedChatTier, type ChatChoice } from './claudeChatModel';
import { fireworksModelsForBox, fireworksToolSearchForBox } from './fireworksFlag';
import { FIREWORKS_CAPABILITY } from './fireworksGateway';
import { FIREWORKS_KEY_CODE, fireworksKeyRefusal } from './fireworksKeyRefusal';
import { vercelLaunchFor } from './vercelGateway';

export type ChatLaunch = ChatBackend & {
  model: string | null;
  // False when the turn's model takes no image input (a Fireworks model the
  // flag marks imageInput: false): routes/chat.ts chatImagesRefusal refuses
  // the send's images. Absent, the model takes them.
  modelTakesImages?: boolean;
};

export type ChatLaunchResult =
  | { ok: true; launch: ChatLaunch }
  | { ok: false; status: number; body: { error: string; code: string } };

/**
 * The launch for a chat's choice on the owner's box. The default backend is a
 * tier's launch string (claudeLaunchModel), Sonnet when none is stored: the
 * gateway's pinned profile while the owner has the gateway on, the alias once
 * they turned it off (their own Claude login takes no profile id). Fireworks needs
 * a box whose runner and credentials script take it, and the fireworks-models
 * flag on for the owner and box: the gateway's check reads the same flags, so
 * a refusal here says why before a turn would fail there. So does the owner's
 * Fireworks key (fireworksKeyRefusal.ts): missing while one is required, or
 * rejected or expired, the turn never starts to retry the gateway's 403. A
 * model no longer offered starts on the flag's default.
 */
export async function chatLaunchFor(
  choice: ChatChoice,
  box: { ownerId: string; instanceId: string | null; capabilities: readonly string[] },
  // Whether a model call follows (a turn): off for a Lab resume of the conversation and the model a history reports,
  // which make none, so a key the gateway would refuse never keeps the person out of their session.
  { checkKey = true }: { checkKey?: boolean } = {},
): Promise<ChatLaunchResult> {
  // Codex runs its own GPT model (services/codexChatModel.ts), null for its default; the box's agent was checked
  // for chat-codex-v2 (chatRunner.ts chatEngineRefusal), and its model rides the send as Claude's tier does.
  if (choice.backend === CODEX_CHAT_BACKEND) return { ok: true, launch: { model: choice.model } };
  if (choice.backend === 'vercel') {
    if (!box.capabilities.includes(CHAT_BACKEND_CAPABILITY)) {
      return { ok: false, status: 409, body: { error: 'Update this box to run Vercel AI Gateway.', code: 'runner-outdated' } };
    }
    return vercelLaunchFor(box.ownerId, box.instanceId, box.capabilities, choice.model);
  }
  if (choice.backend !== 'fireworks') {
    const tier = resolvedChatTier(choice.model);
    const owner = await prisma.user.findUnique({ where: { id: box.ownerId }, select: { claudeGatewayEnabled: true } });
    return { ok: true, launch: { model: claudeModelArg(claudeLaunchModel(tier, !!owner?.claudeGatewayEnabled)) ?? tier } };
  }
  if (!box.instanceId) {
    return { ok: false, status: 409, body: { error: 'Fireworks models run only on a box', code: 'backend-unavailable' } };
  }
  if (!box.capabilities.includes(CHAT_BACKEND_CAPABILITY) || !box.capabilities.includes(FIREWORKS_CAPABILITY)) {
    return {
      ok: false, status: 409,
      body: { error: 'This box cannot run chats on Fireworks yet. Update it (termag-box-update), or switch the chat to a Claude model.', code: 'runner-outdated' },
    };
  }
  const fireworks = await fireworksModelsForBox(box.ownerId, box.instanceId).catch((err: Error) => {
    console.warn(`[CHAT] fireworks flags for instance ${box.instanceId} unreadable: ${err.message}`);
    return null;
  });
  if (!fireworks) {
    return {
      ok: false, status: 403,
      body: { error: "Fireworks models are not on for this chat's owner and box. Switch the chat to a Claude model.", code: 'backend-off' },
    };
  }
  const keyRefusal = checkKey ? await fireworksKeyRefusal(box.ownerId, box.instanceId) : null;
  if (keyRefusal) return { ok: false, status: 403, body: { error: keyRefusal, code: FIREWORKS_KEY_CODE } };
  // MCP tool search (fireworks-tool-search-enabled): a failed read, thrown or rejected, is off.
  const toolSearch = await (async () => fireworksToolSearchForBox(box.ownerId, box.instanceId!))().catch((err: Error) => {
    console.warn(`[CHAT] fireworks-tool-search-enabled for instance ${box.instanceId} unreadable: ${err.message}`);
    return false;
  });
  const l = launchChoice(CHAT_PROVIDER_ID, 'fireworks', choice.model, fireworks, toolSearch);
  return {
    ok: true,
    launch: {
      backend: 'fireworks', model: l.model, fastModel: l.fastModel, ...(l.context ? { context: l.context } : {}), ...(l.models ? { models: l.models } : {}),
      ...(l.modelTakesImages === false ? { modelTakesImages: false } : {}),
      ...(l.toolSearch ? { toolSearch: true } : {}),
    },
  };
}
