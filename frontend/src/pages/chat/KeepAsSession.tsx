// Keep as a session (behind
// chat-agents-panel-enabled): under the flag an ask's chat or a spawned
// session is its session's agent, listed in its card and panel and not in the
// sidebar. This promotes one into the sidebar as a session of its own
// (Workstream.keptAsSessionAt, POST …/chat/agents/keep), or puts it back among
// its session's agents. The projects are read again so every list moves it at
// once (chat/agentsOutOfSidebar.ts withoutKept). A LaunchPad Button.
import { useState } from 'react';
import { Button } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { chatApi } from '../../services/api';
import { useProjects } from '../../contexts/ProjectContext';
import { rowKey } from '../../mobile/inbox';
import { useSimpleDataIfAny } from './simpleData';
import { errorOf } from './useSdkChat';

/** Whether the sidebar's row for this chat says it was kept as a session; undefined while it has no row. */
export function useKeptAsSession(chat: { projectId: string; workstream: string } | null): boolean | undefined {
  const data = useSimpleDataIfAny();
  if (!chat || !data?.rows) return undefined;
  const row = data.rows.find(r => r.key === rowKey(chat.projectId, chat.workstream));
  return row ? row.keptAsSession === true : undefined;
}

export function KeepAsSessionButton({ chat, kept, className, variant = 'default' }: {
  chat: { projectId: string; workstream: string };
  /** It is kept now: the button puts it back among its session's agents. */
  kept: boolean;
  className?: string;
  /** 'minimal' beside a row (the Agents tab), else a button among the ask tab's. */
  variant?: 'default' | 'minimal';
}) {
  const { reloadProjects } = useProjects();
  const data = useSimpleDataIfAny();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const press = () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    chatApi.keepAgent(chat.projectId, chat.workstream, !kept)
      .then(() => {
        // The tabs view lists open tabs only: a kept agent gets one (the tab already showing it, else a new one),
        // without leaving the chat on screen (openItems.ts openItem, no tab named and not active).
        if (!kept) data?.items.open({ kind: 'chat', projectId: chat.projectId, workstream: chat.workstream }, null);
        return reloadProjects();
      })
      .catch(err => setError(errorOf(err, kept ? 'Couldn’t move it back' : 'Couldn’t keep it').text))
      .finally(() => setBusy(false));
  };
  return (
    <>
      <Button variant={variant} size="small" className={className} onPress={press} isDisabled={busy}
        aria-label={kept ? 'Move it back to this session’s agents' : 'Keep it as a session of its own, in the sidebar'}>
        <Icon name={kept ? 'arrow-undo' : 'sidebar-left-expand'} size="small" />
        {busy ? (kept ? 'Moving back…' : 'Keeping…') : kept ? 'Back to agents' : 'Keep as a session'}
      </Button>
      {error && <span className="keep-session-error" role="alert">{error}</span>}
    </>
  );
}
