/**
 * Automations under /api/cli/v1: the
 * same operations as the web UI's /api/automations (routes/automations.ts),
 * for `termag automation`.
 *
 *   GET    /automations                          mine and shared with me
 *   POST   /automations                          create; `from` may name a repository as `project create` does
 *   POST   /automations/preview                  a schedule's next occurrences
 *   GET    /automations/:id                      one, with its last 50 runs
 *   PATCH  /automations/:id                      schedule, prompt, tier, enabled, …
 *   POST   /automations/:id/run                  a manual occurrence now (202)
 *   POST   /automations/:id/runs/:runId/stop     interrupt a live run
 *   POST   /automations/:id/runs/:runId/retire   remove a finished run's worktree
 *   GET    /automations/:id/memory               the runs' notes file (owner)
 *   DELETE /automations/:id                      archive the automation's project
 *   POST   /automations/:id/triggers             add an incoming webhook (its URL in the answer)
 *   POST   /automations/:id/triggers/:tid/rotate a new secret for it
 *   POST   /automations/:id/triggers/:tid/revoke its URL answers 404
 *   GET    /automations/:id/triggers/:tid/url    its whole URL (owner)
 *   DELETE /automations/:id/triggers/:tid        remove it
 *   GET    /automations/:id/events               what arrived, and what became of it
 *
 * Each route is a thin shell over a CliAutomations, whose Prisma
 * implementation (routes/cliAutomationsPrisma.ts) calls the cookie routes'
 * own handlers, so ownership, validation, limits and the automations-enabled
 * gate are theirs, word for word. What this surface adds is the box scope: a
 * device sign-in is its person, as the browser is; a box's own credential
 * acts only on automations whose project and run selection are on that box.
 * It sees and operates on runs from that box only. The browser has no box to scope by: its person may manage
 * every automation they own, on any box, and so may a device sign-in. A box
 * credential with no box (the orchestrator host's own agent token) has no
 * box to scope to and is refused.
 *
 * A webhook URL's secret is never given to a box: a box's own credential,
 * or a sign-in made on a box, can't add, rotate or read one (`box_secret`),
 * nor create an automation with one. That credential is the one an
 * automation's runs use there, and a run whose task text came from a
 * webhook's caller must not be able to read or mint the URL that starts it.
 * Revoke, remove and the events list need no secret, so a box may use them;
 * the list's whole payloads (`full`) are not given to a box either.
 */
import type { RequestHandler, Response, Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import { askChoiceOf, FIREWORKS_UNAVAILABLE_CODE, isFireworksAskModel, isVercelAskModel, parseAskModel, resolveFireworksAskModel } from '../services/askModel';
import { parseClaudeChatModel } from '../services/claudeChatModel';
import type { FireworksModels } from '../services/fireworksGateway';
import type { CliUser } from '../services/cliStore';
import type { CliAuth } from './cliApi';

/**
 * `modelArg` in a create or edit body: what `termag automation create|edit --model` took, the same words as
 * `termag ask --model` (a Claude tier, `fireworks` for the owner's default or `fireworks:<id or its last
 * segment>`) plus `default` on an edit. Read as the fields the web's automation page sends
 * (routes/automations.ts): a create's `claudeModel`, or `backend: "fireworks"` with the full id; an edit's
 * `backend` and `model` (services/automations/model.ts). The handlers check the choice again.
 */
export function modelArgChoice(
  raw: unknown, mode: 'create' | 'edit', offered: FireworksModels | null,
): { ok: true; fields: Record<string, unknown> } | { ok: false; status: number; error: string; code: string } {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, status: 400, error: 'model must be a string', code: 'invalid_request' };
  const value = raw.trim();
  if (value === 'default') return { ok: true, fields: mode === 'edit' ? { backend: null, model: null } : {} };
  if (isVercelAskModel(value)) {
    const parsed = parseAskModel(value);
    if (!parsed.ok) return { ok: false, status: 400, error: parsed.error, code: 'invalid_request' };
    return { ok: true, fields: { ...askChoiceOf(parsed.model)! } };
  }
  if (isFireworksAskModel(value)) {
    const parsed = parseAskModel(value);
    if (!parsed.ok) return { ok: false, status: 400, error: parsed.error, code: 'invalid_request' };
    if (!offered) return { ok: false, status: 409, error: 'Fireworks models are not on for you (fireworks-models lists none, or this orchestrator has no Fireworks gateway)', code: FIREWORKS_UNAVAILABLE_CODE };
    const found = resolveFireworksAskModel(value, offered, 'its box');
    if (!found.ok) return { ok: false, status: 409, error: found.error, code: FIREWORKS_UNAVAILABLE_CODE };
    return { ok: true, fields: { backend: 'fireworks', model: found.id } };
  }
  const tier = parseClaudeChatModel(value);
  if (!tier.ok || !tier.model) return { ok: false, status: 400, error: `model must be opus, sonnet, haiku, fireworks:<model>, or vercel:<provider/model>${mode === 'edit' ? ', or default' : ''}`, code: 'invalid_request' };
  return { ok: true, fields: mode === 'create' ? { claudeModel: tier.model } : { backend: null, model: tier.model } };
}
import type { RouteResult } from './routeResult';

/** null: a device sign-in, every box of the person's; a box id: that box's own credential. */
export type BoxScope = string | null;

export interface CliAutomations {
  list(user: CliUser, scope: BoxScope): Promise<RouteResult>;
  create(user: CliUser, scope: BoxScope, body: Record<string, unknown>): Promise<RouteResult>;
  preview(user: CliUser, body: Record<string, unknown>): Promise<RouteResult>;
  detail(user: CliUser, scope: BoxScope, id: string): Promise<RouteResult>;
  update(user: CliUser, scope: BoxScope, id: string, body: Record<string, unknown>): Promise<RouteResult>;
  runNow(user: CliUser, scope: BoxScope, id: string): Promise<RouteResult>;
  stopRun(user: CliUser, scope: BoxScope, id: string, runId: string): Promise<RouteResult>;
  retireRun(user: CliUser, scope: BoxScope, id: string, runId: string): Promise<RouteResult>;
  memory(user: CliUser, scope: BoxScope, id: string): Promise<RouteResult>;
  remove(user: CliUser, scope: BoxScope, id: string): Promise<RouteResult>;
  addTrigger(user: CliUser, scope: BoxScope, id: string, body: Record<string, unknown>): Promise<RouteResult>;
  rotateTrigger(user: CliUser, scope: BoxScope, id: string, triggerId: string): Promise<RouteResult>;
  revokeTrigger(user: CliUser, scope: BoxScope, id: string, triggerId: string): Promise<RouteResult>;
  triggerUrl(user: CliUser, scope: BoxScope, id: string, triggerId: string): Promise<RouteResult>;
  removeTrigger(user: CliUser, scope: BoxScope, id: string, triggerId: string): Promise<RouteResult>;
  events(user: CliUser, scope: BoxScope, id: string, query: { run?: unknown; full?: unknown; text?: boolean }): Promise<RouteResult>;
}

/** An automation's, project's or run's id (cuid), or a run's workstream name for retire. */
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

function cliAuth(res: Response): CliAuth {
  return res.locals.cliAuth as CliAuth;
}

function send(res: Response, result: RouteResult): void {
  res.status(result.status).json(result.body);
}

function badRequest(res: Response, error: string): void {
  res.status(400).json({ error, code: 'invalid_request' });
}

function bodyOf(req: { body?: unknown }): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
}

/** The caller's scope, or null with a 403 already sent for a box credential that names no box. */
function scopeOf(res: Response): { scope: BoxScope } | null {
  const { credential } = cliAuth(res);
  if (credential.kind === 'device') return { scope: null };
  if (credential.boxId) return { scope: credential.boxId };
  res.status(403).json({ error: 'This credential belongs to no box; run `termag login` to manage automations', code: 'box_scope' });
  return null;
}

/** Whether the caller may see a webhook secret: a device sign-in made off any box. */
function secretsAllowed(res: Response): boolean {
  const { credential } = cliAuth(res);
  return credential.kind === 'device' && !credential.issuedOnBoxId;
}

const BOX_SECRET = {
  error: "A webhook URL is a secret, and this credential lives on a box, where the automation's runs use it: add, rotate or show it from the automation's page, or from `termag` signed in on your laptop",
  code: 'box_secret',
};

/** Whether a create body asks for an incoming webhook. */
function namesWebhook(body: Record<string, unknown>): boolean {
  return Array.isArray(body.triggers) && body.triggers.some(t => {
    const spec = t && typeof t === 'object' && 'spec' in t ? (t as { spec: unknown }).spec : t;
    return typeof spec === 'string' && /^\s*webhook\b/.test(spec);
  });
}

/**
 * What a box credential may do to an automation: pause it. It cannot create one. A webhook run holds the box credential while its brief carries text a caller chose, so
 * the credential cannot set what runs do (prompt, tier, outbound webhook), where their results go
 * (space, Slack, alerts, pull requests), when they start (schedule, triggers, enabled: true, a
 * resume, which a save also is) or which model they use; it can only stop one (it cannot start a run or delete an automation either).
 */
function boxMayPatch(body: Record<string, unknown>): boolean {
  const keys = Object.keys(body);
  return keys.length === 1 && keys[0] === 'enabled' && body.enabled === false;
}

const BOX_TERMS = {
  error: "Automations are created, and what their runs do, where their results go and when they start are set, from the automation's page or from `termag` signed in on your laptop: this credential lives on a box where the runs happen, so it can pause an automation and nothing else",
  code: 'box_terms',
};

export function mountCliAutomationRoutes(router: Router, automations: CliAutomations, bearer: RequestHandler): void {
  const ids = (res: Response, ...values: string[]): boolean => {
    if (values.every(v => ID_RE.test(v))) return true;
    badRequest(res, 'not an automation or run id');
    return false;
  };

  router.get('/automations', bearer, asyncHandler(async (_req, res) => {
    const s = scopeOf(res);
    if (s) send(res, await automations.list(cliAuth(res).user, s.scope));
  }));

  router.post('/automations', bearer, asyncHandler(async (req, res) => {
    const s = scopeOf(res);
    if (!s) return;
    if (namesWebhook(bodyOf(req)) && !secretsAllowed(res)) { res.status(403).json(BOX_SECRET); return; }
    if (!secretsAllowed(res)) { res.status(403).json(BOX_TERMS); return; }
    send(res, await automations.create(cliAuth(res).user, s.scope, bodyOf(req)));
  }));

  // Before /:id, which would otherwise take "preview" for an id. Reads nothing of anyone's.
  router.post('/automations/preview', bearer, asyncHandler(async (req, res) => {
    send(res, await automations.preview(cliAuth(res).user, bodyOf(req)));
  }));

  router.get('/automations/:id', bearer, asyncHandler(async (req, res) => {
    const s = scopeOf(res);
    if (s && ids(res, req.params.id)) send(res, await automations.detail(cliAuth(res).user, s.scope, req.params.id));
  }));

  router.patch('/automations/:id', bearer, asyncHandler(async (req, res) => {
    const s = scopeOf(res);
    if (s && !boxMayPatch(bodyOf(req)) && !secretsAllowed(res)) { res.status(403).json(BOX_TERMS); return; }
    if (s && ids(res, req.params.id)) send(res, await automations.update(cliAuth(res).user, s.scope, req.params.id, bodyOf(req)));
  }));

  router.post('/automations/:id/run', bearer, asyncHandler(async (req, res) => {
    const s = scopeOf(res);
    if (s && !secretsAllowed(res)) { res.status(403).json(BOX_TERMS); return; }
    if (s && ids(res, req.params.id)) send(res, await automations.runNow(cliAuth(res).user, s.scope, req.params.id));
  }));

  router.post('/automations/:id/runs/:runId/stop', bearer, asyncHandler(async (req, res) => {
    const s = scopeOf(res);
    if (s && ids(res, req.params.id, req.params.runId)) {
      send(res, await automations.stopRun(cliAuth(res).user, s.scope, req.params.id, req.params.runId));
    }
  }));

  router.post('/automations/:id/runs/:runId/retire', bearer, asyncHandler(async (req, res) => {
    const s = scopeOf(res);
    if (s && ids(res, req.params.id, req.params.runId)) {
      send(res, await automations.retireRun(cliAuth(res).user, s.scope, req.params.id, req.params.runId));
    }
  }));

  router.get('/automations/:id/memory', bearer, asyncHandler(async (req, res) => {
    const s = scopeOf(res);
    if (s && ids(res, req.params.id)) send(res, await automations.memory(cliAuth(res).user, s.scope, req.params.id));
  }));

  router.delete('/automations/:id', bearer, asyncHandler(async (req, res) => {
    const s = scopeOf(res);
    if (s && !secretsAllowed(res)) { res.status(403).json(BOX_TERMS); return; }
    if (s && ids(res, req.params.id)) send(res, await automations.remove(cliAuth(res).user, s.scope, req.params.id));
  }));

  router.post('/automations/:id/triggers', bearer, asyncHandler(async (req, res) => {
    const s = scopeOf(res);
    if (!s || !ids(res, req.params.id)) return;
    if (!secretsAllowed(res)) { res.status(403).json(BOX_SECRET); return; }
    send(res, await automations.addTrigger(cliAuth(res).user, s.scope, req.params.id, bodyOf(req)));
  }));

  router.post('/automations/:id/triggers/:tid/rotate', bearer, asyncHandler(async (req, res) => {
    const s = scopeOf(res);
    if (!s || !ids(res, req.params.id, req.params.tid)) return;
    if (!secretsAllowed(res)) { res.status(403).json(BOX_SECRET); return; }
    send(res, await automations.rotateTrigger(cliAuth(res).user, s.scope, req.params.id, req.params.tid));
  }));

  router.get('/automations/:id/triggers/:tid/url', bearer, asyncHandler(async (req, res) => {
    const s = scopeOf(res);
    if (!s || !ids(res, req.params.id, req.params.tid)) return;
    if (!secretsAllowed(res)) { res.status(403).json(BOX_SECRET); return; }
    send(res, await automations.triggerUrl(cliAuth(res).user, s.scope, req.params.id, req.params.tid));
  }));

  router.post('/automations/:id/triggers/:tid/revoke', bearer, asyncHandler(async (req, res) => {
    const s = scopeOf(res);
    if (s && ids(res, req.params.id, req.params.tid)) send(res, await automations.revokeTrigger(cliAuth(res).user, s.scope, req.params.id, req.params.tid));
  }));

  router.delete('/automations/:id/triggers/:tid', bearer, asyncHandler(async (req, res) => {
    const s = scopeOf(res);
    if (s && ids(res, req.params.id, req.params.tid)) send(res, await automations.removeTrigger(cliAuth(res).user, s.scope, req.params.id, req.params.tid));
  }));

  router.get('/automations/:id/events', bearer, asyncHandler(async (req, res) => {
    const s = scopeOf(res);
    // Off a box only: on one the caller may be a run's shell, and what the sender chose (the payload, its preview, its
    // Content-Type) would be tool output outside the brief's fence. A box sees the outcome of each event, never its text.
    const text = secretsAllowed(res);
    if (s && ids(res, req.params.id)) send(res, await automations.events(cliAuth(res).user, s.scope, req.params.id, { run: req.query.run, full: text ? req.query.full : undefined, text }));
  }));
}
