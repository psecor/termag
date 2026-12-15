// The sidebar's head and foot under the chrome refresh,
// all LaunchPad: the head is the brand, then
// What's new (sparkles, with its unseen dot) and How it works (an info button to
// the docs site), then the collapse button; New session is a full-width row with
// its shortcut, then Search; the foot is the account (photo, name and email) with
// its menu (Phone view on a phone, Open Lab, Releases, Settings, Keyboard
// shortcuts, How it works, What's new) and a Settings gear beside it.
import React from 'react';
import { Link, useHref, useNavigate } from 'react-router-dom';
import { optBackIntoMobile } from '../../mobile/redirect';
import { useEnvironmentSelection } from '../../hooks/useEnvironments';
import {
  Button, IconButton, Keyboard, Link as LpLink, LinkButton, LinkIconButton, Menu, MenuItem, MenuTrigger, Popover, RouterProvider, Text, Tooltip, TooltipTrigger,
} from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { useAuth } from '../../contexts/AuthContext';
import { useConnection } from '../../contexts/ConnectionContext';
import { LP_THEME } from '../../launchpad/theme';
import { FLAGS, useFlag } from '../../flags';
import { DOCS_SITE_URL } from '../settings/settingsDocs';
import { SidebarInboxBell } from './InboxBell';
import { OPEN_PALETTE_EVENT } from '../../utils/searchPalette';
import { currentSearchShortcut } from '../../utils/workspaceTarget';
import { ViewOptions } from './ViewOptions';
import { useWhatsNewDialog, whatsNewLabel } from '../../whatsNew/useWhatsNew';
import { PersonAvatar } from '../../components/PersonAvatar';

const SEARCH_KEYS = currentSearchShortcut();
const SETTINGS_HREF = '/settings?from=chat';
const ENVIRONMENTS_HREF = '/environments';

/** LaunchPad's links navigate in the app (React Aria's router), with the app's basename on their hrefs. */
export function AppRouter({ children }: { children: React.ReactNode }) {
  const navigate = useNavigate();
  return <RouterProvider navigate={navigate} useHref={useHref}>{children}</RouterProvider>;
}

/**
 * The docs site (settingsDocs.ts), when the build names one. A LaunchPad
 * link so it takes the UI font and opens in a new tab.
 */
export function DocsSiteLink({ className }: { className: string }) {
  if (!DOCS_SITE_URL) return null;
  return (
    <LpLink className={className} href={DOCS_SITE_URL} target="_blank" rel="noopener noreferrer">
      How it works
    </LpLink>
  );
}

/** How it works in the refreshed head: an info icon button to the docs site, in a new tab. */
function DocsInfoButton() {
  return (
    <TooltipTrigger delay={300}>
      <LinkIconButton href={DOCS_SITE_URL} target="_blank" rel="noopener noreferrer" icon="info-circle-outline" aria-label="How it works"
        variant="minimal" className="chat-docs-link" />
      <Tooltip placement="bottom" className={LP_THEME}>How it works</Tooltip>
    </TooltipTrigger>
  );
}

/** What's new in the refreshed head: sparkles, its dot on top while there are unseen entries. */
function WhatsNewHeadButton() {
  const whatsNew = useWhatsNewDialog('termag');
  if (!whatsNew.enabled) return null;
  return (
    <>
      <span className="whats-new-trigger">
        <TooltipTrigger delay={300}>
          <IconButton icon="sparkles" aria-label={whatsNewLabel(whatsNew.unseen)} variant="minimal" className="chat-head-button" onPress={whatsNew.open} />
          <Tooltip placement="bottom" className={LP_THEME}>What's new</Tooltip>
        </TooltipTrigger>
        {whatsNew.unseen > 0 && <span className="whats-new-trigger-dot" aria-hidden="true" />}
      </span>
      {whatsNew.dialog}
    </>
  );
}

/** Up to two initials for the account's avatar: of the name, else of the email's local part. */
export function accountInitials(name: string): string {
  const words = name.replace(/@.*/, '').split(/[\s._-]+/).filter(Boolean);
  if (words.length === 0) return '?';
  return (words.length > 1 ? words[0][0] + words[1][0] : words[0].slice(0, 2)).toUpperCase();
}

/**
 * The sidebar's top: the brand, then New session and Search. `search` is
 * ChatSearch, kept mounted for ⌘K and its palette; SearchButton stands in for
 * its trigger, which the refresh hides.
 */
export function SidebarTop({ newSessionKeys, search, collapse, besideNew }: {
  newSessionKeys: string;
  search: React.ReactNode;
  /** Beside New session: the redesign's Reviews button, while nothing asks for your review (ReviewAsks.tsx). */
  besideNew?: React.ReactNode;
  /** The redesign's collapse to the rail (SidebarRail.tsx), at the brand row's end, with its shortcut. */
  collapse?: { onPress: () => void; keys: string };
}) {
  return (
    <>
      <div className="chat-sidebar-head">
        <Link to="/" className="chat-brand">
          <Icon name="terminal" size="medium" className="chat-brand-mark" aria-hidden="true" />
          termag
        </Link>
        <span className="chat-head-actions">
          {/* A phone's inbox; a desktop's is in the main pane's header (InboxBell.tsx). */}
          <SidebarInboxBell />
          <WhatsNewHeadButton />
          <DocsInfoButton />
        </span>
        {collapse && (
          <TooltipTrigger delay={300}>
            <IconButton icon="sidebar-left-collapse" variant="minimal" size="small" className="sb-collapse"
              aria-label="Hide the sidebar" aria-expanded aria-controls="chat-conversations"
              aria-keyshortcuts={collapse.keys.startsWith('⌘') ? 'Meta+\\' : 'Control+\\'} onPress={collapse.onPress} />
            <Tooltip placement="bottom" className={LP_THEME}>Hide the sidebar {collapse.keys}</Tooltip>
          </TooltipTrigger>
        )}
      </div>
      <div className="chat-sidebar-actions">
        {besideNew ? <div className="sb-new-line"><NewSessionRow keys={newSessionKeys} />{besideNew}</div> : <NewSessionRow keys={newSessionKeys} />}
        <div className="chat-search-row">
          <div className="chat-search">
            {search}
            <SearchButton />
          </div>
          {/* The view options are the tabs sidebar's (OpenItems.tsx). */}
          <ViewOptions />
        </div>
      </div>
    </>
  );
}

/** New session, a full-width row so it can't be missed, with its shortcut at the end. */
function NewSessionRow({ keys }: { keys: string }) {
  return (
    <AppRouter>
      <LinkButton href="/new" variant="minimal" className="chat-new-row" aria-label="New session" aria-keyshortcuts={keys}>
        <Icon name="edit" size="medium" aria-hidden="true" />
        <span className="chat-new-row-label">New session</span>
        <kbd className="chat-new-kbd" aria-hidden="true">{keys}</kbd>
      </LinkButton>
    </AppRouter>
  );
}

/** Search: opens ChatSearch's palette with the same event its own trigger's click amounts to. */
function SearchButton() {
  const offline = useConnection().state === 'offline';
  return (
    <Button
      variant="minimal"
      className="chat-search-button"
      isDisabled={offline}
      aria-keyshortcuts={SEARCH_KEYS}
      onPress={() => window.dispatchEvent(new CustomEvent(OPEN_PALETTE_EVENT))}
    >
      <Icon name="search" size="medium" aria-hidden="true" />
      <span className="chat-search-button-label">Search</span>
      <kbd className="chat-search-kbd" aria-hidden="true">{SEARCH_KEYS}</kbd>
    </Button>
  );
}

/** The account at the sidebar's foot: a menu with Open Lab, Environments, Settings and How it works (and What's new), and Settings beside it. */
/** `phoneView`: where the menu's Phone view goes (mobile/chatLinks.ts); absent off a phone, and the item with it. */
export function AccountFoot({ openFullUi, phoneView, onShortcutHelp }: { openFullUi: () => void; phoneView?: string | null; onShortcutHelp?: () => void }) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const name = user?.displayName || user?.email || '';
  const whatsNew = useWhatsNewDialog('termag');
  const environmentsOn = useEnvironmentSelection();
  // The item's `?` hint works while the menu has focus too: the page-wide `?` ignores keys typed in menus.
  const [menuOpen, setMenuOpen] = React.useState(false);
  React.useEffect(() => {
    if (!menuOpen || !onShortcutHelp) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== '?' || e.repeat || e.isComposing) return;
      // The same rule as the page-wide `?` (ShortcutHelp.tsx): AltGr reports Ctrl and Alt for the plain character.
      if ((e.ctrlKey || e.metaKey || e.altKey) && !e.getModifierState('AltGraph')) return;
      e.preventDefault();
      setMenuOpen(false);
      onShortcutHelp();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [menuOpen, onShortcutHelp]);
  return (
    <AppRouter>
      <MenuTrigger isOpen={menuOpen} onOpenChange={setMenuOpen}>
        <Button variant="minimal" className="chat-account" aria-label="Account and Lab">
          <PersonAvatar userId={user?.id} size="small" className="chat-account-avatar" initials={accountInitials(name)} />
          <span className="chat-account-text">
            <span className="chat-account-name">{name}</span>
            {user?.displayName && user.email && <span className="chat-account-sub">{user.email}</span>}
          </span>
        </Button>
        <Popover placement="top start" className={`${LP_THEME} chat-menu-popover`}>
          <Menu onAction={key => {
            if (key === 'phone' && phoneView) { optBackIntoMobile(); navigate(phoneView); }
            else if (key === 'full') openFullUi();
            else if (key === 'settings') navigate(SETTINGS_HREF);
            else if (key === 'environments') navigate(ENVIRONMENTS_HREF);
            // An href here would go through the in-app router, which rewrites an absolute URL.
            else if (key === 'shortcuts') onShortcutHelp?.();
            else if (key === 'docs') globalThis.open(DOCS_SITE_URL, '_blank', 'noopener,noreferrer');
            // "N new to try early" under it: open on that tab.
            else if (key === 'whats-new') { if (whatsNew.tryEarlyUnseen > 0) whatsNew.openTab('try-early'); else whatsNew.open(); }
          }}>
            {phoneView && (
              <MenuItem id="phone" textValue="Phone view">
                <Icon name="device-mobile" size="medium" aria-hidden="true" />
                <Text slot="label">Phone view</Text>
                <Text slot="description">termag's app for phones</Text>
              </MenuItem>
            )}
            <MenuItem id="full" textValue="Open Lab">
              <Icon name="arrow-up-right" size="medium" aria-hidden="true" />
              <Text slot="label">Open Lab</Text>
              <Text slot="description">Open Lab; home always opens your sessions</Text>
            </MenuItem>
            {environmentsOn && (
              <MenuItem id="environments" textValue="Environments">
                <Icon name="package" size="medium" aria-hidden="true" />
                <Text slot="label">Environments</Text>
                <Text slot="description">Repositories and the box they need, shared</Text>
              </MenuItem>
            )}
            <MenuItem id="settings" textValue="Settings">
              <Icon name="gear-outline" size="medium" aria-hidden="true" />
              <Text slot="label">Settings</Text>
            </MenuItem>
            {onShortcutHelp && (
              <MenuItem id="shortcuts" textValue="Keyboard shortcuts" aria-keyshortcuts="?">
                <Icon name="keyboard" size="medium" aria-hidden="true" />
                <Text slot="label">Keyboard shortcuts</Text>
                <Keyboard>?</Keyboard>
              </MenuItem>
            )}
            {DOCS_SITE_URL && (
            <MenuItem id="docs" textValue="How it works">
              <Icon name="book-external-link" size="medium" aria-hidden="true" />
              <Text slot="label">How it works</Text>
              <Text slot="description">The docs site</Text>
            </MenuItem>
            )}
            {whatsNew.enabled && (
              <MenuItem id="whats-new" textValue="What's new">
                <Icon name="sparkles" size="medium" aria-hidden="true" />
                <Text slot="label">What's new</Text>
                {whatsNew.tryEarlyUnseen > 0 && <Text slot="description">{whatsNew.tryEarlyUnseen} new to try early</Text>}
              </MenuItem>
            )}
          </Menu>
        </Popover>
      </MenuTrigger>
      {whatsNew.dialog}
      <TooltipTrigger delay={300}>
        <LinkIconButton href={SETTINGS_HREF} icon="gear-outline" aria-label="Settings" variant="minimal" className="chat-settings-button" />
        <Tooltip placement="top" className={LP_THEME}>Settings</Tooltip>
      </TooltipTrigger>
    </AppRouter>
  );
}
