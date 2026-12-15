// The side panel's Agents tab (behind
// chat-agents-panel-enabled): every agent of the session, where the context
// card keeps only those still going and the newest that ended. The chat's
// subagents (from its view, chat/subagentStore.ts) with their tokens, then
// every ask it sent and session it spawned with their dollars, newest first,
// a page at a time (GET …/chat/agents), grouped by where each stands (chat/
// agentGroups.ts: Running, Errored, Completed, Canceled) — each group folds,
// and the groups reorder, both kept for the browser. An ask opens its tab
// beside this one when the chat has its view (as the card's does), else its
// chat, as a session does; with no agent tabs (a phone's overlay) every row
// opens its chat.
import { useEffect, useRef, useState, type DragEvent } from 'react';
import { Button } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { useNavigate } from 'react-router-dom';
import type { Project } from '../../types';
import { chatApi } from '../../services/api';
import { useAuth } from '../../contexts/AuthContext';
import { useProjects } from '../../contexts/ProjectContext';
import { sessionName } from '../../utils/sessionName';
import { statusKey } from '../../utils/statusKey';
import { agentName, agentsSummary, type ChatAgent, type ChatAgentsPage } from '../../chat/chatAgents';
import { AGENT_GROUP_LABEL, groupChatAgents, moveAgentGroup, setAgentGroupCollapsed, useAgentGroupPrefs, type AgentGroupKey } from '../../chat/agentGroups';
import { useChatAgents } from '../../chat/useChatAgents';
import { withWaitingState } from '../../chat/agentsWaiting';
import { useSimpleDataIfAny } from './simpleData';
import { useChatSubagents } from '../../chat/subagentStore';
import { askTabId, useChatAskViews } from '../../chat/askStore';
import { chatHref } from '../../chat/simpleChat';
import type { AgentTabRef } from '../../chat/panelTabs';
import { ChatAgentRow } from './CardAgents';
import { SubagentRow } from './Subagents';
import { KeepAsSessionButton } from './KeepAsSession';
import { rowKey } from '../../mobile/inbox';

const keyOf = (a: ChatAgent) => `${a.kind}:${a.id}`;

/** Whether `a` sorts after `b` in the route's order (createdAt desc, id desc, backend chatAgents.ts): it is older. */
const isOlder = (a: ChatAgent, b: ChatAgent) => a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.id < b.id);

/** `lists` as one, each agent once, where it first appears. */
const joined = (...lists: readonly (readonly ChatAgent[])[]): ChatAgent[] => {
  const seen = new Set<string>();
  return lists.flat().filter(a => !seen.has(keyOf(a)) && Boolean(seen.add(keyOf(a))));
};

/** The route's keyset cursor past `a` (backend chatAgents.ts encodeCursor, `<ms>.<id>`): where a page that ends on it goes on. */
const cursorPast = (a: ChatAgent) => `${Date.parse(a.createdAt)}.${a.id}`;

/** The most rows one read of the later pages asks for (the route's MAX_AGENTS_PAGE), and how many pages a re-read reads. */
const READ_LIMIT = 200;
const REREAD_PAGES = 5;

type Later = { agents: ChatAgent[]; next: string | null };
/** `short`: the re-read stopped at REREAD_PAGES before it reached `through`. */
type Reread = Later & { short: boolean };

/**
 * The pages past the first, read again from `cursor` (the first page's next): through `through`, the oldest row
 * they held, then, with `plusPage` (Show more), one page past it. Read again, not patched, because the route
 * drops rows as well as adding them (a retired spawn; a respawned child's older spawn, as it lists only the newest
 * per child), and only it knows whether a row that left the first page was pushed past it or dropped. Rows are
 * only ever added at the head (a new one is the newest), so `hint`, the rows held past the first page, is enough
 * to reach `through` in one read. What it read past `through` is dropped, so a re-read never adds rows nobody asked
 * for: it goes on from `through`. A re-read that stops at its cap first is `short`, and reads no page past it.
 */
async function readLater(projectId: string, workstream: string, cursor: string, through: ChatAgent | undefined, hint: number, plusPage: boolean): Promise<Reread> {
  const agents: ChatAgent[] = [];
  let next: string | null = cursor;
  let short = false;
  for (let i = 0; through && next; i++) {
    if (i === REREAD_PAGES) { short = true; break; }
    const page: ChatAgentsPage = await chatApi.agents(projectId, workstream, { cursor: next, limit: i === 0 ? Math.min(READ_LIMIT, Math.max(1, hint)) : READ_LIMIT });
    agents.push(...page.agents);
    next = page.next;
    const last = agents[agents.length - 1];
    if (!last || !isOlder(through, last)) {
      const end = agents.findIndex(a => !isOlder(a, through) && !isOlder(through, a));
      // Through `through` itself; or, as it retired, through the row that took its place, so as many show as did.
      // The rest of that page is past what was held.
      const keep = end >= 0 ? end + 1 : Math.min(agents.length, agents.filter(a => !isOlder(a, through)).length + 1);
      if (keep < agents.length) { agents.length = keep; next = keep ? cursorPast(agents[keep - 1]) : cursor; }
      break;
    }
  }
  if (short) return { agents: joined(agents), next, short };
  if (plusPage && next) {
    const page = await chatApi.agents(projectId, workstream, { cursor: next });
    agents.push(...page.agents);
    next = page.next;
  }
  return { agents: joined(agents), next, short };
}

export function AgentsTab({ project, workstream, openAgent, shownAgent }: {
  project: Project; workstream: string;
  /** Opens an agent tab beside this one (an ask's, askTabId; a subagent's); absent where the panel shows none. */
  openAgent?: (agent: AgentTabRef) => void;
  /** The agent tab on screen, if any. */
  shownAgent?: string | null;
}) {
  const navigate = useNavigate();
  const chat = `${project.id}|${workstream}`;
  const owner = project.role !== 'collaborator';
  // Read as often as the card is (useChatAgents): every few seconds while the session's agent works. An SDK chat's
  // turn is in the status map too: the backend writes its frames to the agent session's status (chatRunner.ts
  // handleChatFrame), so this is the card's chat.running without the chat's view, which the panel doesn't hold.
  const { statusMap } = useProjects();
  const { user } = useAuth();
  const agentSession = sessionName(project.ownerUsername ?? user?.unixUsername ?? '', project.name, 'agent', workstream);
  const working = statusMap?.[statusKey(project.instanceId, agentSession)]?.status === 'working';
  const first = useChatAgents(project.id, workstream, working, owner);
  const subagents = useChatSubagents(chat) ?? [];
  const askViews = useChatAskViews(chat);
  // The sidebar's rows, for which of its agents' own chats wait on you (null outside the simple UI's provider).
  const rows = useSimpleDataIfAny()?.rows;
  // Pages past the first, read on Show more; dropped when the chat changes. `shape` is the first page's they were
  // read against: while it holds, Show more reads on from their end. Refs mirror what the reads need.
  type More = Later & { chat: string; shape: string | null };
  const [more, setMoreState] = useState<More | null>(null);
  const moreRef = useRef(more);
  const setMore = (m: More | null) => { moreRef.current = m; setMoreState(m); };
  const [loading, setLoadingState] = useState(false);
  const loadingRef = useRef(false);
  const setLoading = (v: boolean) => { loadingRef.current = v; setLoadingState(v); };
  const [failed, setFailed] = useState(false);
  // The newest read's number: an older read's answer is dropped.
  const reads = useRef(0);
  const firstRef = useRef(first);
  firstRef.current = first;
  // The first page changed where it ends, what it holds or how many there are in all (a newer agent pushed its last
  // rows past it; a spawn retired or a child respawned, on it or past it), or how many are going (an older one, maybe
  // on a later page, finished). Not on a change within a row the count doesn't see (a cost).
  const shape = first ? `${first.next}|${first.counts.total}|${first.counts.active}|${first.agents.map(keyOf).join(',')}` : null;
  const shapeRef = useRef(shape);
  shapeRef.current = shape;
  useEffect(() => { reads.current++; setMore(null); setLoading(false); setFailed(false); }, [chat]);

  // Reads the later pages again from the first page's end through the rows they held, and one page more with
  // `plusPage`; `was` is the first page as it was when they were read.
  const load = (plusPage: boolean, was: readonly ChatAgent[]) => {
    const f = firstRef.current;
    const m = moreRef.current?.chat === chat ? moreRef.current : null;
    if (!f) return;
    const id = ++reads.current;
    const at = shapeRef.current;
    // The first page holds them all now, or nothing past it was read: the later pages are no more.
    const through = m?.agents[m.agents.length - 1];
    if (!f.next || (!through && !plusPage)) { setMore(null); setLoading(false); return; }
    if (plusPage) { setLoading(true); setFailed(false); }
    const now = new Set(f.agents.map(keyOf));
    const lastNow = f.agents[f.agents.length - 1];
    const past = (a: ChatAgent) => !now.has(keyOf(a)) && (!lastNow || isOlder(a, lastNow));
    const hint = joined(was, m?.agents ?? []).filter(past).length;
    // A row the first page pushed past its end is shown at the head of the later pages at once, where the route has
    // it, rather than in neither while they are read again, or if that read fails. The old shape stays, so Show more
    // reads them again rather than on from them.
    const pushed = was.filter(past);
    if (m && pushed.length) setMore({ ...m, agents: joined(pushed, m.agents) });
    const read = async () => {
      const r = await readLater(project.id, workstream, f.next!, through, hint, plusPage);
      if (!r.short || !m) return { chat, shape: at, agents: r.agents, next: r.next };
      // Stopped at its cap short of the rows held: those past where it got are kept, and the pages go on from theirs.
      const end = r.agents[r.agents.length - 1];
      const kept = { chat, shape: at, agents: joined(r.agents, m.agents.filter(a => !end || isOlder(a, end))), next: m.next };
      if (!plusPage || !kept.next) return kept;
      const page = await chatApi.agents(project.id, workstream, { cursor: kept.next });
      return { ...kept, agents: joined(kept.agents, page.agents), next: page.next };
    };
    read()
      // Any read that lands clears an earlier Show more's failure: the rows it read are there, and the button reads on.
      .then(r => { if (reads.current === id) { setMore(r); setFailed(false); } })
      .catch(() => { if (reads.current === id && plusPage) setFailed(true); })
      .finally(() => { if (reads.current === id) setLoading(false); });
  };
  // The first page changed (`shape`): the later pages held, or being read, are read again, so each row is where the
  // route has it now.
  const prevFirst = useRef<readonly ChatAgent[]>([]);
  useEffect(() => {
    const was = prevFirst.current;
    prevFirst.current = firstRef.current?.agents ?? [];
    if (moreRef.current?.chat !== chat && !loadingRef.current) return;
    load(loadingRef.current, was);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `shape` stands for the first page; load reads it from refs.
  }, [chat, shape]);
  const extra = more?.chat === chat ? more : null;
  // The first page is read again as it changes; a later page's rows already in it are its.
  const firstIds = new Set(first?.agents.map(keyOf) ?? []);
  // One whose own chat waits on you reads Needs you, as the strip above the composer says.
  const agents = withWaitingState([...(first?.agents ?? []), ...(extra?.agents ?? []).filter(a => !firstIds.has(keyOf(a)))], rows);
  const next = extra ? extra.next : first?.next ?? null;

  // With the first page as it was when the later pages were read, Show more reads one page on from their end:
  // nothing they hold has moved, and reading them again would stop at the re-read's cap (REREAD_PAGES) and never get
  // past it. Otherwise it reads them again first (load).
  const showMore = () => {
    if (!next || loadingRef.current) return;
    const m = moreRef.current?.chat === chat ? moreRef.current : null;
    if (!m || !m.next || m.shape !== shapeRef.current) { load(true, first?.agents ?? []); return; }
    const id = ++reads.current;
    setLoading(true);
    setFailed(false);
    chatApi.agents(project.id, workstream, { cursor: m.next })
      .then(page => { if (reads.current === id) setMore({ ...m, agents: joined(m.agents, page.agents), next: page.next }); })
      .catch(() => { if (reads.current === id) setFailed(true); })
      .finally(() => { if (reads.current === id) setLoading(false); });
  };
  // An ask's tab reads it from the chat's views (AskTab.tsx), so an ask they no longer hold (an older one, past their
  // cap) opens its chat instead; one with no chat to open still gets its tab. With neither (a spawn whose session was
  // never made; an ask with no chat where there are no agent tabs) there is nowhere to go, and the row is disabled.
  const opener = (a: ChatAgent): (() => void) | undefined => {
    if (a.kind === 'ask' && openAgent && (askViews?.has(a.id) || !a.chat)) return () => openAgent({ chat, id: askTabId(a.id), title: agentName(a) });
    const to = a.chat;
    return to ? () => navigate(chatHref(to.projectId, to.workstream)) : undefined;
  };
  // Whether the sidebar lists an agent as a session of its own: its row says so at once after a keep, the page on its next read.
  const keptOf = (a: ChatAgent): boolean | undefined => {
    if (!a.chat) return undefined;
    const row = rows?.find(r => r.key === rowKey(a.chat!.projectId, a.chat!.workstream));
    return row ? row.keptAsSession === true : a.kept;
  };

  // The groups' order and folds, kept for the browser (chat/agentGroups.ts); a group's grip drags it to a new place.
  const groupPrefs = useAgentGroupPrefs();
  const [dragGroup, setDragGroup] = useState<AgentGroupKey | null>(null);
  // The group a drag is over, and on which half of it (a drop lands before or after it).
  const [over, setOver] = useState<{ key: AgentGroupKey; place: 'before' | 'after' } | null>(null);
  const byGroup = groupChatAgents(agents);
  // The grip's arrow keys move a group past the next one shown: an empty group is not there to land past.
  const shown = groupPrefs.order.filter(k => byGroup[k].length > 0);
  const placeOf = (e: DragEvent<HTMLElement>): 'before' | 'after' => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY > r.top + r.height / 2 ? 'after' : 'before';
  };

  if (!owner) return <div className="agents-tab-empty">Only the session's owner sees its asks and the sessions it started.</div>;
  if (!first && !subagents.length) return <div className="agents-tab-empty">Loading its agents…</div>;
  if (!agents.length && !subagents.length) return <div className="agents-tab-empty">No agents yet. The asks this session sends and the sessions it starts show here.</div>;
  const aside = first ? [`${first.counts.total} in all`, agentsSummary(first.counts, Number.POSITIVE_INFINITY)].filter(Boolean).join(' · ') : '';
  const agentRow = (a: ChatAgent) => {
    const kept = keptOf(a);
    return (
      <div key={keyOf(a)} className="agents-tab-row">
        <ChatAgentRow agent={kept === undefined ? a : { ...a, kept }} shown={a.kind === 'ask' && shownAgent === askTabId(a.id)} onOpen={opener(a)} />
        {a.chat && kept !== undefined && a.keepable !== false && <KeepAsSessionButton chat={a.chat} kept={kept} className="agents-tab-keep" variant="minimal" />}
      </div>
    );
  };
  return (
    <div className="agents-tab">
      {subagents.length > 0 && (
        <section className="agents-tab-section" aria-label="Subagents">
          <h4 className="ctx-heading">Subagents<span className="ctx-heading-aside">In this chat</span></h4>
          <div className="ctx-agent-rows">
            {subagents.map(v => (
              <SubagentRow key={v.id} view={v} showTokens
                ui={openAgent ? { byId: new Map(), open: s => openAgent({ chat, id: s.id, title: s.description }), shownId: shownAgent ?? null } : null} />
            ))}
          </div>
        </section>
      )}
      {agents.length > 0 && (
        <section className="agents-tab-section" aria-label="Asks and sessions">
          <h4 className="ctx-heading">Asks and sessions{aside && <span className="ctx-heading-aside">{aside}</span>}</h4>
          {groupPrefs.order.map(key => {
            const list = byGroup[key];
            if (!list.length) return null;
            const folded = groupPrefs.collapsed.has(key);
            const rowsId = `agents-tab-group-${key}`;
            return (
              <section key={key} className="agents-tab-group" aria-label={AGENT_GROUP_LABEL[key]}
                data-dragging={dragGroup === key || undefined}
                data-over={dragGroup !== null && dragGroup !== key && over?.key === key ? over.place : undefined}
                onDragOver={e => { if (dragGroup) { e.preventDefault(); setOver({ key, place: placeOf(e) }); } }}
                onDragLeave={() => { if (over?.key === key) setOver(null); }}
                onDrop={e => { e.preventDefault(); if (dragGroup) moveAgentGroup(dragGroup, key, placeOf(e)); setDragGroup(null); setOver(null); }}>
                <div className="agents-tab-group-head">
                  <Button variant="minimal" className="agents-tab-group-toggle" aria-expanded={!folded} aria-controls={folded ? undefined : rowsId}
                    data-tip={folded ? `Show the ${AGENT_GROUP_LABEL[key].toLowerCase()} agents` : `Fold ${AGENT_GROUP_LABEL[key]}`}
                    onPress={() => setAgentGroupCollapsed(key, !folded)}
                    onKeyDown={e => {
                      if ((e.key === 'ArrowLeft' && !folded) || (e.key === 'ArrowRight' && folded)) { e.preventDefault(); setAgentGroupCollapsed(key, !folded); }
                    }}>
                    <Icon name={folded ? 'chevron-right' : 'chevron-down'} size="medium" aria-hidden />
                    <span className="agents-tab-group-name">{AGENT_GROUP_LABEL[key]}</span>
                    <span className="agents-tab-group-count" aria-hidden>{list.length}</span>
                    <span className="chat-sr">{list.length === 1 ? ', 1 agent' : `, ${list.length} agents`}</span>
                  </Button>
                  {/* The reorder's handle: LaunchPad has no drag grip, so a plain span it is — a button would
                      promise a press, and the move is its drag or its arrow keys. The drag starts here alone:
                      an HTML5 drag never starts from the fold's <button> (React Aria's press cancels it). */}
                  <span className="agents-tab-group-grip" role="button" tabIndex={0} draggable
                    aria-label={`Move the ${AGENT_GROUP_LABEL[key]} group: arrow up or down, or drag it`}
                    data-tip="Drag to reorder, or arrow up / down"
                    onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', key); setDragGroup(key); }}
                    onDragEnd={() => { setDragGroup(null); setOver(null); }}
                    onKeyDown={e => {
                      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                      e.preventDefault();
                      const at = shown.indexOf(key);
                      const next = shown[e.key === 'ArrowUp' ? at - 1 : at + 1];
                      if (next) moveAgentGroup(key, next, e.key === 'ArrowUp' ? 'before' : 'after');
                    }}>
                    <Icon name="grip-vert" size="medium" aria-hidden />
                  </span>
                </div>
                {!folded && <div className="ctx-agent-rows" id={rowsId}>{list.map(agentRow)}</div>}
              </section>
            );
          })}
          {next && (
            <Button variant="minimal" className="agents-tab-more" onPress={showMore} isDisabled={loading}>
              {loading ? 'Loading…' : failed ? 'Couldn’t load more. Try again' : 'Show more'}
            </Button>
          )}
        </section>
      )}
    </div>
  );
}
