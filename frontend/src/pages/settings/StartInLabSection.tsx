// Settings > Start in Lab on the classic page ("Start in
// Lab"): one switch, shown only while /auth/me carries startInLab (under
// start-in-lab-enabled). The redesign has the same switch in Lab.
import React, { useState } from 'react';
import { Switch } from '@launchpad-ui/components';
import { useAuth } from '../../contexts/AuthContext';
import { LP_THEME } from '../../launchpad/theme';
import { START_IN_LAB_META, START_IN_LAB_TITLE } from './startInLab';

export function StartInLabSection() {
  const { user, updatePreferences } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (typeof user?.startInLab !== 'boolean') return null;
  const on = user.startInLab;

  const save = async (next: boolean) => {
    setBusy(true); setError('');
    try { await updatePreferences({ startInLab: next }); } catch { setError('Could not save that.'); } finally { setBusy(false); }
  };

  return (
    <section className="dash-section" id="start-in-lab" aria-labelledby="start-in-lab-h">
      <div className="dash-section-title" id="start-in-lab-h">{START_IN_LAB_TITLE}</div>
      <div className="dash-card">
        {error && <div className="error-banner">{error}<button onClick={() => setError('')} aria-label="Dismiss">{'\u00d7'}</button></div>}
        <div className="settings-form">
          <Switch className={LP_THEME} isSelected={on} isDisabled={busy} onChange={v => { void save(v); }}>
            Open Lab instead of the chat
          </Switch>
          <p className="settings-hint">{START_IN_LAB_META}</p>
        </div>
      </div>
    </section>
  );
}
