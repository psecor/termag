import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { signLogTicket, verifyLogTicket } from './githubActionsLogs';
import { signState, verifyState } from './mcpOAuth';
import { confirmCsrf, confirmCsrfOk } from './previewLinkConfirmations';
import { linkTokenFor, linkTokenForShare, linkTokenHash, linkTokenIssued } from './previewShareRules';
import { uploadProof, uploadProofHolds } from './spaces/spaceVersions';
import {
  clientConfigFor, isConfigFailure, loadSecrets, READ_DEADLINE_MS, regionOfArn, readStage, resetSecretsForTest, SecretConfigError, secretsFor, sessionCookieSecrets, sessionSecret, sessionSecrets, startSecretsRefresh, type SecretFetch,
} from './secrets';

const ARN = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:termag-session-AbCdEf';

/** A Secrets Manager with one secret that rotates: `rotate(next)` makes next AWSCURRENT and the old value AWSPREVIOUS. */
function fakeStore(initial: string) {
  const stages: Record<string, string | null> = { AWSCURRENT: initial, AWSPREVIOUS: null };
  const fetch: SecretFetch = vi.fn(async (arn, stage) => { expect(arn).toBe(ARN); const v = stages[stage]; return v === null ? null : { value: v, versionId: v }; });
  return { fetch, rotate(next: string) { stages.AWSPREVIOUS = stages.AWSCURRENT; stages.AWSCURRENT = next; } };
}

afterEach(() => resetSecretsForTest());

describe('loadSecrets', () => {
  it('reads AWSCURRENT and AWSPREVIOUS and puts the current value in the environment', async () => {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN, SESSION_SECRET: 'boot-value' };
    const store = fakeStore('v1');
    store.rotate('v2');
    await loadSecrets({ env, fetch: store.fetch });
    expect(secretsFor('SESSION_SECRET', env)).toEqual(['v2', 'v1']);
    expect(env.SESSION_SECRET).toBe('v2');
  });

  it('falls back to the environment value when no ARN is set, and reads nothing', async () => {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET: 'from-env' };
    const fetch = vi.fn();
    await loadSecrets({ env, fetch });
    expect(fetch).not.toHaveBeenCalled();
    expect(secretsFor('SESSION_SECRET', env)).toEqual(['from-env']);
    expect(sessionSecrets({})).toEqual(['dev-secret']);
  });

  it('keeps the last value, and names only the secret, when a refresh fails', async () => {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN };
    const store = fakeStore('v1');
    await loadSecrets({ env, fetch: store.fetch });
    const log = vi.fn();
    await loadSecrets({ env, fetch: async () => { throw new Error('throttled'); }, log });
    expect(secretsFor('SESSION_SECRET', env)).toEqual(['v1']);
    expect(log.mock.calls[0][0]).toContain('SESSION_SECRET');
    expect(log.mock.calls[0][0]).not.toContain('v1');
  });

  it('uses the environment when the first read fails for a transient reason', async () => {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN, SESSION_SECRET: 'boot-value' };
    await loadSecrets({ env, fetch: async () => { throw new Error('denied'); }, log: () => {} });
    expect(secretsFor('SESSION_SECRET', env)).toEqual(['boot-value']);
  });

  it('fails closed when the ARN is set and no real secret was read: no dev-secret fallback', async () => {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN };
    await expect(loadSecrets({ env, startup: true, fetch: async () => { throw new Error('denied'); }, log: () => {} })).rejects.toThrow(/SESSION_SECRET/);
    expect(() => sessionSecrets(env)).toThrow(/SESSION_SECRET/);
    expect(() => sessionSecret(env)).toThrow(/SESSION_SECRET/);
    // The cookie list built before the first read never holds the well-known secret.
    const list = sessionCookieSecrets(env);
    expect(list).toHaveLength(1);
    expect(list).not.toContain('dev-secret');
  });

  it('retries a read that a rotation landed in the middle of, and never installs a mixed pair', async () => {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN };
    // AWSCURRENT is read, the secret rotates to v3, then AWSPREVIOUS (now v2) and AWSCURRENT (v3) are read.
    const reads: Array<[string, { value: string; versionId: string } | null]> = [
      ['AWSCURRENT', { value: 'v2', versionId: 'v2' }], ['AWSPREVIOUS', { value: 'v2', versionId: 'v2' }], ['AWSCURRENT', { value: 'v3', versionId: 'v3' }],
      ['AWSCURRENT', { value: 'v3', versionId: 'v3' }], ['AWSPREVIOUS', { value: 'v2', versionId: 'v2' }], ['AWSCURRENT', { value: 'v3', versionId: 'v3' }],
    ];
    const fetch: SecretFetch = async (_arn, stage) => { const [want, out] = reads.shift()!; expect(stage).toBe(want); return out; };
    await loadSecrets({ env, fetch });
    expect(secretsFor('SESSION_SECRET', env)).toEqual(['v3', 'v2']);
  });

  it('keeps the last value when AWSCURRENT keeps changing under the read', async () => {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN, SESSION_SECRET: 'boot' };
    let n = 0;
    const fetch: SecretFetch = async () => ({ value: `v${n}`, versionId: `v${n++}` });
    await loadSecrets({ env, fetch, log: () => {} });
    expect(secretsFor('SESSION_SECRET', env)).toEqual(['boot']);
  });

  it('reads each secret in the region its ARN names', () => {
    expect(regionOfArn('arn:aws:secretsmanager:eu-west-2:111111111111:secret:x')).toBe('eu-west-2');
    expect(regionOfArn('not-an-arn')).toBeUndefined();
  });

  it('refuses to start when the secret is not found or access is denied, instead of keeping the env value', async () => {
    for (const fetch of [
      async () => null,
      async () => { throw new SecretConfigError('access denied'); },
    ] as SecretFetch[]) {
      resetSecretsForTest();
      const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN, SESSION_SECRET: 'boot-value' };
      await expect(loadSecrets({ env, startup: true, fetch, log: () => {} })).rejects.toThrow(/SESSION_SECRET/);
      expect(env.SESSION_SECRET).toBe('boot-value');
    }
  });

  it('keeps the last value when a later refresh is denied', async () => {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN };
    const store = fakeStore('v1');
    await loadSecrets({ env, fetch: store.fetch });
    await loadSecrets({ env, fetch: async () => { throw new SecretConfigError('access denied'); }, log: () => {} });
    expect(secretsFor('SESSION_SECRET', env)).toEqual(['v1']);
  });

  it("keeps the environment's old secret as previous when there is no AWSPREVIOUS, so the first switch signs nobody out", async () => {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN, SESSION_SECRET: 'from-cloud-init' };
    await loadSecrets({ env, fetch: fakeStore('seeded').fetch });
    expect(secretsFor('SESSION_SECRET', env)).toEqual(['seeded', 'from-cloud-init']);
    expect(sessionCookieSecrets(env)).toEqual(['seeded', 'from-cloud-init']);
    // The same value in both is one entry.
    resetSecretsForTest();
    const same: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN, SESSION_SECRET: 'seeded' };
    await loadSecrets({ env: same, fetch: fakeStore('seeded').fetch });
    expect(secretsFor('SESSION_SECRET', same)).toEqual(['seeded']);
  });

  it('prefers AWSPREVIOUS over the environment value', async () => {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN, SESSION_SECRET: 'from-cloud-init' };
    const store = fakeStore('v1');
    store.rotate('v2');
    await loadSecrets({ env, fetch: store.fetch });
    expect(secretsFor('SESSION_SECRET', env)).toEqual(['v2', 'v1']);
  });

  it('keeps the environment fallback as previous across refreshes of the same version', async () => {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN, SESSION_SECRET: 'old' };
    const store = fakeStore('new');
    await loadSecrets({ env, fetch: store.fetch });
    await loadSecrets({ env, fetch: store.fetch });
    await loadSecrets({ env, fetch: store.fetch });
    expect(secretsFor('SESSION_SECRET', env)).toEqual(['new', 'old']);
    expect(sessionCookieSecrets(env)).toEqual(['new', 'old']);
    // A rotation replaces it with AWSPREVIOUS.
    store.rotate('newer');
    await loadSecrets({ env, fetch: store.fetch });
    expect(secretsFor('SESSION_SECRET', env)).toEqual(['newer', 'new']);
  });

  it('never throws from a refresh, even for a secret that was never cached', async () => {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN, SESSION_SECRET: 'boot-value' };
    await loadSecrets({ env, fetch: async () => { throw new Error('throttled'); }, log: () => {} });
    await expect(loadSecrets({ env, fetch: async () => { throw new SecretConfigError('access denied'); }, log: () => {} })).resolves.toBeUndefined();
    expect(secretsFor('SESSION_SECRET', env)).toEqual(['boot-value']);
  });

  it('stops trusting the env-derived previous after a read that drops it, and a removed AWSPREVIOUS leaves no previous', async () => {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN };
    const stages: Record<string, string | null> = { AWSCURRENT: 'cur', AWSPREVIOUS: 'prev' };
    const fetch: SecretFetch = async (_a, stage) => (stages[stage] ? { value: stages[stage]!, versionId: stages[stage]! } : null);
    await loadSecrets({ env, fetch });
    expect(secretsFor('SESSION_SECRET', env)).toEqual(['cur', 'prev']);
    stages.AWSPREVIOUS = null;
    await loadSecrets({ env, fetch });
    expect(secretsFor('SESSION_SECRET', env)).toEqual(['cur']);
    expect(sessionCookieSecrets(env)).toEqual(['cur']);
  });

  it('lets the SDK retry a stalled attempt before the overall deadline', async () => {
    let connections = 0;
    const server = createServer(() => { /* accepts the request and never answers */ });
    server.on('connection', () => { connections++; });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const client = new SecretsManagerClient({
        region: 'us-east-1', endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, maxAttempts: 2,
        requestHandler: { requestTimeout: 200, throwOnRequestTimeout: true, httpAgent: { keepAlive: false } },
        credentials: { accessKeyId: 'x', secretAccessKey: 'y' },
      });
      await expect(readStage(client, ARN, 'AWSCURRENT', 3000)).rejects.toThrow();
      expect(connections).toBe(2);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('aborts a read whose response never arrives, so startup can retry or fail', async () => {
    const server = createServer(() => { /* accepts the request and never answers */ });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const client = new SecretsManagerClient({
        region: 'us-east-1', endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, maxAttempts: 1,
        credentials: { accessKeyId: 'x', secretAccessKey: 'y' },
      });
      const started = Date.now();
      await expect(readStage(client, ARN, 'AWSCURRENT', 300)).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("gives the whole read a deadline longer than every attempt's own timeout", () => {
    const { maxAttempts, requestHandler } = clientConfigFor(ARN);
    expect(READ_DEADLINE_MS).toBeGreaterThan(maxAttempts * requestHandler.requestTimeout);
  });

  it("reads a secret by its name as well as by its full ARN", async () => {
    const name = 'termag/orchestrator/session-secret';
    const asked: string[] = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        asked.push(JSON.parse(body).SecretId);
        res.setHeader('content-type', 'application/x-amz-json-1.1');
        res.end(JSON.stringify({ SecretString: 'the-value', VersionId: 'v1' }));
      });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    try {
      const client = new SecretsManagerClient({ region: 'us-east-1', endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, credentials: { accessKeyId: 'x', secretAccessKey: 'y' } });
      expect(await readStage(client, name, 'AWSCURRENT')).toEqual({ value: 'the-value', versionId: 'v1' });
      expect(asked).toEqual([name]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
    // A name carries no region: the client uses the SDK's own.
    expect(regionOfArn(name)).toBeUndefined();
    expect(clientConfigFor(name)).not.toHaveProperty('region');
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: name };
    await loadSecrets({ env, fetch: async arn => { expect(arn).toBe(name); return { value: 'v', versionId: '1' }; } });
    expect(env.SESSION_SECRET).toBe('v');
  });

  it('treats a secret that cannot be decrypted as a configuration error', () => {
    expect(isConfigFailure(Object.assign(new Error('x'), { name: 'DecryptionFailure' }))).toBe(true);
    expect(isConfigFailure(Object.assign(new Error('x'), { name: 'AccessDeniedException' }))).toBe(true);
    expect(isConfigFailure(Object.assign(new Error('x'), { name: 'ThrottlingException' }))).toBe(false);
  });

  it('bounds every Secrets Manager request with timeouts and attempts', () => {
    expect(clientConfigFor('arn:aws:secretsmanager:eu-west-2:111111111111:secret:x')).toMatchObject({
      region: 'eu-west-2', maxAttempts: 2, requestHandler: { connectionTimeout: 2000, requestTimeout: 5000, throwOnRequestTimeout: true },
    });
    expect(clientConfigFor('x')).not.toHaveProperty('region');
  });

  it('serves the Google and Slack client secrets from their own ARNs', async () => {
    const env: NodeJS.ProcessEnv = { GOOGLE_CLIENT_SECRET_ARN: 'g', SLACK_CLIENT_SECRET_ARN: 's' };
    const onChange = vi.fn();
    await loadSecrets({ env, fetch: async arn => ({ value: `value-of-${arn}`, versionId: '1' }), onChange });
    expect(env.GOOGLE_CLIENT_SECRET).toBe('value-of-g');
    expect(env.MCP_OAUTH_SLACK_CLIENT_SECRET).toBe('value-of-s');
    expect(onChange).toHaveBeenCalledWith('GOOGLE_CLIENT_SECRET');
    await loadSecrets({ env, fetch: async arn => ({ value: `value-of-${arn}`, versionId: '1' }), onChange });
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('refreshes on a timer, and not at all with no ARN', async () => {
    vi.useFakeTimers();
    try {
      const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN };
      const store = fakeStore('v1');
      await loadSecrets({ env, fetch: store.fetch });
      const stop = startSecretsRefresh({ env, fetch: store.fetch, intervalMs: 1000 });
      store.rotate('v2');
      await vi.advanceTimersByTimeAsync(1000);
      expect(secretsFor('SESSION_SECRET', env)).toEqual(['v2', 'v1']);
      stop();
      store.rotate('v3');
      await vi.advanceTimersByTimeAsync(5000);
      expect(secretsFor('SESSION_SECRET', env)).toEqual(['v2', 'v1']);
      const fetch = vi.fn();
      startSecretsRefresh({ env: {}, fetch, intervalMs: 10 })();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the cookie secret list live: current signs, previous still verifies', async () => {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN };
    const list = sessionCookieSecrets(env);
    expect(list).toHaveLength(1);
    expect(list).not.toContain('dev-secret');
    const store = fakeStore('v1');
    await loadSecrets({ env, fetch: store.fetch });
    expect(list).toEqual(['v1']);
    store.rotate('v2');
    await loadSecrets({ env, fetch: store.fetch });
    expect(list).toEqual(['v2', 'v1']);
    expect(sessionSecret(env)).toBe('v2');
  });
});

describe('a token signed before a rotation', () => {
  async function rotated() {
    const env: NodeJS.ProcessEnv = { SESSION_SECRET_ARN: ARN };
    const store = fakeStore('old');
    await loadSecrets({ env, fetch: store.fetch });
    const signedBefore = sessionSecret(env);
    store.rotate('new');
    await loadSecrets({ env, fetch: store.fetch });
    return { env, signedBefore, now: sessionSecrets(env) };
  }

  it('still verifies as an OAuth state, and a state from neither secret fails', async () => {
    const { signedBefore, now } = await rotated();
    const nonce = 'n'.repeat(24);
    expect(verifyState(now, signState(signedBefore, nonce, 'u1', 'c1'), 'u1', 'c1')).toBe(true);
    expect(verifyState(now, signState(now[0], nonce, 'u1', 'c1'), 'u1', 'c1')).toBe(true);
    expect(verifyState(now, signState('other', nonce, 'u1', 'c1'), 'u1', 'c1')).toBe(false);
    expect(verifyState(now, signState(signedBefore, nonce, 'u1', 'c1'), 'u2', 'c1')).toBe(false);
  });

  it('still verifies as an Actions log ticket, and neither-secret and expired ones fail', async () => {
    const { signedBefore, now } = await rotated();
    const t = { userId: 'u', instanceId: 'i', path: '/repos/o/r/actions/jobs/1/logs' };
    expect(verifyLogTicket(signLogTicket(t, signedBefore), now).ok).toBe(true);
    expect(verifyLogTicket(signLogTicket(t, now[0]), now).ok).toBe(true);
    expect(verifyLogTicket(signLogTicket(t, 'other'), now)).toEqual({ ok: false, reason: 'signature' });
    expect(verifyLogTicket(signLogTicket(t, signedBefore, 0), now, 10 * 60_000)).toEqual({ ok: false, reason: 'expired' });
  });

  it('still verifies as a confirm CSRF token and an upload proof', async () => {
    const { signedBefore, now } = await rotated();
    expect(confirmCsrfOk(now, 'h', 'u', confirmCsrf(signedBefore, 'h', 'u'))).toBe(true);
    expect(confirmCsrfOk(now, 'h', 'u', confirmCsrf('other', 'h', 'u'))).toBe(false);
    const f = { spaceId: 's', path: 'a.md', caller: 'c', condition: { ifNoneMatch: true } };
    expect(uploadProofHolds(now, uploadProof(signedBefore, f), f)).toBe(true);
    expect(uploadProofHolds(now, uploadProof('other', f), f)).toBe(false);
  });

  it("keeps a preview link share's displayed link the one that opens", async () => {
    const { signedBefore, now } = await rotated();
    const stored = linkTokenHash(linkTokenFor(signedBefore, 'share1'));
    expect(linkTokenForShare(now, 'share1', stored)).toBe(linkTokenFor(signedBefore, 'share1'));
    const fresh = linkTokenHash(linkTokenFor(now[0], 'share2'));
    expect(linkTokenForShare(now, 'share2', fresh)).toBe(linkTokenFor(now[0], 'share2'));
    expect(linkTokenForShare(now, 'share3', null)).toBe(linkTokenFor(now[0], 'share3'));
  });

  it('shows no link, and opens nothing, once the key that made a share link has left both stages', () => {
    const stored = linkTokenHash(linkTokenFor('retired', 'share1'));
    expect(linkTokenForShare(['new', 'old'], 'share1', stored)).toBeNull();
    expect(linkTokenIssued(['new', 'old'], 'share1', linkTokenFor('retired', 'share1'))).toBe(false);
    expect(linkTokenIssued(['new', 'old'], 'share1', linkTokenFor('old', 'share1'))).toBe(true);
    expect(linkTokenIssued(['new', 'old'], 'share1', linkTokenFor('new', 'share2'))).toBe(false);
  });
});
