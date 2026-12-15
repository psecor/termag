/**
 * GET /api/cli/v1/cli-go/laptop?os=darwin|linux[&key=<40 hex>][&fallback=1]: whether this person's
 * laptop runs the prebuilt Go termag (laptop-cli-go-enabled), and if so a short-lived download link
 * for the CI artifact of the checkout's key, or with fallback=1 of main's newest build when the key is
 * on main's history
 * (services/cliGoLaptop.ts). cli/src/cliGoLaptop.ts asks it from install.sh, so `termag update`
 * follows the flag.
 *
 *   200 {enabled: false, reason}
 *   200 {enabled: true, artifact: {name, id, digest, size, url, key, behind, ahead}}   key: its commit
 *   200 {enabled: true, artifact: null, reason}   no key, no GitHub credential, no artifact, GitHub failed
 *   503 {code: 'flag_unknown'}                    the flag source can't say: the laptop keeps what it has
 *
 * A device sign-in's: a box's own token gets 403 (a box has its own path, cliGoDelivery.ts).
 */
import type { RequestHandler, Response, Router } from 'express';
import { asyncHandler } from '../middleware/errors';
import type { CliUser } from '../services/cliStore';
import { prisma } from '../db';
import { CLI_GO_LAPTOP_FLAG, CLI_GO_LAPTOP_OSES, FlagUnknownError, laptopCliGo, type LaptopAnswer, type LaptopOptions, type LaptopOs } from '../services/cliGoLaptop';
import { readGithubAccess } from '../services/credentialStore';
import { boolVariationOrUnknown, flagSourceEnabled, flagsInitialized } from '../services/featureFlags';
import type { CliAuth } from './cliApi';

export interface CliGoLaptop {
  answer(user: CliUser, os: LaptopOs, key: string | null, opts?: LaptopOptions): Promise<LaptopAnswer>;
}

const DEVICE_ONLY = {
  error: "A box's own credentials don't take the laptop Go CLI; a box opts in with box-cli-go-enabled",
  code: 'forbidden',
};
const BAD_OS = { error: `os must be one of ${CLI_GO_LAPTOP_OSES.join(', ')}`, code: 'invalid_request' };
const BAD_KEY = { error: 'key must be 40 lowercase hex digits (cli-go/version.sh --key)', code: 'invalid_request' };
const FLAG_UNKNOWN = { error: 'the flag source could not say whether the Go CLI is on for you; try again later', code: 'flag_unknown' };

function cliAuth(res: Response): CliAuth {
  return res.locals.cliAuth as CliAuth;
}

export function mountCliGoLaptopRoutes(router: Router, deps: CliGoLaptop, bearer: RequestHandler): void {
  router.get('/cli-go/laptop', bearer, asyncHandler(async (req, res) => {
    const { user, credential } = cliAuth(res);
    res.set('Cache-Control', 'no-store');
    if (credential.kind !== 'device') { res.status(403).json(DEVICE_ONLY); return; }
    const os = req.query.os;
    if (typeof os !== 'string' || !(CLI_GO_LAPTOP_OSES as readonly string[]).includes(os)) { res.status(400).json(BAD_OS); return; }
    const rawKey = req.query.key;
    if (rawKey !== undefined && (typeof rawKey !== 'string' || !/^[0-9a-f]{40}$/.test(rawKey))) { res.status(400).json(BAD_KEY); return; }
    try {
      const opts: LaptopOptions = req.query.fallback === '1' ? { fallback: true } : {};
      res.json(await deps.answer(user, os as LaptopOs, typeof rawKey === 'string' ? rawKey : null, opts));
    } catch (err) {
      if (err instanceof FlagUnknownError) { res.status(503).json(FLAG_UNKNOWN); return; }
      throw err;
    }
  }));
}

/** The flag for the person's user row (with their Try early state), their stored GitHub token, and fetch. */
export const prismaCliGoLaptop: CliGoLaptop = {
  async answer(user, os, key, opts) {
    return laptopCliGo({
      async enabled() {
        // An orchestrator without a flag source (a local or staging stack) would answer the fallback,
        // off; it can't say, so the laptop keeps what it has. Laptops ask only termag's own anyway.
        if (!flagSourceEnabled() || !flagsInitialized()) return null;
        const row = await prisma.user.findUnique({ where: { id: user.id } });
        if (!row) return false;
        return boolVariationOrUnknown(CLI_GO_LAPTOP_FLAG, row, false);
      },
      async githubToken() {
        return (await readGithubAccess(user.id))?.token ?? null;
      },
      fetch,
    }, os, key, opts);
  },
};
