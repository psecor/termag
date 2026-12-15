// The context card's one agents list (behind
// chat-agents-panel-enabled): the chat's subagents kept in view, with their
// tokens, then the asks it sent and the sessions it spawned, with their
// dollars (GET …/chat/agents, chat/chatAgents.ts). With the flag the sidebar
// no longer lists asks or spawned sessions, so this is where they are. Each
// row is a LaunchPad Button laid out as a row, as a subagent's is. With
// chat-nested-agents-enabled, an ask's row has what its own session runs
// under it, as the Asks section it replaces did (Asks.tsx SessionAgentsRows).
// The rows are grouped by where each stands, as the panel's Agents tab groups
// them (chat/agentGroups.ts): each group folds, and the groups reorder, both
// kept for the browser — the same prefs the tab keeps, so the two agree.
import React, { useState, type DragEvent } from 'react';
import { Button } from '@launchpad-ui/components';
import { Icon } from '@launchpad-ui/icons';
import { useNavigate } from 'react-router-dom';
import { agentCost, agentCostLabel, agentMark, agentName, agentsSummary, agentSub, cardAgents, isAgentGoing, type ChatAgent, type ChatAgentsPage } from '../../chat/chatAgents';
import { AGENT_GROUP_LABEL, groupChatAgents, moveAgentGroup, setAgentGroupCollapsed, useAgentGroupPrefs, type AgentGroupKey } from '../../chat/agentGroups';
import type { SubagentView } from '../../chat/subagents';
import { askAgentName } from '../../chat/asks';
import { chatHref } from '../../chat/simpleChat';
import { FLAGS, useFlag } from '../../flags';
import { SubagentBranch, SubagentMark, type SubagentsUi } from './Subagents';
import { ASK_CHAT_PROVIDER, SessionAgentsRows, type AsksUi } from './Asks';

/**
 * One ask or spawned session: its mark, name, kind and state, and its dollars. Opens it; with no `onOpen` (a
 * spawn whose session was never made, an ask with neither a tab nor a chat) there is nowhere to go, and it is
 * disabled.
 */
export function ChatAgentRow({ agent, shown, onOpen }: { agent: ChatAgent; shown: boolean; onOpen?: () => void }) {
  const name = agentName(agent);
  const sub = agentSub(agent);
  const action = !onOpen ? 'Nothing to open yet' : agent.kind === 'ask' ? 'Open the ask' : 'Open its session';
  return (
    <Button variant="minimal" className="agent-row" data-kind={agent.kind} data-shown={shown || undefined} onPress={onOpen} isDisabled={!onOpen}
      aria-label={`${name}: ${sub.toLowerCase()}. ${agentCostLabel(agent)}. ${action}`}>
      <SubagentMark status={agentMark(agent.state, agent.endedAt)} />
      <span className="agent-row-text">
        <span className="agent-row-name">{name}</span>
        <span className="agent-row-sub">{sub}</span>
      </span>
      <span className="agent-row-cost">{agentCost(agent)}</span>
    </Button>
  );
}

/**
 * The card's Agents: `subagents` (those kept in view, as before) and then the
 * page's asks and sessions the card keeps (chatAgents.ts cardAgents). An ask
 * opens its tab in the side panel when the chat has its view (`asksUi`), else
 * its chat, as a spawned session does.
 */
export function CardAgentsSection({ subagents, subagentsUi, page, asksUi, onShowAll }: {
  subagents: readonly SubagentView[]; subagentsUi: SubagentsUi | null; page: ChatAgentsPage | null; asksUi: AsksUi | null;
  /** Opens the side panel's Agents tab (AgentsTab.tsx), every one of them; absent where there is no panel. */
  onShowAll?: () => void;
}) {
  const navigate = useNavigate();
  const nestedOn = useFlag(FLAGS.chatNestedAgents, false);
  // The groups' order and folds, kept for the browser (chat/agentGroups.ts) — the panel tab's own, so the two agree.
  // Hooks before the empty-state return below: the card mounts before its first read (page null), and a hook run
  // only once rows arrive is a changed hook count, which crashes the chat.
  const groupPrefs = useAgentGroupPrefs();
  const [dragGroup, setDragGroup] = useState<AgentGroupKey | null>(null);
  // The group a drag is over, and on which half of it (a drop lands before or after it).
  const [over, setOver] = useState<{ key: AgentGroupKey; place: 'before' | 'after' } | null>(null);
  const kept = page ? cardAgents(page.agents) : [];
  const subs = subagentsUi ? subagents : [];
  if (!subs.length && !kept.length) return null;
  const opener = (a: ChatAgent): (() => void) | undefined => {
    const view = a.kind === 'ask' ? asksUi?.views.get(a.id) : undefined;
    if (view && asksUi) return () => asksUi.open(view);
    const to = a.chat;
    return to ? () => navigate(chatHref(to.projectId, to.workstream)) : undefined;
  };
  const aside = page ? agentsSummary(page.counts, kept.length) : '';
  const byGroup = groupChatAgents(kept);
  // The grip's arrow keys move a group past the next one shown: an empty group is not there to land past.
  const shown = groupPrefs.order.filter(k => byGroup[k].length > 0);
  const placeOf = (e: DragEvent<HTMLElement>): 'before' | 'after' => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY > r.top + r.height / 2 ? 'after' : 'before';
  };
  const agentRow = (a: ChatAgent) => (
    <React.Fragment key={`${a.kind}:${a.id}`}>
      <ChatAgentRow agent={a} shown={a.kind === 'ask' && asksUi?.shownThread === a.id} onOpen={opener(a)} />
      {nestedOn && a.kind === 'ask' && a.chat && (
        <SessionAgentsRows chat={a.chat} provider={ASK_CHAT_PROVIDER} working={isAgentGoing(a)} depth={1} sender={askAgentName(ASK_CHAT_PROVIDER)} />
      )}
    </React.Fragment>
  );
  return (
    <section className="ctx-section ctx-agents" aria-label="Agents">
      <h4 className="ctx-heading">Agents{aside && <span className="ctx-heading-aside">{aside}</span>}</h4>
      {subs.length > 0 && <div className="ctx-agent-rows">{subagentsUi && subs.map(v => <SubagentBranch key={v.id} view={v} ui={subagentsUi} showTokens />)}</div>}
      {groupPrefs.order.map(key => {
        const list = byGroup[key];
        if (!list.length) return null;
        const folded = groupPrefs.collapsed.has(key);
        const rowsId = `ctx-agents-group-${key}`;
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
      {onShowAll && page && page.counts.total > 0 && (
        <Button variant="minimal" className="ctx-agents-all" onPress={onShowAll}>
          {page.counts.total > kept.length ? `Show all ${page.counts.total}` : 'Open in the panel'}
        </Button>
      )}
    </section>
  );
}
