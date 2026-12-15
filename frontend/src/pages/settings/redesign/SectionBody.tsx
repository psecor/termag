// What each section of the redesigned Settings page holds:
// each is a *Panel.tsx.
import React, { Suspense } from 'react';
import { lazyChunk } from '../../../utils/staleChunk';
import type { SettingsSectionId } from './sections';
import { AccountPanel } from './AccountPanel';
import { AppearancePanel } from './AppearancePanel';
import { BoxesPanel } from './BoxesPanel';
import { ChatPanel } from './ChatPanel';
import { ConnectorsPanel } from './ConnectorsPanel';
import { LabPanel } from './LabPanel';
import { LinkedAccountsPanel } from './LinkedAccountsPanel';
import { MyFilesPanel } from './MyFilesPanel';
import { NotificationsPanel } from './NotificationsPanel';
import { PrivacyPanel } from './PrivacyPanel';
import { SshKeysPanel } from './SshKeysPanel';
import { UsagePanel } from './UsagePanel';

// Loaded when Projects opens: it brings the chat's project dialogs and their stylesheet, which no other section needs.
const ProjectsPanel = lazyChunk(() => import('./ProjectsPanel').then(m => ({ default: m.ProjectsPanel })));
const SpacesPanel = lazyChunk(() => import('./SpacesPanel').then(m => ({ default: m.SpacesPanel })));

export function SectionBody({ id }: { id: SettingsSectionId }) {
  switch (id) {
    case 'account':
      return <AccountPanel />;
    case 'appearance':
      return <AppearancePanel />;
    case 'chat':
      return <ChatPanel />;
    case 'notifications':
      return <NotificationsPanel />;
    case 'boxes':
      return <BoxesPanel />;
    case 'my-files':
      return <MyFilesPanel />;
    case 'spaces':
      return <Suspense fallback={null}><SpacesPanel /></Suspense>;
    case 'linked-accounts':
      return <LinkedAccountsPanel />;
    case 'connectors':
      return <ConnectorsPanel />;
    case 'ssh-keys':
      return <SshKeysPanel />;
    case 'privacy':
      return <PrivacyPanel />;
    case 'usage':
      return <UsagePanel />;
    case 'lab':
      return <LabPanel />;
    case 'projects':
      return <Suspense fallback={null}><ProjectsPanel /></Suspense>;
  }
}
