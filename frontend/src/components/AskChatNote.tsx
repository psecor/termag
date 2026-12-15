// What Lab shows for an ask thread's chat (`ask-<thread>`): it has no tmux pane, so there is no terminal
// to attach to (the terminal socket refuses it, services/sessionAccess.ts), only a conversation in the
// chat view. Lab's own button style: this is the full UI, not the simple UI's LaunchPad.
import { Link } from 'react-router-dom';
import { chatHref } from '../chat/simpleChat';

export function AskChatNote({ projectId, workstream }: { projectId: string; workstream: string }) {
  return (
    <div className="empty-pane ask-chat-note">
      <div className="ask-chat-note-body">
        <p>This is a chat conversation, so it has no terminal.</p>
        <Link className="btn-tiny" to={chatHref(projectId, workstream)}>Open it in the chat view</Link>
      </div>
    </div>
  );
}
