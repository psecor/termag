// Send feedback from the chat composer's bar ("From the chat
// composer"): an icon button that opens a popover with a box for the text, Send
// and Cancel. It goes to the feedback store with the chat as context, where
// admins read it at /admin/feedback, and never to the agent: the composer's own
// text is left as it was. LaunchPad's IconButton, Tooltip, Popover, Dialog and
// TextArea, in termag's colours (feedbackButton.css).
import { useEffect, useRef, useState } from 'react';
import {
  Button, Dialog, DialogTrigger, Heading, IconButton, Popover, TextArea, TextField, Tooltip, TooltipTrigger,
} from '@launchpad-ui/components';
import { LP_THEME } from '../launchpad/theme';
import { ensureLaunchPadSprite } from '../launchpad/sprite';
import { feedbackApi } from '../services/api';
import './feedbackButton.css';

/** The most the server takes (LIMITS.body in backend/src/services/feedback.ts). */
export const FEEDBACK_MAX = 5_000;

/** How long the thank-you shows before the popover closes. */
export const THANKS_MS = 1_800;

export const FEEDBACK_TOOLTIP = 'Send feedback to the termag team';

/** What a failed send says, inline, so the text stays to try again. */
export function feedbackError(err: unknown): string {
  const response = (err as { response?: { status?: number; data?: { error?: unknown } } }).response;
  if (!response) return "Couldn't reach termag. Check your connection and try again.";
  if (response.status === 429) return "That's a lot of feedback this hour. Try again later.";
  // A 400 is the text itself (too long once secrets are marked, say): say what the server said.
  if (response.status === 400 && typeof response.data?.error === 'string') return `Couldn't send it: ${response.data.error}.`;
  return "Couldn't send it. Try again in a moment.";
}

export function FeedbackButton({ projectId, workstream, disabled }: { projectId: string; workstream: string; disabled?: boolean }) {
  useEffect(() => { void ensureLaunchPadSprite(); }, []);
  const [open, setOpen] = useState(false);
  // Kept while the popover is shut, until it is sent: Cancel doesn't lose a draft.
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [thanked, setThanked] = useState(false);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (closeTimer.current) clearTimeout(closeTimer.current); }, []);

  const openChange = (next: boolean) => {
    if (sending) return;
    setOpen(next);
    if (!next && closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
    if (next) { setThanked(false); setError(null); }
  };

  const send = async () => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    setError(null);
    try {
      await feedbackApi.send(body, projectId, workstream);
      setText('');
      setThanked(true);
      closeTimer.current = setTimeout(() => { closeTimer.current = null; setOpen(false); }, THANKS_MS);
    } catch (err) {
      setError(feedbackError(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <DialogTrigger isOpen={open} onOpenChange={openChange}>
      <TooltipTrigger delay={300}>
        <IconButton icon="chat-bubble-outline" variant="minimal" size="small" aria-label={FEEDBACK_TOOLTIP}
          className={`${LP_THEME} chat-feedback-btn`} isDisabled={disabled} />
        <Tooltip placement="top" className={LP_THEME}>{FEEDBACK_TOOLTIP}</Tooltip>
      </TooltipTrigger>
      <Popover className={`${LP_THEME} chat-feedback-pop`} placement="top end">
        <Dialog aria-label="Send feedback">
          {thanked ? (
            <div className="chat-feedback-thanks" role="status">Thanks: the team will read it.</div>
          ) : (
            <form className="chat-feedback-form" onSubmit={e => { e.preventDefault(); e.stopPropagation(); void send(); }}>
              <Heading slot="title" level={3} size="small">Send feedback</Heading>
              <TextField aria-label="What should the termag team know?" value={text} onChange={setText} isDisabled={sending} maxLength={FEEDBACK_MAX} autoFocus>
                <TextArea rows={4} placeholder="What should the termag team know?" className="chat-feedback-text" />
              </TextField>
              {error && <div className="chat-feedback-error" role="alert">{error}</div>}
              <div className="chat-feedback-actions">
                <span className="chat-feedback-hint">Goes to the termag team, not to the agent.</span>
                <Button variant="minimal" size="small" isDisabled={sending} onPress={() => openChange(false)}>Cancel</Button>
                <Button variant="primary" size="small" type="submit" isDisabled={sending || !text.trim()}>{sending ? 'Sending…' : 'Send'}</Button>
              </div>
            </form>
          )}
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}
