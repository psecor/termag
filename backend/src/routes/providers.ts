import { Router, type Request, type RequestHandler } from 'express';
import { requireAuthOrAgentToken } from '../middleware/auth';
import { CHAT_PROVIDER_ID, PROVIDERS, SELECTABLE_PROVIDER_IDS } from '../providers/registry';
import { fireworksOfferedTo } from '../services/fireworksFlag';
import { backendChoices } from '../services/modelChoices';
import { vercelOfferedForAutomation, vercelOfferedTo } from '../services/vercelGateway';
import { vercelCatalog } from '../services/vercelModels';
import { vercelPerformance } from '../services/vercelPerformance';
import { CHAT_CODEX_FLAG, CODEX_CHAT_PROVIDER_ID } from '../services/codexChatModel';
import { codexAstraOn } from '../services/codexModelFlag';
import { vercelCodexCatalog, vercelCodexGateway, vercelCodexModels } from '../services/vercelCodex';
import { boolVariation } from '../services/featureFlags';
import { selfhostAllowed } from '../services/selfhostGrant';
import { asyncHandler } from '../middleware/errors';

function vercelModelsOffered(req: Request): Promise<boolean> {
  const box = req.query.vercelBox;
  if (box === undefined) return vercelOfferedTo(req.user!);
  return typeof box === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(box)
    ? vercelOfferedForAutomation(req.user!.id, box)
    : Promise.resolve(false);
}

/**
 * GET /api/providers — the agent providers a client may offer in a picker.
 *
 * Serves the SELECTABLE subset of the registry so clients without their own
 * copy (the TUI, scripts) don't hardcode a fourth list. Display-only fields;
 * launch commands and poller config stay server side. Bearer tokens are
 * accepted because the TUI runs on a client token, not a browser session.
 */
export function providersRouter(): Router {
  const router = Router();
  const list: RequestHandler = (_req, res) => {
    res.json({
      providers: SELECTABLE_PROVIDER_IDS.map(id => {
        const p = PROVIDERS[id];
        return { id, displayName: p.displayName, badge: p.badge, color: p.color, lightColor: p.lightColor, usagePrecision: p.usagePrecision };
      }),
    });
  };
  router.get('/', requireAuthOrAgentToken, list);

  // GET /api/providers/models — per harness, the model backends this viewer
  // may pick and each one's models (services/modelChoices.ts).
  // Fireworks only on an orchestrator with the gateway
  // route, with the viewer's fireworks-models list. Codex's chat (codex-chat) on the viewer's chat-codex-enabled.
  const models: RequestHandler = async (req, res) => {
    const [fireworks, codex, vercel, selfhost] = await Promise.all([
      fireworksOfferedTo(req.user!),
      boolVariation(CHAT_CODEX_FLAG, req.user!, false),
      vercelModelsOffered(req).then(offered => offered ? vercelCatalog() : []),
      selfhostAllowed(req.user!),
    ]);
    const providers = backendChoices(fireworks, process.env, codex, vercel, selfhost, codex && await codexAstraOn(req.user!));
    // Asks and automations use the Claude Code catalog, including models unavailable through Codex.
    if (vercel.length) {
      (providers[CHAT_PROVIDER_ID] ??= []).push({ id: 'vercel', label: 'Vercel AI Gateway', models: [...vercel] });
    }
    if (codex && vercel.length && vercelCodexGateway()) {
      const models = vercelCodexModels(vercel, await vercelCodexCatalog(), { includeUnavailable: true });
      if (models.some(model => !model.vercel.unavailableReason)) {
        (providers[CODEX_CHAT_PROVIDER_ID] ??= []).push({ id: 'vercel', label: 'Vercel AI Gateway', models });
      }
    }
    res.json({ providers });
  };
  router.get('/models', requireAuthOrAgentToken, asyncHandler(models));
  router.get('/vercel-performance', requireAuthOrAgentToken, asyncHandler(async (req, res) => {
    if (!await vercelModelsOffered(req)) {
      res.sendStatus(404);
      return;
    }
    try {
      res.json(await vercelPerformance(await vercelCatalog()));
    } catch {
      res.status(502).json({ error: 'Vercel performance metrics unavailable.' });
    }
  }));
  return router;
}
