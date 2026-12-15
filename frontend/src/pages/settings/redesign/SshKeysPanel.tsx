// Settings › SSH keys, redesigned: your public
// keys with their fingerprints and Remove (a LaunchPad confirm), a field to add
// one, and the command to connect. The same API and rules as today's
// SshKeysSection (which the first-run wizard also uses, so it stays as it is):
// a private key is refused before it's sent, and a duplicate is checked by
// fingerprint.
import React, { useEffect, useRef, useState } from 'react';
import { Button, Input, TextField } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { instancesApi, sshKeysApi, type SshKeyInfo } from '../../../services/api';
import { recordProductEvent } from '../../../observability';
import { apiError } from '../AppearanceSection';
import { sshKeyNotice, type SshKeyNotice } from '../sshKeyNotice';
import { ConfirmModal } from './ConfirmModal';
import { SettingsCard, SettingsGroup, SettingsRow } from './ui';

/** A recognizable private-key paste (OpenSSH, PEM, SSH2): refused before it reaches state or the API. */
export function looksLikePrivateKey(value: string): boolean {
  return /^\s*(?:-----BEGIN [^-]*PRIVATE KEY-----|---- BEGIN SSH2 ENCRYPTED PRIVATE KEY ----)/i.test(value);
}

const added = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

export function SshKeysPanel() {
  const [keys, setKeys] = useState<SshKeyInfo[] | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);
  const [notice, setNotice] = useState<SshKeyNotice | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<SshKeyInfo | null>(null);
  const [boxName, setBoxName] = useState<string | null>(null);
  const mounted = useRef(true);
  // One change at a time: busy state lags a render, so two quick Adds would both run.
  const changing = useRef(false);
  // Set on every mount: StrictMode mounts twice, and a cleanup-only effect would leave it false.
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    sshKeysApi.list().then(k => { if (mounted.current) setKeys(k); }).catch(err => {
      if (mounted.current) { setKeys([]); setLoadFailed(true); setError(apiError(err, 'Failed to load SSH keys')); }
    });
    instancesApi.list().then(list => {
      // termag ssh reaches a running EC2 box over SSM; a parked or self-managed box can't be its target.
      const box = list.find(b => b.kind === 'ec2' && b.status === 'ready');
      if (mounted.current && box) setBoxName(box.name);
    }).catch(() => { /* the command reads without a name */ });
  }, []);

  // Each change waits for the running boxes to be rewritten, which can take a few seconds.
  const change = async (run: () => Promise<SshKeyNotice>, fallback: string) => {
    if (changing.current) return;
    changing.current = true;
    setBusy(true); setError(''); setNotice(null);
    try {
      const n = await run();
      if (mounted.current) setNotice(n);
    } catch (err) {
      if (mounted.current) setError(apiError(err, fallback));
    } finally {
      changing.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const add = () => {
    if (!draft.trim()) return;
    void change(async () => {
      try {
        const { boxes, ...key } = await sshKeysApi.add(draft.trim());
        recordProductEvent('sshkey.added', { 'termag.keyType': key.type, 'termag.boxesUpdated': boxes?.updated.length ?? 0 });
        setKeys(prev => [...(prev ?? []), key]);
        setDraft('');
        return sshKeyNotice('added', boxes);
      } catch (err) {
        const status = (err as { response?: { status?: number } })?.response?.status;
        const duplicate = /^Key (SHA256:[A-Za-z0-9+/]+) is already registered$/.exec(apiError(err, ''));
        if (status !== 409 || !duplicate) throw err;
        const saved = await sshKeysApi.list();
        if (!saved.some(k => k.fingerprint === duplicate[1])) throw err;
        setKeys(saved);
        setDraft('');
        return { text: 'Key is already registered.', warn: false };
      }
    }, 'Failed to add SSH key');
  };
  const edit = (value: string) => {
    if (looksLikePrivateKey(value)) {
      setDraft('');
      setError('That looks like a private key. Paste the public key from the .pub file instead.');
      return;
    }
    setDraft(value);
    setError('');
  };
  const remove = (key: SshKeyInfo) => {
    void change(async () => {
      const { boxes } = await sshKeysApi.remove(key.id);
      setKeys(prev => (prev ?? []).filter(k => k.id !== key.id));
      return sshKeyNotice('removed', boxes);
    }, 'Failed to remove SSH key');
  };
  const command = `termag ssh ${boxName ?? '<box>'}`;
  return (
    <>
      <SettingsGroup id="ssh-keys">
        {error && <p className="sr-error" role="alert">{error}</p>}
        {notice && <p className={notice.warn ? 'sr-error' : 'sr-status'} role="status">{notice.text}</p>}
        <SettingsCard>
          {keys?.map(k => (
            <SettingsRow key={k.id}
              lead={<Icon name="key" size="medium" />}
              title={k.comment || k.type}
              meta={<>{k.type} · {k.bits} bits · added {added.format(new Date(k.createdAt))}<br /><code>{k.fingerprint}</code></>}
              actions={<Button size="small" variant="minimal" isDisabled={busy} onPress={() => setConfirming(k)}>Remove</Button>}
            />
          ))}
          {keys?.length === 0 && !loadFailed && <SettingsRow title="No SSH keys yet" meta="Add a public key below to reach your boxes over SSH." />}
          <div className="sr-row sr-row-col">
            <form className="sr-inline" onSubmit={e => { e.preventDefault(); add(); }}>
              <TextField aria-label="Public key" value={draft} onChange={edit} className="sr-grow sr-mono-field">
                {/* Read-only while a change waits on the boxes, so a second key typed meanwhile isn't cleared with the first. */}
                <Input placeholder="paste the contents of ~/.ssh/id_ed25519.pub" spellCheck={false} autoComplete="off" readOnly={busy} />
              </TextField>
              <Button type="submit" variant="primary" size="small" isDisabled={busy || !draft.trim()}>{busy ? 'Saving…' : 'Add key'}</Button>
            </form>
            <p className="sr-row-meta">A private key is refused before it's sent. Keys added to a box's <code>~/.ssh/authorized_keys</code> by hand are left alone.</p>
          </div>
        </SettingsCard>
      </SettingsGroup>
      <SettingsGroup title="Connect" note="From your laptop, with the termag CLI signed in:">
        <SettingsCard>
          <SettingsRow title={<code className="sr-command">{command}</code>}
            actions={<Button size="small" variant="minimal" onPress={() => { void navigator.clipboard?.writeText(command); }}>
              <Icon name="copy-content" size="medium" aria-hidden="true" />Copy</Button>} />
        </SettingsCard>
      </SettingsGroup>
      {confirming && (
        <ConfirmModal title={<>Remove {confirming.comment || 'this key'}?</>}
          detail={<>termag takes <code>{confirming.fingerprint}</code> off every box you own, including running ones.</>}
          confirmLabel="Remove" destructive
          onConfirm={() => { const k = confirming; setConfirming(null); remove(k); }}
          onCancel={() => setConfirming(null)} />
      )}
    </>
  );
}
