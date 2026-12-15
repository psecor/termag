import React, { useEffect } from 'react';
import { chatModelLabel, isVercelModel, type ChatModelId } from '../chat/composer';
import { useAutomationVercelModels, useChatModelOptions } from '../chat/useChatModelOptions';
import { revalidateBackendChoices } from '../providers/useBackendChoices';
import { automationModelGroups, automationModelOptions } from '../utils/automationModel';

/** The native model picker used in the workspace and mobile automation forms. */
export function AutomationModelField({ value, full, vercel = true, vercelBox, fallbackUnavailable = false, onPick, className }: {
  value: ChatModelId; full: boolean; vercel?: boolean; vercelBox?: string;
  /** A create form: a Vercel pick its box no longer offers goes back to the default, not to a create the server refuses. */
  fallbackUnavailable?: boolean;
  onPick?: (model: ChatModelId, label: string) => void; className?: string;
}) {
  const scopedBox = onPick && vercel ? vercelBox : undefined;
  const scopedVercel = useAutomationVercelModels(scopedBox);
  // The catalog the box actually offers, before `automationModelOptions` re-adds the current
  // pick (with no availability details) so the select can still show it.
  const offered = useChatModelOptions({ codex: full, automation: true, vercel, vercelHarness: 'claude', vercelModels: scopedVercel.models });
  const options = automationModelOptions(value, offered);
  // The selected box's catalog has answered without this Vercel model: the box it came from is not the one that will run.
  // A lookup that failed is not an answer: keep the pick rather than quietly move to Sonnet.
  const unavailable = fallbackUnavailable && !!scopedBox && !scopedVercel.pending && !scopedVercel.failed
    && isVercelModel(value) && !offered.some(o => o.id === value && !o.vercelDetails?.unavailableReason);
  useEffect(() => {
    if (unavailable) onPick?.('sonnet', chatModelLabel('sonnet', options));
  }, [unavailable, onPick]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!onPick) return <>{chatModelLabel(value, options)}</>;
  // Opening the menu reloads the catalog it will show: an existing box's own (scopedVercel.reload), or, for a
  // new or replacement box that has no id yet, the shared viewer catalog the picker falls back to
  // (revalidateBackendChoices). The viewer's eligibility is re-read on every open too: a key added or removed
  // since the last open must change what such a box is offered. A pointer or focus, or the keys that open it
  // when it still holds focus after Escape.
  const refresh = () => {
    if (scopedBox || vercel) scopedVercel.reload();
    if (!scopedBox) revalidateBackendChoices();
  };
  const opens = { onFocus: refresh, onPointerDown: refresh,
    onKeyDown: (e: React.KeyboardEvent<HTMLSelectElement>) => {
      if (e.key === 'Enter' || e.key === ' ' || (e.altKey && e.key === 'ArrowDown')) refresh();
    } };
  return <select aria-label="Model" className={className} value={value} {...opens} onChange={e => {
    const picked = options.find(o => o.id === e.target.value);
    if (picked) onPick(picked.id, picked.label);
  }}>
    {automationModelGroups(options).map(g => <optgroup key={g.label} label={g.label}>
      {g.models.map(o => <option key={o.id} value={o.id} disabled={!!o.vercelDetails?.unavailableReason}>{o.label}</option>)}
    </optgroup>)}
  </select>;
}
