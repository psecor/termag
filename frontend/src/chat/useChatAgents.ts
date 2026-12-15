// A session's agents (GET …/chat/agents, chatAgents.ts), read when the chat
// opens and whenever `working` changes, then every AGENTS_POLL_MS while its
// agent works (it may send an ask or spawn a session at any moment) or any of
// them is still going, and every AGENTS_IDLE_POLL_MS otherwise, so one that
// ends or starts elsewhere shows. A 404 (the flag is off for the caller) is
// an answer, none, as usePaneAsks takes it: it stops the reads, and a list read
// before the flag went off doesn't stay on the card.
import { useEffect, useRef, useState } from 'react';
import { chatApi } from '../services/api';
import { isAgentCounted, withOlderGoing, type ChatAgent, type ChatAgentsPage } from './chatAgents';

export const AGENTS_POLL_MS = 5000;
export const AGENTS_IDLE_POLL_MS = 30_000;
/** The card's first page: the newest, enough for the ended ones it keeps. */
export const CARD_AGENTS_LIMIT = 50;
/** With `allGoing`, how many more pages it reads past the first for those still going, and how long each is. */
export const GOING_PAGES = 4;
export const GOING_PAGE_LIMIT = 200;

const is404 = (e: unknown) => (e as { response?: { status?: number } })?.response?.status === 404;
const NO_AGENTS: ChatAgentsPage = { agents: [], next: null, counts: { total: 0, active: 0, costUsd: 0 } };

/**
 * The first page and, while it holds fewer still going than the route counts (counts.active), the pages past it,
 * GOING_PAGES at most: the route pages newest first, so one still going behind many newer ones that ended
 * isn't on the first page. Their agents still going follow the first page's (chatAgents.ts withOlderGoing).
 */
async function readWithGoing(projectId: string, workstream: string): Promise<ChatAgentsPage> {
  const first = await chatApi.agents(projectId, workstream, { limit: CARD_AGENTS_LIMIT });
  let found = first.agents.filter(isAgentCounted).length;
  let next = first.next;
  const later: ChatAgent[] = [];
  for (let i = 0; next && found < first.counts.active && i < GOING_PAGES; i++) {
    const page = await chatApi.agents(projectId, workstream, { cursor: next, limit: GOING_PAGE_LIMIT });
    later.push(...page.agents);
    found += page.agents.filter(isAgentCounted).length;
    next = page.next;
  }
  return withOlderGoing(first, later);
}

/**
 * The newest page of the session's agents, null until the first answer for it (and while `enabled` is off).
 * With `allGoing` (the context card, which keeps every one still going), it also has those still going from
 * past the first page (readWithGoing); without (the Agents tab, which pages on), it is the first page as read.
 */
export function useChatAgents(projectId: string, workstream: string, working: boolean, enabled: boolean, allGoing = false): ChatAgentsPage | null {
  const key = `${projectId}|${workstream}`;
  const [got, setGot] = useState<{ key: string; page: ChatAgentsPage } | null>(null);
  const last = useRef('');
  useEffect(() => {
    if (!enabled) return undefined;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      let wait = working ? AGENTS_POLL_MS : AGENTS_IDLE_POLL_MS;
      let again = true;
      (allGoing ? readWithGoing(projectId, workstream) : chatApi.agents(projectId, workstream, { limit: CARD_AGENTS_LIMIT }))
        .then(page => {
          if (!alive) return;
          // Only a change redraws the card.
          const json = `${key}|${JSON.stringify(page)}`;
          if (json !== last.current) { last.current = json; setGot({ key, page }); }
          if (page.counts.active > 0) wait = AGENTS_POLL_MS;
        })
        .catch(e => {
          if (!is404(e)) return;
          again = false;
          if (alive && last.current !== `${key}|off`) { last.current = `${key}|off`; setGot({ key, page: NO_AGENTS }); }
        })
        .finally(() => { if (alive && again) timer = setTimeout(read, wait); });
    };
    read();
    return () => { alive = false; clearTimeout(timer); };
  }, [enabled, projectId, workstream, key, working, allGoing]);
  return enabled && got?.key === key ? got.page : null;
}
