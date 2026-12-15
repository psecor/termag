import { describe, it, expect, beforeEach } from 'vitest';
import { ALLOW_TTL_MS, bearerFrom, decideClaudeRequest, isOpenAiPath, type ClaudeAuthzDeps } from './claudeAuthz';
import type { AuthzBox } from './gatewayAuthz';
import { OWNER_SUSPENDED_MESSAGE } from './ownerAccess';

const BOX_TOKEN = 'tmag_box_token_sentinel_0123456789'; // gitleaks:allow (test sentinel)
const MANAGED: AuthzBox = { userId: 'owner1', instanceId: 'inst1', managed: true, email: 'o@example.com' };
const PATH = '/model/us.anthropic.claude-opus-x/invoke-with-response-stream';

let clock = 1_000_000;
let lookups = 0;
let box: AuthzBox | null = MANAGED;
let enabled = true;
let codex = true;
let astra = false;
const CODEX_PATH = '/openai/v1/responses';

function deps(over: Partial<ClaudeAuthzDeps> = {}): ClaudeAuthzDeps {
  return {
    configured: true,
    boxForToken: async t => { lookups++; return t === BOX_TOKEN ? box : null; },
    gatewayEnabled: async () => enabled,
    codexEnabled: async () => codex,
    codexAstraEnabled: async () => astra,
    now: () => clock,
    ...over,
  };
}
const decide = (authorization: string | undefined = `Bearer ${BOX_TOKEN}`, d = deps()) =>
  decideClaudeRequest({ path: PATH, authorization }, d);

// The allow cache is module state; moving the clock past its TTL keeps each
// test from seeing the previous one's allows.
beforeEach(() => {
  clock += ALLOW_TTL_MS;
  lookups = 0;
  box = MANAGED;
  enabled = true;
  codex = true;
  astra = false;
});

describe('decideClaudeRequest', () => {
  it("refuses a suspended owner's box token with the reason, before anything else", async () => {
    box = { userId: 'owner1', instanceId: 'inst1', managed: false, ownerRefusal: OWNER_SUSPENDED_MESSAGE };
    expect(await decide()).toMatchObject({ allow: false, status: 403, message: OWNER_SUSPENDED_MESSAGE });
  });

  it("allows a managed box's own token, naming the box for Envoy's access log", async () => {
    expect(await decide()).toEqual({
      allow: true,
      audit: `user=owner1 instance=inst1 ${PATH} allowed`,
      headers: { 'x-termag-user': 'owner1', 'x-termag-instance': 'inst1', 'x-termag-email': 'o@example.com' },
    });
  });

  it('asks for a Bearer token, and refuses an unknown or revoked one', async () => {
    expect(await decide('')).toMatchObject({ allow: false, status: 401, headers: { 'www-authenticate': expect.stringContaining('Bearer') } });
    expect(await decide(`Basic ${Buffer.from(`x:${BOX_TOKEN}`).toString('base64')}`)).toMatchObject({ allow: false, status: 401 });
    expect(await decide('Bearer tmag_other')).toMatchObject({ allow: false, status: 401, message: expect.stringMatching(/Unknown or revoked/) });
  });

  it("refuses a box termag does not manage, and a user's laptop agent, even with valid tokens", async () => {
    box = { userId: 'owner1', instanceId: 'inst2', managed: false };
    expect(await decide()).toMatchObject({ allow: false, status: 403, message: expect.stringMatching(/managed box/) });
  });

  it('refuses when the owner turned the gateway off, or the orchestrator has none', async () => {
    enabled = false;
    expect(await decide()).toMatchObject({ allow: false, status: 403, message: expect.stringMatching(/turned off/) });
    enabled = true;
    expect(await decide('', deps({ configured: false }))).toMatchObject({ allow: false, status: 403, message: expect.stringMatching(/no Claude gateway/) });
  });

  it('remembers an allow for a few seconds, then looks the token up again', async () => {
    await decide();
    clock += ALLOW_TTL_MS - 1;
    expect(await decide()).toMatchObject({ allow: true, audit: expect.stringMatching(/\(cached\)$/) });
    expect(lookups).toBe(1);
    clock += 1;
    box = null;
    expect(await decide()).toMatchObject({ allow: false, status: 401 });
    expect(lookups).toBe(2);
  });

  it('never remembers a refusal, so fixing the cause works on the next call', async () => {
    enabled = false;
    expect(await decide()).toMatchObject({ allow: false });
    enabled = true;
    expect(await decide()).toMatchObject({ allow: true });
  });

  it('lets a revoked token or a gateway turned off take effect once the allow expires', async () => {
    await decide();
    box = null;
    expect(await decide()).toMatchObject({ allow: true });
    clock += ALLOW_TTL_MS;
    expect(await decide()).toMatchObject({ allow: false, status: 401 });

    box = MANAGED;
    await decide();
    enabled = false;
    clock += ALLOW_TTL_MS;
    expect(await decide()).toMatchObject({ allow: false, status: 403, message: expect.stringMatching(/turned off/) });
  });

  it('never puts the token in the audit line or a refusal', async () => {
    const all = [await decide(), await decide('Bearer tmag_other'), await decide()];
    for (const d of all) {
      expect(JSON.stringify({ audit: d.audit, message: d.allow ? '' : d.message, headers: d.headers })).not.toContain(BOX_TOKEN);
    }
  });
});

describe("decideClaudeRequest on Codex's route (/openai/)", () => {
  const codexCall = (authorization: string | undefined = `Bearer ${BOX_TOKEN}`, path = CODEX_PATH) => decideClaudeRequest({ path, authorization }, deps());

  it('allows a managed box whose user has chat-codex-enabled', async () => {
    expect(await codexCall()).toMatchObject({ allow: true, audit: `user=owner1 instance=inst1 ${CODEX_PATH} allowed` });
  });

  it("refuses it with chat-codex-enabled off, in OpenAI's error shape, while Claude's calls go on", async () => {
    codex = false;
    expect(await codexCall()).toEqual({
      allow: false, status: 403,
      message: expect.stringMatching(/Codex .* not on for you/),
      audit: expect.stringMatching(/codex off$/),
      body: { error: { type: 'permission_error', code: 'codex_not_enabled', message: expect.stringMatching(/chat-codex-enabled/) } },
    });
    expect(await decide()).toMatchObject({ allow: true });
  });

  it('reads the flag on every call, a cached allow included', async () => {
    expect(await codexCall()).toMatchObject({ allow: true });
    codex = false;
    expect(await codexCall()).toMatchObject({ allow: false, status: 403 });
    expect(lookups).toBe(1);
  });

  it('only grants Astra metadata on a Codex call with the Astra flag on, even when the box lookup is cached', async () => {
    astra = true;
    expect((await codexCall()).headers).toMatchObject({ 'x-termag-codex-astra': 'true' });
    expect((await decide()).headers).not.toHaveProperty('x-termag-codex-astra');
    astra = false;
    expect((await codexCall()).headers).not.toHaveProperty('x-termag-codex-astra');
    expect(lookups).toBe(1);
  });

  it("refuses an unknown token, a gateway turned off and an unmanaged box as OpenAI errors, without asking the flag", async () => {
    let asked = 0;
    const d = deps({ codexEnabled: async () => { asked++; return true; } });
    expect(await decideClaudeRequest({ path: CODEX_PATH, authorization: 'Bearer tmag_other' }, d)).toMatchObject({
      allow: false, status: 401, body: { error: { type: 'authentication_error', code: 'invalid_box_token', message: expect.stringMatching(/Unknown or revoked/) } },
    });
    expect(await decideClaudeRequest({ path: CODEX_PATH, authorization: undefined }, d)).toMatchObject({ allow: false, status: 401, headers: { 'www-authenticate': expect.stringContaining('Bearer') } });
    enabled = false;
    expect(await decideClaudeRequest({ path: CODEX_PATH, authorization: `Bearer ${BOX_TOKEN}` }, d)).toMatchObject({
      allow: false, status: 403, body: { error: { code: 'gateway_refused', message: expect.stringMatching(/turned off/) } },
    });
    expect(asked).toBe(0);
  });

  it("gates every spelling of an /openai/ path, and no Claude path", async () => {
    codex = false;
    for (const p of [CODEX_PATH, '//openai/v1/responses', '/OpenAI/v1/responses', '/%6Fpenai/v1/responses', '/model/../openai/v1/responses', '/openai', '/./openai/v1/models']) {
      expect(isOpenAiPath(p), p).toBe(true);
      expect(await codexCall(undefined, p), p).toMatchObject({ allow: false, status: 403 });
    }
    for (const p of [PATH, '/model/us.openai.gpt-6.2-sol/invoke', '/openaiv1/responses', '/v1/openai']) {
      expect(isOpenAiPath(p), p).toBe(false);
    }
  });
});

describe('bearerFrom', () => {
  it('takes exactly one Bearer credential', () => {
    expect(bearerFrom(`bearer ${BOX_TOKEN}`)).toBe(BOX_TOKEN);
    expect(bearerFrom(`Bearer ${BOX_TOKEN} extra`)).toBeNull();
    expect(bearerFrom('Bearer')).toBeNull();
    expect(bearerFrom(`token ${BOX_TOKEN}`)).toBeNull();
  });
});
