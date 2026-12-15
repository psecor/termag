/**
 * Which models a person's spend is compared against: the ones their chat's model picker
 * offers, so a figure never names a model they can't switch to, the rule the Fireworks nudge already follows.
 *
 * - The default backend's Claude tiers, by the model the gateway pins each to (`CLAUDE_BEDROCK_MODELS`). A tier with
 *   no pin (a box on its owner's own login, where Claude Code picks the version) names no model to price, so it is
 *   left out rather than priced at a guessed version.
 * - The person's Fireworks models (their `fireworks-models` menu), each at its standard row.
 * - Nothing the adapter can't price: Fireworks Auto (no fixed price), a Vercel model.
 *
 * Pure but for `comparisonTargetsFor`, which reads the person's Fireworks menu and whether they're on the gateway.
 */
import { prisma } from '../db';
import { CHAT_PROVIDER_ID } from '../providers/registry';
import type { FlagUser } from './featureFlags';
import { getClaudeGatewayConfig } from './claudeGateway';
import { fireworksOfferedTo } from './fireworksFlag';
import { backendChoices, type BackendChoice } from './modelChoices';
import { isComparable } from './usageSpend';

/** One model a spend figure is repriced on: the id the adapter prices, the picker's label, and its backend (null: the default). */
export interface CompareTarget { model: string; label: string; backend: string | null }

/** At most this many targets: a popover's worth. */
export const MAX_TARGETS = 8;

/**
 * The targets in the chat picker's `choices` (backendChoices' `claude-chat` entry), in its order, deduplicated by
 * the model priced. `pins` maps a tier (`sonnet`) to the gateway's pinned model, or is null off the gateway.
 */
export function comparisonTargets(choices: readonly BackendChoice[], pins: Readonly<Record<string, string>> | null): CompareTarget[] {
  const out: CompareTarget[] = [];
  const seen = new Set<string>();
  for (const choice of choices) {
    for (const m of choice.models) {
      if (m.vercel) continue;
      const model = choice.id === null ? pins?.[m.id] : m.id;
      if (!model || seen.has(model) || !isComparable(model)) continue;
      seen.add(model);
      out.push({ model, label: m.label, backend: choice.id });
    }
  }
  return out.slice(0, MAX_TARGETS);
}

/** Whether the person's Claude runs through termag's gateway (their setting): only then do its pins name their versions. */
async function onGateway(userId: string): Promise<boolean> {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { claudeGatewayEnabled: true } });
  return !!row?.claudeGatewayEnabled;
}

/**
 * The person's targets: their chat picker's models (GET /api/providers/models' `claude-chat`), Vercel left out. The
 * gateway's pins price the default tiers only for someone on the gateway: on their own login the alias picks the
 * version, so those tiers are left out (Bugbot, #2662). `gateway` reads their setting (a stub in tests).
 */
export async function comparisonTargetsFor(
  user: FlagUser, env: NodeJS.ProcessEnv = process.env, gateway: (userId: string) => Promise<boolean> = onGateway,
): Promise<CompareTarget[]> {
  const config = getClaudeGatewayConfig(env);
  const [fireworks, pinned] = await Promise.all([fireworksOfferedTo(user), config ? gateway(user.id) : Promise.resolve(false)]);
  const choices = backendChoices(fireworks, env)[CHAT_PROVIDER_ID] ?? [];
  return comparisonTargets(choices, pinned ? config?.models ?? null : null);
}
