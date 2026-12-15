// Elements carrying this class are kept out of any session recording a
// deployment adds. termag ships no recorder; the class stays so pages that
// show secrets (tokens, settings) are already marked.
export const REPLAY_BLOCK_CLASS = 'replay-block';

// What a recorder a deployment adds should keep out of a session replay:
// REPLAY_BLOCK_CLASS, the terminals, the mobile conversation's pane blocks and
// draft, every textarea, and the token displays. A pane can show anything,
// credentials included, so these are for blocking outright, not masking.
export const REPLAY_BLOCK_SELECTOR = [
  `.${REPLAY_BLOCK_CLASS}`,
  '.xterm', '.m-block', '.m-draft', '.m-draft-text', 'textarea',
  '.token-created', '.token-value', '.admin-minted', '.admin-mono',
  '.chat-claude-login', '.chat-auto-hook-whole',
].join(', ');

// The id of the session recording this tab is making, which a project launch
// passes on so the agent's telemetry can be filed under it. termag ships no
// recorder, so there is none.
export async function replaySessionId(): Promise<string | null> {
  return null;
}

// Product events and custom events go to whatever recorder a deployment adds;
// termag ships none, so these are no-ops that keep their call sites.
export type BrowserProductEvent =
  | 'welcome.viewed' | 'sshkey.added' | 'first.prompt'
  // The redrawn first run's funnel, under onboarding-refresh-enabled.
  | 'welcome.step' | 'welcome.github.connected' | 'welcome.dotfiles.saved' | 'welcome.mode.chosen' | 'welcome.finished'
  // Which client and view, and the chat UI's commands (usageEvents.ts).
  | 'client.opened' | 'ui.mode.switched' | 'app.install.prompted' | 'app.installed' | 'chat.command'
  // Someone left the chat or /m for Lab, and which way out (chat/labOpened.ts).
  | 'lab.opened'
  // A chat's transcript finished loading: its size, where the time went, and which trigger asked
  // (pages/chat/useSdkChat.ts).
  | 'chat.opened'
  // A touch moved a scroll container, once per kind per page load (touchScrollEvents.ts).
  | 'ui.touch.scrolled'
  // One of the app's WebSockets closed, or the first of a run of failed dials.
  | 'socket.closed';
export type ProductEventAttributes = Record<string, string | number | boolean>;

export function recordProductEvent(_name: BrowserProductEvent, _attributes: ProductEventAttributes = {}): void {}

// Once per page load: `first.prompt` is the first prompt this tab sends to an
// agent, not every one.
const recordedOnce = new Set<BrowserProductEvent>();
export function recordProductEventOnce(name: BrowserProductEvent, attributes: ProductEventAttributes = {}): boolean {
  if (recordedOnce.has(name)) return false;
  recordedOnce.add(name);
  recordProductEvent(name, attributes);
  return true;
}

// UI metrics (histograms, counters, gauges) go to whatever recorder a
// deployment adds; termag ships none.
export type UiMetricKind = 'histogram' | 'counter' | 'gauge';
export function recordUiMetric(
  _kind: UiMetricKind, _name: string, _value: number, _unit: string, _attributes: ProductEventAttributes = {},
): void {}

/** Test hook: forget what this page recorded once. */
export function resetProductEventsForTests(): void {
  recordedOnce.clear();
}

export function trackEvent(_key: string, _data?: Record<string, string | number | boolean>): void {}

// The app's WebSockets: their opens and closes, for a recorder a deployment adds.
export type AppSocket = 'status' | 'terminal' | 'browser-pane';
export function recordSocketOpened(_socket: AppSocket): void {}
export function recordSocketClosed(_socket: AppSocket, _close: { code: number; wasClean: boolean }, _openedAt: number | null): void {}

// A render error an error boundary caught, for a recorder a deployment adds.
export function recordRenderError(_error: unknown, _boundary: string): void {}

/** What a finished fetch's Resource Timing entry says about its bytes. */
export interface FetchSizes {
  transferBytes?: number;
  encodedBytes?: number;
  decodedBytes?: number;
  fromCache?: boolean;
}
// A fetch's sizes, reported with a chat load; with no recorder there is nothing to report.
export function resourceTimingSizes(_urlSuffix: string, _startedAt: number, _timeoutMs = 400): Promise<FetchSizes> {
  return Promise.resolve({});
}
