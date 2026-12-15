// Settings › Chat, redesigned: what Enter does
// while the agent works (steer or queue) as two cards with
// a small flow, Idle compaction, and the sidebar's view options (chat/sidebarView.ts), the same
// choices as the sidebar's View menu (pages/chat/ViewOptions.tsx), which stays
// as the quick toggle. Both write the same per-browser setting.
import React, { useState } from 'react';
import { Switch, ToggleButton, ToggleButtonGroup } from '@launchpad-ui/components';
import { Icon, type IconName } from '@launchpad-ui/icons';
import { useAuth } from '../../../contexts/AuthContext';
import { FLAGS, useFlag } from '../../../flags';
import { OLDER_DAYS, type OlderDays } from '../../../chat/sidebarLayout';
import { SIDEBAR_SORTS, type SidebarSort } from '../../../chat/sidebarSort';
import { setSidebarView, sidebarGroupings, useSidebarView, type SidebarGroupBy } from '../../../chat/sidebarView';
import type { ChatSendMode } from '../../../types';
import { GROUPINGS, OLDER_WORDS, SORTS } from '../../chat/ViewOptions';
import { DemoVoiceSettings } from '../DemoVoiceSettings';
import { IDLE_COMPACTION_TITLE, idleCompactionMeta } from '../idleCompaction';
import { ChoiceCards, SettingsCard, SettingsGroup, SettingsRow, SwitchRow, type Choice } from './ui';

function Flow({ steps }: { steps: Array<[string, boolean?]> }) {
  return (
    <span className="sr-flow" aria-hidden="true">
      {steps.map(([text, you], i) => (
        <React.Fragment key={i}>{i > 0 && '→'}<span className={you ? 'sr-flow-you' : undefined}>{text}</span></React.Fragment>
      ))}
    </span>
  );
}

const SEND_MODES: Choice<ChatSendMode>[] = [
  { value: 'steer', title: 'Steer: send it now',
    description: 'Claude reads it after its next step, without stopping the turn. An agent that can\'t take a message mid-turn gets it when the turn ends.',
    extra: <Flow steps={[['working…'], ['your message', true], ['working…']]} /> },
  { value: 'queue', title: 'Queue: send when the turn ends',
    description: 'Queued messages wait above the composer, where you can remove one. Enter on an empty composer sends them now.',
    extra: <Flow steps={[['working…'], ['done'], ['your message', true]]} /> },
];

/** One of a few, as the View menu's segments: LaunchPad's ToggleButtonGroup. */
function Segment<K extends string>({ label, value, options, onChange }: {
  label: string;
  value: K;
  options: ReadonlyArray<[K, string, IconName?]>;
  onChange: (value: K) => void;
}) {
  return (
    <ToggleButtonGroup
      aria-label={label}
      selectionMode="single"
      disallowEmptySelection
      selectedKeys={new Set([value])}
      onSelectionChange={keys => { const v = [...keys][0] as K | undefined; if (v) onChange(v); }}
      className="sr-segment"
    >
      {options.map(([id, text, icon]) => (
        <ToggleButton key={id} id={id} size="small">{icon && <Icon name={icon} size="small" aria-hidden="true" />}{text}</ToggleButton>
      ))}
    </ToggleButtonGroup>
  );
}

export function ChatPanel() {
  const demoVoice = useFlag(FLAGS.demoVoice, false);
  const { user, updatePreferences } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const view = useSidebarView();
  // The sidebar reads these only under the chrome refresh (OpenItems.tsx); without it there's nothing to set.
  const chromeRefresh = useFlag(FLAGS.chatChromeRefresh, false);
  const projects = useFlag(FLAGS.userProjects, false);
  const groupings = sidebarGroupings(projects, useFlag(FLAGS.projectFiles, false));
  const mode = user?.chatSendMode;
  const save = async (next: ChatSendMode) => {
    setBusy(true); setError('');
    try { await updatePreferences({ chatSendMode: next }); } catch { setError('Could not save that.'); } finally { setBusy(false); }
  };
  const idle = user?.idleCompaction;
  const saveIdle = async (next: boolean) => {
    setBusy(true); setError('');
    try { await updatePreferences({ idleCompaction: next }); } catch { setError('Could not save that.'); } finally { setBusy(false); }
  };
  return (
    <>
      {error && <p className="sr-error" role="alert">{error}</p>}
      {mode && (
        <SettingsGroup title="When you send while the agent is working" id="chat-send">
          <ChoiceCards label="When you send while the agent is working" value={mode} choices={SEND_MODES} isDisabled={busy} onChange={v => void save(v)} />
        </SettingsGroup>
      )}
      {/* The server leaves idleCompaction out while chat-idle-compaction is off for this person. */}
      {typeof idle === 'boolean' && (
        <SettingsGroup title="Long chats" id="idle-compaction">
          <SettingsCard>
            <SwitchRow title={IDLE_COMPACTION_TITLE} meta={idleCompactionMeta(user?.idleCompactionFullAccess)} isSelected={idle} isDisabled={busy} onChange={v => void saveIdle(v)} />
          </SettingsCard>
        </SettingsGroup>
      )}
      {demoVoice && <DemoVoiceSettings />}
      {chromeRefresh && <SettingsGroup title="Sidebar" note="The same choices as the sidebar's View menu, kept here so they're easy to find. They're saved in this browser.">
        <SettingsCard>
          {/* Under Projects in the sidebar there is one list, every session, so nothing to show instead. */}
          {!projects && (
            <SettingsRow title="Show" meta="Tabs: only the sessions you have open. Projects: every session, by project."
              actions={<Segment label="Show" value={view.show} options={[['tabs', 'Tabs', 'layout-side-by-side'], ['projects', 'Projects', 'layout-structured']]} onChange={show => setSidebarView({ show })} />} />
          )}
          <SettingsRow title="Rows" meta="Compact fits more; standard shows the last line of each session."
            actions={<Segment label="Rows" value={view.density} options={[['compact', 'Compact', 'list'], ['standard', 'Standard', 'layout-stack']]} onChange={density => setSidebarView({ density })} />} />
          {(view.show === 'tabs' || projects) && (
            <SettingsRow title="Group by"
              actions={<Segment label="Group by" value={view.groupBy} options={groupings.map(g => [g, ...GROUPINGS[g]] as [SidebarGroupBy, string, IconName])} onChange={groupBy => setSidebarView({ groupBy })} />} />
          )}
          {projects && (
            <SettingsRow title="Sort"
              actions={<Segment label="Sort" value={view.sort} options={SIDEBAR_SORTS.map(x => [x, ...SORTS[x]] as [SidebarSort, string, IconName])} onChange={sort => setSidebarView({ sort })} />} />
          )}
          {projects && (
            <SettingsRow title="Move quiet sessions to Older after"
              actions={<Segment label="Move quiet sessions to Older after" value={String(view.olderDays)} options={OLDER_DAYS.map(d => [String(d), OLDER_WORDS[d]] as [string, string])} onChange={d => setSidebarView({ olderDays: Number(d) as OlderDays })} />} />
          )}
          {!projects && (
            <SettingsRow title="Files and new tabs" meta="Files and New tab entries in the sidebar's list."
              actions={<Switch aria-label="Files and new tabs" isSelected={view.showFiles} onChange={showFiles => setSidebarView({ showFiles })} />} />
          )}
          <SettingsRow title="Sessions that aren't running" meta="Off hides sessions whose agent has stopped."
            actions={<Switch aria-label="Sessions that aren't running" isSelected={view.showIdle} onChange={showIdle => setSidebarView({ showIdle })} />} />
        </SettingsCard>
      </SettingsGroup>}
    </>
  );
}
