// Use as Project files: one of the
// places a project's earlier sessions kept their files becomes its Project files, through the same route as the
// project menu's Use an existing space for files… (PATCH /api/user-projects/:id `filesSpace`, only a space the
// person owns). The confirm says what changes and what doesn't: nothing moves, the Project files it replaces keeps
// its files under Other spaces, and Files offers it back. For a space other people are in, it names them, since
// what agents save to Project files is theirs to see too. With the project's sessions in the Project files it
// replaces, it also offers to move them to the new one, with that space's memory (MoveSessionsOption): on by
// default, done once the switch is saved. All LaunchPad.
import React, { useEffect, useState } from 'react';
import { Alert, AlertText, Button, ButtonGroup, Dialog, Heading, Modal, ModalOverlay, Text } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { spacesApi, type SessionMoveResult } from '../../services/api';
import { useAuth } from '../../contexts/AuthContext';
import { addSessionMoves, othersWhoSee, sessionMoveDidSome, sessionMoveFailureText, sessionMoveResultText, sessionMoveSkippedText, useSpaceErrorText } from '../../chat/filesTool';
import { MoveSessionsOption, useSessionMovePlan } from './MoveSessionsOption';

type Seen = { kind: 'loading' } | { kind: 'ready'; others: string | null } | { kind: 'failed' };

function moveErrorText(err: unknown): string {
  return (err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? 'The move stopped.';
}

export function UseAsProjectFilesDialog({ space, project, replaced, back = false, userProjectId, onUse, onMoved, onClose }: {
  /** The space to use. */
  space: string;
  /** The project's name. */
  project: string;
  /** Its Project files now, kept under Other spaces; null before it has any. */
  replaced: string | null;
  /** Switching back to the Project files it had: the same change, worded as a return. */
  back?: boolean;
  /** The project's id, for moving its sessions in `replaced` along; unset, there's no such option. */
  userProjectId?: string;
  /** Saves it; rejects with the route's error to keep the dialog open. */
  onUse: () => Promise<void>;
  /** Sessions moved or memory landed in `space`: the caller reads the project's sessions and that space's listing afresh. */
  onMoved?: (to: string) => void;
  onClose: () => void;
}) {
  const { user } = useAuth();
  const [seen, setSeen] = useState<Seen>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // The sessions leave the Project files this replaces for the space it switches to. Kept as it was at the open: the
  // save reloads the project, and `replaced` then names the new one.
  const [leaving] = useState(replaced);
  const sessions = useSessionMovePlan(leaving, space, userProjectId);
  const [moveSessions, setMoveSessions] = useState(true);
  // Saved, and then the move failed: only the move is tried again; the switch is done.
  const [used, setUsed] = useState(false);
  const [moved, setMoved] = useState<SessionMoveResult | null>(null);
  // The Alert's icon needs LaunchPad's sprite.
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  useEffect(() => {
    let live = true;
    spacesApi.members(space)
      .then(r => { if (live) setSeen({ kind: 'ready', others: othersWhoSee(r.members, user?.id) }); })
      .catch(() => { if (live) setSeen({ kind: 'failed' }); });
    return () => { live = false; };
  }, [space, user?.id]);
  const willMove = moveSessions && sessions.kind === 'ready' && !!leaving && !!userProjectId;
  const moveThem = async (): Promise<boolean> => {
    if (!willMove || !leaving || !userProjectId) return true;
    try {
      const r = await spacesApi.moveSessions(leaving, space, userProjectId);
      // A retry adds to the first move, whose sessions stay moved (Bugbot, #2050).
      setMoved(prev => addSessionMoves(prev, r));
      if (sessionMoveDidSome(r)) onMoved?.(space);
      // Memories left out (changed meanwhile) keep the dialog open to say so, with the move to try again (Devin, #2050).
      return r.memory.skipped.length === 0;
    } catch (err) {
      setError(moved && moved.moved > 0
        ? `${project}'s sessions moved to ${space}, but the memory left out didn't copy: ${moveErrorText(err)}`
        : `${project}'s Project files are now ${space}, but its sessions didn't move: ${moveErrorText(err)}`);
      return false;
    }
  };
  const use = async () => {
    if (busy) return;
    setBusy(true); setError('');
    try {
      if (!used) { await onUse(); setUsed(true); }
      if (await moveThem()) onClose();
    } catch (err) {
      // The shared wording asks to pick another; there's no picker here.
      setError(useSpaceErrorText((err as { response?: { data?: { code?: string; error?: string } } })?.response?.data).replace(/ Pick another\.$/, ''));
    } finally {
      setBusy(false);
    }
  };
  // The space it leaves, as it was at the open: after the save, `replaced` names the new one (Bugbot, #2050).
  const keeps = leaving ? `${leaving} keeps its files, under Other spaces, and Files offers it back` : 'Files offers the way back';
  return (
    <ModalOverlay isOpen isDismissable={!busy} onOpenChange={open => { if (!open) onClose(); }} className={LP_THEME}>
      <Modal size="small" className="chat-project-modal">
        <Dialog className="chat-project-dialog use-project-files-dialog" aria-label={back ? `Switch ${project}'s Project files back to ${space}` : `Use ${space} as ${project}'s Project files`}>
          {/* Short: the modal's heading is one line. The project is named in the note under it. */}
          <Heading slot="title" level={2} size="medium">{back ? `Switch Project files back to ${space}?` : `Use ${space} as Project files?`}</Heading>
          <Text elementType="p" slot="subtitle" className="chat-project-dialog-note">
            {project}'s new sessions, and what its agents save to Project files, go to {space}, and Files opens on it.
            No files move or are deleted: {keeps}.
          </Text>
          {/* Plain paragraphs: in LaunchPad's Dialog a Text without slot="subtitle" throws. */}
          <p className="chat-project-dialog-note use-project-files-who" role="status">
            {seen.kind === 'loading' ? `Checking who can see ${space}…`
              : seen.kind === 'failed' ? `Couldn't check who can see ${space}. Its Share dialog lists them.`
                : seen.others ? `${space} is shared: ${seen.others} can see it, and what's saved there.`
                  : `Only you can see ${space}.`}
          </p>
          {!used && leaving && (
            <MoveSessionsOption state={sessions} from={leaving} project={project} selected={moveSessions} onChange={setMoveSessions} disabled={busy} />
          )}
          {moved && <p className="chat-project-dialog-note" role="status">{sessionMoveResultText(moved, leaving ?? '')}</p>}
          {moved && sessionMoveSkippedText(moved, leaving ?? '') && <p className="chat-project-dialog-note">{sessionMoveSkippedText(moved, leaving ?? '')}</p>}
          {error && <Alert status="error"><AlertText>{error}</AlertText></Alert>}
          <ButtonGroup className="chat-archived-confirm-buttons">
            <Button variant="minimal" onPress={onClose} isDisabled={busy}>{used ? 'Close' : 'Cancel'}</Button>
            {/* Waits for the sessions' count, so a press never misses the option it was about to show. */}
            <Button variant="primary" autoFocus onPress={() => { void use(); }} isDisabled={busy || sessions.kind === 'counting'}>
              {busy ? 'Saving…' : used ? 'Move the sessions again' : back ? `Switch back to ${space}` : `Use ${space}`}
            </Button>
          </ButtonGroup>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
