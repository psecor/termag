import React, { useEffect } from 'react';
import { Button, Header, ListBox, ListBoxItem, ListBoxSection, Popover, Select, SelectValue } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../../launchpad/sprite';
import { useAutomationVercelModels, useChatModelOptions } from '../../../chat/useChatModelOptions';
import type { ChatModelId } from '../../../chat/composer';
import { automationModelGroups, automationModelOptions } from '../../../utils/automationModel';

export function AutomationModelSelect({ value, onPick, disabled, codex = false, vercel = true, vercelBox }: {
  value: ChatModelId;
  /** The pick, and its words for the notice. */
  onPick: (id: ChatModelId, label: string) => void;
  disabled?: boolean;
  codex?: boolean;
  vercel?: boolean;
  /** The automation's box: its own Gateway rollout can offer models the viewer's catalog doesn't. */
  vercelBox?: string;
}) {
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  const scopedVercel = useAutomationVercelModels(vercel ? vercelBox : undefined);
  const options = automationModelOptions(value, useChatModelOptions({ codex, automation: true, vercel, vercelHarness: 'claude', vercelModels: scopedVercel.models }));
  return (
    <Select
      aria-label="Model"
      className={`${LP_THEME} chat-auto-model`}
      selectedKey={value}
      onSelectionChange={key => {
        const picked = options.find(o => o.id === String(key));
        if (picked && picked.id !== value) onPick(picked.id, picked.label);
      }}
      onOpenChange={open => { if (open) scopedVercel.reload(); }}
      isDisabled={disabled}
    >
      <Button className="chat-auto-model-button">
        <SelectValue />
        <Icon name="chevron-down" size="small" />
      </Button>
      <Popover className={`${LP_THEME} chat-auto-model-popover`} placement="bottom start">
        <ListBox>
          {automationModelGroups(options).map(g => <ListBoxSection key={g.label} id={g.label}>
            <Header className="chat-auto-model-head">{g.label}</Header>
            {g.models.map(o => <ListBoxItem key={o.id} id={o.id} textValue={o.label} isDisabled={!!o.vercelDetails?.unavailableReason}>{o.label}</ListBoxItem>)}
          </ListBoxSection>)}
        </ListBox>
      </Popover>
    </Select>
  );
}
