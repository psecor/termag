// Settings › Boxes, redesigned: your boxes, with
// Start for a stopped one and Keep running for one termag is about to park
// (decision 5: resizing and the disk are Environments'), where new sessions run,
// your dotfiles, and the way to Environments.
import React, { useCallback, useEffect, useState } from 'react';
import { Button, Disclosure, DisclosurePanel, Heading, Input, LinkButton, TextField } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { useAuth } from '../../../contexts/AuthContext';
import { useEnvironmentSelection } from '../../../hooks/useEnvironments';
import { FLAGS, useFlag } from '../../../flags';
import { instancesApi } from '../../../services/api';
import type { BoxPlacementPolicy, Instance } from '../../../types';
import { apiError } from '../AppearanceSection';
import { orgDefaultWords } from '../BoxPlacementSection';
import { dotfilesNotice } from '../dotfilesNotice';
import { boxLine, boxNote, boxState, shownStatus } from './boxRows';
import { ChoiceCards, SettingsCard, SettingsGroup, SettingsRow, Tag, type Choice } from './ui';

const PLACEMENTS: Choice<BoxPlacementPolicy>[] = [
  { value: 'reuse-first', title: 'Reuse one of my boxes', description: 'Starts quicker and shares what\'s already on the box.' },
  { value: 'fresh-first', title: 'A fresh box', description: 'A clean machine per session. Takes a minute to set up.' },
];

function YourBoxes() {
  const [boxes, setBoxes] = useState<Instance[] | null>(null);
  // A failed read of the list; cleared by the next read that works. The last good list stays on screen meanwhile.
  const [loadError, setLoadError] = useState('');
  // A failed Start or Keep running.
  const [error, setError] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  // Boxes started from here, and when: shown as starting until the list catches up (shownStatus).
  const [started, setStarted] = useState<Record<string, number>>({});
  const load = useCallback(() => instancesApi.list()
    .then(list => {
      setBoxes(list.filter(b => b.status !== 'terminated'));
      setLoadError('');
      // Once the list shows a started box moving, forget the mark, so a later stop shows at once.
      setStarted(prev => {
        const moving = new Set(list.filter(b => b.status !== 'stopped' && b.status !== 'hibernated').map(b => b.id));
        const kept = Object.entries(prev).filter(([id]) => !moving.has(id));
        return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
      });
    })
    .catch(err => { setBoxes(prev => prev ?? []); setLoadError(apiError(err, 'Could not load your boxes')); }), []);
  // Boxes start, park and wake on their own: read the list again every 15 s while the page shows.
  useEffect(() => {
    void load();
    const t = window.setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 15_000);
    return () => window.clearInterval(t);
  }, [load]);
  const act = async (box: Instance, what: 'start' | 'keep') => {
    setBusy(box.id); setError('');
    try {
      if (what === 'start') {
        await instancesApi.start(box.id);
        // Shown as starting at once, and while the list still says stopped, so Start can't be pressed twice.
        setStarted(prev => ({ ...prev, [box.id]: Date.now() }));
      } else await instancesApi.keepRunning(box.id);
      await load();
    } catch (err) {
      setError(apiError(err, what === 'start' ? `Could not start ${box.name}` : `Could not keep ${box.name} running`));
    } finally {
      setBusy(null);
    }
  };
  return (
    <SettingsGroup title="Your boxes" count={boxes && boxes.length > 0 ? boxes.length : undefined}>
      {(error || loadError) && <p className="sr-error" role="alert">{error || loadError}</p>}
      {boxes && boxes.length > 0 && (
        <SettingsCard>
          {boxes.map(b => {
            // What's shown: the list's box, or Starting for one just started here (its tag and its line agree).
            const shown = { ...b, status: shownStatus(b, started[b.id]) };
            const state = boxState(shown);
            return (
              <SettingsRow
                key={b.id}
                lead={<Icon name="package-outline" size="medium" />}
                title={<><code className="sr-box-name">{b.name}</code><Tag tone={state.tone}>{state.label}</Tag>{b.createdFor === 'ask' && <Tag>ask box</Tag>}</>}
                meta={boxLine(b)}
                actions={state.action === 'start'
                  ? <Button size="small" isDisabled={busy === b.id} onPress={() => void act(b, 'start')}>Start</Button>
                  : state.action === 'keep'
                    ? <Button size="small" isDisabled={busy === b.id} onPress={() => void act(b, 'keep')}>Keep running</Button>
                    : undefined}
              >
                {boxNote(shown) && <div className="sr-row-meta">{boxNote(shown)}</div>}
              </SettingsRow>
            );
          })}
        </SettingsCard>
      )}
      {boxes?.length === 0 && !loadError && <SettingsCard><SettingsRow title="No boxes yet" meta="A new session makes one when it needs it." /></SettingsCard>}
      <p className="sr-group-note">To resize a box or grow its disk, use Resize box in a session's menu (on a desktop) or the box's menu in Lab.</p>
    </SettingsGroup>
  );
}

function Placement() {
  const on = useFlag(FLAGS.boxPlacement, false);
  const { user, updatePreferences } = useAuth();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const org = user?.boxPlacementOrg;
  if (!on || !org) return null;
  const value: BoxPlacementPolicy = user?.boxPlacement ?? org;
  // null: follow the org's default again, wherever it goes later.
  const save = async (next: BoxPlacementPolicy | null) => {
    setBusy(true); setError('');
    try { await updatePreferences({ boxPlacement: next }); } catch { setError('Could not save that.'); } finally { setBusy(false); }
  };
  return (
    <SettingsGroup title="Where new sessions run" id="where-new-sessions-run">
      {error && <p className="sr-error" role="alert">{error}</p>}
      <ChoiceCards label="Where new sessions run" value={value} choices={PLACEMENTS} isDisabled={busy} onChange={v => void save(v)} />
      <p className="sr-status">
        When you don't pick a box. Your org's default is {orgDefaultWords(org)}.
        {user?.boxPlacement && <Button variant="minimal" size="small" isDisabled={busy} onPress={() => void save(null)}>Follow my org's default</Button>}
      </p>
    </SettingsGroup>
  );
}

function Dotfiles() {
  const { user, updateDotfilesRepoUrl } = useAuth();
  const saved = user?.dotfilesRepoUrl ?? '';
  const [draft, setDraft] = useState(saved);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const newBoxes = useFlag(FLAGS.onboardingRefresh, false);
  useEffect(() => { setDraft(saved); }, [saved]);
  const save = async (url: string | null) => {
    setBusy(true); setError(''); setNotice('');
    try {
      await updateDotfilesRepoUrl(url);
      setNotice(dotfilesNotice(url, newBoxes));
    } catch (err) {
      setError(apiError(err, 'Failed to save the dotfiles repository'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SettingsGroup title="Dotfiles" id="dotfiles">
      <SettingsCard>
        <div className="sr-row sr-row-col">
          <form className="sr-inline" onSubmit={e => { e.preventDefault(); if (!busy) void save(draft.trim() || null); }}>
            <TextField aria-label="Dotfiles repository" value={draft} onChange={setDraft} className="sr-grow sr-mono-field">
              <Input placeholder="https://github.com/owner/dotfiles" spellCheck={false} />
            </TextField>
            <Button type="submit" variant="primary" size="small" isDisabled={busy || draft.trim() === saved}>{busy ? 'Saving…' : 'Save'}</Button>
            {saved && <Button variant="minimal" size="small" isDisabled={busy} onPress={() => { setDraft(''); void save(null); }}>Clear</Button>}
          </form>
          {error && <p className="sr-error" role="alert">{error}</p>}
          {notice && <p className="sr-status" role="status">{notice}</p>}
          <p className="sr-row-meta">
            Applied to {newBoxes ? 'every new box of yours' : 'every box you claim from the warm pool'}, as GitHub Codespaces does. A private
            repo waits until you sign in to GitHub on the box with <code>gh auth login</code>; termag never uses a shared GitHub token for it.
          </p>
          <Disclosure className="sr-more">
            <Heading level={4}><Button slot="trigger" variant="minimal" size="small">How it's applied</Button></Heading>
            <DisclosurePanel>
              <ol className="sr-steps">
                <li>The first of <code>install.sh</code>, <code>install</code>, <code>bootstrap.sh</code>, <code>bootstrap</code>, <code>script/bootstrap</code>, <code>setup.sh</code>, <code>setup</code> or <code>script/setup</code> runs.</li>
                <li>With none, a chezmoi source directory is applied with <code>chezmoi init --apply</code>, each prompt taking its default.</li>
                <li>Otherwise every top-level dotfile (<code>.zshrc</code>, <code>.gitconfig</code>, <code>.config</code>) is symlinked into your home from <code>~/.dotfiles</code>; a file already there is kept.</li>
              </ol>
            </DisclosurePanel>
          </Disclosure>
        </div>
      </SettingsCard>
    </SettingsGroup>
  );
}

export function BoxesPanel() {
  // The same switch as every other Environments link: off, /environments goes nowhere.
  const environmentsOn = useEnvironmentSelection();
  return (
    <>
      <YourBoxes />
      <Placement />
      <Dotfiles />
      {environmentsOn && (
        <SettingsGroup title="Environments">
          <SettingsCard>
            <SettingsRow title="Environments" meta="What a box starts with: packages, services and setup."
              actions={<LinkButton href="/environments" size="small">Manage <Icon name="chevron-right" size="medium" aria-hidden="true" /></LinkButton>} />
          </SettingsCard>
        </SettingsGroup>
      )}
    </>
  );
}
