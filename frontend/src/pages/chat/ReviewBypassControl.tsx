// No prompts for a review chat: the owner's own switch, under the composer.
// Off, the review asks before it runs anything but a look (ApprovalCard). On, nothing asks (approve and merge
// included), full trust like the Lab's bypass, only while the server's checks pass on every send: the PR's author has
// write access, and it isn't from a fork. A refusal says why, and the chat keeps asking. LaunchPad's Switch; the
// words are in the UI font.
import React, { useState } from 'react';
import { Switch } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { chatApi } from '../../services/api';

function errorText(err: unknown): string {
  return (err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? "Couldn't change it. Try again.";
}

export function ReviewBypassControl({ projectId, workstream, on, onChange, cursor = false }: {
  projectId: string; workstream: string; on: boolean; onChange: (on: boolean) => void;
  /** A Cursor chat: its No prompts turns run under a confined HOME with no gh login (2026-11-18). */
  cursor?: boolean;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = async (next: boolean) => {
    setPending(true);
    setError(null);
    try {
      const r = await chatApi.reviewBypass(projectId, workstream, next);
      onChange(r.on === true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setPending(false);
    }
  };
  return (
    <div className={`chat-composer-note chat-review-bypass ${LP_THEME}`} data-on={on || undefined}>
      <Switch isSelected={on} isDisabled={pending} onChange={v => { void set(v); }} className="chat-review-bypass-switch">No prompts</Switch>
      <span className="chat-review-bypass-hint">
        {on
          ? 'No prompts: nothing asks; full trust, like the Lab\'s bypass.'
          : 'Asks before it runs commands, edits files or writes to GitHub.'}
        {cursor && " Cursor can't post to GitHub in No prompts."}
      </span>
      {error && <span className="chat-review-bypass-error" role="alert">{error}</span>}
    </div>
  );
}
