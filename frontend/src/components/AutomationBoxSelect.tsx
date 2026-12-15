import React, { useId } from 'react';
import { FLAGS, useFlag } from '../flags';
import type { Instance } from '../types';
import { nativeAutomationControls, type AutomationFieldControls } from './AutomationFieldControls';

const ELIGIBLE = new Set(['ready', 'provisioning', 'awaiting-agent', 'starting', 'stopped', 'hibernated', 'stopping', 'hibernating']);

export function AutomationBoxSelect({ boxes, value, onChange, homeLabel, controls = nativeAutomationControls }: {
  boxes: readonly Instance[];
  value: string | undefined;
  onChange: (value: string | undefined) => void;
  /** Create forms leave this choice unresolved until the creation box is known. */
  homeLabel?: string;
  controls?: AutomationFieldControls;
}) {
  const id = useId();
  const auto = useFlag(FLAGS.boxPlacement, false);
  const options = boxes.filter(box => ELIGIBLE.has(box.status))
    .map(box => ({ value: box.id, label: box.name }));
  if (homeLabel) options.unshift({ value: '', label: homeLabel });
  if (auto || value === 'auto') options.push({ value: 'auto', label: 'Auto' });
  if (value && !options.some(option => option.value === value)) options.push({ value, label: 'Unavailable box' });
  return <controls.Select id={id} label="Runs on" value={value ?? ''} options={options} onChange={v => onChange(v || undefined)} />;
}
