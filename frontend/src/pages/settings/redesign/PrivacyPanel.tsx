// Settings › Privacy, redesigned: what termag
// records about your work and what it never does, side by side, and the one
// switch, whether your chat titles go with it (today's TelemetrySection).
import React, { useState } from 'react';
import { Icon } from '@launchpad-ui/icons';
import { useAuth } from '../../../contexts/AuthContext';
import { DocsLink } from '../DocsLink';
import { SettingsCard, SettingsGroup, SwitchRow } from './ui';

const RECORDED = ['Projects, repositories and branches your agents work in', 'Which directories they edit', 'What they push, and the PRs they open'];
const NEVER = ['Your prompts', 'The agents\' answers', 'File contents', 'A command\'s arguments'];

export function PrivacyPanel() {
  const { user, updatePreferences } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // An older backend sends no value: on, as the server defaults it.
  const on = user?.telemetryTitles !== false;
  const save = async (next: boolean) => {
    setBusy(true); setError('');
    try { await updatePreferences({ telemetryTitles: next }); } catch { setError('Could not save that.'); } finally { setBusy(false); }
  };
  return (
    <>
      {error && <p className="sr-error" role="alert">{error}</p>}
      {/* Scoped to telemetry, as today's section heading was: your chat history itself keeps your prompts and answers. */}
      <SettingsGroup id="telemetry" title={<>Telemetry <DocsLink anchor="telemetry" topic="Telemetry" /></>}
        note="Only what goes into termag's telemetry. Your chats themselves keep your prompts and answers, as before.">
        <div className="sr-two">
          <SettingsCard>
            <div className="sr-two-body">
              <h4><Icon name="check-circle-outline" size="medium" aria-hidden="true" className="sr-ok" />Recorded</h4>
              <ul>{RECORDED.map(r => <li key={r}>{r}</li>)}</ul>
            </div>
          </SettingsCard>
          <SettingsCard>
            <div className="sr-two-body">
              <h4><Icon name="lock" size="medium" aria-hidden="true" className="sr-bad" />Never in telemetry</h4>
              <ul>{NEVER.map(r => <li key={r}>{r}</li>)}</ul>
            </div>
          </SettingsCard>
        </div>
      </SettingsGroup>
      <SettingsGroup>
        <SettingsCard>
          <SwitchRow title="Include my chat titles" isSelected={on} isDisabled={busy} onChange={v => void save(v)}
            meta={on ? 'On: the few-word title of each chat session, Claude\'s or your rename, goes with it.' : 'Off: chat titles stay out of termag\'s telemetry.'} />
        </SettingsCard>
      </SettingsGroup>
    </>
  );
}
