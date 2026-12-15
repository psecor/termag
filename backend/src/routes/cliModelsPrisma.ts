// GET /api/cli/v1/models's reads (routes/cliModels.ts): the web pickers' list for the person, and an ask's
// Fireworks and Codex facts for one of their boxes, read as POST /ask reads them (services/askService.ts).
import { prisma } from '../db';
import { instanceAgentTransport } from '../services/agentRegistry';
import { askCodexRefusal, askFireworksRefusal } from '../services/askModel';
import { askCodexOn, askFireworksOn, askModelChoiceOn } from '../services/askModelFlag';
import { CHAT_CODEX_FLAG } from '../services/codexChatModel';
import { codexAstraOn, offeredCodexBedrockFor } from '../services/codexModelFlag';
import { fireworksModelsForBox, fireworksOfferedTo } from '../services/fireworksFlag';
import { getFireworksGatewayConfig } from '../services/fireworksGateway';
import { boolVariation } from '../services/featureFlags';
import { backendChoices } from '../services/modelChoices';
import type { CliModels } from './cliModels';
import { fullUser } from './cliLifecyclePrisma';

export const prismaCliModels: CliModels = {
  async choices(cliUser) {
    const user = await fullUser(cliUser);
    const [fireworks, codex] = await Promise.all([fireworksOfferedTo(user), boolVariation(CHAT_CODEX_FLAG, user, false)]);
    return backendChoices(fireworks, process.env, codex, [], false, codex && await codexAstraOn(user));
  },

  async askOn(cliUser, boxId) {
    const box = await prisma.instance.findFirst({
      where: { id: boxId, userId: cliUser.id, status: { not: 'terminated' } },
      select: { id: true, name: true, kind: true },
    });
    if (!box) return null;
    const user = await fullUser(cliUser);
    const transport = instanceAgentTransport(box.id);
    const [modelChoice, fireworksOn, codexOn] = await Promise.all([askModelChoiceOn(user, box), askFireworksOn(user, box), askCodexOn(user, box)]);
    // Not connected: not known yet, as POST /ask treats a queued ask.
    const caps = transport?.helloReceived ? transport.capabilities : null;
    const refusal = askFireworksRefusal({
      box: box.name, modelChoiceOn: modelChoice, fireworksOn,
      gatewayConfigured: !!getFireworksGatewayConfig(),
      caps,
    });
    // Codex as POST /ask checks it (askCodexRefusal), but for the box rather than one project: a project capped by a
    // shared environment is refused there still (capped), which `termag models <box>` can't know.
    const codexWhy = askCodexRefusal({ box: box.name, modelChoiceOn: modelChoice, codexOn, caps, capped: null });
    const bedrock = codexWhy ? null : await offeredCodexBedrockFor(user);
    const gpt = (bedrock?.models ?? []).map(m => ({ id: m.id, label: m.name, efforts: [...m.efforts] }));
    const listed = refusal ? null : await fireworksModelsForBox(user.id, box.id).catch(() => null);
    const fireworks = (listed?.models ?? []).map(m => ({ id: m.id, label: m.label, ...(m.context ? { context: m.context } : {}) }));
    return {
      box: box.name, modelChoice, fireworks,
      fireworksRefusal: refusal ?? (fireworks.length ? null : `fireworks-models lists no Fireworks models for you on ${box.name}`),
      codex: gpt,
      codexDefault: bedrock?.defaultModel ?? null,
      codexRefusal: codexWhy ?? (gpt.length ? null : "this termag has no GPT models set up for Codex (CODEX_BEDROCK_MODELS)"),
    };
  },
};
