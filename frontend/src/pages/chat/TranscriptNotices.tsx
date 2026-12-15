// Two things at the end of an SDK chat's transcript that ask the user to act:
// messages Stop took back before they went ("Not sent", with Send and
// Discard, so they never come back glued to the next message), and a turn
// that ended on an error (Retry sends its prompt again).
import React from 'react';
import { errorHint } from '../../chat/sdkChat';
import { UserMessageText } from '../../chat/UserMessageText';
import { MessageImages, MessageTextFiles } from '../../chat/ChatImages';
import { splitTextFiles } from '../../chat/chatTextFiles';
import type { UnsentMessage } from '../../chat/unsentMessages';

export function UnsentMessages({ messages, projectId, workstream, onSend, onDiscard, disabled }: {
  messages: readonly UnsentMessage[];
  projectId: string;
  workstream: string;
  onSend: (index: number) => void;
  onDiscard: (index: number) => void;
  disabled?: boolean;
}) {
  return (
    <>
      {messages.map(({ text: message, images }, i) => {
        // Its text files show as chips, as a sent message's do (chat/chatTextFiles.ts).
        const { text, files, boxFiles } = splitTextFiles(message);
        return (
        <div key={`unsent:${i}:${message}`} className="sdk-user sdk-unsent" data-pending="">
          {images.length > 0 ? <MessageImages images={images} files={files} boxFiles={boxFiles} projectId={projectId} workstream={workstream} /> : <MessageTextFiles files={files} boxFiles={boxFiles} />}
          {text && <div className="sdk-user-bubble"><UserMessageText text={text} /></div>}
          <div className="sdk-user-note">Not sent: you stopped the turn before it went.</div>
          <div className="sdk-unsent-actions">
            <button type="button" className="btn-tiny sdk-unsent-send" disabled={disabled} onClick={() => onSend(i)}>Send</button>
            <button type="button" className="btn-tiny sdk-unsent-discard" onClick={() => onDiscard(i)}>Discard</button>
          </div>
        </div>
        );
      })}
    </>
  );
}

/**
 * The box this session was started on was running hot
 * : a note, never a gate. The person carries on, or dismisses it.
 */
export function HotBoxNotice({ text, onDismiss }: { text: string; onDismiss: () => void }) {
  return (
    <div className="sdk-hot-box" role="status">
      <span>{text}</span>
      <button type="button" className="btn-tiny" onClick={onDismiss}>OK</button>
    </div>
  );
}

/** An error's text with its `backticked` spans (a command to run, a path) as code; the rest stays in the UI font. */
function withCode(text: string): React.ReactNode[] {
  return text.split(/`([^`\n]+)`/).map((part, i) => (i % 2 === 1 ? <code key={i}>{part}</code> : part));
}

export function ChatError({ text, onRetry }: { text: string; onRetry?: () => void }) {
  const hint = errorHint(text);
  return (
    <div className="sdk-error" role="alert">
      {hint && <div className="sdk-error-hint">{withCode(hint)}</div>}
      <div className={hint ? 'sdk-error-raw' : undefined}>{withCode(text)}</div>
      {onRetry && <button type="button" className="btn-tiny sdk-error-retry" onClick={onRetry}>Retry</button>}
    </div>
  );
}
