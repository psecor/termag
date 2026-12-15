/**
 * Every route a box can authenticate to with its agent token, and whether the
 * front layer lets a box reach it.
 *
 * A box reaches the orchestrator through an ALB, never straight: the public
 * one passes a box past Okta only on terraform's `agent_bypass_path_patterns`
 * (example-org/terraform projects/termag/root-modules/orchestrator/
 * agent_alb.tf), and the boxes' internal ALB (box_alb.tf there) forwards the
 * same list plus the CLI's path and answers anything else with a fixed 403,
 * `{"message":"Not a route boxes use. Sign in at the public address."}`. A
 * route boxes call that the list misses works in every test here and fails on
 * every box in production (gotcha `box-routes-alb-bypass`).
 *
 * boxRoutes.test.ts derives the agent-token routes from the routers and fails
 * until each one is decided below, and fails when a `deploy/` script or the
 * MetaTerm server names a path no pattern covers. `npm run box-routes:check`
 * compares BOX_BYPASS_PATH_PATTERNS with terraform's list.
 */

/**
 * terraform's `agent_bypass_path_patterns`, in its order. ALB path patterns:
 * `*` is any run of characters, `/` included; `?` is one character.
 * Adding one here needs the same line there (a terraform PR; new patterns go at
 * the end, since the listener rules are numbered by position).
 */
export const BOX_BYPASS_PATH_PATTERNS = [
  '/termag/ws/agent',
  '/termag/api/status*',
  '/termag/api/sessions',
  '/termag/api/projects/*/sessions/*',
  '/termag/api/claude-runner/*',
  '/termag/api/box-update/policy',
  '/termag/api/box-update/report',
  '/termag/api/briefings/*',
  '/termag/ws/agent-tunnel',
  '/termag/api/tool-update/*',
  '/termag/api/sessions/search',
  '/termag/api/spawns*',
  '/termag/api/handoffs*',
  '/termag/api/collab/*',
  // example-org/terraform#29789.
  '/termag/api/box-update/disk-hygiene',
] as const;

export type BoxBypassPattern = (typeof BOX_BYPASS_PATH_PATTERNS)[number];

/**
 * The CLI's API, which a box's own CLI calls with its agent token. Not in
 * `agent_bypass_path_patterns`: the public ALB has its own cli_box rule and the
 * boxes ALB adds it beside the list (box_alb.tf `cli_api_path`).
 */
export const BOX_CLI_PATH_PATTERN = '/termag/api/cli/*';

export type BoxRouteDecision =
  /** A box calls it: the pattern that lets it through, and who calls it. */
  | { bypass: BoxBypassPattern; caller: string }
  /** No box calls it with its token: the browser (or the orchestrator itself) does. */
  | { notFromBoxes: string };

const BROWSER = 'the browser, with its session cookie';

/**
 * Keyed `METHOD /termag/path`, `:param` as the router writes it; `WS` is a
 * socket upgrade. Sorted by key.
 */
export const AGENT_TOKEN_ROUTES: Record<string, BoxRouteDecision> = {
  'GET /termag/api/box-update/policy': { bypass: '/termag/api/box-update/policy', caller: 'deploy/termag-box-update' },
  'GET /termag/api/briefings/:id/job': { bypass: '/termag/api/briefings/*', caller: 'deploy/termag-briefing' },
  'GET /termag/api/briefings/latest': { bypass: '/termag/api/briefings/*', caller: 'MetaTerm latest_briefing' },
  'GET /termag/api/briefings/ledger': { bypass: '/termag/api/briefings/*', caller: 'MetaTerm activity_ledger' },
  'GET /termag/api/collab/requests': { bypass: '/termag/api/collab/*', caller: 'MetaTerm slack_inbox' },
  'GET /termag/api/projects': { notFromBoxes: BROWSER },
  'GET /termag/api/projects/:id/image': { notFromBoxes: `${BROWSER} (agent/chat-images.js stores the file)` },
  'GET /termag/api/projects/:id/sessions/:role/capture': { bypass: '/termag/api/projects/*/sessions/*', caller: 'MetaTerm capture_pane' },
  'GET /termag/api/projects/:id/sessions/:role/history': { bypass: '/termag/api/projects/*/sessions/*', caller: 'none today; the phone reads it with a session' },
  'GET /termag/api/providers': { notFromBoxes: BROWSER },
  'GET /termag/api/providers/models': { notFromBoxes: BROWSER },
  'GET /termag/api/providers/vercel-performance': { notFromBoxes: BROWSER },
  'GET /termag/api/sessions': { bypass: '/termag/api/sessions', caller: 'MetaTerm list_sessions' },
  'GET /termag/api/sessions/search': { bypass: '/termag/api/sessions/search', caller: 'MetaTerm search_sessions' },
  'GET /termag/api/spawns': { bypass: '/termag/api/spawns*', caller: 'MetaTerm list_spawns' },
  'GET /termag/api/spawns/budget': { bypass: '/termag/api/spawns*', caller: 'MetaTerm spawn_budget' },
  'GET /termag/api/spawns/parents': { bypass: '/termag/api/spawns*', caller: 'none from a box; the browser, with its session (spawns* covers it)' },
  'GET /termag/api/spawns/sessions/:projectId/:workstream/trees': { bypass: '/termag/api/spawns*', caller: 'none from a box; the browser, with its session (spawns* covers it)' },
  'GET /termag/api/spawns/trees/:rootId': { bypass: '/termag/api/spawns*', caller: 'none from a box; the browser, with its session (spawns* covers it)' },
  'GET /termag/api/spawns/usage': { bypass: '/termag/api/spawns*', caller: 'none from a box; the browser, with its session (spawns* covers it)' },
  'GET /termag/api/status/:session': { bypass: '/termag/api/status*', caller: "the agent's stale-waiting check" },
  'GET /termag/api/tool-update/policy': { bypass: '/termag/api/tool-update/*', caller: 'deploy/termag-tool-update-lib' },
  'GET /termag/api/user-projects': { notFromBoxes: BROWSER },
  'GET /termag/api/user-projects/:id': { notFromBoxes: BROWSER },
  'GET /termag/api/version': { notFromBoxes: BROWSER },
  'POST /termag/api/box-update/disk-hygiene': { bypass: '/termag/api/box-update/disk-hygiene', caller: 'deploy/termag-bazel-hygiene' },
  'POST /termag/api/box-update/report': { bypass: '/termag/api/box-update/report', caller: 'deploy/termag-box-update' },
  'POST /termag/api/briefings/:id/result': { bypass: '/termag/api/briefings/*', caller: 'deploy/termag-briefing' },
  'POST /termag/api/claude-runner/event': { bypass: '/termag/api/claude-runner/*', caller: 'deploy/termag-claude-runner and its hooks' },
  'POST /termag/api/collab/drafts': { bypass: '/termag/api/collab/*', caller: 'MetaTerm draft_slack_message' },
  'POST /termag/api/handoffs': { bypass: '/termag/api/handoffs*', caller: 'MetaTerm handoff' },
  'POST /termag/api/handoffs/:id/written': { bypass: '/termag/api/handoffs*', caller: 'MetaTerm handoff_written' },
  'POST /termag/api/projects/:id/sessions/:role/paste-image': { bypass: '/termag/api/projects/*/sessions/*', caller: 'none today; the browser pastes with a session' },
  'POST /termag/api/projects/:id/sessions/:role/send-keys': { bypass: '/termag/api/projects/*/sessions/*', caller: 'MetaTerm send_keys' },
  'POST /termag/api/spawns': { bypass: '/termag/api/spawns*', caller: 'MetaTerm spawn_agent' },
  'POST /termag/api/spawns/:id/adopt': { bypass: '/termag/api/spawns*', caller: 'MetaTerm adopt_spawn' },
  'POST /termag/api/spawns/:id/dismiss': { bypass: '/termag/api/spawns*', caller: 'MetaTerm dismiss_spawn' },
  'POST /termag/api/spawns/:id/resume': { bypass: '/termag/api/spawns*', caller: 'none from a box; the browser, with its session (spawns* covers it)' },
  'POST /termag/api/spawns/report': { bypass: '/termag/api/spawns*', caller: 'MetaTerm report_back' },
  'POST /termag/api/status': { bypass: '/termag/api/status*', caller: 'deploy/termag-status (the Claude hooks), the agent, the Codex bridge' },
  'POST /termag/api/status/edit': { bypass: '/termag/api/status*', caller: 'deploy/termag-status' },
  'POST /termag/api/status/mcp': { bypass: '/termag/api/status*', caller: 'deploy/termag-status' },
  'POST /termag/api/status/milestone': { bypass: '/termag/api/status*', caller: 'deploy/termag-status' },
  'POST /termag/api/tool-update/report': { bypass: '/termag/api/tool-update/*', caller: 'deploy/termag-tool-update-lib' },
  'PUT /termag/api/spawns/orphan-home': { bypass: '/termag/api/spawns*', caller: 'none from a box; the browser, with its session (spawns* covers it)' },
  'WS /termag/ws/agent': { bypass: '/termag/ws/agent', caller: 'agent/agent.js' },
  'WS /termag/ws/agent-tunnel': { bypass: '/termag/ws/agent-tunnel', caller: 'agent/agent.js, dialling back for a tunnel' },
};

/** Whether an ALB path pattern matches `path` (case-sensitive, `*` and `?` wildcards). */
export function albPathMatches(pattern: string, path: string): boolean {
  const re = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${re}$`).test(path);
}

/** A route key's path with each `:param` filled, for matching against patterns. */
export function samplePath(key: string): string {
  return key.slice(key.indexOf(' ') + 1).replace(/:\w+/g, 'x');
}

/**
 * The string literals of `agent_bypass_path_patterns = [ ... ]` in terraform's
 * agent_alb.tf, or null when the file has no such list.
 */
export function parseTerraformBypassPatterns(hcl: string): string[] | null {
  // A pattern commented out is not in the list; patterns hold `/*` themselves.
  const m = /^\s*agent_bypass_path_patterns\s*=\s*\[([^\]]*)\]/m.exec(stripHclComments(hcl));
  if (!m) return null;
  return [...m[1].matchAll(/"([^"]*)"/g)].map((s) => s[1]);
}

/** `hcl` without its `#`, `//` and `/* *\/` comments, leaving string literals whole. */
function stripHclComments(hcl: string): string {
  let out = '';
  for (let i = 0; i < hcl.length;) {
    const c = hcl[i];
    if (c === '"') {
      let j = i + 1;
      while (j < hcl.length && hcl[j] !== '"' && hcl[j] !== '\n') j += hcl[j] === '\\' ? 2 : 1;
      out += hcl.slice(i, j + 1); i = j + 1;
    } else if (c === '#' || hcl.startsWith('//', i)) {
      while (i < hcl.length && hcl[i] !== '\n') i++;
    } else if (hcl.startsWith('/*', i)) {
      const end = hcl.indexOf('*/', i + 2);
      i = end < 0 ? hcl.length : end + 2;
    } else { out += c; i++; }
  }
  return out;
}

/** What termag expects that terraform lacks, and what terraform has that termag doesn't name. */
export function bypassDrift(terraform: readonly string[], termag: readonly string[] = BOX_BYPASS_PATH_PATTERNS): {
  missingInTerraform: string[]; unknownToTermag: string[];
} {
  return {
    missingInTerraform: termag.filter((p) => !terraform.includes(p)),
    unknownToTermag: terraform.filter((p) => !termag.includes(p)),
  };
}
