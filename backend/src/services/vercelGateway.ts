import { lstatSync, readFileSync } from 'node:fs';
import type { Instance } from '@prisma/client';
import { RawAesKeyringNode, RawAesWrappingSuiteIdentifier } from '@aws-crypto/client-node';
import { prisma } from '../db';
import { getCredentialStoreConfig, readCredential, type CredentialStoreConfig } from './credentialStore';
import { isManagedBox } from './instanceLifecycle';
import { PARKED_STATUSES } from './boxPowerPolicy';
import { waitsForBoxAgent } from './projectSetup';
import { boolVariation } from './featureFlags';
import type { FlagUser } from './featureFlags';
import { CHAT_CODEX_FLAG } from './codexChatModel';
import { findVercelCodexModel, VERCEL_CODEX_CAPABILITY, vercelCodexGateway } from './vercelCodex';
import { VERCEL_CAPABILITY, VERCEL_ORIGIN, vercelLaunchModel } from './vercelModels';

export const VERCEL_PROVIDER = 'vercel-gateway';
export const VERCEL_FLAG = 'vercel-gateway-enabled';
const LOOPBACK = new Set(['127.0.0.1', '::1']);

// An isolated preview can use a local wrapping key. Production uses KMS.
export function vercelLocalPreview(env = process.env): boolean {
  return env.AUTH_MODE === 'local' && LOOPBACK.has(env.BIND_HOST ?? '') && !!env.VERCEL_PREVIEW_KEY_FILE;
}

export function vercelStore(env = process.env): CredentialStoreConfig | null {
  const kms = getCredentialStoreConfig(env);
  if (kms || !vercelLocalPreview(env)) return kms;
  try {
    const file = env.VERCEL_PREVIEW_KEY_FILE!;
    const stat = lstatSync(file);
    if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.() || stat.size !== 32) return null;
    return { kmsKeyArn: '', keyring: new RawAesKeyringNode({
      keyNamespace: 'termag-local-preview', keyName: VERCEL_PROVIDER, unencryptedMasterKey: new Uint8Array(readFileSync(file)),
      wrappingSuite: RawAesWrappingSuiteIdentifier.AES256_GCM_IV12_TAG16_NO_PADDING,
    }) };
  } catch {
    return null;
  }
}

export function vercelKeyInput(value: unknown): string | null {
  const key = typeof value === 'string' ? value.trim() : '';
  return /^vck_[A-Za-z0-9_-]{12,512}$/.test(key) ? key : null;
}

export async function probeVercelKey(key: string, fetchImpl = fetch): Promise<number> {
  const response = await fetchImpl(`${VERCEL_ORIGIN}/v1/credits`, {
    headers: { Authorization: `Bearer ${key}` }, redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  await response.body?.cancel();
  return response.status;
}

export async function vercelOfferedTo(user: FlagUser): Promise<boolean> {
  return vercelStore() !== null && await boolVariation(VERCEL_FLAG, user, false).catch(() => false);
}

export async function vercelKey(userId: string): Promise<string | null> {
  const store = vercelStore();
  if (!store) return null;
  const secret = await readCredential(store, userId, VERCEL_PROVIDER) as { key?: unknown } | null;
  return vercelKeyInput(secret?.key);
}

type BoxAccessMode = 'ready' | 'queued' | 'automation';

async function boxAccess(userId: string, instanceId: string | null, mode: BoxAccessMode, codex = false): Promise<{
  ok: true; box: Instance;
} | { ok: false; error: string }> {
  if (!instanceId || !vercelStore()) return { ok: false, error: 'Vercel AI Gateway requires a configured box.' };
  const [user, box, share] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId } }),
    prisma.instance.findUnique({ where: { id: instanceId } }),
    prisma.projectShare.findFirst({ where: { project: { instanceId } }, select: { id: true } }),
  ]);
  const usableStatus = box && (
    box.status === 'ready'
    || (mode !== 'ready' && (PARKED_STATUSES as readonly string[]).includes(box.status))
    || (mode === 'automation' && waitsForBoxAgent(box.status, false))
  );
  if (!user || !box || box.userId !== userId || !usableStatus || (!isManagedBox(box) && !(vercelLocalPreview() && box.kind === 'external'))) {
    return { ok: false, error: 'Vercel AI Gateway requires an active managed box.' };
  }
  if (share) return { ok: false, error: 'Vercel AI Gateway requires a box without shared projects.' };
  if (!await boolVariation(VERCEL_FLAG, user, false, box).catch(() => false)) {
    return { ok: false, error: 'Vercel AI Gateway is off for this box owner.' };
  }
  if (codex && !await boolVariation(CHAT_CODEX_FLAG, user, false, box).catch(() => false)) {
    return { ok: false, error: 'Codex is off for this box owner.' };
  }
  return { ok: true, box };
}

/** A request or launch may use a credential only from a ready box. */
export function vercelBoxAccess(userId: string, instanceId: string | null, codex = false) {
  return boxAccess(userId, instanceId, 'ready', codex);
}

/** The scheduled picker uses the same box policy as an automation save. */
export async function vercelOfferedForAutomation(userId: string, instanceId: string): Promise<boolean> {
  return (await boxAccess(userId, instanceId, 'automation')).ok;
}

export async function vercelCodexLaunchFor(
  ownerId: string, instanceId: string | null, capabilities: readonly string[], model: string,
) {
  if (!capabilities.includes(VERCEL_CODEX_CAPABILITY)) {
    return { ok: false, status: 409, body: { error: 'Update this box to run Codex on Vercel AI Gateway.', code: 'runner-outdated' } } as const;
  }
  const codexGateway = vercelCodexGateway();
  if (!codexGateway) {
    return { ok: false, status: 503, body: { error: 'The orchestrator has no box URL for Codex on Vercel.', code: 'codex-unconfigured' } } as const;
  }
  const access = await vercelBoxAccess(ownerId, instanceId, true);
  if (!access.ok) return { ok: false, status: 403, body: { error: access.error, code: 'backend-off' } } as const;
  const offered = await findVercelCodexModel(model);
  if (!offered) {
    return { ok: false, status: 409, body: { error: 'Choose an available Codex model from Vercel AI Gateway.', code: 'backend-unavailable' } } as const;
  }
  if (!await vercelKey(ownerId)) {
    return { ok: false, status: 409, body: { error: 'Add your Vercel AI Gateway API key in Settings → Credentials.', code: 'vercel-key-required' } } as const;
  }
  return { ok: true, model: offered, codexGateway } as const;
}

async function vercelSelection(ownerId: string, instanceId: string | null, model: string | null | undefined, mode: BoxAccessMode) {
  if (!instanceId) return { ok: false, status: 400, body: { error: 'Vercel AI Gateway runs only on a box.', code: 'backend-unavailable' } } as const;
  const access = await boxAccess(ownerId, instanceId, mode);
  if (!access.ok) return { ok: false, status: 403, body: { error: access.error, code: 'backend-off' } } as const;
  if (!await vercelKey(ownerId)) {
    return { ok: false, status: 409, body: { error: 'Add your Vercel AI Gateway API key in Settings → Credentials.', code: 'vercel-key-required' } } as const;
  }
  const launch = await vercelLaunchModel(model);
  if (!launch) {
    return { ok: false, status: 409, body: { error: 'Choose an available Vercel AI Gateway model. Termag requires zero data retention and prompt-training protection.', code: 'backend-unavailable' } } as const;
  }
  return { ok: true, launch: { backend: 'vercel', ...launch } } as const;
}

/** Validate a queued ask. A parked box is checked again at dispatch. */
export function vercelSelectionFor(ownerId: string, instanceId: string | null, model: string | null | undefined) {
  return vercelSelection(ownerId, instanceId, model, 'queued');
}

/** A schedule can be saved while its box is still booting. Dispatch checks readiness. */
export function vercelAutomationSelectionFor(ownerId: string, instanceId: string | null, model: string | null | undefined) {
  return vercelSelection(ownerId, instanceId, model, 'automation');
}

/** Check a launch before replacing the running agent or committing a new chat choice. */
export async function vercelLaunchFor(
  ownerId: string, instanceId: string | null, capabilities: readonly string[], model: string | null | undefined,
) {
  if (instanceId && !capabilities.includes(VERCEL_CAPABILITY)) {
    return { ok: false, status: 409, body: { error: 'Update this box to run Vercel AI Gateway.', code: 'runner-outdated' } } as const;
  }
  return vercelSelection(ownerId, instanceId, model, 'ready');
}
