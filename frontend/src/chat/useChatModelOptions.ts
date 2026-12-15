// The models the simple UI's pickers offer: Claude's tiers, then the viewer's
// Fireworks models when Fireworks is on for them (GET /api/providers/models
// for the chat's agent), then, where a chat may run on Codex
// (a session or a Full automation), Codex's GPT
// models when chat-codex-enabled is on for them (the server lists codex-chat's
// only then).
import { useCallback, useEffect, useMemo, useState } from 'react';
import { CHAT_PROVIDER_ID } from '../providers/registry';
import { useBackendChoices } from '../providers/useBackendChoices';
import { credentialsApi, providersApi, type ModelChoice } from '../services/api';
import { chatModelOptions, CODEX_CHAT_PROVIDER, SELFHOST_CHAT_PROVIDER, type ChatModelOption, type VercelHarness } from './composer';

const NO_MODELS: ModelChoice[] = [];

export function useChatModelOptions({ codex = false, vercel = true, vercelModels, vercelHarness = 'codex', selfhost = false, automation = false }: {
  codex?: boolean; vercel?: boolean; vercelModels?: ModelChoice[]; vercelHarness?: VercelHarness; selfhost?: boolean; automation?: boolean;
} = {}): ChatModelOption[] {
  const choices = useBackendChoices(CHAT_PROVIDER_ID);
  const codexChoices = useBackendChoices(CODEX_CHAT_PROVIDER);
  const selfhostChoices = useBackendChoices(SELFHOST_CHAT_PROVIDER);
  return useMemo(() => chatModelOptions(
    choices.find(c => c.id === 'fireworks')?.models ?? [],
    codex ? codexChoices.find(c => c.id === null)?.models ?? [] : [],
    vercel ? vercelModels ?? (vercelHarness === 'claude' ? choices : codexChoices).find(c => c.id === 'vercel')?.models ?? NO_MODELS : NO_MODELS,
    vercelHarness,
    selfhost ? selfhostChoices.find(c => c.id === 'selfhost')?.models ?? [] : [],
    // A scheduled automation's model needs Codex's bundled automatic-review metadata, which a text-only Codex model
    // lacks (the backend marks it imageInput: false). Key the rule on that shared field, never a model id.
  ).filter(option => !automation || !(option.codex && option.imageInput === false)), [choices, codexChoices, selfhostChoices, codex, vercel, vercelModels, vercelHarness, selfhost, automation]);
}

// The credential response tells the picker whether the viewer already has a key and whether
// the rollout applies before a target box is known.
interface VercelEligibility { available: boolean; hasKey: boolean; failed: boolean }
let vercelEligibility: Promise<VercelEligibility> | null = null;

function readVercelEligibility(force = false): Promise<VercelEligibility> {
  if (vercelEligibility && !force) return vercelEligibility;
  const request = Promise.resolve()
    .then(() => credentialsApi.get())
    .then(
      status => {
        const vercel = status?.vercel;
        return { available: vercel?.available === true, hasKey: vercel?.key != null, failed: false };
      },
      // No answer is no permission: nothing is offered rather than a model the save refuses. It is
      // not "ineligible" either, though: a transient error must not clobber a pick already made.
      () => ({ available: false, hasKey: false, failed: true }),
    );
  vercelEligibility = request;
  void request.finally(() => { if (vercelEligibility === request) vercelEligibility = null; });
  return request;
}

/** For tests: forget an in-flight eligibility read. */
export function resetVercelEligibilityForTests(): void {
  vercelEligibility = null;
}

/**
 * An existing box's rollout can differ from the viewer's catalog for a new box.
 * `reload` asks for the lookup again, as a picker's open does: the viewer's
 * own catalog moves between opens too (chat/ModelPicker.tsx).
 *
 * A saved key is required. When a box is selected, its catalog evaluates the rollout for that box.
 */
export function useAutomationVercelModels(vercelBox?: string) {
  const [access, setAccess] = useState<VercelEligibility | null>(null);
  const [lookup, setLookup] = useState(0);
  const reload = useCallback(() => setLookup(n => n + 1), []);
  useEffect(() => {
    let live = true;
    void readVercelEligibility(lookup > 0).then(answer => { if (live) setAccess(answer); });
    return () => { live = false; };
  }, [lookup]);
  const eligible = access === null ? null : access.hasKey && (!!vercelBox || access.available);
  const offered = eligible === true;
  const { catalog, failed } = useBoxVercelModels(offered ? vercelBox : undefined, lookup);
  const catalogPending = offered && !!vercelBox && catalog === undefined;
  return {
    models: !offered ? NO_MODELS : vercelBox ? catalog ?? NO_MODELS : undefined,
    pending: eligible === null || catalogPending,
    catalogPending,
    failed: failed || !!access?.failed,
    reload,
  };
}

/** The Claude Code Gateway catalog for an eligible target box. */
export function useBoxVercelModels(vercelBox?: string, lookup = 0) {
  const [scoped, setScoped] = useState<{ box: string; models: ModelChoice[] } | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!vercelBox) return;
    let live = true;
    void providersApi.models(vercelBox).then(({ providers }) => {
      if (!live) return;
      setFailed(false);
      setScoped({ box: vercelBox, models: providers[CHAT_PROVIDER_ID]?.find(c => c.id === 'vercel')?.models ?? NO_MODELS });
    }, () => {
      // A failed refresh keeps the last good catalog for the same box: an
      // offered model must not look unavailable because a reload missed.
      if (!live) return;
      setFailed(true);
      setScoped(prev => (prev?.box === vercelBox ? prev : { box: vercelBox, models: NO_MODELS }));
    });
    return () => { live = false; };
  }, [vercelBox, lookup]);
  return { catalog: vercelBox && scoped?.box === vercelBox ? scoped.models : undefined, failed };
}
