import { CODEX_ASTRA_ID, CODEX_ERGO_ID, getCodexBedrockConfig, parseCodexChatModel } from './codexChatModel';
import { offeredCodexBedrockFor } from './codexModelFlag';
import type { FlagUser } from './featureFlags';
import { isVercelCodexModel } from './vercelCodex';
import { vercelCodexLaunchFor, vercelOfferedTo } from './vercelGateway';

type InferenceAccess = {
  ask: unknown;
  automationProject?: boolean;
  automationRun?: boolean;
  isOwner: boolean;
  trust: { trusted: boolean };
  ownerId: string;
  instanceId: string | null;
  agentCapabilities: readonly string[];
};

type InferenceRefusal = { status: number; body: { error: string; code?: string } };
type InferenceResult =
  | { ok: false; refusal: InferenceRefusal }
  | { ok: true; launch: {
    storedModel: string | null;
    model: string;
    codexGateway: string;
    codexEfforts?: readonly string[];
    modelTakesImages?: boolean;
  } };

const astraUnavailable = {
  status: 403,
  body: { error: 'GPT-6.2 Astra is unavailable for you. Pick another model to continue.', code: 'codex-astra-off' },
};

function refuse(status: number, error: string, code?: string): InferenceResult {
  return { ok: false, refusal: { status, body: { error, ...(code && { code }) } } };
}

/** Resolve the selected model and credential route. The caller owns engine, permission mode and persistence. */
export async function resolveCodexInference(
  selection: { stored: string | null } | { picked: unknown }, access: InferenceAccess, ldUser?: FlagUser,
): Promise<InferenceResult> {
  const requested = 'stored' in selection ? selection.stored : selection.picked;
  if (isVercelCodexModel(requested)) {
    if (access.ask || access.automationProject || !access.isOwner || !access.trust.trusted) {
      return refuse(409, 'Codex on Vercel AI Gateway requires an owned chat with Full access.', 'codex-refused');
    }
    if (!ldUser || !await vercelOfferedTo(ldUser)) {
      return refuse(403, 'Vercel AI Gateway is off for you.', 'backend-off');
    }
    const result = await vercelCodexLaunchFor(access.ownerId, access.instanceId, access.agentCapabilities, requested);
    if (!result.ok) return { ok: false, refusal: { status: result.status, body: result.body } };
    return { ok: true, launch: {
      storedModel: result.model.id,
      model: result.model.id,
      codexGateway: result.codexGateway,
      codexEfforts: result.model.efforts,
      modelTakesImages: result.model.imageInput,
    } };
  }

  const bedrock = await offeredCodexBedrockFor(ldUser);
  if (!bedrock) {
    // A configured catalog can be empty for the sender when it only offers Astra.
    if (getCodexBedrockConfig()) return { ok: false, refusal: astraUnavailable };
    return refuse(503, 'No Codex Bedrock models are available. Pick a Claude model to continue.', 'codex-unconfigured');
  }
  const picked = 'stored' in selection ? { ok: true as const, model: selection.stored } : parseCodexChatModel(requested);
  if (!picked.ok) return refuse(400, picked.error);
  const selected = bedrock.models.find(model => model.id === (picked.model ?? bedrock.defaultModel));
  if (!selected && picked.model === CODEX_ASTRA_ID) return { ok: false, refusal: astraUnavailable };
  if (!selected) return refuse(400, 'The selected Codex model is unavailable');
  // An automation's run needs Codex's bundled automatic-review metadata, which Ergo lacks. An interactive chat in
  // an automation project (its main or a named session) is not a run and keeps Ergo.
  if (selected.id === CODEX_ERGO_ID && access.automationRun) {
    return refuse(409, 'Amazon Ergo-1.0 is available in interactive chats and asks.', 'codex-refused');
  }
  // A GPT Bedrock model has no imageInput field: it takes images. Only Ergo declares false (text-only).
  return { ok: true, launch: { storedModel: picked.model, model: selected.profile, codexGateway: bedrock.gatewayUrl, modelTakesImages: selected.imageInput !== false } };
}
