import React, { useEffect, useState, type RefObject } from 'react';
import { Button, Checkbox, ListBox, ListBoxItem, Popover, Select, SelectValue } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../launchpad/theme';
import { providersApi } from '../services/api';
import { VERCEL_MODEL_SORTS, vercelPerformanceSort, type VercelModelSort, type VercelPerformanceByModel } from './vercelModelSort';

type PerformanceStatus = 'idle' | 'loading' | 'error';
const SORT_OPTIONS = Object.entries({ ...VERCEL_MODEL_SORTS, catalog: 'Sort: Catalog order' });
let cached: { models: VercelPerformanceByModel; expires: number } | undefined;
const pending = new Map<string | undefined, Promise<VercelPerformanceByModel>>();

function loadPerformance(vercelBox?: string) {
  if (cached && Date.now() < cached.expires) return Promise.resolve(cached.models);
  const inFlight = pending.get(vercelBox);
  if (inFlight) return inFlight;
  const request = providersApi.vercelPerformance(vercelBox).then(({ models, refreshAfterMs }) => {
    cached = { models, expires: Date.now() + (refreshAfterMs ?? 60_000) };
    return models;
  }).finally(() => { pending.delete(vercelBox); });
  pending.set(vercelBox, request);
  return request;
}

export function useVercelModelControls(active: boolean, vercelBox?: string) {
  const [hideUnavailable, setHideUnavailable] = useState(true);
  const [sort, setSort] = useState<VercelModelSort>('catalog');
  const [metrics, setMetrics] = useState(() => cached?.models ?? {});
  const [status, setStatus] = useState<PerformanceStatus>('idle');
  useEffect(() => {
    if (!active || !vercelPerformanceSort(sort)) {
      setStatus('idle');
      return;
    }
    let live = true;
    if (!cached || Date.now() >= cached.expires) setStatus('loading');
    void loadPerformance(vercelBox).then(models => {
      if (live) { setMetrics(models); setStatus('idle'); }
    }, () => {
      if (live) setStatus('error');
    });
    return () => { live = false; };
  }, [active, sort, vercelBox]);
  return { hideUnavailable, setHideUnavailable, sort, setSort, metrics, status };
}

export function VercelModelControls({ controls, hasUnavailable, sortPopoverRef }: {
  controls: ReturnType<typeof useVercelModelControls>;
  hasUnavailable: boolean;
  /** The chat toolbar is within a custom menu that must recognize this portal as inside. */
  sortPopoverRef?: RefObject<HTMLDivElement | null>;
}) {
  return (
    <div className="vercel-model-controls">
      {hasUnavailable && <Checkbox className="vercel-model-filter" isSelected={controls.hideUnavailable} onChange={controls.setHideUnavailable}>Hide unavailable</Checkbox>}
      {sortPopoverRef ? (
        <Select aria-label="Sort Vercel models" selectedKey={controls.sort}
          onSelectionChange={key => { if (key != null) controls.setSort(key as VercelModelSort); }}>
          <Button className="vercel-model-sort vercel-model-sort-button">
            <SelectValue />
            <Icon name="chevron-down" size="medium" />
          </Button>
          <Popover ref={sortPopoverRef} className={`${LP_THEME} vercel-model-sort-popover`} placement="bottom start">
            <ListBox>
              {SORT_OPTIONS.map(([value, label]) =>
                <ListBoxItem key={value} id={value}>{label}</ListBoxItem>
              )}
            </ListBox>
          </Popover>
        </Select>
      ) : (
        <select className="vercel-model-sort" aria-label="Sort Vercel models" value={controls.sort}
          onChange={event => controls.setSort(event.target.value as VercelModelSort)}>
          {SORT_OPTIONS.map(([value, label]) =>
            <option key={value} value={value}>{label}</option>
          )}
        </select>
      )}
      {controls.status !== 'idle' && (
        <span className="vercel-model-sort-status" role="status">
          {controls.status === 'loading' ? 'Loading performance…' : 'Performance data unavailable'}
        </span>
      )}
    </div>
  );
}
