// Invites to someone else's project, at the top of the sidebar (ProjectsList.tsx), under box-sharing-enabled:
// until now only Lab's Invites section (components/ProjectControl.tsx) listed them, so a person who lives in
// the chat never saw one. Accept makes the share (POST /api/invites/:id/accept) and the project's sessions then list
// under Shared with me; Decline answers it. Read on mount and whenever the tab comes back into view, as Lab reads
// them once per sign-in. LaunchPad's Alert and Buttons; the wording is chat/shareInvites.ts.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AlertText, Button, ButtonGroup, Text } from '@launchpad-ui/components';
import { sharingApi } from '../../services/api';
import { LP_THEME } from '../../launchpad/theme';
import { FLAGS, useFlag } from '../../flags';
import type { ProjectInvite } from '../../types';
import { INVITE_NOTE, inviteErrorText, inviteLine, withoutInvite } from '../../chat/shareInvites';

export function ShareInvites({ onAccepted }: {
  /** An invite was accepted: the list reads the projects again and shows Shared with me. */
  onAccepted: () => void;
}) {
  const on = useFlag(FLAGS.boxSharing, false);
  const [invites, setInvites] = useState<ProjectInvite[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<{ id: string; text: string } | null>(null);

  // Each read carries a number and only the newest is drawn; an answer bumps it, so a read that started before the
  // answer can't bring the row back (Bugbot, #2095). A read started after it is drawn as it is: an owner's re-invite
  // reuses the invite's id (routes/sharing.ts upserts it), so ids answered here are never hidden for good (Devin, #2095).
  const reads = useRef(0);
  const read = useCallback(() => {
    const n = ++reads.current;
    sharingApi.listInvites()
      .then(list => {
        if (n !== reads.current) return;
        setInvites(Array.isArray(list) ? list : []);
      })
      .catch(() => { /* the next read tries again */ });
  }, []);
  useEffect(() => {
    if (!on) return undefined;
    read();
    const seen = () => { if (document.visibilityState === 'visible') read(); };
    document.addEventListener('visibilitychange', seen);
    window.addEventListener('focus', seen);
    return () => {
      document.removeEventListener('visibilitychange', seen);
      window.removeEventListener('focus', seen);
    };
  }, [on, read]);

  if (!on || invites.length === 0) return null;

  const answer = (invite: ProjectInvite, action: 'accept' | 'decline') => {
    setBusy(invite.id);
    setError(null);
    (action === 'accept' ? sharingApi.acceptInvite(invite.id) : sharingApi.declineInvite(invite.id))
      .then(() => {
        reads.current++;
        setInvites(cur => withoutInvite(cur, invite.id));
        if (action === 'accept') onAccepted();
      })
      .catch(err => {
        setError({ id: invite.id, text: inviteErrorText(err, action) });
        read();
      })
      .finally(() => setBusy(null));
  };

  return (
    <ul className={`${LP_THEME} chat-share-invites`} aria-label="Invites to projects">
      {invites.map(invite => (
        <li key={invite.id}>
          <Alert status="info" hideIcon>
            <AlertText>
              <Text elementType="p" className="chat-share-invite-line">{inviteLine(invite)}</Text>
              <Text elementType="p" className="chat-share-invite-note">
                {error?.id === invite.id ? error.text : INVITE_NOTE}
              </Text>
            </AlertText>
            <ButtonGroup>
              <Button size="small" variant="primary" isDisabled={busy !== null} onPress={() => answer(invite, 'accept')}>Accept</Button>
              <Button size="small" variant="minimal" isDisabled={busy !== null} onPress={() => answer(invite, 'decline')}>Decline</Button>
            </ButtonGroup>
          </Alert>
        </li>
      ))}
    </ul>
  );
}
