// New session's project pill (under user-projects-enabled): "What are we
// doing in termag?", where termag is the project, not a repository. Its trigger is the sentence's underlined
// subject, the project's icon before its name. Its menu only picks: a search over the person's
// projects (their names and their repositories' names; an owner only when the search has a "/"), most
// recently active first, one line each with its repositories muted at the right, the picked one tinted with
// an accent bar and a check. Past 8 projects the list is Recent (5) then All projects A–Z. Archived projects
// show only when searched, in their own section, picking one restoring it. Nothing in the search makes a
// project: one that matches nothing says so and offers New project “…”, which opens New project's dialog
// (NewProjectDialog.tsx, through NewProjectHost.tsx) on that name, as the pinned New project… (⌥N) opens it
// blank. Adding a repository to a project is Project settings' (ProjectSettings.tsx), not this menu's. Archived
// and shared projects aren't offered to pick: GET /api/user-projects lists only the person's own. The parent
// holds the pick and whether the menu is open.
import React, { useEffect, useRef, useState } from 'react';
import '@launchpad-ui/tokens/index.css';
import {
  Autocomplete, Button, Dialog, DialogTrigger, Group, Header, Input, ListBox, ListBoxItem, ListBoxSection, Popover, Pressable, SearchField, Text,
} from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { userProjectsApi, type UserProjectView } from '../../services/api';
import { offeredProjects, projectRowRepos } from '../../chat/projectPick';
import { useNewProject } from './NewProjectHost';
import { glyphIconsOf, ProjectGlyph } from './ProjectGlyph';

/** The person's projects as New session reads them (chat/useUserProjectList.ts). */
export type ProjectsState =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'ready'; projects: UserProjectView[] };

/** The menu's New project “…” (nothing matched) row; an archived row's id prefix. */
export const NEW_NAMED = 'new-named';
const ARCHIVED = 'archived:';
const RECENT = 'recent:';

/** Past this many projects the list is Recent then All projects A–Z. */
export const SECTIONED_FROM = 9;
const RECENT_COUNT = 5;

/** The menu's shortcut: ⌥ on a Mac, Alt elsewhere, as the browser reports the key held. */
const ALT_KEY = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌥' : 'Alt+';

const repoNameOf = (repoKey: string) => repoKey.slice(repoKey.lastIndexOf('/') + 1);

/**
 * Whether a project matches the menu's search: its name, or one of its repositories' names. A repository's
 * owner counts only once the search has a "/", so "launch" doesn't match every example-org/… project.
 */
export function projectMatches(project: Pick<UserProjectView, 'name' | 'repos'>, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (project.name.toLowerCase().includes(q)) return true;
  return project.repos.some(r => (q.includes('/') ? r.repoKey : repoNameOf(r.repoKey)).toLowerCase().includes(q));
}

/** Best first: a name starting with the search, then one containing it, then a repository's. Stable otherwise. */
export function rankMatches<T extends Pick<UserProjectView, 'name'>>(projects: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  const rank = (p: T) => (p.name.toLowerCase().startsWith(q) ? 0 : p.name.toLowerCase().includes(q) ? 1 : 2);
  return projects.map((p, i) => ({ p, i })).sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i).map(x => x.p);
}

function apiFailure(err: unknown, fallback: string): string {
  return (err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? fallback;
}

/** A project's glyph at a size, with its chosen or found images. */
const glyphOf = (p: UserProjectView, size: number) => <ProjectGlyph repos={p.repos.map(r => r.repoKey)} size={size} icons={glyphIconsOf(p)} />;

export function ProjectPicker({ state, selected, onSelect, onCreated, open, onOpenChange, disabled = false }: {
  state: ProjectsState;
  /** The project New session starts in, or null ("Pick a project"). */
  selected: UserProjectView | null;
  onSelect: (project: UserProjectView) => void;
  /** Kept for callers; From a repository… is gone from the menu. */
  onFromRepository?: () => void;
  /** A project made (New project's dialog), restored or given a repository: the parent lists it, picks it and focuses the message. */
  onCreated: (project: UserProjectView, reason?: 'restored') => void;
  /** Kept for callers; adding a repository is Project settings' now. */
  multiRepo?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  disabled?: boolean;
}) {
  // The draft: kept when the menu closes (Esc, a click outside), dropped once a project is picked or made.
  const [query, setQuery] = useState('');
  // A refused or failed restore, said on the row it came from; ↵ retries.
  const [failure, setFailure] = useState<{ key: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const openNewProject = useNewProject();
  // One write at a time: ↵ reaches both React Aria's row and the menu's own handler.
  const writing = useRef(false);
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => { void ensureLaunchPadSprite(); }, []);

  const loading = state.kind === 'loading';
  const all = state.kind === 'ready' ? state.projects : [];
  const projects = offeredProjects(all);
  const typed = query.trim();
  const shown = typed ? rankMatches(projects.filter(p => projectMatches(p, typed)), typed) : projects;
  const archived = typed ? all.filter(p => p.archived && projectMatches(p, typed)) : [];
  const noMatch = typed !== '' && shown.length === 0 && archived.length === 0;
  const sectioned = !typed && projects.length >= SECTIONED_FROM;
  const recent = sectioned ? projects.slice(0, RECENT_COUNT) : [];
  const alphabetical = sectioned ? [...projects].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })) : [];
  const label = loading ? 'Loading projects…' : selected ? selected.name : 'Pick a project';

  function clearDraft() {
    setQuery('');
    setFailure(null);
  }
  async function restore(key: string, project: UserProjectView) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const restored = await userProjectsApi.update(project.id, { archived: false });
      clearDraft();
      onOpenChange(false);
      onCreated(restored, 'restored');
    } catch (err) {
      setFailure({ key, text: `${apiFailure(err, "Couldn't restore it")}. ↵ to try again` });
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  // New project's own dialog (NewProjectHost.tsx), on the name typed when nothing matched it; what it makes, or the
  // existing project it's told to pick instead, is picked here.
  function newProject(name?: string) {
    clearDraft();
    onOpenChange(false);
    openNewProject?.({ ...(name ? { name } : {}), onCreated, onPick: onSelect });
  }

  // React Aria reports an empty selection when the current row is explicitly picked again.
  function onSelectionChange(keys: 'all' | Set<React.Key>) {
    const raw = keys === 'all' ? null : [...keys][0] ?? null;
    const key = typeof raw === 'string' ? raw : raw == null ? null : String(raw);
    if (key === NEW_NAMED) { newProject(typed); return; }
    if (key?.startsWith(ARCHIVED)) {
      const project = archived.find(p => ARCHIVED + p.id === key);
      if (project) void restore(key, project);
      return;
    }
    const id = key?.startsWith(RECENT) ? key.slice(RECENT.length) : key;
    const project = projects.find(p => p.id === (id ?? selected?.id));
    clearDraft();
    onOpenChange(false);
    if (project) onSelect(project);
  }

  function onMenuKeyDownCapture(e: React.KeyboardEvent) {
    // Autocomplete re-dispatches the search's keys onto the list (virtual focus): those copies are React Aria's.
    if ((e.target as HTMLElement).closest?.('.chat-project-list') != null) return;
    // Esc closes the menu but keeps what was typed (the search would clear it first).
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onOpenChange(false); return; }
    // ↵ with nothing matching opens New project on the name; it never makes one here.
    if (e.key === 'Enter' && noMatch && !(e.target as HTMLElement).closest?.('.chat-project-actions, .chat-project-nomatch')) {
      e.preventDefault(); e.stopPropagation(); newProject(typed); return;
    }
    // ⌥N, by the key's position, as ⌥ changes the character a Mac types.
    if (e.altKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyN') { e.preventDefault(); e.stopPropagation(); newProject(noMatch ? typed : undefined); }
  }

  const rowNote = (key: string, normal: string | null) => (failure?.key === key ? failure.text : normal);
  const projectRow = (p: UserProjectView, key = p.id) => {
    const repos = projectRowRepos(p);
    return (
      <ListBoxItem key={key} id={key} textValue={p.name} className="chat-project-option">
        <span className="chat-project-glyph" aria-hidden="true">{glyphOf(p, 16)}</span>
        <Text slot="label">{p.name}</Text>
        {repos ? <Text slot="description">{repos}</Text> : null}
      </ListBoxItem>
    );
  };

  return (
    <div className="chat-compose-repo chat-project-pick">
      <DialogTrigger isOpen={open} onOpenChange={onOpenChange}>
        {/* termag's own trigger (the sentence's underlined subject, as the repository pill's), the project's icon before
            its name, pressed through LaunchPad's Pressable. */}
        <Pressable isDisabled={loading || disabled}>
          <button
            type="button"
            className="chat-compose-repo-btn chat-project-trigger"
            data-empty={selected ? undefined : ''}
            aria-label={selected ? `Project: ${selected.name}` : label}
            disabled={loading || disabled}
          >
            {selected ? <span className="chat-project-trigger-glyph" aria-hidden="true">{glyphOf(selected, 20)}</span> : null}
            <span className="chat-compose-repo-name">{label}</span>
          </button>
        </Pressable>
        <Popover placement="bottom start" className={`${LP_THEME} chat-menu-popover chat-project-popover`}>
          <Dialog aria-label="Projects" className="chat-project-dialog">
            {/* Only picks: the search and its list, with New project… pinned under them. */}
            <div className="chat-project-picker-menu" onKeyDownCapture={onMenuKeyDownCapture}>
            <Autocomplete inputValue={query} onInputChange={q => { setQuery(q); setFailure(null); }}>
              <SearchField aria-label="Search projects" autoFocus className={`${LP_THEME} chat-env-search chat-project-search`}>
                <Group className="chat-env-search-group">
                  <Icon name="search" size="medium" className="chat-env-search-icon" aria-hidden="true" />
                  <Input ref={searchRef} placeholder="Search projects" />
                </Group>
              </SearchField>
              {/* The best match is highlighted as you type (Autocomplete's virtual focus), so ↵ takes it. */}
              <ListBox
                aria-label="Projects"
                autoFocus="first"
                className="chat-project-list"
                selectionMode="single"
                // Sectioned, the pick is marked once, in Recent when it's there (it usually is: it's the most recent), so
                // the list opens at its top rather than scrolled down to the pick's A–Z row.
                selectedKeys={!selected ? [] : sectioned && recent.some(p => p.id === selected.id) ? [RECENT + selected.id] : [selected.id]}
                onSelectionChange={onSelectionChange}
                renderEmptyState={() => (noMatch ? (
                  <div className="chat-project-nomatch">
                    <p className="chat-project-nomatch-title">No project matches “{typed}”</p>
                    <p className="chat-project-nomatch-note">Check the spelling, or search by a repository's name.</p>
                    <Button size="small" onPress={() => newProject(typed)}>New project “{typed}”…</Button>
                  </div>
                ) : state.kind === 'ready' && projects.length === 0 && all.length > 0 ? (
                  <div className="chat-project-nomatch">
                    <p className="chat-project-nomatch-title">Your projects are all archived</p>
                    <p className="chat-project-nomatch-note">Search for one to restore it, or make a new one.</p>
                  </div>
                ) : state.kind === 'ready' && projects.length === 0 ? (
                  <div className="chat-project-nomatch">
                    <p className="chat-project-nomatch-title">No projects yet</p>
                    <p className="chat-project-nomatch-note">A project holds the repositories you work on, its sessions and its files.</p>
                  </div>
                ) : null)}
              >
                {sectioned ? (
                  <>
                    <ListBoxSection id="recent" className="chat-project-section">
                      <Header className="chat-project-section-head">Recent</Header>
                      {recent.map(p => projectRow(p, RECENT + p.id))}
                    </ListBoxSection>
                    <ListBoxSection id="all" className="chat-project-section">
                      <Header className="chat-project-section-head">All projects · {projects.length}</Header>
                      {alphabetical.map(p => projectRow(p))}
                    </ListBoxSection>
                  </>
                ) : shown.map(p => projectRow(p))}
                {archived.length > 0 ? (
                  <ListBoxSection id="archived" className="chat-project-section">
                    <Header className="chat-project-section-head">Archived</Header>
                    {archived.map(p => (
                      <ListBoxItem key={ARCHIVED + p.id} id={ARCHIVED + p.id} textValue={p.name} className="chat-project-option chat-project-archived" data-failed={failure?.key === ARCHIVED + p.id || undefined}>
                        <span className="chat-project-glyph" aria-hidden="true">{glyphOf(p, 16)}</span>
                        <Text slot="label">{p.name}</Text>
                        <Text slot="description">{rowNote(ARCHIVED + p.id, 'Restore and pick')}</Text>
                      </ListBoxItem>
                    ))}
                  </ListBoxSection>
                ) : null}
              </ListBox>
            </Autocomplete>
            {noMatch ? null : (
              <div className="chat-project-actions">
                <Button size="small" className="chat-project-action" onPress={() => newProject()}>
                  New project… <span className="chat-project-key" aria-hidden="true">{ALT_KEY}N</span>
                </Button>
                <span className="chat-project-keys" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> <kbd>↵</kbd> pick <kbd>esc</kbd></span>
              </div>
            )}
            </div>
          </Dialog>
        </Popover>
      </DialogTrigger>
    </div>
  );
}
