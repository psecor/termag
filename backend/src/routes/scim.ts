/**
 * SCIM 2.0 provisioning for Okta: Okta deprovisions a person
 * when they lose termag's app assignment, which follows the Okta group, and
 * this suspends them (services/suspension.ts); `active: true` lifts a
 * suspension SCIM set, never one an admin set. SCIM never deletes anything.
 * Mounted at /scim/v2 outside the session and the ALB's OIDC action, and only
 * when SCIM_BEARER_TOKEN is set.
 *
 *   GET    /Users?filter=userName eq "<email>"   list or look up (also emails.value)
 *   GET    /Users/:id                            one user
 *   POST   /Users                                create the row sign-in would (or 409 when it exists)
 *   PUT    /Users/:id, PATCH /Users/:id          active=false suspends, active=true lifts a SCIM suspension
 *   DELETE /Users/:id                            suspends
 *   GET    /ServiceProviderConfig, /ResourceTypes, /Schemas, /Groups   the minimum Okta reads
 *
 * `id` is the termag user id, `userName` the email, `active` is "not suspended".
 * Every request carries `Authorization: Bearer <SCIM_BEARER_TOKEN>`.
 */
import { timingSafeEqual } from 'crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';

export const SCIM_USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
const LIST_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';
const SUSPEND_REASON = 'deprovisioned by Okta (SCIM)';
/** The actor a SCIM suspension is recorded under (`User.suspendedBy`); a lift by SCIM only undoes one with this actor. */
export const SCIM_ACTOR = 'okta-scim';
/** The reason of a second account suspended with `userId`'s deprovisioning; a lift of `userId` finds it by this text (an admin's takeover appends to it). */
export const linkedReason = (userId: string) => `deprovisioned by Okta (SCIM); same person as ${userId}`;
/** The provider id prefix of a row SCIM's create made (`okta:` + the `scim:<email>` subject); sign-in keeps it. */
export const SCIM_ID_PREFIX = 'okta:scim:';

export interface ScimUser { id: string; googleEmail: string; displayName: string; suspendedAt: Date | null; suspendedBy: string | null; suspendedReason: string | null; createdAt: Date; googleId: string }

export interface ScimDeps {
  bearerToken: string;
  find: (email: string) => Promise<ScimUser | null>;
  findById: (id: string) => Promise<ScimUser | null>;
  list: (skip: number, take: number) => Promise<{ users: ScimUser[]; total: number }>;
  /** Creates the user sign-in would; null when ALLOWED_USERS does not let the email in. */
  create: (email: string, displayName: string) => Promise<ScimUser | null>;
  suspend: (userId: string, reason: string, actor: { googleEmail: string }) => Promise<unknown>;
  /** Lifts the suspension only if SCIM set it, judged in the write; `refused` is `not-owner` when it is not (an admin set it since), else a running purge. */
  lift: (userId: string, actor: { googleEmail: string }) => Promise<{ refused?: string }>;
  /** Accounts SCIM suspended as the same person as this user (`linkedReason`). */
  linked: (userId: string) => Promise<ScimUser[]>;
  /**
   * Moves the login of a row that has never signed in to a new one, with its provider id, and its unix username to the one
   * ALLOWED_USERS gives the new address; false (nothing changed) when that address may not sign in or the username is taken.
   */
  rename: (userId: string, email: string) => Promise<boolean>;
  log?: (line: string) => void;
}

const scim = (res: Response, status: number, body: unknown) => res.status(status).type('application/scim+json').json(body);
const fail = (res: Response, status: number, detail: string, scimType?: string) =>
  scim(res, status, { schemas: [ERROR_SCHEMA], status: String(status), detail, ...(scimType ? { scimType } : {}) });

export function userResource(u: ScimUser, base: string) {
  const [given, ...rest] = u.displayName.split(' ');
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: u.id,
    userName: u.googleEmail,
    name: { givenName: given ?? '', familyName: rest.join(' ') },
    displayName: u.displayName,
    emails: [{ value: u.googleEmail, primary: true, type: 'work' }],
    active: !u.suspendedAt,
    meta: { resourceType: 'User', created: u.createdAt.toISOString(), location: `${base}/Users/${u.id}` },
  };
}

function bearerOk(header: string | undefined, expected: string): boolean {
  const given = Buffer.from(header?.startsWith('Bearer ') ? header.slice(7) : '');
  const want = Buffer.from(expected);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** The `active` an Okta PUT or PATCH sets: PUT carries the whole user; PATCH operations carry `{active}` as a value, or `path: "active"`. */
export function requestedActive(body: unknown): boolean | undefined {
  const asBool = (v: unknown) => (typeof v === 'boolean' ? v : typeof v === 'string' && /^(true|false)$/i.test(v) ? v.toLowerCase() === 'true' : undefined);
  const b = body as { active?: unknown; Operations?: Array<{ op?: string; path?: string; value?: unknown }> } | null;
  if (!b) return undefined;
  if (Array.isArray(b.Operations)) {
    let out: boolean | undefined;
    for (const op of b.Operations) {
      if (!/^(replace|add)$/i.test(op.op ?? '')) continue;
      const v = op.path?.toLowerCase() === 'active' ? asBool(op.value) : asBool((op.value as { active?: unknown } | null)?.active);
      if (v !== undefined) out = v;
    }
    return out;
  }
  return asBool(b.active);
}

/**
 * The login a PUT or PATCH names the user by: `userName`, at the top or in a PATCH operation's value or path. Only the login:
 * `emails` are contact addresses, and a secondary one says nothing about whose account it is.
 */
export function requestedLogins(body: unknown): string[] {
  const out = new Set<string>();
  const add = (v: unknown) => { if (typeof v === 'string' && v.includes('@')) out.add(v.trim().toLowerCase()); };
  const read = (o: unknown) => { if (o && typeof o === 'object') add((o as { userName?: unknown }).userName); };
  const b = body as { Operations?: Array<{ path?: string; value?: unknown }> } | null;
  read(b);
  if (Array.isArray(b?.Operations)) for (const op of b.Operations) {
    if (/^userName$/i.test(op.path ?? '')) add(op.value);
    read(op.value);
  }
  return [...out];
}

function filterEmail(filter: unknown): string | null | undefined {
  if (typeof filter !== 'string' || !filter) return undefined;
  const m = /^\s*(?:userName|emails\.value)\s+eq\s+"([^"]*)"\s*$/i.exec(filter);
  return m ? m[1] : null;
}

export function scimRouter(deps: ScimDeps, basePath: string): Router {
  const router = Router();
  const base = `${basePath}/scim/v2`;
  const ACTOR = { googleEmail: SCIM_ACTOR };
  router.use((req: Request, res: Response, next: NextFunction) => {
    if (!bearerOk(req.headers.authorization, deps.bearerToken)) {
      res.set('www-authenticate', 'Bearer');
      fail(res, 401, 'Unauthorized');
      return;
    }
    next();
  });
  router.use(express.json({ type: ['application/json', 'application/scim+json'] }));

  const handle = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
    fn(req, res).catch(err => {
      console.error('[SCIM]', err);
      if (!res.headersSent) fail(res, 500, 'Internal error');
    });
  };

  router.get('/ServiceProviderConfig', (_req, res) => scim(res, 200, {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
    patch: { supported: true }, bulk: { supported: false }, filter: { supported: true, maxResults: 200 },
    changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false },
    authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'A static bearer token' }],
  }));
  router.get('/ResourceTypes', (_req, res) => scim(res, 200, {
    schemas: [LIST_SCHEMA], totalResults: 1, startIndex: 1, itemsPerPage: 1,
    Resources: [{ schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'User', name: 'User', endpoint: '/Users', schema: SCIM_USER_SCHEMA }],
  }));
  router.get('/Schemas', (_req, res) => scim(res, 200, { schemas: [LIST_SCHEMA], totalResults: 0, startIndex: 1, itemsPerPage: 0, Resources: [] }));
  // Group push is not used: Okta reads assignment, and an empty list says there are none.
  router.get('/Groups', (_req, res) => scim(res, 200, { schemas: [LIST_SCHEMA], totalResults: 0, startIndex: 1, itemsPerPage: 0, Resources: [] }));

  router.get('/Users', handle(async (req, res) => {
    const email = filterEmail(req.query.filter);
    if (email === null) return fail(res, 400, 'Only userName eq "<email>" filters are supported', 'invalidFilter');
    if (email !== undefined) {
      const u = await deps.find(email);
      return scim(res, 200, { schemas: [LIST_SCHEMA], totalResults: u ? 1 : 0, startIndex: 1, itemsPerPage: u ? 1 : 0, Resources: u ? [userResource(u, base)] : [] });
    }
    const startIndex = Math.max(1, Number.parseInt(String(req.query.startIndex ?? '1'), 10) || 1);
    const count = Math.min(200, Math.max(0, Number.parseInt(String(req.query.count ?? '100'), 10) || 0));
    const { users, total } = await deps.list(startIndex - 1, count);
    return scim(res, 200, { schemas: [LIST_SCHEMA], totalResults: total, startIndex, itemsPerPage: users.length, Resources: users.map(u => userResource(u, base)) });
  }));

  router.get('/Users/:id', handle(async (req, res) => {
    const u = await deps.findById(req.params.id);
    return u ? scim(res, 200, userResource(u, base)) : fail(res, 404, 'User not found');
  }));

  router.post('/Users', handle(async (req, res) => {
    const b = req.body as { userName?: unknown; displayName?: unknown; name?: { givenName?: string; familyName?: string }; active?: unknown } | undefined;
    const email = typeof b?.userName === 'string' ? b.userName.trim().toLowerCase() : '';
    if (!email.includes('@')) return fail(res, 400, 'userName must be an email', 'invalidValue');
    const existing = await deps.find(email);
    if (existing) {
      // A retry of a create that stopped mid-suspend finishes the suspension (idempotent), but only on an account this create made
      // (the SCIM provider id) that no admin has suspended: an account that already existed is not Okta's to suspend by a duplicate create.
      const ours = existing.googleId.startsWith(SCIM_ID_PREFIX) && (!existing.suspendedAt || existing.suspendedBy === SCIM_ACTOR);
      if (ours && requestedActive(b) === false) await deps.suspend(existing.id, SUSPEND_REASON, ACTOR);
      return fail(res, 409, 'User already exists', 'uniqueness');
    }
    const name = (typeof b?.displayName === 'string' && b.displayName) || [b?.name?.givenName, b?.name?.familyName].filter(Boolean).join(' ') || email;
    const u = await deps.create(email, name);
    if (!u) return fail(res, 403, 'This email is not allowed to sign in to termag (ALLOWED_USERS)');
    if (requestedActive(b) === false) await deps.suspend(u.id, SUSPEND_REASON, ACTOR);
    res.set('location', `${base}/Users/${u.id}`);
    return scim(res, 201, userResource((await deps.findById(u.id)) ?? u, base));
  }));

  /**
   * Reads the logins a request names. A login no row holds moves a row that has never signed in (provider id `okta:scim:`: no
   * session, box or subject is tied to its address, and its suspension stays with it); a signed-in row keeps its login, so the
   * login is `unsettled`. A login another row holds names a second account of the same person, which the update acts on too.
   */
  const settleLogins = async (u: ScimUser, body: unknown): Promise<{ aliases: ScimUser[]; unsettled: string[] }> => {
    const aliases: ScimUser[] = [];
    const unsettled: string[] = [];
    const own = u.googleEmail.toLowerCase();
    const logins = requestedLogins(body);
    // Only the last login a request names is where the user ends up; an earlier one in the same PATCH is not judged.
    const final = logins[logins.length - 1];
    for (const login of logins) {
      if (login === own) continue;
      const other = await deps.find(login);
      if (other && other.id !== u.id) { if (!aliases.some(a => a.id === other.id)) aliases.push(other); continue; }
      if (login !== final) continue;
      if (!(u.googleId.startsWith(SCIM_ID_PREFIX) && await deps.rename(u.id, login))) unsettled.push(login);
    }
    return { aliases, unsettled };
  };
  const update = handle(async (req, res) => {
    const u = await deps.findById(req.params.id);
    if (!u) return fail(res, 404, 'User not found');
    const active = requestedActive(req.body);
    const { aliases, unsettled } = await settleLogins(u, req.body);
    if (active === false) {
      await deps.suspend(u.id, SUSPEND_REASON, ACTOR);
      for (const a of aliases) await deps.suspend(a.id, linkedReason(u.id), ACTOR);
    } else if (active === true) {
      // The second accounts an earlier deprovisioning suspended with this user come back with it, named in this request or not.
      const linked = await deps.linked(u.id);
      // A login the row does not hold, or another account that is not this user's linked one, is a re-pointed address, and an
      // address is not an identity: Okta cannot lift a suspension by naming a login.
      const strangers = aliases.filter(a => !linked.some(l => l.id === a.id));
      if (unsettled.length || strangers.length) {
        deps.log?.(`[SCIM] ${u.googleEmail}: active=true ignored, the request re-points the login to ${[...unsettled, ...strangers.map(a => a.googleEmail)].join(', ')}`);
        return scim(res, 200, userResource((await deps.findById(u.id)) ?? u, base));
      }
      for (const a of [u, ...linked.filter(l => l.id !== u.id)]) {
        if (!a.suspendedAt) continue;
        // Okta undoes only what Okta did: a suspension an admin set by hand stays until an admin lifts it.
        if (a.suspendedBy !== SCIM_ACTOR) deps.log?.(`[SCIM] ${a.googleEmail}: active=true ignored, suspended by ${a.suspendedBy ?? 'an admin'}`);
        else {
          const { refused } = await deps.lift(a.id, ACTOR);
          if (refused === 'not-owner') deps.log?.(`[SCIM] ${a.googleEmail}: active=true ignored, an admin suspended them meanwhile`);
          else if (refused) return fail(res, 409, 'A purge of this user is running; try again once it ends');
        }
      }
    }
    return scim(res, 200, userResource((await deps.findById(u.id)) ?? u, base));
  });
  router.put('/Users/:id', update);
  router.patch('/Users/:id', update);

  router.delete('/Users/:id', handle(async (req, res) => {
    const u = await deps.findById(req.params.id);
    if (!u) return fail(res, 404, 'User not found');
    await deps.suspend(u.id, SUSPEND_REASON, ACTOR);
    res.status(204).end();
  }));

  // Any other path under the prefix ends here, so the web app's fallback behind never answers Okta.
  router.use((_req, res) => { fail(res, 404, 'Not found'); });

  return router;
}

/** Mounts the router at `<basePath>/scim/v2` when a token is set; with none the path is not served. */
export function mountScim(app: Pick<express.Express, 'use'>, basePath: string, token: string | undefined, makeDeps: (token: string) => ScimDeps): boolean {
  const t = token?.trim();
  if (!t) {
    // A terminal 404, so the SPA fallback behind never answers Okta's call with the web app.
    app.use(`${basePath}/scim/v2`, (_req, res) => { res.status(404).json({ error: 'Not found' }); });
    return false;
  }
  app.use(`${basePath}/scim/v2`, scimRouter(makeDeps(t), basePath));
  return true;
}
