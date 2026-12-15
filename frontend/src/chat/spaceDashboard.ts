// Which space files draw as a dashboard: a whole
// generative UI spec in `*.ui.json` (one JSON object) or `*.ui.jsonl` (the
// JSONL patches a chat's ```spec fence streams). Both are read by the chat's
// spec reader (chat/genui/spec.ts readSpec), which takes either form.
const DASHBOARD_PATH = /\.ui\.jsonl?$/i;

export function isDashboardPath(path: string): boolean {
  return DASHBOARD_PATH.test(path);
}
