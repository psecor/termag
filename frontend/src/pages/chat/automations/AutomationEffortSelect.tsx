// The effort an automation's next run starts at, on its page (AutomationDetail.tsx), beside its Model:
// LaunchPad's Select, as AutomationModelSelect.tsx, over Default and the levels its model takes (the view's
// `efforts`; a Fireworks model takes none, so the page shows no select). Not the composer's EffortSlider: an
// automation keeps one choice for its runs (backend services/effortChoice.ts), saved at once; a run already
// going keeps the effort it started at. Shown only while effort-choice-enabled is on (the view's `effortChoice`).
import React, { useEffect } from 'react';
import { Button, ListBox, ListBoxItem, Popover, Select, SelectValue } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../../launchpad/sprite';
import { CHAT_EFFORTS, chatEffortLabel, type ChatEffortId } from '../../../chat/composer';

/** Default first, then the levels the model takes, in the chat's order and with its words. */
export function automationEffortOptions(efforts: readonly string[]): { id: ChatEffortId; label: string }[] {
  return CHAT_EFFORTS.filter(e => e.id === 'default' || efforts.includes(e.id)).map(e => ({ id: e.id, label: e.label }));
}

export function AutomationEffortSelect({ value, efforts, onPick, disabled }: {
  value: ChatEffortId;
  efforts: readonly string[];
  /** The pick, and its words for the notice. */
  onPick: (id: ChatEffortId, label: string) => void;
  disabled?: boolean;
}) {
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  const options = automationEffortOptions(efforts);
  return (
    <Select
      aria-label="Effort"
      className={`${LP_THEME} chat-auto-model`}
      selectedKey={options.some(o => o.id === value) ? value : 'default'}
      onSelectionChange={key => {
        const id = String(key) as ChatEffortId;
        if (id !== value) onPick(id, chatEffortLabel(id));
      }}
      isDisabled={disabled}
    >
      <Button className="chat-auto-model-button">
        <SelectValue />
        <Icon name="chevron-down" size="small" />
      </Button>
      <Popover className={`${LP_THEME} chat-auto-model-popover`} placement="bottom start">
        <ListBox>
          {options.map(o => <ListBoxItem key={o.id} id={o.id} textValue={o.label}>{o.label}</ListBoxItem>)}
        </ListBox>
      </Popover>
    </Select>
  );
}
