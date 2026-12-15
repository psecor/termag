// A chat the person is no longer in (mock v3.2 screen 7): who removed them and
// when, that it's gone from their sidebar, and the draft they were writing (chat/chatUnsent.ts), with
// Copy it and Start a new session with it. A chat they left themselves goes home instead (ChatPeople.tsx's Leave).
import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button, ButtonGroup } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../launchpad/theme';
import type { ChatMembershipEnded } from '../../services/api';
import { unsentIn } from '../../chat/chatUnsent';
import { readNewChatDraft } from '../../chat/newChatDraft';
import { useAuth } from '../../contexts/AuthContext';
import './multiplayer.css';

function clock(at: string): string | null {
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function ChatRemoved({ ended }: { ended: ChatMembershipEnded }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  // Read once: the words are the person's, not the chat's, and don't change while this shows.
  const [unsent] = useState(() => (user?.id ? unsentIn(user.id, `${ended.projectId}|${ended.workstream}`) : []));
  const [copied, setCopied] = useState(false);
  const text = unsent.join('\n\n');
  const at = clock(ended.endedAt);
  const left = ended.status === 'left';
  // New session takes a handed draft in place of the one this account left there (NewChat.tsx `kept`), so that one's
  // message goes first: starting with these words never loses it (Devin, #2692).
  const startNew = () => {
    const saved = readNewChatDraft(typeof localStorage !== 'undefined' ? localStorage : null, user?.id)?.message.trim();
    navigate('/new', { state: { draft: saved && saved !== text.trim() ? `${saved}\n\n${text}` : text } });
  };
  const copy = () => {
    void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => setCopied(false));
  };
  return (
    <div className="mpc-landing">
      <div className={`${LP_THEME} mpc-landing-card`} role="region" aria-label="You're no longer in this chat">
        <div className="mpc-landing-faces"><Icon name="person-off" size="medium" aria-hidden="true" /></div>
        <h2>{ended.title ? <>You're no longer in “{ended.title}”</> : "You're no longer in this chat"}</h2>
        <p className="mpc-muted">
          {left ? 'You left this chat' : `${ended.owner.name} removed you from this chat`}{at ? ` at ${at}` : ''}. You can't open it or send to it any more, and it's gone from your sidebar.
        </p>
        {unsent.length > 0 && (
          <div className="mpc-unsent">
            <div className="mpc-tiny mpc-muted">What you were writing</div>
            {unsent.map((t, i) => <div key={i} className="mpc-unsent-text">{t}</div>)}
          </div>
        )}
        <ButtonGroup>
          {unsent.length > 0 ? (
            <>
              <Button variant="default" onPress={copy}>{copied ? 'Copied' : 'Copy it'}</Button>
              <Button variant="minimal" onPress={startNew}>Start a new session with it</Button>
            </>
          ) : <Button variant="minimal" onPress={() => navigate('/')}>Back to your sessions</Button>}
        </ButtonGroup>
      </div>
    </div>
  );
}
