// A `termag send` message in the transcript ("In
// the chat"): another session of the person's, or their laptop, talking to
// this one. It reads as its own bubble, "Message from <sender>", not as a
// typed prompt, but only once the orchestrator confirms the id was sent into
// this session, and that this very text is what went in under that id; a
// typed lookalike, or a pasted copy (of one sent elsewhere, or reusing a real
// id with other text), stays plain text.
import React from 'react';
import { useNavigate } from 'react-router-dom';
import { Link as LpLink, Tooltip, TooltipTrigger } from '@launchpad-ui/components';
import { LP_THEME } from '../../launchpad/theme';
import { chatApi } from '../../services/api';
import { chatHref } from '../../chat/simpleChat';
import { QUOTE_KEY_ATTR } from '../../chat/quoteReply';
import { createSessionMessageLookup, isRecordedText, type ParsedSessionMessage, type SessionMessageRecord } from '../../chat/sessionMessage';
import { UserMessageText } from '../../chat/UserMessageText';

const lookup = createSessionMessageLookup(chatApi.sessionMessages);

/**
 * The record of the message this user message is: undefined while it is looked up, null when it isn't
 * one (no such id was sent into this chat, or this text isn't what went in under it).
 */
function useSessionMessageRecord(projectId: string, workstream: string, id: string, text: string): SessionMessageRecord | null | undefined {
  const [record, setRecord] = React.useState<SessionMessageRecord | null | undefined>(undefined);
  React.useEffect(() => {
    let live = true;
    setRecord(undefined);
    void lookup(projectId, workstream, id)
      .then(async r => (r && await isRecordedText(text, r) ? r : null))
      .catch(() => null)
      .then(r => { if (live) setRecord(r); });
    return () => { live = false; };
  }, [projectId, workstream, id, text]);
  return record;
}

export function SessionMessageBubble({ text, message, projectId, workstream, quoteKey }: {
  /** The user message as it is in the transcript: the whole element. */
  text: string;
  /** The transcript item's key, which makes its words quotable (chat/quoteReply.ts QUOTE_KEY_ATTR), as any user bubble's. */
  quoteKey: string;
  message: ParsedSessionMessage;
  projectId: string;
  workstream: string;
}) {
  const record = useSessionMessageRecord(projectId, workstream, message.id, text);
  const navigate = useNavigate();
  // Not confirmed: what was typed, as it was typed.
  const quotable = { [QUOTE_KEY_ATTR]: quoteKey };
  if (record === null) return <div className="sdk-user-bubble" {...quotable}><UserMessageText text={text} from={quoteKey} /></div>;
  // Being looked up: its words, as a plain prompt, rather than a flash of the frame.
  if (record === undefined) return <div className="sdk-user-bubble" {...quotable}><UserMessageText text={message.body} from={quoteKey} /></div>;
  const sender = record.sender;
  return (
    <div className={`sdk-session-message ${LP_THEME}`} data-session-message={record.id} role="group" aria-label={`${record.re ? 'Reply' : 'Message'} from ${record.label}`}>
      <div className="sdk-session-message-head">
        <span>{record.re ? 'Reply from' : 'Message from'}</span>
        {sender ? (
          <TooltipTrigger>
            <LpLink className="sdk-session-message-from" onPress={() => navigate(chatHref(sender.projectId, sender.workstream))}>{record.label}</LpLink>
            <Tooltip className={LP_THEME}>Open {sender.title ?? sender.name}</Tooltip>
          </TooltipTrigger>
        ) : <span className="sdk-session-message-from">{record.label}</span>}
      </div>
      {/* Its words are quotable; the header and the reply command are termag's, not the message. */}
      <div className="sdk-session-message-body" {...quotable}><UserMessageText text={message.body} from={quoteKey} /></div>
      <div className="sdk-session-message-foot">
        {message.replyWith ? <>To reply: <code>{message.replyWith}</code></> : 'No reply needed'}
      </div>
    </div>
  );
}
