// Settings › Linked accounts, redesigned: the
// accounts termag uses for every box you own, with the tokens kept on the
// orchestrator. GitHub (its state, its organizations, Re-check, Replace token,
// Disconnect), Claude through the termag gateway, and Fireworks and the Vercel
// AI Gateway (today's FireworksCredential and VercelCredential, in cards). The same API as CredentialsSection.
import React, { useEffect, useRef, useState } from 'react';
import { Button, Disclosure, DisclosurePanel, Heading, Input, Switch, TextField } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { credentialsApi, type CredentialsStatus } from '../../../services/api';
import { gateArmed } from '../../../boxGate';
import { apiError } from '../AppearanceSection';
import { FireworksCredential } from '../FireworksCredential';
import { VercelCredential } from '../VercelCredential';
import { githubOrgLine } from '../githubOrgCopy';
import { ConfirmModal } from './ConfirmModal';
import { SettingsCard, SettingsGroup, SettingsRow, Tag } from './ui';

const when = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function GitHub({ status, onChanged, onError }: { status: CredentialsStatus['github']; onChanged: () => Promise<void>; onError: (m: string) => void }) {
  const [token, setToken] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const inflight = useRef(false);
  const run = async (what: () => Promise<unknown>, fallback: string) => {
    if (inflight.current) return;
    inflight.current = true; setBusy(true); onError('');
    try { await what(); await onChanged(); } catch (err) { onError(apiError(err, fallback)); } finally { inflight.current = false; setBusy(false); }
  };
  const connected = status.available ? status.connected : null;
  const showField = status.available && (!connected || replacing);
  const orgs = Object.entries(connected?.orgs ?? {});
  return (
    <SettingsCard>
      <SettingsRow
        lead={<Icon name="code" size="medium" />}
        title={<>GitHub {!status.available ? <Tag>Not available here</Tag> : connected ? <Tag tone="ok">Connected</Tag> : <Tag tone="warn">Not connected</Tag>}</>}
        meta={!status.available
          ? <>Not set up on this orchestrator: sign each box in with <code>gh auth login</code> in its ctrl pane.</>
          : connected
            ? <>Token <code>{connected.label}</code> · saved {when.format(new Date(connected.updatedAt))}{gateArmed(status.boxGate) ? ' · a stored token is required to add boxes' : ''}</>
            : <>Paste the output of <code>gh auth token</code> from your laptop.{gateArmed(status.boxGate) ? ' A stored token is required to add boxes.' : ''}</>}
        actions={connected ? <>
          <Button size="small" isDisabled={busy} onPress={() => void run(() => credentialsApi.recheckGithub(), 'Could not re-check GitHub')}>Re-check</Button>
          <Button size="small" variant="minimal" isDisabled={busy} onPress={() => setReplacing(r => !r)}>{replacing ? 'Cancel' : 'Replace token'}</Button>
          <Button size="small" variant="minimal" isDisabled={busy} onPress={() => setConfirming(true)}>Disconnect</Button>
        </> : undefined}
      />
      {orgs.length > 0 && (
        <SettingsRow title="Organizations" meta={
          <span className="sr-chips">
            {orgs.map(([org, access]) => <Tag key={org} tone={access.status === 'ok' ? 'ok' : 'warn'}>{org}</Tag>)}
          </span>
        }>
          {/* What's wrong with an org is a sentence (and maybe the SSO link): a wrapping line under the chips, as today's hint was, not a chip. */}
          {orgs.filter(([, access]) => access.status !== 'ok').map(([org, access]) => {
            const line = githubOrgLine(org, access);
            return <p key={org} className="sr-org-note">{line.href ? <a href={line.href} rel="noreferrer">{line.text}</a> : line.text}</p>;
          })}
        </SettingsRow>
      )}
      {showField && (
        <div className="sr-row sr-row-col">
          <form className="sr-inline" onSubmit={e => {
            e.preventDefault();
            if (!token.trim()) return;
            void run(async () => { await credentialsApi.connectGithub(token.trim()); setToken(''); setReplacing(false); }, 'Could not connect GitHub');
          }}>
            <TextField aria-label="GitHub token" value={token} onChange={setToken} className="sr-grow sr-mono-field">
              <Input type="password" autoComplete="off" placeholder="paste the output of gh auth token" />
            </TextField>
            <Button type="submit" variant="primary" size="small" isDisabled={busy || !token.trim()}>{busy ? 'Saving…' : 'Save'}</Button>
          </form>
        </div>
      )}
      {status.available && (
        <div className="sr-row sr-row-col">
          <Disclosure className="sr-more">
            <Heading level={4}><Button slot="trigger" variant="minimal" size="small">Scopes, and where the token lives</Button></Heading>
            <DisclosurePanel>
              <ul className="sr-steps">
                <li>It needs the <code>repo</code> and <code>read:org</code> scopes.</li>
                <li><code>workflow</code> is optional: it lets agents push changes to <code>.github/workflows</code>. To add it, run <code>gh auth refresh -h github.com -s workflow</code> on your laptop, then paste <code>gh auth token</code> with Replace token.</li>
                <li>The token stays on the orchestrator: your boxes' git and <code>gh</code> reach GitHub through it, and no GitHub key or token is put on a box.</li>
                <li>Disconnecting deletes it here, but encrypted backups keep it until they expire: to end the token, revoke it on GitHub.</li>
              </ul>
            </DisclosurePanel>
          </Disclosure>
        </div>
      )}
      {confirming && (
        <ConfirmModal title="Disconnect GitHub?" detail="Your boxes lose GitHub until you paste a token again. To end the token itself, revoke it on GitHub."
          confirmLabel="Disconnect" destructive
          onConfirm={() => { setConfirming(false); void run(() => credentialsApi.disconnectGithub(), 'Could not disconnect GitHub'); }}
          onCancel={() => setConfirming(false)} />
      )}
    </SettingsCard>
  );
}

export function LinkedAccountsPanel() {
  const [status, setStatus] = useState<CredentialsStatus | null>(null);
  const [error, setError] = useState('');
  const [gatewayBusy, setGatewayBusy] = useState(false);
  const load = () => credentialsApi.get().then(setStatus).catch(err => setError(apiError(err, 'Could not load your accounts')));
  useEffect(() => { void load(); }, []);
  const setGateway = async (enabled: boolean) => {
    setGatewayBusy(true); setError('');
    try {
      await credentialsApi.setClaudeGateway(enabled);
      setStatus(s => s && { ...s, claudeGateway: { ...s.claudeGateway, enabled } });
    } catch (err) {
      setError(apiError(err, 'Could not save the Claude setting'));
    } finally {
      setGatewayBusy(false);
    }
  };
  return (
    <>
      {error && <p className="sr-error" role="alert">{error}</p>}
      {status && (
        <>
          <SettingsGroup id="credentials"><GitHub status={status.github} onChanged={load} onError={setError} /></SettingsGroup>
          <SettingsGroup>
            <SettingsCard>
              <SettingsRow
                lead={<Icon name="chat-bubble-outline" size="medium" />}
                title={<>Claude through the termag gateway {status.claudeGateway.available && <Tag tone={status.claudeGateway.enabled ? 'ok' : 'dim'}>{status.claudeGateway.enabled ? 'On' : 'Off'}</Tag>}</>}
                meta={!status.claudeGateway.available
                  ? 'Not set up on this orchestrator. termag can sign each box in to Claude Enterprise in the browser.'
                  : status.claudeGateway.enabled
                    ? <>Your boxes are set up for Claude automatically. Off, or <code>termag-credentials skip claude-gateway</code> on one box, means signing that box in to Claude Enterprise, which termag can do in the browser.</>
                    : 'Off: termag can sign each box in to Claude Enterprise in the browser.'}
                actions={status.claudeGateway.available
                  ? <Switch aria-label="Claude through the termag gateway" isSelected={status.claudeGateway.enabled} isDisabled={gatewayBusy} onChange={v => void setGateway(v)} />
                  : <Tag>Not available here</Tag>}
              />
            </SettingsCard>
          </SettingsGroup>
          {status.vercel && (
            <SettingsGroup title="Vercel AI Gateway">
              <SettingsCard>
                {/* Today's row, unchanged, as CredentialsSection shows it. */}
                <div className="sr-row sr-row-col"><VercelCredential available={status.vercel.available} stored={status.vercel.key} onChanged={load} /></div>
              </SettingsCard>
            </SettingsGroup>
          )}
          {status.fireworks?.available && (
            <SettingsGroup title="Fireworks">
              <SettingsCard>
                {/* Today's row, unchanged: its key flow is shared with the first-run wizard. */}
                <div className="sr-row sr-row-col"><FireworksCredential status={status.fireworks} onChanged={load} /></div>
              </SettingsCard>
            </SettingsGroup>
          )}
        </>
      )}
    </>
  );
}
