import React, { useState } from 'react';
import { ComboBox, Group, IconButton, Input, Label, ListBox, ListBoxItem, Popover } from '@launchpad-ui/components';
import { revalidateBackendChoices, type BackendChoice, type ModelChoice } from '../providers/useBackendChoices';
import { matchesModel } from '../providers/modelSearch';
import { useVercelModelControls, VercelModelControls } from '../providers/VercelModelControls';
import { VercelModelRow } from '../providers/VercelModelRow';
import { sortVercelModels } from '../providers/vercelModelSort';
import { LP_THEME } from '../launchpad/theme';
import { ensureLaunchPadSprite } from '../launchpad/sprite';

/**
 * The model backend and model fields of an agent picker,
 * under its Agent field: Inference when the harness has more than its default
 * backend for this viewer, Model when the chosen backend offers models. Both
 * start at Default (null). `running` marks the backend and model the agent
 * runs on now, for Switch agent.
 */
export function BackendModelFields({ idPrefix, choices, backend, model, onBackend, onModel, running, disabled }: {
  idPrefix: string;
  choices: BackendChoice[];
  backend: string | null;
  model: string | null;
  onBackend: (backend: string | null) => void;
  onModel: (model: string | null) => void;
  running?: { backend: string | null; model: string | null } | null;
  disabled?: boolean;
}) {
  const chosen = choices.find(c => c.id === backend) ?? choices[0];
  const now = ' (running now)';
  const autoDescription = chosen.models.find(m => m.id === model && m.kind === 'auto')?.description;
  return (
    <>
      {choices.length > 1 && (
        <div className="npf-field">
          <label htmlFor={`${idPrefix}-backend`}>Inference</label>
          <select
            id={`${idPrefix}-backend`}
            value={chosen.id ?? ''}
            disabled={disabled}
            onChange={e => { onBackend(e.target.value || null); onModel(null); }}
          >
            {choices.map(c => (
              <option key={c.id ?? ''} value={c.id ?? ''}>{c.label}{running && running.backend === c.id ? now : ''}</option>
            ))}
          </select>
        </div>
      )}
      {chosen.id === 'vercel' ? (
        <VercelModelSelect models={chosen.models} model={model} onModel={onModel} disabled={disabled}
          running={running?.backend === chosen.id ? running.model : undefined} />
      ) : chosen.models.length > 0 && (
        <div className="npf-field">
          <label htmlFor={`${idPrefix}-model`}>Model</label>
          <select id={`${idPrefix}-model`} value={model ?? ''} disabled={disabled} onChange={e => onModel(e.target.value || null)}>
            <option value="">Default{running && running.backend === chosen.id && running.model === null ? now : ''}</option>
            {chosen.models.map(m => (
              <option key={m.id} value={m.id}>
                {m.label}{m.context ? ` · ${contextLabel(m.context)} context` : ''}
                {running && running.backend === chosen.id && running.model === m.id ? now : ''}
              </option>
            ))}
          </select>
          {autoDescription && <div className="credentials-hint">{autoDescription}</div>}
        </div>
      )}
    </>
  );
}

function VercelModelSelect({ models, model, onModel, disabled, running }: {
  models: ModelChoice[];
  model: string | null;
  onModel: (model: string | null) => void;
  disabled?: boolean;
  running?: string | null;
}) {
  const [query, setQuery] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const controls = useVercelModelControls(open);
  const defaultId = 'default';
  const selected = model ?? defaultId;
  const defaultOption: ModelChoice = { id: defaultId, label: 'Default' };
  const label = selected === defaultId ? defaultOption.label : models.find(option => option.id === selected)?.label ?? selected;
  const matches = (option: ModelChoice) => query == null || matchesModel(query, option.label, option.id);
  const visible = models.filter(option => matches(option) && (!controls.hideUnavailable || !option.vercel?.unavailableReason));
  const items = sortVercelModels(visible, controls.sort, controls.metrics, option => option.vercel);
  if (matches(defaultOption)) items.unshift(defaultOption);
  return (
    <ComboBox<ModelChoice>
      className={`${LP_THEME} npf-field`}
      items={items}
      selectedKey={selected}
      onSelectionChange={key => {
        if (key === defaultId) onModel(null);
        else if (models.some(option => option.id === key && !option.vercel?.unavailableReason)) onModel(String(key));
        setQuery(null);
      }}
      inputValue={query ?? label}
      onInputChange={setQuery}
      isDisabled={disabled}
      allowsEmptyCollection
      onOpenChange={open => {
        setOpen(open);
        if (open) {
          revalidateBackendChoices();
          void ensureLaunchPadSprite();
        } else setQuery(null);
      }}
    >
      <Label>Model</Label>
      <Group className="vercel-model-field">
        <Input placeholder="Search by model or provider" onFocus={event => event.currentTarget.select()} />
        <IconButton icon="chevron-down" aria-label="Show Vercel models" variant="minimal" size="small" />
      </Group>
      <Popover className={`${LP_THEME} vercel-model-popover`} placement="bottom start" maxHeight={500}>
        <VercelModelControls controls={controls} hasUnavailable={models.some(option => option.vercel?.unavailableReason)} />
        <ListBox<ModelChoice> renderEmptyState={() => <span className="model-search-empty">No models match your search.</span>}>
          {option => (
            <ListBoxItem id={option.id} textValue={option.label} isDisabled={!!option.vercel?.unavailableReason}
              className={option.id === defaultId ? undefined : 'vercel-model-option'}>
              {option.id === defaultId ? `Default${running === null ? ' (running now)' : ''}` : (
                <VercelModelRow id={option.id} label={option.label} context={option.context} details={option.vercel}
                  performance={controls.metrics[option.id]} running={running === option.id} />
              )}
            </ListBoxItem>
          )}
        </ListBox>
      </Popover>
    </ComboBox>
  );
}

/** 1048576 → 1M, 512000 → 512k. */
function contextLabel(tokens: number): string {
  return tokens % 1048576 === 0 ? `${tokens / 1048576}M` : `${Math.round(tokens / 1000)}k`;
}

/** The backend and model a picker should send: each only if the menus still offer it. */
export function offeredChoice(choices: BackendChoice[], backend: string | null, model: string | null): { backend: string | null; model: string | null } {
  const b = choices.find(c => c.id === backend) ? backend : null;
  const models = (choices.find(c => c.id === b) ?? choices[0]).models;
  return { backend: b, model: model && models.some(m => m.id === model && !m.vercel?.unavailableReason) ? model : null };
}
