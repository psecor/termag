// People-only messages in a shared chat (mock
// ~/.atrium/hq/.termy/mocks/people-only-send/ as Jo approved it): the composer's recipient chip, inline at the start
// of the text, the "People only" tag in a message's head, and the line under a message the agent read them with.
import React, { useEffect } from 'react';
import { Button, Menu, MenuItem, MenuTrigger, Popover, Text } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { alsoReadLine, type Recipient } from '../../chat/peopleOnly';
import './peopleOnly.css';

/**
 * Who the message goes to: the chat's agent, or People only. A LaunchPad Menu on a flat pill that sits in the input's
 * first line (the text starts after it; SdkComposer indents that line by the chip's width). Closing it puts the
 * focus back in the text.
 */
export function RecipientChip({ recipient, agentName, onChange, onClosed, disabled, chipRef }: {
  recipient: Recipient;
  agentName: string;
  onChange: (r: Recipient) => void;
  /** The menu closed: the composer takes the focus back. */
  onClosed: () => void;
  disabled?: boolean;
  chipRef?: React.Ref<HTMLButtonElement>;
}) {
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  const people = recipient === 'people';
  return (
    <MenuTrigger onOpenChange={open => { if (!open) onClosed(); }}>
      <Button ref={chipRef} variant="minimal" size="small" className={`${LP_THEME} pom-chip`} data-people={people || undefined}
        isDisabled={disabled} aria-label={`Send to: ${people ? 'People only' : agentName}`}>
        <Icon name={people ? 'group' : 'sparkle'} size="small" aria-hidden="true" />
        <span>{people ? 'People only' : `To ${agentName}`}</span>
        <Icon name="chevron-down" size="small" aria-hidden="true" className="pom-chip-chev" />
      </Button>
      <Popover placement="top start" className={`${LP_THEME} chat-menu-popover pom-menu`}>
        <Menu aria-label="Send to" selectionMode="single" selectedKeys={[recipient]} disallowEmptySelection
          onAction={key => onChange(key === 'people' ? 'people' : 'agent')}>
          <MenuItem id="agent" textValue={agentName}>
            <Icon name="sparkle" size="small" aria-hidden="true" />
            <Text slot="label">{agentName}</Text>
            <Text slot="description">Starts a turn. Wakes the box if it's asleep.</Text>
          </MenuItem>
          <MenuItem id="people" textValue="People only">
            <Icon name="group" size="small" aria-hidden="true" />
            <Text slot="label">People only</Text>
            <Text slot="description">Everyone here sees it. {agentName} reads it with the next message sent to it.</Text>
          </MenuItem>
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}

/** "People only" in a people-only message's head, for everyone who sees it. */
export function PeopleOnlyTag() {
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  return (
    <span className="pom-tag">
      <Icon name="group" size="small" aria-hidden="true" />
      People only
    </span>
  );
}

/** Under a message that went to the agent with people-only messages ahead of its words. */
export function AlsoReadLine({ agentName, n }: { agentName: string; n: number }) {
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  return (
    <div className="pom-also-read">
      <Icon name="group" size="small" aria-hidden="true" />
      {alsoReadLine(agentName, n)}
    </div>
  );
}
