// The messages Queue held while the agent works (chat/heldMessages.ts),
// above the composer: each with a pencil that brings it
// back into the composer to edit, and a trash can that deletes it after a
// confirmation — either pauses the queue while it is open — the lot with Send
// now (also Enter on an empty composer), and the way to Settings, where Steer
// or Queue is chosen.
import { useEffect } from 'react';
import { Link } from 'react-router-dom';
import { Button, IconButton } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { heldPreview, type HeldMessage } from '../../chat/heldMessages';

export function HeldMessages({ held, running, editing = null, confirming = null, canEdit = true, onEdit, onDelete, onCancelEdit, onSendNow }: {
  held: readonly HeldMessage[];
  /** The agent is working: they go when the turn ends. */
  running: boolean;
  /** The message being edited in the composer, if one is: the queue is paused until it is saved or cancelled. */
  editing?: string | null;
  /** The message a delete is being confirmed for, if one is: the queue is paused until the dialog ends. */
  confirming?: string | null;
  /** Whether the composer can take the edit (it can't while a send can't go at all). */
  canEdit?: boolean;
  onEdit: (id: string) => void;
  onDelete: (id: string) => void;
  onCancelEdit: () => void;
  onSendNow: () => void;
}) {
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  if (!held.length) return null;
  const count = held.length === 1 ? '1 message queued' : `${held.length} messages queued`;
  const paused = Boolean(editing || confirming);
  return (
    <section className={`chat-held ${LP_THEME}`} aria-label="Queued messages">
      <div className="chat-held-head">
        {/* While an edit or a delete is open nothing sends, however the turn ends (useSdkChat's heldPaused). */}
        <span className="chat-held-title" role="status">{count} · {editing ? 'paused while you edit one' : confirming ? 'paused while you delete one' : running ? 'sent when this turn ends' : 'not sent yet'}</span>
        {editing ? (
          <Button size="small" variant="default" className="chat-held-cancel-edit" onPress={onCancelEdit}>Cancel edit</Button>
        ) : !confirming && (
          <Button size="small" variant="default" className="chat-held-send" onPress={onSendNow}>
            {held.length === 1 ? 'Send now' : 'Send all now'}
          </Button>
        )}
      </div>
      <ol className="chat-held-list">
        {held.map((m, i) => {
          const name = `queued message ${i + 1}: ${heldPreview(m, 60)}`;
          return (
            <li key={m.id} className="chat-held-row" data-editing={editing === m.id || undefined}>
              <span className="chat-held-text" title={m.text}>{heldPreview(m)}</span>
              {m.lost ? <span className="chat-held-note">{m.lost === 1 ? 'its attachment was not kept' : `its ${m.lost} attachments were not kept`}</span> : null}
              <IconButton icon="edit" size="small" variant="minimal" className="chat-held-edit" isDisabled={paused || !canEdit}
                aria-label={`Edit ${name}`} onPress={() => onEdit(m.id)} />
              <IconButton icon="delete" size="small" variant="minimal" className="chat-held-delete" isDisabled={paused}
                aria-label={`Delete ${name}`} onPress={() => onDelete(m.id)} />
            </li>
          );
        })}
      </ol>
      <div className="chat-held-hint">
        Enter on an empty message box sends {held.length === 1 ? 'it' : 'them'} now. <Link to="/settings?from=chat#chat-send">Send right away instead (Settings)</Link>
      </div>
    </section>
  );
}
