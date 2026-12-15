/**
 * The memory a box was last served for a space (GET /spaces/:space/memory on its box token, routes/spaces.ts
 * `onMemoryServed`): a space orchestrator session's first turn runs `termag space memory context` on the box,
 * which asks that route, and the driver records what it named as the session's snapshot
 * (provenance.ts `sessionMemoryVersions`, `ThreadProvenanceStore.setMemoryVersions`).
 *
 * In this process only, for a few minutes: the box may have asked another process, so a miss is normal and the
 * driver falls back to the space's current versions as well (only ever more confining, never less).
 */
import type { SpaceCaller } from '../spaces/spaceAccess';
import type { StoredVersion } from './provenance';

/** How long a serving stays usable: a first turn's memory fetch comes within the send's minute. */
export const SERVED_TTL_MS = 5 * 60_000;
const MAX_ENTRIES = 2000;

interface Served { at: number; versions: StoredVersion[] }
const served = new Map<string, Served>();
const keyOf = (instanceId: string, spaceId: string) => `${instanceId}\0${spaceId}`;

/** The route hook: only a box's own fetch is a session's memory. */
export function noteMemoryServed(e: { spaceId: string; caller: SpaceCaller; versions: StoredVersion[] }, now = Date.now()): void {
  if (e.caller.kind !== 'box') return;
  served.delete(keyOf(e.caller.instanceId, e.spaceId));
  served.set(keyOf(e.caller.instanceId, e.spaceId), { at: now, versions: e.versions.map(v => ({ path: v.path, versionId: v.versionId })) });
  // Oldest first in a Map: drop from the front past the cap.
  while (served.size > MAX_ENTRIES) served.delete(served.keys().next().value!);
}

/** What the box was served for the space since `since`, or null when this process saw no such fetch. */
export function memoryServedSince(instanceId: string, spaceId: string, since: number, now = Date.now()): StoredVersion[] | null {
  const s = served.get(keyOf(instanceId, spaceId));
  if (!s || s.at < since || now - s.at > SERVED_TTL_MS) return null;
  return s.versions.map(v => ({ ...v }));
}

/** For tests. */
export function resetMemoryServed(): void { served.clear(); }
