// An agent of the session that waits on you (behind
// chat-agents-panel-enabled): the sidebar files its session under Needs
// you (agentsOutOfSidebar.ts withAgents), and the session's own chat puts it
// above the composer, answerable there: an approval or a question as the
// agent's chat draws it, else its last words and a reply. Pure, for the tests;
// pages/chat/AgentsNeedYou.tsx reads.
import type { ApprovalItem, ChatItem, QuestionItem } from './sdkChat';
import { rowKey, type InboxRow } from '../mobile/inbox';
import { isAgentGoing, type ChatAgent } from './chatAgents';

/** How many waiting agents the strip shows at once; past them it says how many more. */
export const MAX_WAITING_SHOWN = 3;

/** The agent rows that wait on you: the session's agents (its folded rows) whose turn waits on the person. */
export function waitingAgents<R extends Pick<InboxRow, 'status'>>(agents: readonly R[]): R[] {
  return agents.filter(r => r.status === 'waiting');
}

/**
 * The approvals and questions still waiting in a chat's items, oldest first, and those `held` (the keys the strip
 * has shown waiting): one answered there keeps its card, with its outcome, until the chat's row stops waiting,
 * rather than giving way to a reply box on a turn that is already going again.
 */
export function waitingCards(items: readonly ChatItem[], held?: ReadonlySet<string>): Array<ApprovalItem | QuestionItem> {
  return items.filter((it): it is ApprovalItem | QuestionItem => (it.kind === 'approval' || it.kind === 'question')
    && (it.state === 'waiting' || held?.has(it.key) === true));
}

/** `held` with the keys of the cards waiting in `items` added; `held` itself when there are none new. */
export function holdCards(held: ReadonlySet<string>, items: readonly ChatItem[]): ReadonlySet<string> {
  const fresh = waitingCards(items).map(c => c.key).filter(k => !held.has(k));
  return fresh.length ? new Set([...held, ...fresh]) : held;
}

/** 409s a chat's history answers while it comes up (backend services/chatRunner.ts chatTargetRefusal), which the full chat retries too. */
const COMING_UP = new Set(['setup', 'runner-missing']);

/**
 * Whether a failed read of an agent's chat is one reading again won't mend: a 4xx other than a timeout, a rate limit
 * or a chat still coming up (its project being set up, its box's agent not yet restarted on the chat runner).
 */
export function readWontMend(err: unknown): boolean {
  const res = (err as { response?: { status?: unknown; data?: { code?: unknown } } } | null)?.response;
  const status = res?.status;
  if (status === 409 && typeof res?.data?.code === 'string' && COMING_UP.has(res.data.code)) return false;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

/** The chat's last words: its newest text, one paragraph, clipped. Null before it said anything. */
export function lastWords(items: readonly ChatItem[], max = 280): string | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind !== 'text' || !it.text.trim()) continue;
    const paras = it.text.trim().split(/\n\s*\n/);
    const last = paras[paras.length - 1].replace(/\s+/g, ' ').trim();
    return last.length > max ? `${last.slice(0, max - 1)}…` : last;
  }
  return null;
}

/**
 * Where a waiting agent opens from the strip: an ask this chat (`chatKey`) sent, its tab beside the chat where the
 * panel takes agent tabs (`tabs`), which reads a thread on its own when the transcript doesn't name it (AskTab.tsx);
 * anything else, an ask a deeper agent sent included, its own chat.
 */
export function waitingOpensAs(
  row: Pick<InboxRow, 'projectId' | 'workstream' | 'askThreadId' | 'askParent'>, chatKey: string, tabs: boolean,
): { askThread: string } | { chat: { projectId: string; workstream: string } } {
  const parent = row.askParent;
  if (tabs && row.askThreadId && parent && rowKey(parent.projectId, parent.workstream) === chatKey) return { askThread: row.askThreadId };
  return { chat: { projectId: row.projectId, workstream: row.workstream } };
}

/**
 * The agents as the person should read them: one still going on the server
 * whose own chat's row waits on the person reads Needs you, as the strip above
 * the composer says, not Working. The rest are as the server says.
 */
export function withWaitingState<A extends Pick<ChatAgent, 'state' | 'chat'>>(
  agents: readonly A[], rows: readonly Pick<InboxRow, 'key' | 'status'>[] | null | undefined,
): A[] {
  if (!rows?.length) return [...agents];
  const waiting = new Set(rows.filter(r => r.status === 'waiting').map(r => r.key));
  if (!waiting.size) return [...agents];
  return agents.map(a => (a.chat && isAgentGoing(a) && a.state !== 'needs_input' && waiting.has(rowKey(a.chat.projectId, a.chat.workstream))
    ? { ...a, state: 'needs_input' as const } : a));
}
