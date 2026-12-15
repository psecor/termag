import React, { useState } from 'react';
import { Alert, AlertText, Button, ButtonGroup, Dialog, Heading, Modal, ModalOverlay } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { chatsApi, type ProjectIconCandidate } from '../../services/api';
import type { SessionIcon } from '../../types';
import { IconChoiceTiles, keyOfPick, pickOf, type IconPick, type IconTile } from './ProjectIconPicker';
import { ProjectEmojiPicker } from './ProjectEmojiPicker';

export interface SessionIconTarget {
  projectId: string;
  workstream: string;
  title: string;
  icon?: SessionIcon;
}

export function ChangeSessionIconDialog({ session, onSaved, onClose }: {
  session: SessionIconTarget; onSaved: () => Promise<unknown>; onClose: () => void;
}) {
  const [value, setValue] = useState<IconPick>(() => pickOf(session.icon));
  const [custom, setCustom] = useState<ProjectIconCandidate | null>(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const tiles: IconTile[] = [{ key: 'auto', pick: { choice: 'auto' }, caption: 'Automatic', title: 'Use the model or project icon' }];
  function add(pick: IconPick, caption: string, src?: string | null) {
    const key = keyOfPick(pick);
    if (pick.choice === 'auto' || tiles.some(t => t.key === key)) return;
    tiles.push({ key, pick, caption, title: caption, icons: pick.choice === 'emoji' ? { emoji: pick.emoji } : { image: src } });
  }
  add(pickOf(session.icon), 'Current', session.icon?.src);
  if (custom) add({ choice: 'image', iconId: custom.id }, 'Workspace emoji', custom.src);
  if (value.choice === 'emoji') add(value, 'Emoji');
  async function save() {
    if (busy || value.choice === 'letter') return;
    setBusy(true); setError('');
    try {
      await chatsApi.setIcon(session.projectId, session.workstream, value);
      await onSaved();
      onClose();
    } catch (err) {
      setError((err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? "Couldn't change the session icon");
    } finally { setBusy(false); }
  }
  return <ModalOverlay isOpen isDismissable={!busy && !emojiOpen} onOpenChange={open => { if (!open && !busy && !emojiOpen) onClose(); }} className={LP_THEME}>
    <Modal size="small" className="chat-project-modal">
      <Dialog className="chat-project-dialog" aria-label={`Change icon for ${session.title}`}>
        <Heading slot="title" level={2} size="medium">Change session icon</Heading>
        <div className="pi-picker">
          <IconChoiceTiles tiles={tiles} selected={keyOfPick(value)} onChange={setValue} showLabel={false} />
          <Button size="small" isDisabled={busy} onPress={() => setEmojiOpen(true)}>Emoji…</Button>
          {emojiOpen && <ProjectEmojiPicker onClose={() => setEmojiOpen(false)}
            onPick={emoji => setValue({ choice: 'emoji', emoji })}
            onCustom={icon => { setCustom(icon); setValue({ choice: 'image', iconId: icon.id }); }} />}
        </div>
        {error && <Alert status="error" hideIcon><AlertText><p>{error}</p></AlertText></Alert>}
        <ButtonGroup className="chat-project-dialog-buttons">
          <Button variant="minimal" isDisabled={busy} onPress={onClose}>Cancel</Button>
          <Button variant="primary" isDisabled={busy} onPress={() => { void save(); }}>{busy ? 'Saving…' : 'Save'}</Button>
        </ButtonGroup>
      </Dialog>
    </Modal>
  </ModalOverlay>;
}
