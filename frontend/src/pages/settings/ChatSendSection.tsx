// Settings > Chat: what Enter does in a session's composer while the agent
// works. Steer, the default,
// sends now; Queue holds messages until the turn ends or until Enter on an
// empty composer. The composer's queued list links here (#chat-send).
import React, { useState } from 'react';
import { Label, Radio, RadioGroup, Text } from '@launchpad-ui/components';
import { useAuth } from '../../contexts/AuthContext';
import { LP_THEME } from '../../launchpad/theme';
import type { ChatSendMode } from '../../types';
import { DocsLink } from './DocsLink';

export function ChatSendSection() {
  const { user, updatePreferences } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Absent until /auth/me has loaded.
  if (!user?.chatSendMode) return null;
  const value: ChatSendMode = user.chatSendMode;

  const save = async (next: ChatSendMode) => {
    setBusy(true); setError('');
    try { await updatePreferences({ chatSendMode: next }); } catch { setError('Could not save that.'); } finally { setBusy(false); }
  };

  return (
    <section className="dash-section" id="chat-send" aria-labelledby="chat-send-h">
      <div className="dash-section-title" id="chat-send-h">
        Chat <DocsLink anchor="chat" topic="Chat" />
      </div>
      <div className="dash-card">
        {error && <div className="error-banner">{error}<button onClick={() => setError('')}>×</button></div>}
        <RadioGroup
          className={`${LP_THEME} settings-chat-send`}
          value={value}
          isDisabled={busy}
          onChange={v => { if (v === 'steer' || v === 'queue') void save(v); }}
        >
          <Label>When you send a message while the agent is working</Label>
          <Radio value="steer">Steer: send it now</Radio>
          <Radio value="queue">Queue: send it when the turn ends</Radio>
          <Text slot="description">
            {value === 'steer'
              ? 'Claude reads it after its next tool call, without stopping the turn. An agent that can\'t take a message mid-turn gets it when the turn ends, and the composer says so.'
              : 'Queued messages are listed above the composer, where you can remove one. Enter on an empty composer sends them now.'}
          </Text>
        </RadioGroup>
      </div>
    </section>
  );
}
