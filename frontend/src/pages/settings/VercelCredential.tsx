import { useState } from 'react';
import { Button, FieldError, Form, Input, Label, TextField } from '@launchpad-ui/components';
import { credentialsApi, type CredentialsStatus } from '../../services/api';
import { LP_THEME } from '../../launchpad/theme';
import './fireworksCredential.css';

interface Props {
  available: boolean;
  stored: NonNullable<CredentialsStatus['vercel']>['key'];
  onChanged: () => Promise<void>;
}

export function VercelCredential({ available, stored, onChanged }: Props) {
  const [key, setKey] = useState('');
  const [replacing, setReplacing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const showField = available && (!stored || replacing);

  async function change(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try {
      await action();
      await onChanged();
      setKey('');
      setReplacing(false);
    } catch (err) {
      setError((err as { response?: { data?: { error?: string } } }).response?.data?.error || 'Could not update your Vercel key.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`${LP_THEME} credentials-row fw-key`}>
      <div className="credentials-label">Vercel AI Gateway</div>
      {stored && (
        <div className="fw-key-stored">
          <span>Key <code>{stored.hint}</code></span>
          <span className="fw-key-actions">
            {available && !replacing && <Button variant="minimal" size="small" isDisabled={busy} onPress={() => setReplacing(true)}>Replace</Button>}
            <Button variant="minimal" size="small" isDisabled={busy} onPress={() => void change(credentialsApi.removeVercelKey)}>Remove from termag</Button>
          </span>
        </div>
      )}
      {showField && (
        <Form className="fw-key-form" validationErrors={error ? { vercelKey: error } : undefined}
          onSubmit={event => { event.preventDefault(); if (!busy && key.trim()) void change(() => credentialsApi.saveVercelKey(key.trim())); }}>
          <TextField name="vercelKey" type="password" value={key} isDisabled={busy} className="fw-key-field"
            onChange={value => { setKey(value); setError(''); }}>
            <Label>Vercel AI Gateway API key</Label>
            <Input autoComplete="off" spellCheck={false} />
            <FieldError />
          </TextField>
          <span className="fw-key-form-actions">
            <Button type="submit" variant="primary" isDisabled={!key.trim() || busy}>{busy ? 'Checking…' : 'Save'}</Button>
            {replacing && <Button variant="minimal" isDisabled={busy} onPress={() => { setReplacing(false); setKey(''); setError(''); }}>Cancel</Button>}
          </span>
        </Form>
      )}
      {!showField && error && <div className="credentials-error">{error}</div>}
    </div>
  );
}
