// New project (the design mock): its own dialog, opened only
// by New project, never by a search. Top to bottom it asks what defines a project: what it works on
// (repositories, or none), then its name. The name follows the repositories picked until the person types
// one, and is checked against their projects as they type. A pasted GitHub URL or owner/name is looked up
// with their GitHub connection before it can be added (GET /api/github/repos/:owner/:name), so a typo or a
// repository termag can't reach is caught here, not as a failed clone in the first session. Nothing touches
// a box: the first session picks one (Runs on: Auto) and clones there, inside the session. The draft is the
// host's (NewProjectHost.tsx), so Cancel, Esc or a click outside keeps it. All LaunchPad: Modal, Dialog,
// RadioGroup, Autocomplete with a SearchField and ListBox, TagGroup, TextField, Popover, Alert, Button.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, AlertText, Autocomplete, Button, ButtonGroup, Dialog, DialogTrigger, Group, Heading, IconButton, Input, Label, ListBox,
  ListBoxItem, Modal, ModalOverlay, Popover, ProgressBar, Radio, RadioGroup, SearchField, Tag, TagGroup, TagList, TextField,
} from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { LP_THEME } from '../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { githubReposApi, userProjectsApi, type ProjectIconCandidate, type UserProjectView } from '../../services/api';
import { listedRepo, pastedRepo, pickedReposBody, type PickedRepo } from '../../chat/projectPick';
import { useRepoCatalog, type CatalogEntry } from '../../chat/useRepoCatalog';
import {
  holderTag, holdersByRepo, nameIssueOf, pasteLookupFrom, PROJECT_NAME_MAX, repoRowsFor, suggestedProjectName,
  type NewProjectKind, type PasteLookup,
} from '../../chat/newProject';
import { effectivePick, pickSrc, ProjectIconPicker, useRepoIconCandidates, type IconPick } from './ProjectIconPicker';
import { ProjectGlyph } from './ProjectGlyph';
import './newProject.css';

/** Mirrors backend services/projectRepos.ts MULTI_REPO_MAX: what a project holds. */
const PROJECT_REPO_MAX = 8;
/** A pasted repository's row id. */
const PASTED = 'pasted';

/** What the dialog has been told so far: kept by the host across Cancel, Esc and a click outside. */
export interface NewProjectDraft {
  kind: NewProjectKind;
  query: string;
  picked: PickedRepo[];
  name: string;
  /** The person typed the name: it stops following the repositories. */
  nameEdited: boolean;
  iconPick: IconPick;
  iconUploads: ProjectIconCandidate[];
}

export function emptyDraft(over: Partial<NewProjectDraft> = {}): NewProjectDraft {
  return { kind: 'repos', query: '', picked: [], name: '', nameEdited: false, iconPick: { choice: 'auto' }, iconUploads: [], ...over };
}

/** A draft worth offering back: something picked or typed. */
export function draftHasContent(d: NewProjectDraft): boolean {
  return d.picked.length > 0 || (d.nameEdited && d.name.trim() !== '') || d.kind === 'empty';
}

function failureOf(err: unknown): { code?: string; field?: string; text: string | null; ssoUrl?: string | null } {
  const data = (err as { response?: { data?: { error?: string; code?: string; field?: string; ssoUrl?: string | null } } })?.response?.data;
  return { code: data?.code, field: data?.field, text: data?.error ?? null, ssoUrl: data?.ssoUrl };
}

export function NewProjectDialog({ draft, onDraftChange, restored = false, onStartOver, projects, multiRepo, onClose, onCreated, onPickExisting, onRestore }: {
  draft: NewProjectDraft;
  onDraftChange: (next: NewProjectDraft) => void;
  /** Reopened on a kept draft: says so, with Start over. */
  restored?: boolean;
  onStartOver: () => void;
  /** Every project of the person's, archived ones included: for the name's checks and the "in termag" tags. */
  projects: readonly UserProjectView[];
  /** multi-repo-projects-enabled: up to 8 repositories, else one. */
  multiRepo: boolean;
  onClose: () => void;
  onCreated: (project: UserProjectView) => void;
  /** The name is one of theirs already: pick that project instead. */
  onPickExisting: (project: UserProjectView) => void;
  /** The name is an archived project's: bring it back and pick it. */
  onRestore: (project: UserProjectView) => Promise<void>;
}) {
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  const catalog = useRepoCatalog(true);
  // Every change builds on the latest draft, not this render's: the icon picker's onUploaded then onChange (one
  // tick) must both land, or the upload is lost.
  const latest = useRef(draft);
  latest.current = draft;
  const change = (next: NewProjectDraft) => { latest.current = next; onDraftChange(next); };
  const set = (patch: Partial<NewProjectDraft>) => change({ ...latest.current, ...patch });
  const max = multiRepo ? PROJECT_REPO_MAX : 1;
  const repos = draft.kind === 'repos';
  const pickedKeys = draft.picked.map(r => r.fullName.toLowerCase());
  const iconRead = useRepoIconCandidates(repos ? pickedKeys : []);
  const holders = useMemo(() => holdersByRepo(projects), [projects]);

  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [iconBusy, setIconBusy] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [serverName, setServerName] = useState<string | null>(null);
  const [serverRepos, setServerRepos] = useState<string | null>(null);

  // A pasted repository that isn't listed is looked up a moment after typing stops. An owner/name that lists some
  // of theirs is a search, not a paste. A found one is kept for the dialog's life; a refusal is asked again on Try
  // again, or when the person comes back to the page (an SSO authorization in another tab, say).
  const pasted = repos ? pastedRepo(draft.query) : null;
  const listed = catalog.kind === 'ready' ? catalog.repos : [];
  const pastedListed = pasted ? listed.find(e => e.fullName.toLowerCase() === pasted.fullName.toLowerCase()) ?? null : null;
  const searched = repoRowsFor(listed, draft.query);
  const isUrl = /github\.com[/:]/i.test(draft.query);
  const pasteKey = pasted && !pastedListed && (isUrl || searched.length === 0) ? pasted.fullName.toLowerCase() : null;
  const found = useRef(new Map<string, PasteLookup>());
  const [lookup, setLookup] = useState<{ key: string; result: PasteLookup } | null>(null);
  const [retries, setRetries] = useState(0);
  useEffect(() => {
    if (!pasteKey || !pasted) return;
    if (found.current.has(pasteKey)) { setLookup({ key: pasteKey, result: found.current.get(pasteKey)! }); return; }
    const [owner, name] = pasted.fullName.split('/');
    let live = true;
    setLookup({ key: pasteKey, result: { kind: 'checking', fullName: pasted.fullName } });
    const t = setTimeout(() => {
      githubReposApi.lookup(owner, name)
        .then(repo => { const r = pasteLookupFrom(pasted.fullName, { ok: true, repo }); found.current.set(pasteKey, r); if (live) setLookup({ key: pasteKey, result: r }); })
        .catch(err => { const f = failureOf(err); if (live) setLookup({ key: pasteKey, result: pasteLookupFrom(pasted.fullName, { ok: false, code: f.code, error: f.text ?? undefined, ssoUrl: f.ssoUrl }) }); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [pasteKey, retries]); // eslint-disable-line react-hooks/exhaustive-deps
  const pasteRow: PasteLookup | null = pasteKey ? (lookup?.key === pasteKey ? lookup.result : { kind: 'checking', fullName: pasted!.fullName }) : null;
  const refused = pasteRow?.kind === 'refused';
  useEffect(() => {
    if (!refused) return;
    const again = () => setRetries(n => n + 1);
    window.addEventListener('focus', again);
    return () => window.removeEventListener('focus', again);
  }, [refused]);

  // The rows: a found paste on top, then theirs for the search (a pasted listed one is just its own row).
  const rows: CatalogEntry[] = pastedListed ? [pastedListed] : searched;
  const full = draft.picked.length >= max;
  const pickedSet = new Set(pickedKeys);

  // The person arrowed to a row since the last pick or edit: ↵ in an empty search is that row's, not Create.
  const arrowed = useRef(false);
  function pick(repo: PickedRepo) {
    arrowed.current = false;
    const key = repo.fullName.toLowerCase();
    let next: PickedRepo[];
    if (pickedSet.has(key)) next = draft.picked.filter(r => r.fullName.toLowerCase() !== key);
    else if (max === 1) next = [repo];
    else if (draft.picked.length < max) next = [...draft.picked, repo];
    else return;
    setServerRepos(null);
    // Picked by name: the search has done its job, so it clears for the next one.
    change({ ...latest.current, picked: next, query: pickedSet.has(key) ? draft.query : '', name: draft.nameEdited ? draft.name : suggestedProjectName(next) });
  }
  function unpick(keys: Set<React.Key>) {
    const next = draft.picked.filter(r => !keys.has(r.fullName));
    change({ ...latest.current, picked: next, name: draft.nameEdited ? draft.name : suggestedProjectName(next) });
  }
  // One key changes per press: whichever was added or dropped.
  const pasteFound = pasteRow?.kind === 'found' ? pasteRow.repo : null;
  const pastePicked = pasteFound != null && pickedSet.has(pasteFound.fullName.toLowerCase());
  const selected = [...draft.picked.filter(r => !(pastePicked && r.fullName.toLowerCase() === pasteFound!.fullName.toLowerCase())).map(r => r.fullName), ...(pastePicked ? [PASTED] : [])];
  function onRowsChange(keys: 'all' | Set<React.Key>) {
    if (keys === 'all') return;
    const now = new Set([...keys].map(String));
    const before = new Set(selected);
    const added = [...now].find(k => !before.has(k));
    const dropped = [...before].find(k => !now.has(k));
    const key = added ?? dropped;
    if (key === PASTED) { if (pasteFound) pick(pasteFound); return; }
    if (added) { const e = rows.find(r => r.fullName === added); if (e) pick(listedRepo(e)); return; }
    const r = draft.picked.find(x => x.fullName === dropped);
    if (r) pick(r);
  }

  const issue = nameIssueOf(projects, draft.name);
  const nameShown = submitted || issue?.kind === 'taken' || issue?.kind === 'archived';
  const needsRepo = submitted && repos && draft.picked.length === 0;

  async function create() {
    setSubmitted(true);
    if (busy || iconBusy) return;
    if (issue || (repos && draft.picked.length === 0)) return;
    setBusy(true); setFailure(null); setServerName(null); setServerRepos(null);
    try {
      const pickNow = effectivePick(pickedKeys, iconRead, draft.iconUploads, draft.iconPick);
      const made = await userProjectsApi.create({ name: draft.name.trim(), repos: repos ? pickedReposBody(draft.picked) : [] });
      let result = made;
      // The project stands either way: an icon that won't save leaves it Automatic (Change icon… is in its menu).
      if (pickNow.choice !== 'auto') {
        try {
          await userProjectsApi.setIcon(made.id, pickNow);
          result = { ...made, icon: { choice: pickNow.choice, emoji: pickNow.choice === 'emoji' ? pickNow.emoji : undefined, imageId: pickNow.choice === 'image' ? pickNow.iconId : null, src: pickSrc(iconRead, draft.iconUploads, pickNow) } };
        } catch { /* Automatic */ }
      }
      onCreated(result);
    } catch (err) {
      const f = failureOf(err);
      if (f.code === 'user_project_name_taken') setServerName(f.text ?? 'You already have a project with that name');
      else if (f.code === 'user_project_invalid' && f.field === 'repos') setServerRepos(f.text ?? "termag can't use one of those repositories");
      else if (f.code === 'user_project_invalid' && f.field === 'name') setServerName(f.text ?? 'Pick another name');
      else setFailure(f.text ?? "termag didn't answer");
    } finally {
      setBusy(false);
    }
  }

  const glyph = (
    <ProjectGlyph repos={repos ? pickedKeys : []} size={22}
      icons={draft.iconPick.choice === 'emoji' ? { emoji: draft.iconPick.emoji } : draft.iconPick.choice === 'image' ? { image: pickSrc(iconRead, draft.iconUploads, draft.iconPick) } : undefined} />
  );
  const footNote = !repos ? 'Your first session picks a box (Runs on: Auto) and starts in an empty folder.'
    : `Your first session picks a box (Runs on: Auto) and clones ${draft.picked.length > 1 ? 'them' : draft.picked.length ? 'it' : 'what you pick'} there, inside the session.`;

  return (
    <ModalOverlay isOpen isDismissable={!busy && !emojiOpen} onOpenChange={open => { if (!open && !busy && !emojiOpen) onClose(); }} className={LP_THEME}>
      <Modal size="medium" className="chat-np-modal">
        <Dialog className="chat-np-dialog">
          {/* ⌘↵ creates from anywhere in it; ↵ in the name (or an empty search) submits the form. */}
          <form className="chat-np-form" onSubmit={e => { e.preventDefault(); void create(); }}
            onKeyDownCapture={e => { if (!(e.target instanceof Element && e.target.closest('.pi-emoji-overlay')) && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); e.stopPropagation(); void create(); } }}>
            <div className="chat-np-head">
              <div className="chat-np-heading">
                <Heading slot="title" level={2} size="medium">New project</Heading>
                <p className="chat-np-sub">Choose what it works on, then name it. Nothing is cloned until you start a session.</p>
              </div>
              <IconButton icon="cancel" variant="minimal" size="small" aria-label="Close" onPress={onClose} isDisabled={busy} />
            </div>

            <div className="chat-np-body">
              {restored && (
                <Alert status="info" hideIcon actionsLayout="inline" className="chat-np-alert">
                  <AlertText><p>Picked up where you left off.</p></AlertText>
                  <ButtonGroup><Button size="small" variant="minimal" onPress={onStartOver}>Start over</Button></ButtonGroup>
                </Alert>
              )}
              {failure && (
                <Alert status="error" actionsLayout="inline" className="chat-np-alert">
                  <AlertText><p><strong>Couldn't create the project.</strong> {failure}. Nothing was made, and everything you picked is still here.</p></AlertText>
                  <ButtonGroup><Button size="small" onPress={() => void create()}>Try again</Button></ButtonGroup>
                </Alert>
              )}

              <RadioGroup aria-label="Start from" orientation="horizontal" value={draft.kind} className="chat-np-kinds"
                onChange={v => {
                  const kind = v as NewProjectKind;
                  setSubmitted(false);
                  change({ ...latest.current, kind, name: draft.nameEdited ? draft.name : kind === 'repos' ? suggestedProjectName(draft.picked) : '' });
                }}>
                <Radio value="repos" className="chat-np-kind">
                  <span className="chat-np-kind-text"><span className="chat-np-kind-title">Repositories</span><span className="chat-np-kind-note">Clone GitHub repositories into each session</span></span>
                </Radio>
                <Radio value="empty" className="chat-np-kind">
                  <span className="chat-np-kind-text"><span className="chat-np-kind-title">No repository</span><span className="chat-np-kind-note">An empty folder: docs, research, planning</span></span>
                </Radio>
              </RadioGroup>

              {repos ? (
                <div className="chat-np-repos">
                  <div className="chat-np-label"><span>Repositories</span><span className="chat-np-aside">{draft.picked.length ? `${draft.picked.length} of ${max}` : `up to ${max}`}</span></div>
                  {draft.picked.length > 0 && (
                    <TagGroup aria-label="Picked repositories" className="chat-np-chips" onRemove={unpick}>
                      <TagList>
                        {draft.picked.map(r => <Tag key={r.fullName} id={r.fullName} textValue={r.fullName}>{r.fullName.slice(r.fullName.indexOf('/') + 1)}</Tag>)}
                      </TagList>
                    </TagGroup>
                  )}
                  {/* ↵ in an empty search is Create, unless a row was arrowed to since the last pick or edit (its ↵ is the
                      row's). Taken here, in the capture phase, as RepoStep does: SearchField keeps ↵ from the form, and a row
                      picked by click stays virtually focused. */}
                  <div className="chat-np-search-wrap" onKeyDownCapture={e => {
                    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { arrowed.current = true; return; }
                    if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !draft.query.trim() && !arrowed.current
                      && (e.target as HTMLElement).tagName === 'INPUT') { e.preventDefault(); e.stopPropagation(); void create(); }
                  }}>
                  <Autocomplete inputValue={draft.query} onInputChange={q => { arrowed.current = false; set({ query: q }); }}>
                    <SearchField aria-label="Search your repositories, or paste a GitHub URL" autoFocus className={`${LP_THEME} chat-env-search chat-np-search`} data-invalid={needsRepo || serverRepos ? '' : undefined}>
                      <Group className="chat-env-search-group">
                        <Icon name="search" size="medium" className="chat-env-search-icon" aria-hidden="true" />
                        <Input placeholder="Search your repositories, or paste a GitHub URL"
                          onKeyDown={e => { if (e.key === 'Backspace' && !draft.query && draft.picked.length) { e.preventDefault(); unpick(new Set([draft.picked[draft.picked.length - 1].fullName])); } }} />
                      </Group>
                    </SearchField>
                    <ListBox aria-label="Your repositories" autoFocus={draft.query.trim() ? 'first' : undefined} className="chat-np-list" selectionMode={max === 1 ? 'single' : 'multiple'}
                      selectedKeys={selected}
                      disabledKeys={full && max > 1 ? [...rows.filter(r => !pickedSet.has(r.fullName.toLowerCase())).map(r => r.fullName), ...(pasteFound && !pastePicked ? [PASTED] : [])] : []}
                      onSelectionChange={onRowsChange}
                      renderEmptyState={() => (
                        // A pasted repository being checked, or one that can't be added, is the list's message, not a row to tick.
                        pasteRow?.kind === 'checking' ? (
                          <div className="chat-np-empty chat-np-paste-note" role="status"><ProgressBar aria-label="Checking" isIndeterminate variant="spinner" className="chat-np-spin" />
                            <span>Checking {pasteRow.fullName}…<span className="chat-np-paste-sub">Looking it up with your GitHub connection.</span></span></div>
                        ) : pasteRow?.kind === 'refused' ? (
                          <div className="chat-np-empty chat-np-paste-note chat-np-paste-refused" role="alert"><Icon name="warning" size="medium" className="chat-np-warn" aria-hidden="true" />
                            <span>{pasteRow.text}{pasteRow.ssoUrl ? <> <a href={pasteRow.ssoUrl} target="_blank" rel="noreferrer">Authorize it</a></> : null}{' '}
                              <Button size="small" variant="minimal" className="chat-np-inline" onPress={() => setRetries(n => n + 1)}>Try again</Button></span></div>
                        ) : (
                        <div className="chat-np-empty">
                          {catalog.kind === 'loading' ? 'Loading your repositories…'
                            : catalog.kind === 'failed' ? <>Couldn't load your repositories. <Button size="small" variant="minimal" onPress={catalog.retry}>Try again</Button><br /><span className="chat-np-muted">You can still paste a GitHub URL above.</span></>
                            : draft.query.trim() ? <>No repository of yours matches “{draft.query.trim()}”.<br /><span className="chat-np-muted">Paste its GitHub URL to add one termag can reach.</span></>
                            : 'No repositories on this GitHub account. Paste a URL to add one.'}
                        </div>
                        )
                      )}>
                      {[
                        ...(pasteFound ? [(
                          <ListBoxItem key={PASTED} id={PASTED} textValue={pasteFound.fullName} className="chat-np-row chat-np-paste">
                            <span className="chat-np-paste-body"><span><span className="chat-np-owner">{pasteFound.fullName.split('/')[0]}/</span><span className="chat-np-repo">{pasteFound.fullName.split('/')[1]}</span>
                              <span className="chat-np-paste-sub">Found on GitHub{pasteRow?.kind === 'found' && pasteRow.private ? ' · private' : ''} · ↵ adds it</span></span></span>
                          </ListBoxItem>
                        )] : []),
                        ...rows.map(e => {
                          const tag = holderTag(holders.get(e.fullName.toLowerCase()));
                          const slash = e.fullName.indexOf('/');
                          return (
                            <ListBoxItem key={e.fullName} id={e.fullName} textValue={e.fullName} className="chat-np-row">
                              <span className="chat-np-row-name"><span className="chat-np-owner">{e.fullName.slice(0, slash + 1)}</span><span className="chat-np-repo">{e.fullName.slice(slash + 1)}</span></span>
                              <span className="chat-np-row-end">
                                {tag && <span className="chat-np-tag">{tag}</span>}
                                {e.private && <Icon name="lock" size="medium" className="chat-np-lock" aria-label="private" />}
                              </span>
                            </ListBoxItem>
                          );
                        }),
                      ]}
                    </ListBox>
                  </Autocomplete>
                  </div>
                  {needsRepo ? <p className="chat-np-error" role="alert">Pick at least one repository, or choose No repository.</p>
                    : serverRepos ? <p className="chat-np-error" role="alert">{serverRepos}</p>
                    : full && max > 1 ? <p className="chat-np-help">{PROJECT_REPO_MAX} is the most a project holds. Remove one to pick another.</p>
                    : draft.picked.length > 1 ? <p className="chat-np-help">Each session clones all of them, side by side. The first names the session's folder.</p>
                    : null}
                </div>
              ) : (
                <Alert status="info" className="chat-np-alert">
                  <AlertText><p>Sessions start in an empty folder. You can add a repository later; new sessions clone it.</p></AlertText>
                </Alert>
              )}

              <div className="chat-np-name">
                <div className="chat-np-label"><span>Name</span></div>
                <div className="chat-np-name-row">
                  <DialogTrigger>
                    <Button variant="minimal" className="chat-np-icon-btn" aria-label="Project icon">{glyph}</Button>
                    <Popover placement="bottom start" className={`${LP_THEME} chat-menu-popover chat-np-icon-popover`}>
                      <Dialog aria-label="Project icon" className="chat-np-icon-dialog">
                        <ProjectIconPicker repoKeys={repos ? pickedKeys : []} read={iconRead} value={draft.iconPick} onChange={p => set({ iconPick: p })} size={18}
                          uploads={draft.iconUploads} onUploaded={u => set({ iconUploads: [...draft.iconUploads.filter(x => x.id !== u.id), u] })}
                          onBusyChange={setIconBusy} onEmojiOpenChange={setEmojiOpen} />
                      </Dialog>
                    </Popover>
                  </DialogTrigger>
                  <TextField aria-label="Name" value={draft.name} maxLength={PROJECT_NAME_MAX} validationBehavior="aria" className="chat-np-name-field"
                    isInvalid={(nameShown && issue != null) || serverName != null}
                    onChange={v => { setServerName(null); change({ ...latest.current, name: v, nameEdited: v.trim() !== '' && v !== suggestedProjectName(draft.picked) }); }}
                    autoFocus={draft.kind === 'empty'}>
                    <Label className="chat-sr">Name</Label>
                    <Input spellCheck={false} placeholder={repos && !draft.picked.length ? 'Pick a repository, or type a name' : 'Project name'} />
                  </TextField>
                </div>
                {serverName ? <p className="chat-np-error" role="alert">{serverName}</p>
                  : nameShown && issue?.kind === 'taken' ? (
                    <p className="chat-np-error" role="alert">You already have a project called {issue.project.name}.{' '}
                      <Button variant="minimal" size="small" className="chat-np-inline" onPress={() => onPickExisting(issue.project)}>Pick {issue.project.name} instead</Button> or choose another name.</p>
                  ) : nameShown && issue?.kind === 'archived' ? (
                    <p className="chat-np-error" role="alert">An archived project is called {issue.project.name}.{' '}
                      <Button variant="minimal" size="small" className="chat-np-inline" onPress={() => { onRestore(issue.project).catch(err => setFailure(failureOf(err).text ?? "Couldn't restore it")); }}>Restore it</Button> or choose another name.</p>
                  ) : submitted && issue?.kind === 'empty' && !needsRepo ? <p className="chat-np-error" role="alert">Give the project a name.</p>
                  : !draft.nameEdited && draft.picked.length > 0 && repos ? <p className="chat-np-help">Named after its {draft.picked.length > 1 ? 'repositories' : 'repository'}. Type to change it.</p>
                  : !repos && !draft.name ? <p className="chat-np-help">What you'll call it in the sidebar, like “Release notes” or “Q4 planning”.</p>
                  : null}
              </div>
            </div>

            <div className="chat-np-foot">
              <p className="chat-np-foot-note"><Icon name="device-server" size="medium" aria-hidden="true" />{footNote}</p>
              <ButtonGroup className="chat-np-buttons">
                <Button variant="minimal" onPress={onClose} isDisabled={busy}>Cancel</Button>
                <Button variant="primary" type="submit" isDisabled={busy || iconBusy}>{busy ? 'Creating…' : 'Create project'}</Button>
              </ButtonGroup>
            </div>
          </form>
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
