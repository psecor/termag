// The redesigned Settings page's frame, behind
// settings-redesign-enabled: Back to chat, the rail of sections with its
// search, the section on the right, a URL per section, and the keys (Esc back,
// j/k and Option+↓/↑ to flip sections, / to search). On a phone the rail is
// the first screen and a section drills in. This first step moves today's
// sections in unchanged; each is redesigned in a PR of its own.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useHref, useLocation, useNavigate } from 'react-router-dom';
import {
  Group, Heading, IconButton, Input, Link as LpLink, LinkButton, RouterProvider, SearchField,
} from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import '@launchpad-ui/tokens/fonts.css';
import { useAuth } from '../../../contexts/AuthContext';
import { FLAGS, useFlag } from '../../../flags';
import { LP_THEME } from '../../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../../launchpad/sprite';
import { AppRouter, accountInitials } from '../../chat/SidebarChrome';
import { settingsBackLink } from '../backLink';
import {
  SETTINGS_GROUPS, availableSections, filterSections, sectionHref, settingsTarget, shellKey, stepSection,
  type SettingsSection, type SettingsSectionId,
} from './sections';
import { SectionBody } from './SectionBody';
// The simple UI's LaunchPad palette (its first two rules also name .settings-shell).
import '../../chat/chrome.css';
import './settingsShell.css';
import { useUsageSeen } from '../../../usage/usageSeen';
import { PersonAvatar } from '../../../components/PersonAvatar';

/** An open dialog or menu owns Esc. React Aria's overlays stop it themselves; this covers the hand-rolled ones. */
function overlayOpen(): boolean {
  return !!document.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"], [role="menu"]');
}

export function SettingsShell() {
  const { user } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  // Usage needs usage-pace-enabled; Projects needs projects, and it's where a project's ⋯ › Project settings… opens
  // (ProjectsPanel.tsx).
  const usagePace = useFlag(FLAGS.usagePace, false);
  const demoVoice = useFlag(FLAGS.demoVoice, false);
  const userProjects = useFlag(FLAGS.userProjects, false);
  const spaces = useFlag(FLAGS.settingsSpaces, false);
  const idleCompaction = typeof user?.idleCompaction === 'boolean';
  const startInLab = typeof user?.startInLab === 'boolean';
  const sections = useMemo(() => availableSections({ usage: usagePace, projects: userProjects, spaces, idleCompaction, startInLab, demoVoice }), [usagePace, userProjects, spaces, idleCompaction, startInLab, demoVoice]);
  const target = settingsTarget(location.pathname, location.hash, sections, demoVoice);
  const shown: SettingsSection = sections.find(s => s.id === target.section) ?? sections[0];
  const back = settingsBackLink(location.search);
  const backLabel = back.to === '/labs' ? 'Back to Lab' : 'Back to chat';
  // The rail's links keep only Lab's ?from=labs, dropping /settings/mcp's ?server= and ?linked=.
  const hrefFor = (id: SettingsSectionId | null) => sectionHref(location.search, id);
  const [query, setQuery] = useState('');
  const matches = filterSections(sections, query);
  const paneRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => { void ensureLaunchPadSprite(); }, []);

  const go = useCallback((id: SettingsSectionId) => navigate(sectionHref(location.search, id), { replace: true }),
    [navigate, location.search]);

  // A section starts at its top; an old anchor (#briefing) scrolls to where it
  // moved once its section has loaded it.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    pane.scrollTop = 0;
    const anchor = target.anchor;
    if (!anchor) return;
    let tries = 0;
    const t = window.setInterval(() => {
      const el = document.getElementById(anchor);
      if (el || ++tries > 20) {
        window.clearInterval(t);
        el?.scrollIntoView?.({ block: 'start' });
      }
    }, 75);
    return () => window.clearInterval(t);
  }, [shown.id, target.anchor]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const k = shellKey(e);
      // An open dialog or menu owns the keys: leaving its section would drop what it holds.
      if (!k || overlayOpen()) return;
      if (k.kind === 'back') {
        e.preventDefault();
        navigate(back.to);
      } else if (k.kind === 'step') {
        e.preventDefault();
        go(stepSection(sections, shown.id, k.delta));
      } else {
        e.preventDefault();
        const input = searchRef.current;
        // On a phone inside a section the rail (and its search) is hidden: back to the rail first.
        if (input && input.offsetParent === null && target.section) {
          navigate(sectionHref(location.search, null), { replace: true });
          window.setTimeout(() => searchRef.current?.focus(), 0);
        } else input?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate, back.to, go, sections, shown.id, target.section, location.search]);

  const name = user?.displayName || user?.email || '';
  const usageSeen = useUsageSeen();
  const railItem = (s: SettingsSection) => (
    <li key={s.id}>
      <LpLink
        href={hrefFor(s.id)}
        className="settings-rail-item"
        aria-current={s.id === shown.id && target.section ? 'page' : undefined}
        data-shown={s.id === shown.id ? 'true' : undefined}
      >
        <Icon name={s.icon as never} size="medium" aria-hidden="true" />
        <span className="settings-rail-name">{s.name}</span>
        {s.id === 'usage' && !usageSeen && <span className="settings-rail-new">NEW<span className="sr-visually-hidden"> (new)</span></span>}
        <Icon name="chevron-right" size="small" aria-hidden="true" className="settings-rail-chevron" />
      </LpLink>
    </li>
  );

  return (
    <AppRouter>
      <div className={`settings-shell ${LP_THEME}`} data-drill={target.section ? 'section' : 'rail'}>
        <nav className="settings-rail" aria-label="Settings sections">
          <LinkButton href={back.to} className="settings-back" aria-keyshortcuts="Escape">
            <Icon name="arrow-left-thin" size="medium" aria-hidden="true" />
            <span>{backLabel}</span>
            <kbd className="settings-back-kbd" aria-hidden="true">Esc</kbd>
          </LinkButton>
          <Heading level={1} className="settings-title">Settings</Heading>
          <SearchField
            aria-label="Search settings"
            className="settings-search"
            value={query}
            onChange={setQuery}
            onClear={() => setQuery('')}
            onSubmit={() => { if (matches[0]) { go(matches[0].id); setQuery(''); } }}
          >
            <Group className="settings-search-group">
              <Icon name="search" size="small" aria-hidden="true" className="settings-search-icon" />
              <Input ref={searchRef} placeholder="Search settings" aria-keyshortcuts="/" />
              {query && <IconButton icon="cancel" size="small" variant="minimal" aria-label="Clear the search" />}
            </Group>
          </SearchField>
          {/* The rail swaps sections in place: its links replace the history entry, so Back leaves Settings. */}
          <RouterProvider navigate={to => navigate(to, { replace: true })} useHref={useHref}>
            {query.trim() ? (
              matches.length
                ? <ul className="settings-rail-list">{matches.map(railItem)}</ul>
                : <p className="settings-rail-empty">No setting matches “{query.trim()}”.</p>
            ) : SETTINGS_GROUPS.map(g => {
              const inGroup = sections.filter(s => s.group === g);
              if (!inGroup.length) return null;
              return (
                <div key={g} className="settings-rail-group" role="group" aria-labelledby={`settings-rail-${g}`}>
                  <div className="settings-rail-group-name" id={`settings-rail-${g}`}>{g}</div>
                  <ul className="settings-rail-list">{inGroup.map(railItem)}</ul>
                </div>
              );
            })}
          </RouterProvider>
          <div className="settings-rail-foot">
            <PersonAvatar userId={user?.id} size="small" initials={accountInitials(name)} />
            <span className="settings-rail-who">
              <span className="settings-rail-who-name">{name}</span>
              {user?.displayName && user.email && <span className="settings-rail-who-sub">{user.email}</span>}
            </span>
          </div>
        </nav>
        <main className="settings-pane" ref={paneRef} aria-labelledby="settings-section-h">
          <div className="settings-pane-inner settings-page">
            <RouterProvider navigate={to => navigate(to, { replace: true })} useHref={useHref}>
              <LinkButton href={hrefFor(null)} variant="minimal" size="small" className="settings-pane-back">
                <Icon name="chevron-left" size="small" aria-hidden="true" />
                Settings
              </LinkButton>
            </RouterProvider>
            <header className="settings-section-head">
              <Heading level={2} id="settings-section-h">{shown.name}</Heading>
              <p>{shown.description}</p>
            </header>
            <div className="settings-section-body">
              <SectionBody id={shown.id} />
            </div>
          </div>
        </main>
      </div>
    </AppRouter>
  );
}
