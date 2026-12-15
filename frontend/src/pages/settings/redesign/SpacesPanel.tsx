import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, Input, TextField } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { SpaceDialog, type SpaceTab } from '../../../components/SpaceDialog';
import { useAuth } from '../../../contexts/AuthContext';
import { instancesApi, spacesApi, type SpaceView } from '../../../services/api';
import { errorMessage } from '../../../services/spaceTransfer';
import type { Instance } from '../../../types';
import { SPACE_NAME_HINT, SPACE_NAME_RE } from '../../../utils/spaces';
import { SettingsCard, SettingsGroup, SettingsRow, Tag } from './ui';

export function SpacesPanel() {
  const { user } = useAuth();
  const [spaces, setSpaces] = useState<SpaceView[] | null>(null);
  const [boxes, setBoxes] = useState<Instance[]>([]);
  const [opened, setOpened] = useState<{ space: SpaceView; tab: SpaceTab } | null>(null);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [createError, setCreateError] = useState('');
  const loadSequence = useRef(0);

  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    try {
      const result = await spacesApi.list();
      if (sequence !== loadSequence.current) return;
      setSpaces(result.spaces);
      setLoadError('');
    } catch (err) {
      if (sequence !== loadSequence.current) return;
      setLoadError(errorMessage(err, 'Could not load your spaces'));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!opened) return;
    let live = true;
    instancesApi.list().then(list => { if (live) setBoxes(list); }, () => {});
    return () => { live = false; };
  }, [opened]);

  const create = async (event: React.FormEvent) => {
    event.preventDefault();
    if (creating) return;
    const next = name.trim();
    if (!SPACE_NAME_RE.test(next)) { setCreateError(`A space name is ${SPACE_NAME_HINT}`); return; }
    setCreating(true);
    setCreateError('');
    try {
      await spacesApi.create(next);
      setName('');
      await load();
    } catch (err) {
      setCreateError(errorMessage(err, 'Could not create the space'));
    } finally {
      setCreating(false);
    }
  };

  return (
    <>
      <SettingsGroup title="Your spaces" count={spaces?.length}>
        {loadError && <p className="sr-error" role="alert">{loadError}{' '}<Button size="small" variant="minimal" onPress={() => void load()}>Retry</Button></p>}
        {spaces ? (
          <SettingsCard>
            {spaces.length === 0 && <SettingsRow title="No spaces yet" meta="Create a space to share files with people and boxes." />}
            {spaces.map(space => (
              <SettingsRow
                key={space.id}
                lead={<Icon name="folders" size="medium" />}
                title={<>{space.name}{space.role && <Tag>{space.role}</Tag>}{space.readOnly && <Tag>Read-only</Tag>}</>}
                meta={space.description}
                actions={<>
                  <Button size="small" aria-label={`Open files in ${space.name}`} onPress={() => setOpened({ space, tab: 'files' })}>Open files</Button>
                  <Button size="small" aria-label={`Manage ${space.name}`} onPress={() => setOpened({ space, tab: 'members' })}>Manage</Button>
                </>}
              />
            ))}
          </SettingsCard>
        ) : !loadError && <p role="status">Loading spaces…</p>}
      </SettingsGroup>
      <SettingsGroup title="Create a space" note={SPACE_NAME_HINT}>
        <form className="sr-inline" onSubmit={e => void create(e)}>
          <TextField aria-label="Space name" value={name} onChange={setName} isReadOnly={creating}>
            <Input placeholder="Space name" autoComplete="off" spellCheck={false} />
          </TextField>
          <Button type="submit" variant="primary" size="small" isDisabled={creating || !name.trim()}>{creating ? 'Creating…' : 'Create space'}</Button>
        </form>
        {createError && <p className="sr-error" role="alert">{createError}</p>}
      </SettingsGroup>
      {opened && createPortal(
        <SpaceDialog space={opened.space} tab={opened.tab} myBoxes={boxes} userId={user?.id}
          onChanged={() => void load()} onClose={() => setOpened(null)} />,
        document.body,
      )}
    </>
  );
}
