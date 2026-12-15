import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useProjects } from '../../contexts/ProjectContext';
import { announceChatsChanged, archivedLoadRetries, clearRunningBox, reopenCatchUp, reopenOpensChat } from '../../chat/archive';
import { clearReopenWake, failReopenWake, openReopenWake, pendingReopenIds, readReopenWake, reopenWakesSnapshot, subscribeReopenWakes } from '../../chat/reopenWake';
import { chatHref } from '../../chat/simpleChat';
import { chatsApi } from '../../services/api';
import { boxFeed } from '../../services/boxFeed';

/** How often a reopen waiting on its box is asked again: the archived list's settle poll. */
export const REOPEN_WAKE_POLL_MS = 5000;

/** powerBoxRow's code on a 502 whose start EC2 itself refused (backend routes/instances.ts BOX_POWER_REFUSED). */
const BOX_POWER_REFUSED = 'box-power-refused';

/** Asked again on the next poll: a network blip or a gateway's 5xx, but not EC2's own refusal of the start. */
export function reopenAskAgain(err: unknown): boolean {
  const code = (err as { response?: { data?: { code?: string } } } | null)?.response?.data?.code;
  return code !== BOX_POWER_REFUSED && archivedLoadRetries(err);
}

/**
 * A pending reopen's box, as the route read it after the start. The feed polls only boxes it knows are changing,
 * so without this the view's line would stay on "Waking…" past the box coming up.
 */
function noteBox(box: { id?: string; status?: string | null } | null | undefined): void {
  if (!box?.id || !box.status) return;
  const current = boxFeed.getSnapshot().find(b => b.id === box.id);
  if (current && current.status !== box.status) boxFeed.upsert({ ...current, status: box.status as typeof current.status });
}

function routeError(err: unknown): string {
  return (err as { response?: { data?: { error?: string } } })?.response?.data?.error ?? 'Could not reopen the session';
}

/**
 * Asks the reopen of each chat in chat/reopenWake.ts until it takes (box-wake-on-action-enabled). Mounted
 * once, in ChatApp, so the wake carries on whichever page is open. The first ask starts the box (POST /reopen), and
 * the row stays archived until its agent connects and the parked turn is dropped; once it answers `reopened`, the
 * live list is read again, so ChatRoute swaps the read-only view for the live chat; the wake is let go only once
 * that list holds the chat. The chat's URL is put back with the reopen's catch-up state if it's still the open one,
 * as Archived's own reopen does. A refusal (a 4xx) is kept, with the route's words, for the view to say; a network
 * blip or a 5xx, and a failed read of the list, are asked again on the next poll (the reopen of a live chat answers
 * `reopened` again).
 */
export function useReopenWakes(): void {
  const wakes = useSyncExternalStore(subscribeReopenWakes, reopenWakesSnapshot);
  const ids = pendingReopenIds(wakes).join(' ');
  const { projects, reloadProjects } = useProjects();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const path = useRef(pathname);
  path.current = pathname;
  const reload = useRef(reloadProjects);
  reload.current = reloadProjects;
  const flight = useRef(new Set<string>());

  // A reopen that took is let go once the live list has its chat, so ChatRoute goes straight to the live chat.
  useEffect(() => {
    for (const [id, wake] of Object.entries(wakes)) {
      if (wake.opened && projects.some(p => p.id === id)) clearReopenWake(id);
    }
  }, [wakes, projects]);
  // Until then the list is read again on the poll: a read can be held behind a newer one that started before the
  // reopen took (utils/cloneList.ts applyListRead), and nothing else re-reads it.
  const waitingOnList = Object.keys(wakes).filter(id => wakes[id].opened && !projects.some(p => p.id === id)).length > 0;
  // One read at a time: a read started before the last one answered would hold that one behind it (Devin on #2397).
  const listFlight = useRef(false);
  useEffect(() => {
    if (!waitingOnList) return;
    const t = setInterval(() => {
      if (listFlight.current) return;
      listFlight.current = true;
      reload.current().catch(() => {}).finally(() => { listFlight.current = false; });
    }, REOPEN_WAKE_POLL_MS);
    return () => clearInterval(t);
  }, [waitingOnList]);

  useEffect(() => {
    if (!ids) return;
    const ask = async (id: string) => {
      if (flight.current.has(id) || !readReopenWake(id) || readReopenWake(id)?.error) return;
      flight.current.add(id);
      try {
        const res = await chatsApi.reopen(id);
        if (!reopenOpensChat(res)) { noteBox(res.box); return; }
        if (!readReopenWake(id)) return;
        // In the live list before the wake goes, or the chat's URL would fall through to the missing conversation.
        // A failed read is asked again on the next poll rather than reported as a refusal: the reopen took.
        try { await reload.current(); } catch { return; }
        clearRunningBox(id);
        openReopenWake(id);
        const catchUp = reopenCatchUp(res.box);
        const href = chatHref(id, 'main');
        if (path.current === href) navigate(href, { replace: true, ...(catchUp ? { state: catchUp } : {}) });
        try { await boxFeed.reload(); } catch { /* the feed's own poll */ }
        const box = res.box;
        if (catchUp && box) {
          const current = boxFeed.getSnapshot().find(b => b.id === box.id);
          if (current && current.status !== 'starting') boxFeed.upsert({ ...current, status: 'starting' });
        }
        announceChatsChanged();
      } catch (err) {
        // A network blip or a gateway's 5xx: the box may still be coming up, so the next poll asks again.
        if (reopenAskAgain(err)) return;
        if (readReopenWake(id)) failReopenWake(id, routeError(err));
        announceChatsChanged();
      } finally {
        flight.current.delete(id);
      }
    };
    const tick = () => { for (const id of ids.split(' ')) void ask(id); };
    tick();
    const t = setInterval(tick, REOPEN_WAKE_POLL_MS);
    return () => clearInterval(t);
  }, [ids, navigate]);
}
