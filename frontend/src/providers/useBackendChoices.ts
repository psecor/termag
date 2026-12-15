import { useSyncExternalStore } from 'react';
import { providersApi, type BackendChoice } from '../services/api';

export type { BackendChoice, ModelChoice } from '../services/api';

// Share one server answer between pickers until a change to the viewer's model access.
let loaded: Record<string, BackendChoice[]> | null = null;
// Whether `loaded` is the answer to the latest request. A refresh in flight, or one that failed, is no answer
// (useBackendChoicesAnswered), while the last catalog stays on screen rather than dropping to DEFAULT_ONLY.
let answered = false;
let pending: ReturnType<typeof providersApi.models> | null = null;
let loadedAt = 0;
const MODEL_MENU_TTL = 5 * 60_000;
const listeners = new Set<() => void>();
const snapshot = () => loaded;
const answeredSnapshot = () => answered;
const notifyAll = () => listeners.forEach(notify => notify());

/** Fetch the menus unless a request is already out or the last one answered; a refresh asks again regardless. */
function loadMenus(force = false): void {
  if (pending || (answered && !force)) return;
  const request = Promise.resolve().then(() => providersApi.models());
  pending = request;
  void request.then(result => {
    if (pending !== request) return;
    pending = null;
    loaded = result.providers ?? {};
    loadedAt = Date.now();
    answered = true;
    notifyAll();
  }, () => {
    if (pending !== request) return;
    // No answer this time: keep the catalog pickers already have (none on a first load), and try again when the
    // next picker subscribes or the access changes once more.
    pending = null;
  });
}

function subscribe(notify: () => void): () => void {
  listeners.add(notify);
  revalidateBackendChoices();
  return () => { listeners.delete(notify); };
}

/** Reopening a picker can discover new models in a long-lived workspace tab. */
export function revalidateBackendChoices(): void {
  loadMenus(Date.now() - loadedAt >= MODEL_MENU_TTL);
}

export function refreshBackendChoices(): void {
  // The answer to an in-flight request is for the old access, so it is dropped rather than applied.
  answered = false;
  pending = null;
  notifyAll();
  if (listeners.size) loadMenus(true);
}

/** For tests: forget the fetched menus and whether they answered. */
export function resetBackendChoicesForTests(): void {
  loaded = null;
  loadedAt = 0;
  answered = false;
  pending = null;
  notifyAll();
}

/** A missing model can only be treated as stale once the current request has answered. */
export function useBackendChoicesAnswered(): boolean {
  return useSyncExternalStore(subscribe, answeredSnapshot, answeredSnapshot);
}
const DEFAULT_ONLY: BackendChoice[] = [{ id: null, label: 'Default', models: [] }];

/**
 * The model backends a picker offers for this harness, each with its models:
 * the default first. One entry with no models means
 * there is nothing to choose, and the picker hides both fields.
 */
export function useBackendChoices(provider: string | null | undefined): BackendChoice[] {
  const all = useSyncExternalStore(subscribe, snapshot, snapshot);
  return (provider && all?.[provider]) || DEFAULT_ONLY;
}
