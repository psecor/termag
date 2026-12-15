// Above a session's composer, its agents that wait on you (
// behind chat-agents-panel-enabled): the sidebar no longer lists an ask
// or a spawned session, so where one asks for an approval or an answer, its
// session shows it, answerable in place. An approval or a question is the card
// the agent's own chat draws (ApprovalCard, QuestionCard), answered on the
// agent's chat; anything else is its last words and a reply to it (AskComposer).
// Each agent's chat is read only while it waits.
import { useEffect, useMemo, useState } from 'react';
import { Button } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { chatApi } from '../../services/api';
import { fromHistory, type ChatItem } from '../../chat/sdkChat';
import { foldAgentsOut } from '../../chat/agentsOutOfSidebar';
import { holdCards, lastWords, MAX_WAITING_SHOWN, readWontMend, waitingAgents, waitingCards } from '../../chat/agentsWaiting';
import { sessionTitle } from '../../chat/sessionTitle';
import type { InboxRow } from '../../mobile/inbox';
import { useSimpleDataIfAny } from './simpleData';
import { useProjects } from '../../contexts/ProjectContext';
import { isSdkChat } from '../../chat/simpleChat';
import { ApprovalCard, ChatOwnerContext } from './ApprovalCard';
import { QuestionCard } from './QuestionCard';
import { AskComposer, askSends, composerKey } from './AskComposer';
import { isAskChatWorkstreamName } from '../../utils/workstreamChoices';

/** How often a waiting agent's chat is read again. */
export const WAITING_POLL_MS = 4000;

const NO_HELD: ReadonlySet<string> = new Set();

/**
 * A waiting agent's chat, read every WAITING_POLL_MS while it is on screen: its items (null until the first read),
 * the keys of the cards it has shown waiting (`held`, agentsWaiting.ts holdCards), and whether the read failed with
 * nothing read yet. A read that won't mend (a 4xx) isn't tried again. Each read settles the reply box's queued
 * sends (`sendsKey`, askSends.settle), as the ask tab's reads do.
 */
function useAgentChat(projectId: string, workstream: string, enabled: boolean, sendsKey: string): { items: ChatItem[] | null; held: ReadonlySet<string>; failed: boolean } {
  const [read, setRead] = useState<{ items: ChatItem[] | null; held: ReadonlySet<string>; failed: boolean }>({ items: null, held: NO_HELD, failed: false });
  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = () => {
      let again = true;
      const since = Date.now();
      chatApi.history(projectId, workstream)
        .then(r => {
          if ('notModified' in r) return;
          // The store outlives the item: a read that answers after it unmounted (the box took the reply, and the row
          // stopped waiting) still settles what the reply box queued, or it says Queued the next time it shows.
          askSends.settle(sendsKey, typeof r.queued === 'number' ? r.queued : 0, since, r.queuedSendIds);
          if (!alive) return;
          const items = fromHistory(r.entries, r.sessionId, r.turn ?? null, [], { running: r.running }).items;
          setRead(s => ({ items, held: holdCards(s.held, items), failed: false }));
        })
        .catch(err => {
          if (!alive) return;
          again = !readWontMend(err);
          setRead(s => (s.failed ? s : { ...s, failed: true }));
        })
        .finally(() => { if (alive && again) timer = setTimeout(next, WAITING_POLL_MS); });
    };
    next();
    return () => { alive = false; clearTimeout(timer); };
  }, [projectId, workstream, enabled, sendsKey]);
  return read;
}

function WaitingAgent({ row, agent, onOpen }: { row: InboxRow; agent: string; onOpen: (row: InboxRow) => void }) {
  // A pane session's prompt is in its pane, and GET …/chat/history reads only the chat runner's: it is opened, not
  // read. Its project not loaded yet reads as the runner's. An ask's chat always runs in the runner (backend
  // askChat.ts ASK_CHAT_PROVIDER), whatever the project's own workflow says of a workstream it has no agent row for.
  const { projects } = useProjects();
  const project = projects.find(p => p.id === row.projectId);
  const isAsk = isAskChatWorkstreamName(row.workstream);
  const inline = isAsk || !project || isSdkChat(project, row.workstream);
  // An ask's chat is written to as its tab does (the same draft); a session an agent started gets its own words and draft.
  const to = isAsk ? 'ask' : 'session';
  const chat = { projectId: row.projectId, workstream: row.workstream };
  const read = useAgentChat(row.projectId, row.workstream, inline, composerKey(chat, to));
  // What it read while the project wasn't loaded yet stays put once the project says it's a pane session: drawn only
  // while it's inline, so no card or reply box answers a prompt that is in the pane.
  const items = inline ? read.items : null;
  const { held, failed } = read;
  // An answered card stays, with its outcome, until the row stops waiting: no reply box on a turn going again.
  const cards = items ? waitingCards(items, held) : [];
  const words = items ? lastWords(items) : null;
  const title = sessionTitle(row);
  return (
    <section className="agent-needs-you-item" aria-label={`${title} needs you`}>
      <div className="agent-needs-you-head">
        <Icon name="warning" size="small" aria-hidden="true" />
        <span className="agent-needs-you-title">{title}</span>
        <span className="agent-needs-you-why">{row.waitingReason === 'approval' ? 'wants your OK' : 'is waiting on you'}</span>
        <Button variant="minimal" size="small" className="agent-needs-you-open" onPress={() => onOpen(row)}>Open</Button>
      </div>
      {!inline && <p className="agent-needs-you-note">It asks in its terminal: open it to answer.</p>}
      {inline && items == null && (
        <p className="agent-needs-you-note">{failed ? 'Couldn’t read what it asked: open it to answer.' : 'Reading what it asked…'}</p>
      )}
      {cards.length > 0 && (
        // Its approvals and questions are its owner's to answer, as on its own page (SdkChatView): an agent in a
        // project shared with you (`shared`, the row's own project, which can differ from this session's) shows them
        // waiting on its owner. A reply to it is a collaborator's message, which the chat takes.
        <ChatOwnerContext.Provider value={!row.shared}>
          {cards.map(c => (c.kind === 'approval'
            ? <ApprovalCard key={c.key} item={c} projectId={row.projectId} workstream={row.workstream} />
            : <QuestionCard key={c.key} item={c} projectId={row.projectId} workstream={row.workstream} />))}
        </ChatOwnerContext.Provider>
      )}
      {items != null && !cards.length && held.size > 0 && <p className="agent-needs-you-note">Answered: it’s going again.</p>}
      {items != null && !cards.length && !held.size && (
        <>
          {words && <p className="agent-needs-you-words">{words}</p>}
          <AskComposer chat={chat} agent={agent} busy={false} to={to} />
        </>
      )}
    </section>
  );
}

/**
 * The session's (`chatKey`, `projectId|workstream`) agents that wait on you, from the sidebar's own rows and links,
 * MAX_WAITING_SHOWN of them; nothing while none does. `onOpen` opens one (its tab, or its chat).
 */
export function AgentsNeedYou({ chatKey, agent, onOpen }: { chatKey: string; agent: string; onOpen: (row: InboxRow) => void }) {
  const data = useSimpleDataIfAny();
  const waiting = useMemo(() => {
    if (!data?.rows) return [];
    // The session on screen is listed even when it is an agent itself (a spawned session or an ask opened from the
    // Agents tab), as the sidebar keeps the active chat (OpenItems.tsx): its own waiting agents show above its composer.
    const fold = foldAgentsOut(data.rows, data.links ?? [], r => r.key === chatKey);
    return waitingAgents(fold.agentsOf.get(chatKey) ?? []);
  }, [data?.rows, data?.links, chatKey]);
  if (!waiting.length) return null;
  const shown = waiting.slice(0, MAX_WAITING_SHOWN);
  return (
    <div className="agent-needs-you" role="region" aria-label="Agents that need you">
      {shown.map(r => <WaitingAgent key={r.key} row={r} agent={agent} onOpen={onOpen} />)}
      {waiting.length > shown.length && <p className="agent-needs-you-note">{waiting.length - shown.length} more waiting on you: they’re in the Agents tab.</p>}
    </div>
  );
}
