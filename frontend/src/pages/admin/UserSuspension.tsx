// Admin > Users: suspend the selected users, and lift or purge one (backend
// services/suspension.ts, routes/admin/userSuspension.ts). Built from LaunchPad:
// the filter is a Select, the actions are Buttons, the confirmations are Modals.
import React, { useState } from 'react';
import { Button, ButtonGroup, Dialog, Heading, Label, ListBox, ListBoxItem, Modal, ModalOverlay, Popover, Select, SelectValue, Tag, TagGroup, TagList, Text, TextField, Input, TextArea } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { adminApi, type AdminUser, type AdminUserDetail, type SuspendUsersResult, type PurgeResult } from '../../services/adminApi';
import { LP_THEME } from '../../launchpad/theme';
import { ensureLaunchPadSprite } from '../../launchpad/sprite';
import { OKTA_FILTERS, SUSPEND_MAX_USERS, SUSPEND_REASON_MAX, purgeTypedMatches, suspendReady, suspendedByOkta, type OktaFilterId } from '../../utils/userSuspension';
import { fmtAgo } from './shared';

const errorText = (e: unknown): string =>
  (e as { response?: { data?: { error?: string } } }).response?.data?.error ?? (e as Error).message;

/** "Okta" next to a suspension Okta's SCIM provisioning set: a static LaunchPad Tag (it lives in a TagGroup). */
export function OktaTag() {
  void ensureLaunchPadSprite();
  return (
    <span className={LP_THEME}>
      <TagGroup aria-label="suspended by Okta"><TagList><Tag id="okta" size="small" variant="info">Okta (SCIM)</Tag></TagList></TagGroup>
    </span>
  );
}

/** Filter by last Okta sign-in, and Suspend for the users ticked in the table. */
export function UsersSuspendBar({ filter, onFilter, selected, onClearSelection, onChanged }: {
  filter: OktaFilterId; onFilter: (f: OktaFilterId) => void;
  selected: AdminUser[]; onClearSelection: () => void; onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  void ensureLaunchPadSprite();
  return (
    <div className={`${LP_THEME} admin-suspend-bar`}>
      <Select aria-label="Last Okta sign-in filter" selectedKey={filter} onSelectionChange={k => onFilter(String(k) as OktaFilterId)} className="admin-suspend-filter">
        <Label className="admin-suspend-filter-label">Last Okta sign-in</Label>
        <Button size="small"><SelectValue /><Icon name="chevron-down" size="medium" aria-hidden="true" /></Button>
        <Popover className={LP_THEME}>
          <ListBox>
            {OKTA_FILTERS.map(f => <ListBoxItem key={f.id} id={f.id} textValue={f.label}>{f.label}</ListBoxItem>)}
          </ListBox>
        </Popover>
      </Select>
      <span className="admin-suspend-spacer" />
      {selected.length > 0 && <span className="usage-dim" role="status">{selected.length} selected</span>}
      {selected.length > 0 && <Button variant="minimal" size="small" onPress={onClearSelection}>Clear</Button>}
      <Button variant="destructive" size="small" isDisabled={selected.length === 0} onPress={() => setOpen(true)}>
        Suspend{selected.length ? ` ${selected.length}` : ''}…
      </Button>
      {open && <SuspendDialog users={selected} onClose={() => setOpen(false)} onDone={() => { setOpen(false); onClearSelection(); onChanged(); }} />}
    </div>
  );
}

function StepList({ steps }: { steps: Array<{ step: string; outcome: string; detail: string }> }) {
  return (
    <ul className="admin-suspend-steps">
      {steps.map(s => <li key={s.step}><b>{s.step}</b> <span className={s.outcome === 'failed' ? 'admin-bad' : 'usage-dim'}>{s.outcome}</span> · {s.detail}</li>)}
    </ul>
  );
}

/** The confirm dialog: lists every user it will suspend, asks why, and shows what each step did. */
export function SuspendDialog({ users, onClose, onDone }: { users: Array<Pick<AdminUser, 'id' | 'email' | 'unixUsername'>>; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SuspendUsersResult | null>(null);
  const send = async () => {
    setBusy(true); setError(null);
    try { setResult(await adminApi.suspendUsers(users.map(u => u.id), reason.trim())); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <ModalOverlay isOpen isDismissable={!busy} onOpenChange={o => { if (!o && !busy) (result ? onDone : onClose)(); }} className={`admin-suspend-layer ${LP_THEME}`}>
      <Modal size="small">
        <Dialog role="alertdialog" className="admin-suspend-dialog">
          <Heading slot="title" level={2} size="medium">{result ? 'Suspended' : `Suspend ${users.length} user${users.length === 1 ? '' : 's'}?`}</Heading>
          {!result ? (
            <form onSubmit={e => { e.preventDefault(); if (suspendReady(users.length, reason) && !busy) void send(); }}>
              <Text elementType="p" slot="subtitle">
                They are signed out at once and refused everywhere: sign-in, the CLI, boxes&apos; tokens, the gateways and the brokers.
                Their boxes are stopped and nothing is deleted. You can lift the suspension later.
              </Text>
              <ul className="admin-suspend-list" aria-label="users to suspend">
                {users.map(u => <li key={u.id}><b>{u.unixUsername}</b> <span className="usage-dim">{u.email}</span></li>)}
              </ul>
              <TextField value={reason} onChange={setReason} isDisabled={busy} maxLength={SUSPEND_REASON_MAX} autoFocus>
                <Label>Reason</Label>
                <TextArea rows={2} placeholder="Why (kept with the suspension)" />
              </TextField>
              {users.length > SUSPEND_MAX_USERS && <div className="admin-bad" role="alert">At most {SUSPEND_MAX_USERS} users can be suspended at a time; deselect {users.length - SUSPEND_MAX_USERS}.</div>}
              {error && <div className="admin-bad" role="alert">{error}</div>}
              <ButtonGroup className="admin-suspend-buttons">
                <Button variant="minimal" isDisabled={busy} onPress={onClose}>Cancel</Button>
                <Button variant="destructive" type="submit" isDisabled={busy || !suspendReady(users.length, reason)}>{busy ? 'Suspending…' : 'Suspend'}</Button>
              </ButtonGroup>
            </form>
          ) : (
            <>
              <ul className="admin-suspend-list" aria-label="suspension results">
                {result.results.map(r => (
                  <li key={r.userId}>
                    <b>{r.email ?? r.userId}</b> {r.ok ? <span className="usage-dim">suspended</span> : <span className="admin-bad">{r.error}</span>}
                    {r.steps && <StepList steps={r.steps} />}
                  </li>
                ))}
              </ul>
              <ButtonGroup className="admin-suspend-buttons"><Button variant="primary" autoFocus onPress={onDone}>Done</Button></ButtonGroup>
            </>
          )}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}

/** The user detail's suspension section: its state, Suspend for one user, Lift, and Purge once suspended. */
export function UserSuspensionCard({ user, now, onChanged }: { user: AdminUserDetail; now: number; onChanged: () => void }) {
  const [suspend, setSuspend] = useState(false);
  const [purge, setPurge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  void ensureLaunchPadSprite();
  const lift = async () => {
    setBusy(true); setErr(null);
    try { await adminApi.liftSuspension(user.id); onChanged(); } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const s = user.suspended;
  return (
    <div className={`${LP_THEME} admin-suspend-card`}>
      <div className="dash-section-title" style={{ marginTop: 8 }}>access</div>
      {s ? (
        <>
          <div className="admin-bad">
            Suspended {fmtAgo(s.at, now)}{s.reason ? ` · ${s.reason}` : ''}{s.by && !suspendedByOkta(s) ? ` · by ${s.by}` : ''} {suspendedByOkta(s) && <OktaTag />}
          </div>
          {suspendedByOkta(s) && <div className="usage-dim">Okta suspended this when it deprovisioned them, and lifts it if they are assigned again. A suspension you set is never lifted by Okta.</div>}
          <ButtonGroup>
            <Button size="small" isDisabled={busy} onPress={() => void lift()}>Lift suspension</Button>
            <Button size="small" variant="destructive" isDisabled={busy} onPress={() => setPurge(true)}>Purge…</Button>
          </ButtonGroup>
        </>
      ) : (
        <ButtonGroup>
          <Button size="small" variant="destructive" onPress={() => setSuspend(true)}>Suspend…</Button>
          <span className="usage-dim">last Okta sign-in {fmtAgo(user.lastOktaSignInAt, now)}</span>
        </ButtonGroup>
      )}
      {err && <div className="admin-bad" role="alert">{err}</div>}
      {suspend && <SuspendDialog users={[user]} onClose={() => setSuspend(false)} onDone={() => { setSuspend(false); onChanged(); }} />}
      {purge && <PurgeDialog user={user} onClose={() => setPurge(false)} onDone={() => { setPurge(false); onChanged(); }} />}
    </div>
  );
}

/** Purge asks for the user's email, typed: it deletes their MCP connectors and stored credentials and terminates their boxes. */
export function PurgeDialog({ user, onClose, onDone }: { user: Pick<AdminUser, 'id' | 'email' | 'unixUsername'>; onClose: () => void; onDone: () => void }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<PurgeResult | null>(null);
  const send = async () => {
    setBusy(true); setError(null);
    try { setResult(await adminApi.purgeUser(user.id, typed.trim())); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <ModalOverlay isOpen isDismissable={!busy} onOpenChange={o => { if (!o && !busy) (result ? onDone : onClose)(); }} className={`admin-suspend-layer ${LP_THEME}`}>
      <Modal size="small">
        <Dialog role="alertdialog" className="admin-suspend-dialog">
          <Heading slot="title" level={2} size="medium">{result ? 'Purged' : `Purge ${user.unixUsername}?`}</Heading>
          {!result ? (
            <form onSubmit={e => { e.preventDefault(); if (purgeTypedMatches(user.email, typed) && !busy) void send(); }}>
              <Text elementType="p" slot="subtitle">
                This cannot be undone. It deletes their MCP connectors (revoking them upstream, Slack included) and their stored GitHub and
                Fireworks credentials, and terminates their boxes. They stay suspended.
              </Text>
              <TextField value={typed} onChange={setTyped} isDisabled={busy} autoFocus>
                <Label>Type <b>{user.email}</b> to confirm</Label>
                <Input autoComplete="off" />
              </TextField>
              {error && <div className="admin-bad" role="alert">{error}</div>}
              <ButtonGroup className="admin-suspend-buttons">
                <Button variant="minimal" isDisabled={busy} onPress={onClose}>Cancel</Button>
                <Button variant="destructive" type="submit" isDisabled={busy || !purgeTypedMatches(user.email, typed)}>{busy ? 'Purging…' : 'Purge'}</Button>
              </ButtonGroup>
            </form>
          ) : (
            <>
              <StepList steps={result.steps} />
              <ButtonGroup className="admin-suspend-buttons"><Button variant="primary" autoFocus onPress={onDone}>Done</Button></ButtonGroup>
            </>
          )}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}
