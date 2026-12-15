// Settings › My files, redesigned: My files and
// whether your boxes reach it (as today's MyFilesSection), and the places this
// browser shares a file without asking first (today's FileSharingSection),
// each with Ask again.
import React, { useState } from 'react';
import { Button, Switch } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { useAuth } from '../../../contexts/AuthContext';
import { FLAGS, useFlag } from '../../../flags';
import { askAgainInSpace, shareConfirmSkips } from '../../../chat/fileShare';
import { UseSpaceDialog } from '../../chat/UseSpaceDialog';
import { SettingsCard, SettingsGroup, SettingsRow, Tag } from './ui';

function localStore(): Storage | null {
  try { return window.localStorage; } catch { return null; }
}

function MyFiles() {
  const { user, updatePreferences } = useAuth();
  const projectFiles = useFlag(FLAGS.projectFiles, false);
  const userProjects = useFlag(FLAGS.userProjects, false);
  const on = projectFiles && userProjects;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [choosing, setChoosing] = useState(false);
  // Sent only while project-files-enabled is on for them: absent, the server's flag is off.
  if (!on || user?.myFilesOnBoxes === undefined) return null;
  const onBoxes = user.myFilesOnBoxes !== false;
  const space = user.myFilesSpace ?? null;
  const save = async (next: boolean) => {
    setBusy(true); setError('');
    try { await updatePreferences({ myFilesOnBoxes: next }); } catch { setError('Could not save that.'); } finally { setBusy(false); }
  };
  return (
    <SettingsGroup id="my-files-space">
      {error && <p className="sr-error" role="alert">{error}</p>}
      <SettingsCard>
        <SettingsRow
          lead={<Icon name="folders" size="medium" />}
          title={space ? <>My files is <code>{space}</code></> : 'My files'}
          meta={<>{space ? '' : 'Made the first time you open it. '}Agents save here only what's personal or reusable, or when you ask (<code>termag space put --mine</code>). It's in the side panel's Files.</>}
          actions={<Button size="small" variant="minimal" onPress={() => setChoosing(true)}>Use an existing space…</Button>}
        />
        <SettingsRow
          title="Put My files on my boxes"
          meta={onBoxes
            ? 'On: every box you own can reach My files, so sessions there can save to it and read it.'
            : 'Off: no box reaches My files. Its files stay, and you can still open them in Files.'}
          actions={<Switch aria-label="Put My files on my boxes" isSelected={onBoxes} isDisabled={busy} onChange={next => void save(next)} />}
        />
      </SettingsCard>
      {choosing && (
        <UseSpaceDialog
          title="Use an existing space as My files"
          note="One you own that isn't a project's files. The My files it replaces keeps its files."
          current={space}
          onUse={async name => { await updatePreferences({ myFilesSpace: name }); }}
          onClose={() => setChoosing(false)}
        />
      )}
    </SettingsGroup>
  );
}

function SharingWithoutAsking() {
  const [skips, setSkips] = useState(() => shareConfirmSkips(localStore()));
  const askAgain = (space: string) => { askAgainInSpace(localStore(), space); setSkips(shareConfirmSkips(localStore())); };
  return (
    <SettingsGroup id="file-sharing" title={<>Sharing a file without asking <Tag>This browser only</Tag></>}
      note={'Places where you ticked "Don\'t ask again" when sharing a file with everyone on termag.'}>
      <SettingsCard>
        {skips.length > 0
          ? skips.map(space => (
            <SettingsRow key={space} title={space} meta="Shares straight away, without asking first."
              actions={<Button size="small" aria-label={`Ask again in ${space}`} onPress={() => askAgain(space)}>Ask again</Button>} />
          ))
          : <SettingsRow title="termag asks before sharing a file with everyone" meta="Nowhere skips the question in this browser." />}
      </SettingsCard>
    </SettingsGroup>
  );
}

export function MyFilesPanel() {
  return (
    <>
      <MyFiles />
      <SharingWithoutAsking />
    </>
  );
}
