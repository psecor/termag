// Settings > Idle compaction on the classic page: one
// switch, shown only while /auth/me carries idleCompaction (under
// chat-idle-compaction-enabled). The redesign has the same switch in Chat.
import React, { useState } from 'react';
import { Switch } from '@launchpad-ui/components';
import { useAuth } from '../../contexts/AuthContext';
import { LP_THEME } from '../../launchpad/theme';
import { IDLE_COMPACTION_TITLE, idleCompactionMeta } from './idleCompaction';

export function IdleCompactionSection() {
  const { user, updatePreferences } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (typeof user?.idleCompaction !== 'boolean') return null;
  const on = user.idleCompaction;

  const save = async (next: boolean) => {
    setBusy(true); setError('');
    try { await updatePreferences({ idleCompaction: next }); } catch { setError('Could not save that.'); } finally { setBusy(false); }
  };

  return (
    <section className="dash-section" id="idle-compaction" aria-labelledby="idle-compaction-h">
      <div className="dash-section-title" id="idle-compaction-h">{IDLE_COMPACTION_TITLE}</div>
      <div className="dash-card">
        {error && <div className="error-banner">{error}<button onClick={() => setError('')}>×</button></div>}
        <div className="settings-form">
          <Switch className={LP_THEME} isSelected={on} isDisabled={busy} onChange={v => { void save(v); }}>
            Compact long chats when they go idle
          </Switch>
          <p className="settings-hint">{idleCompactionMeta(user.idleCompactionFullAccess)}</p>
        </div>
      </div>
    </section>
  );
}
