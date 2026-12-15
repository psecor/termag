import React, { useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../contexts/AuthContext';
import { FLAGS, useFlag } from '../flags';
import { CredentialsSection } from './settings/CredentialsSection';
import { SshKeysSection } from './settings/SshKeysSection';
import { DotfilesSection } from './settings/DotfilesSection';
import { CliDevicesSection } from './settings/CliDevicesSection';
import { AppearanceSection } from './settings/AppearanceSection';
import { BriefingSection } from './settings/BriefingSection';
import { McpSection } from './settings/McpSection';
import { NotificationsSection } from './settings/NotificationsSection';
import { DemoVoiceSettings } from './settings/DemoVoiceSettings';
import { ChatSendSection } from './settings/ChatSendSection';
import { IdleCompactionSection } from './settings/IdleCompactionSection';
import { StartInLabSection } from './settings/StartInLabSection';
import { BoxNoticesSection } from './settings/BoxNoticesSection';
import { BoxPlacementSection } from './settings/BoxPlacementSection';
import { TelemetrySection } from './settings/TelemetrySection';
import { FileSharingSection } from './settings/FileSharingSection';
import { MyFilesSection } from './settings/MyFilesSection';
import { AccountSection } from './settings/AccountSection';
import { settingsBackLink } from './settings/backLink';
import { SettingsShell } from './settings/redesign/SettingsShell';

/**
 * Account-level settings: things set once that apply to every box and project.
 * Its own route like /dashboard, so it opens no status WebSocket, no terminals
 * and sends no human heartbeat. Each section is one component under settings/.
 * With settings-redesign-enabled on, the same sections sit in the redesign's
 * rail of sections instead (settings/redesign/).
 */
export default function Settings() {
  const redesign = useFlag(FLAGS.settingsRedesign, false);
  return redesign ? <SettingsShell /> : <ClassicSettings />;
}

/** Today's page: one scroll of every section. */
function ClassicSettings() {
  const { user } = useAuth();
  const location = useLocation();
  const demoVoice = useFlag(FLAGS.demoVoice, false);
  const back = settingsBackLink(location.search);
  // A link to a section (/settings#notifications, #briefing): the router does not scroll to it.
  useEffect(() => {
    const id = location.hash.slice(1);
    if (!id || (id === 'demo-voice' && !demoVoice)) return;
    const t = window.setTimeout(() => document.getElementById(id)?.scrollIntoView?.({ block: 'start' }), 50);
    return () => window.clearTimeout(t);
  }, [location.hash, demoVoice]);
  return (
    <div className="dash-root">
      <div className="dash-page settings-page">
        <header className="dash-header">
          <h1>Settings</h1>
          <Link to={back.to}>{back.label}</Link>
          <span className="dash-updated">{user?.email}</span>
        </header>
        <SshKeysSection />
        <CredentialsSection />
        <McpSection focus={location.pathname.endsWith('/settings/mcp')} search={location.search} />
        <DotfilesSection />
        <CliDevicesSection />
        <BriefingSection />
        <NotificationsSection />
        <ChatSendSection />
        {demoVoice && <DemoVoiceSettings classic />}
        <IdleCompactionSection />
        <BoxPlacementSection />
        <BoxNoticesSection />
        <TelemetrySection />
        <StartInLabSection />
        <AppearanceSection />
        <FileSharingSection />
        <MyFilesSection />
        <AccountSection />
      </div>
    </div>
  );
}
