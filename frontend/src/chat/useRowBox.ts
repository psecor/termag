// A session's box as the redesigned sidebar reads it (user-projects-enabled): from the
// person's own box list (services/boxFeed.ts), so a session whose box is down reads Not running whether it's open or
// not (chat/rowState.ts chatRowState, sidebarLive). One place for the list, the collapsed rail and the phone's Needs
// you count, so all three file a session the same way.
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { Instance } from '../types';
import { boxFeed } from '../services/boxFeed';

/** `on`: the redesign's flag. Off, every session has no box here, and nothing changes. A shared session's box isn't the person's. */
export function useRowBox(on: boolean): (row: { instanceId?: string | null; shared?: boolean }) => Instance | null {
  const boxes = useSyncExternalStore(boxFeed.subscribe, boxFeed.getSnapshot);
  const byId = useMemo(() => new Map(boxes.map(b => [b.id, b])), [boxes]);
  return useCallback(
    (row: { instanceId?: string | null; shared?: boolean }) => (on && row.instanceId && !row.shared ? byId.get(row.instanceId) ?? null : null),
    [on, byId],
  );
}
