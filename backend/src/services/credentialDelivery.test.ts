import { describe, it, expect, vi } from 'vitest';

const registry = vi.hoisted(() => ({ agent: null as unknown, sent: [] as unknown[] }));
const db = vi.hoisted(() => ({ updates: [] as { where: { id: string }; data: { githubDeliveredAt: Date | null } }[], status: 'ready' }));
vi.mock('../db', () => ({
  prisma: {
    user: { findUnique: async () => ({ id: 'u', googleEmail: 'u@example.com', displayName: 'U', unixUsername: 'u', defaultAgentProvider: 'claude', claudeGatewayEnabled: true }) },
    instance: {
      findUnique: async () => ({ id: 'i', name: 'box', kind: 'ec2', status: db.status }),
      update: async (args: { where: { id: string }; data: { githubDeliveredAt: Date | null } }) => {
        db.updates.push(args);
        return {};
      },
    },
  },
}));
vi.mock('./agentRegistry', () => ({
  connectedOwnedBoxIds: () => [],
  instanceAgentTransport: () => registry.agent,
  sendToInstanceAgent: vi.fn(async (...args: unknown[]) => { registry.sent.push(args); }),
}));
const store = vi.hoisted(() => ({ config: null as unknown, read: async (): Promise<unknown> => null }));
vi.mock('./credentialStore', () => ({
  getCredentialStoreConfig: () => store.config,
  githubStoreDeps: () => ({
    read: () => store.read(),
    readSnapshot: async () => {
      const secret = await store.read();
      return secret ? { secret, ciphertext: Buffer.alloc(0), updatedAt: new Date('2026-10-28T10:00:00.000Z') } : null;
    },
  }),
}));

const ld = vi.hoisted(() => ({ contextTokens: undefined as number | undefined, cacheTtl: undefined as string | undefined, subagentTtl: undefined as string | undefined, codexTokens: undefined as number | undefined, reads: [] as unknown[][], ttlReads: [] as unknown[][] }));
vi.mock('./featureFlags', async importOriginal => ({
  ...(await importOriginal<typeof import('./featureFlags')>()),
  numberVariation: vi.fn(async (...args: unknown[]) => {
    ld.reads.push(args);
    const served = args[0] === 'codex-context-tokens' ? ld.codexTokens : ld.contextTokens;
    return served ?? (args[2] as number);
  }),
  stringVariation: vi.fn(async (...args: unknown[]) => {
    ld.ttlReads.push(args);
    const served = args[0] === 'claude-subagent-prompt-cache-ttl' ? ld.subagentTtl : ld.cacheTtl;
    return served ?? (args[2] as string);
  }),
}));

const mcp = vi.hoisted(() => ({ connectors: [] as { id: string; name: string; displayName?: string | null; oauthMetadata?: unknown }[], fail: false }));
vi.mock('./mcpConnectorStore', () => ({
  listConnectors: async () => {
    if (mcp.fail) throw new Error('db down');
    return mcp.connectors;
  },
}));


const { agentTelemetrySettings, deliverToInstance, deliveryInFlight, deliversGithub, planDelivery, providersFor, refusalFor, sessionTelemetrySettings, REASONS } = await import('./credentialDelivery');

const ec2Box = { kind: 'owned-box', user: { id: 'u' }, instance: { id: 'i', userId: 'u', kind: 'ec2' } } as never;
const externalBox = { kind: 'owned-box', user: { id: 'u' }, instance: { id: 'i', userId: 'u', kind: 'external' } } as never;
const V1 = ['credentials-v1'];

const BROKER = { url: 'https://agent.termag.example.com', login: 'octocat', updatedAt: '2026-10-28T10:00:00.000Z' };
const BOTH = ['credentials-v1', 'github-broker-v1'];
const OFF = { claudeSettings: null, claudeOffReason: 'claude-why', githubBroker: null, githubOffReason: 'github-why' };
const ALL = BOTH;

describe('planDelivery', () => {
  it('sends a broker-capable box the broker, and no GitHub token or key', () => {
    const steps = planDelivery({ ...OFF, claudeSettings: { env: {} }, githubBroker: BROKER }, BOTH);
    expect(steps).toEqual([
      { type: 'credentials-apply', provider: 'claude-gateway', payload: { env: {} } },
      { type: 'credentials-apply', provider: 'github', payload: { broker: 'https://agent.termag.example.com', login: 'octocat', updatedAt: '2026-10-28T10:00:00.000Z' } },
    ]);
    expect(JSON.stringify(steps)).not.toMatch(/token|ssh|PRIVATE/i);
  });

  it('removes GitHub from an agent that only knows the pre-broker delivery', () => {
    const [, github] = planDelivery({ ...OFF, githubBroker: BROKER }, ['credentials-v1']);
    expect(github).toEqual({ type: 'credentials-remove', provider: 'github', reason: REASONS.oldAgent });
  });

  it('removes what is not stored, and says why, so a box without credentials is never silent', () => {
    expect(planDelivery(OFF, BOTH)).toEqual([
      { type: 'credentials-remove', provider: 'claude-gateway', reason: 'claude-why' },
      { type: 'credentials-remove', provider: 'github', reason: 'github-why' },
    ]);
  });
});

describe('providersFor', () => {
  it('offers the Claude gateway and GitHub to every agent', () => {
    expect(providersFor(BOTH)).toEqual(['claude-gateway', 'github']);
    expect(providersFor(V1)).toEqual(['claude-gateway', 'github']);
  });
});

describe('deliversGithub', () => {
  it('needs the credential store and a broker URL, as delivery does', () => {
    const before = store.config;
    try {
      store.config = { kmsKeyArn: 'arn:aws:kms:us-east-2:000000000000:key/k' };
      expect(deliversGithub({ GITHUB_BROKER_URL: 'https://agent.termag.example.com' })).toBe(true);
      expect(deliversGithub({})).toBe(false);
      store.config = null;
      expect(deliversGithub({ GITHUB_BROKER_URL: 'https://agent.termag.example.com' })).toBe(false);
    } finally {
      store.config = before;
    }
  });
});

describe('refusalFor', () => {
  it('needs a managed box, and nothing about how it connected', () => {
    expect(refusalFor({ conn: ec2Box, capabilities: V1 })).toBeNull();
    expect(refusalFor({ conn: { kind: 'user-agent', user: { id: 'u' } } as never, capabilities: V1 })).toBe(REASONS.notManaged);
  });

  it("never counts a user's own external machine, even with the capability", () => {
    expect(refusalFor({ conn: externalBox, capabilities: V1 })).toBe(REASONS.notManaged);
  });

  it('delivers nothing to a box with termag setup off, and says why', () => {
    const setupOffBox = { kind: 'owned-box', user: { id: 'u' }, instance: { id: 'i', userId: 'u', kind: 'ec2', setupEnabled: false } } as never;
    expect(refusalFor({ conn: setupOffBox, capabilities: V1 })).toBe(REASONS.setupOff);
  });
});

describe('deliverToInstance', () => {
  const sentSteps = () => registry.sent.map(([, type, body]) => ({ type, ...(body as object) }));

  it('sends nothing at all to a box quarantined after its agent connected', async () => {
    registry.agent = { conn: ec2Box, capabilities: [...BOTH] };
    registry.sent = [];
    db.status = 'quarantined';
    try {
      await deliverToInstance('i', 'u');
    } finally {
      db.status = 'ready';
    }
    expect(registry.sent).toEqual([]);
  });

  it('sends an external box no credential, only removes that say why', async () => {
    registry.agent = { conn: externalBox, capabilities: V1 };
    registry.sent = [];
    await deliverToInstance('i', 'u');
    expect(sentSteps()).toEqual([
      { type: 'credentials-remove', provider: 'claude-gateway', reason: REASONS.notManaged },
      { type: 'credentials-remove', provider: 'github', reason: REASONS.notManaged },
    ]);
  });

  it("plans a managed box's delivery from what is stored, not from how its agent connected", async () => {
    registry.agent = { conn: ec2Box, capabilities: V1 };
    registry.sent = [];
    await deliverToInstance('i', 'u');
    expect(sentSteps().map(s => (s as { reason?: string }).reason)).toEqual([REASONS.noGateway, REASONS.noStore]);
  });

  it('only removes, with reasons, on a managed box while the orchestrator has none of the env', async () => {
    registry.agent = { conn: ec2Box, capabilities: BOTH };
    registry.sent = [];
    await deliverToInstance('i', 'u');
    expect(sentSteps()).toEqual([
      { type: 'credentials-remove', provider: 'claude-gateway', reason: REASONS.noGateway },
      { type: 'credentials-remove', provider: 'github', reason: REASONS.noStore },
    ]);
  });

  it('tells a box it does not manage why it gets no credentials', async () => {
    registry.agent = { conn: externalBox, capabilities: V1 };
    registry.sent = [];
    await deliverToInstance('i', 'u');
    expect(sentSteps().map(s => (s as { provider?: string }).provider)).toEqual(['claude-gateway', 'github']);
  });

  it('still delivers Claude when the GitHub row cannot be decrypted, and leaves GitHub as it was', async () => {
    const env = {
      CLAUDE_GATEWAY_URL: 'https://claude-gateway.termag.example.com',
      CLAUDE_BEDROCK_REGION: 'us-east-2',
      CLAUDE_BEDROCK_MODELS: 'opus=us.anthropic.claude-opus-5-5,sonnet=us.anthropic.claude-sonnet-5-5,haiku=us.anthropic.claude-haiku-4-5',
      GITHUB_BROKER_URL: BROKER.url,
    };
    const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
    Object.assign(process.env, env);
    store.config = { kmsKeyId: 'k' };
    store.read = async () => { throw new Error('KMS unavailable'); };
    registry.agent = { conn: ec2Box, capabilities: ALL };
    registry.sent = [];
    try {
      await expect(deliverToInstance('i', 'u')).rejects.toThrow('KMS unavailable');
      expect(sentSteps().map(s => `${s.type} ${(s as { provider: string }).provider}`)).toEqual([
        'credentials-apply claude-gateway',
      ]);
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      store.config = null;
      store.read = async () => null;
    }
  });

  describe('the auto-compact window (claude-context-tokens)', () => {
    const env = {
      CLAUDE_GATEWAY_URL: 'https://claude-gateway.termag.example.com',
      CLAUDE_BEDROCK_REGION: 'us-east-2',
      CLAUDE_BEDROCK_MODELS: 'opus=us.anthropic.claude-opus-5-5,sonnet=us.anthropic.claude-sonnet-5-5,haiku=us.anthropic.claude-haiku-4-5',
    };
    const gatewayEnv = async (tokens: number | undefined) => {
      const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
      Object.assign(process.env, env);
      ld.contextTokens = tokens;
      ld.reads = [];
      registry.agent = { conn: ec2Box, capabilities: V1 };
      registry.sent = [];
      try {
        await deliverToInstance('i', 'u');
      } finally {
        for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
        ld.contextTokens = undefined;
      }
      const claude = sentSteps().find(s => (s as { provider?: string }).provider === 'claude-gateway') as { payload: { env: Record<string, string> } };
      return claude.payload.env;
    };

    it('is 400K with no flag value, read for the owner and the box', async () => {
      expect((await gatewayEnv(undefined)).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('400000');
      expect(ld.reads[0]?.slice(0, 3)).toEqual(['claude-context-tokens', expect.objectContaining({ id: 'u', unixUsername: 'u' }), 400000]);
      expect(ld.reads[0]?.[3]).toEqual({ id: 'i', name: 'box', kind: 'ec2' });
    });

    it("is the flag's value, clamped to Claude Code's range", async () => {
      expect((await gatewayEnv(350_000)).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('350000');
      expect((await gatewayEnv(5_000)).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('100000');
      expect((await gatewayEnv(4_000_000)).CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('1000000');
    });

    it("is left out at 0, the model's full window", async () => {
      const out = await gatewayEnv(0);
      expect(out.CLAUDE_CODE_USE_BEDROCK).toBe('1');
      expect(out).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
    });

    describe("Codex's (codex-context-tokens)", () => {
      const codexEnv = async (tokens: number | undefined) => {
        ld.codexTokens = tokens;
        try { return await gatewayEnv(undefined); } finally { ld.codexTokens = undefined; }
      };

      it("is left out with no flag value (Codex's own), read for the owner and the box", async () => {
        const out = await codexEnv(undefined);
        expect(out.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('400000');
        expect(out).not.toHaveProperty('TERMAG_CODEX_AUTO_COMPACT_TOKENS');
        const read = ld.reads.find(r => r[0] === 'codex-context-tokens');
        expect(read?.slice(0, 3)).toEqual(['codex-context-tokens', expect.objectContaining({ id: 'u', unixUsername: 'u' }), 0]);
        expect(read?.[3]).toEqual({ id: 'i', name: 'box', kind: 'ec2' });
      });

      it("is the flag's value, clamped to what the box takes, apart from Claude's", async () => {
        const out = await codexEnv(150_000);
        expect(out.TERMAG_CODEX_AUTO_COMPACT_TOKENS).toBe('150000');
        expect(out.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('400000');
        expect((await codexEnv(1_000)).TERMAG_CODEX_AUTO_COMPACT_TOKENS).toBe('64000');
        expect((await codexEnv(4_000_000)).TERMAG_CODEX_AUTO_COMPACT_TOKENS).toBe('1000000');
        expect(await codexEnv(0)).not.toHaveProperty('TERMAG_CODEX_AUTO_COMPACT_TOKENS');
      });
    });
  });

  describe('the prompt cache TTL (claude-prompt-cache-ttl)', () => {
    const env = {
      CLAUDE_GATEWAY_URL: 'https://claude-gateway.termag.example.com',
      CLAUDE_BEDROCK_REGION: 'us-east-2',
      CLAUDE_BEDROCK_MODELS: 'opus=us.anthropic.claude-opus-5-5,sonnet=us.anthropic.claude-sonnet-5-5,haiku=us.anthropic.claude-haiku-4-5',
    };
    const gatewayEnv = async (ttl: string | undefined) => {
      const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
      Object.assign(process.env, env);
      ld.cacheTtl = ttl;
      ld.ttlReads = [];
      registry.agent = { conn: ec2Box, capabilities: V1 };
      registry.sent = [];
      try {
        await deliverToInstance('i', 'u');
      } finally {
        for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
        ld.cacheTtl = undefined;
      }
      const claude = sentSteps().find(s => (s as { provider?: string }).provider === 'claude-gateway') as { payload: { env: Record<string, string> } };
      return claude.payload.env;
    };

    it('is left out with no flag value, read for the owner and the box', async () => {
      const out = await gatewayEnv(undefined);
      expect(out.CLAUDE_CODE_USE_BEDROCK).toBe('1');
      expect(out).not.toHaveProperty('CLAUDE_CODE_PROMPT_CACHE_TTL');
      expect(ld.ttlReads[0]?.slice(0, 3)).toEqual(['claude-prompt-cache-ttl', expect.objectContaining({ id: 'u', unixUsername: 'u' }), '']);
      expect(ld.ttlReads[0]?.[3]).toEqual({ id: 'i', name: 'box', kind: 'ec2' });
    });

    it("is the flag's value when it is 1h or 5m", async () => {
      expect((await gatewayEnv('1h')).CLAUDE_CODE_PROMPT_CACHE_TTL).toBe('1h');
      expect((await gatewayEnv('5m')).CLAUDE_CODE_PROMPT_CACHE_TTL).toBe('5m');
    });

    it('is left out for a value Claude Code would reject', async () => {
      expect(await gatewayEnv('2h')).not.toHaveProperty('CLAUDE_CODE_PROMPT_CACHE_TTL');
    });

    describe("the subagents' TTL (claude-subagent-prompt-cache-ttl)", () => {
      const subagentEnv = async (ttl: string | undefined, main?: string) => {
        ld.subagentTtl = ttl;
        try { return await gatewayEnv(main); } finally { ld.subagentTtl = undefined; }
      };

      it('is left out with no flag value, read for the owner and the box', async () => {
        const out = await subagentEnv(undefined, '1h');
        expect(out.CLAUDE_CODE_PROMPT_CACHE_TTL).toBe('1h');
        expect(out).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL');
        const read = ld.ttlReads.find(r => r[0] === 'claude-subagent-prompt-cache-ttl');
        expect(read?.slice(0, 3)).toEqual(['claude-subagent-prompt-cache-ttl', expect.objectContaining({ id: 'u', unixUsername: 'u' }), '']);
        expect(read?.[3]).toEqual({ id: 'i', name: 'box', kind: 'ec2' });
      });

      it("is the flag's value when it is 1h or 5m, apart from the main conversation's", async () => {
        const out = await subagentEnv('1h');
        expect(out.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL).toBe('1h');
        expect(out).not.toHaveProperty('CLAUDE_CODE_PROMPT_CACHE_TTL');
        expect((await subagentEnv('5m', '1h')).CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL).toBe('5m');
      });

      it('is left out for a value Claude Code would reject', async () => {
        expect(await subagentEnv('1 hour')).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL');
      });
    });
  });

  it('sends nothing to an agent that predates credentials-v1', async () => {
    registry.agent = { conn: ec2Box, capabilities: [] };
    registry.sent = [];
    db.updates = [];
    await deliverToInstance('i', 'u');
    expect(registry.sent).toEqual([]);
    expect(db.updates).toEqual([]);
  });

  it('stamps githubDeliveredAt when the github apply resolves, and clears it on remove', async () => {
    const prev = process.env.GITHUB_BROKER_URL;
    process.env.GITHUB_BROKER_URL = 'https://agent.termag.example.com';
    store.config = { kmsKeyId: 'k' };
    registry.agent = { conn: ec2Box, capabilities: BOTH };
    try {
      store.read = async () => ({ login: 'octocat' });
      db.updates = [];
      registry.sent = [];
      await deliverToInstance('i', 'u');
      expect(db.updates).toHaveLength(1);
      expect(db.updates[0].where).toEqual({ id: 'i' });
      const stamped = db.updates[0].data.githubDeliveredAt;
      expect(stamped).toBeInstanceOf(Date);
      expect(Math.abs((stamped as Date).getTime() - Date.now())).toBeLessThan(5000);

      store.read = async () => null;
      db.updates = [];
      await deliverToInstance('i', 'u');
      expect(db.updates).toEqual([{ where: { id: 'i' }, data: { githubDeliveredAt: null } }]);
    } finally {
      if (prev === undefined) delete process.env.GITHUB_BROKER_URL;
      else process.env.GITHUB_BROKER_URL = prev;
      store.config = null;
      store.read = async () => null;
    }
  });

  it('does not stamp when the github send throws', async () => {
    const { sendToInstanceAgent } = await import('./agentRegistry');
    const prev = process.env.GITHUB_BROKER_URL;
    process.env.GITHUB_BROKER_URL = 'https://agent.termag.example.com';
    store.config = { kmsKeyId: 'k' };
    store.read = async () => ({ login: 'octocat' });
    registry.agent = { conn: ec2Box, capabilities: BOTH };
    db.updates = [];
    vi.mocked(sendToInstanceAgent).mockImplementation(async (...args: unknown[]) => {
      const body = args[2] as { provider?: string };
      if (body?.provider === 'github') throw new Error('broker down');
    });
    try {
      await expect(deliverToInstance('i', 'u')).rejects.toThrow('broker down');
      expect(db.updates).toEqual([]);
    } finally {
      vi.mocked(sendToInstanceAgent).mockImplementation(async (...args: unknown[]) => {
        registry.sent.push(args);
      });
      if (prev === undefined) delete process.env.GITHUB_BROKER_URL;
      else process.env.GITHUB_BROKER_URL = prev;
      store.config = null;
      store.read = async () => null;
    }
  });

  it('does not stamp when the only step is claude', async () => {
    const env = {
      CLAUDE_GATEWAY_URL: 'https://claude-gateway.termag.example.com',
      CLAUDE_BEDROCK_REGION: 'us-east-2',
      CLAUDE_BEDROCK_MODELS: 'opus=us.anthropic.claude-opus-5-5,sonnet=us.anthropic.claude-sonnet-5-5,haiku=us.anthropic.claude-haiku-4-5',
    };
    const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
    Object.assign(process.env, env);
    store.config = { kmsKeyId: 'k' };
    store.read = async () => { throw new Error('KMS unavailable'); };
    registry.agent = { conn: ec2Box, capabilities: V1 };
    registry.sent = [];
    db.updates = [];
    try {
      await expect(deliverToInstance('i', 'u')).rejects.toThrow('KMS unavailable');
      expect(sentSteps().map(s => `${s.type} ${(s as { provider: string }).provider}`)).toEqual([
        'credentials-apply claude-gateway',
      ]);
      expect(db.updates).toEqual([]);
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
      store.config = null;
      store.read = async () => null;
    }
  });
});

describe('planDelivery: telemetry', () => {
  const TELEMETRY = sessionTelemetrySettings(
    { project: '5f0c1e2d3a4b5c6d7e8f9a0b', endpoint: 'https://otel.example.test' },
    { user: 'cmuser01', box: 'cm_box-02' },
  );

  it('sends a telemetry-v1 box metrics, events and traces to the project, with both context keys and no content gate', () => {
    const steps = planDelivery({ ...OFF, telemetry: TELEMETRY }, [...ALL, 'telemetry-v1']);
    expect(steps).toContainEqual({ type: 'credentials-apply', provider: 'telemetry', payload: TELEMETRY });
    expect(TELEMETRY.env).toMatchObject({
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
      CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
      OTEL_TRACES_EXPORTER: 'otlp',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.test',
      OTEL_RESOURCE_ATTRIBUTES: 'telemetry.project_id=5f0c1e2d3a4b5c6d7e8f9a0b,service.name=termag-claude-session,termag.agent=claude,termag.session.kind=interactive,termag.user.id=cmuser01,termag.box.id=cm_box-02',
    });
    expect(Object.keys(TELEMETRY.env).filter(k => k.startsWith('OTEL_LOG_'))).toEqual([]);
  });

  it("blanks every header, client credential and per-signal endpoint the owner's shell could set, and fills none", () => {
    const blank = Object.entries(TELEMETRY.env).filter(([k]) => /HEADERS|CLIENT_|_(METRICS|LOGS|TRACES)_(ENDPOINT|PROTOCOL)$/.test(k));
    expect(blank.map(([k]) => k)).toEqual(expect.arrayContaining([
      'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_CLIENT_KEY', 'OTEL_EXPORTER_OTLP_CLIENT_CERTIFICATE',
      'OTEL_EXPORTER_OTLP_TRACES_HEADERS', 'OTEL_EXPORTER_OTLP_METRICS_CLIENT_KEY', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT',
      'OTEL_EXPORTER_OTLP_TRACES_PROTOCOL',
    ]));
    expect(blank).toHaveLength(18);
    expect(blank.every(([, v]) => v === '')).toBe(true);
  });

  it('leaves the context keys out rather than write one that would need escaping', () => {
    const { env } = sessionTelemetrySettings({ project: 'p1', endpoint: 'https://otel.example.test' }, { user: 'u,x=y', box: 'b1' });
    expect(env.OTEL_RESOURCE_ATTRIBUTES).toBe('telemetry.project_id=p1,service.name=termag-claude-session,termag.agent=claude,termag.session.kind=interactive');
  });

  it('names the agent on the Claude resource, as the other agents name theirs', () => {
    const { env } = sessionTelemetrySettings({ project: 'p1', endpoint: 'https://otel.example.test' }, { user: 'u1', box: 'b1' });
    expect(env.OTEL_RESOURCE_ATTRIBUTES).toContain(',termag.agent=claude,termag.session.kind=interactive');
  });

  it('removes telemetry, with the reason, when the orchestrator ships none', () => {
    expect(planDelivery(OFF, [...ALL, 'telemetry-v1'])).toContainEqual({ type: 'credentials-remove', provider: 'telemetry', reason: REASONS.noTelemetry });
  });

  it('sends an agent without telemetry-v1 no telemetry step, and leaves it out of its providers', () => {
    expect(planDelivery({ ...OFF, telemetry: TELEMETRY }, ALL).some(s => s.provider === 'telemetry')).toBe(false);
    expect(providersFor(ALL)).not.toContain('telemetry');
    expect(providersFor([...ALL, 'telemetry-v1'])).toContain('telemetry');
  });
});

describe('planDelivery: agent telemetry', () => {
  const DEST = { project: '5f0c1e2d3a4b5c6d7e8f9a0b', endpoint: 'https://otel.example.test' };
  const AGENTS = agentTelemetrySettings(DEST, { user: 'cmuser01', box: 'cm_box-02' });

  it("sends an agent-telemetry-v1 box only the destination and Claude's resource without its service name", () => {
    expect(AGENTS).toEqual({
      endpoint: 'https://otel.example.test',
      resourceAttributes: 'telemetry.project_id=5f0c1e2d3a4b5c6d7e8f9a0b,termag.session.kind=interactive,termag.user.id=cmuser01,termag.box.id=cm_box-02',
    });
    const steps = planDelivery({ ...OFF, agentTelemetry: AGENTS }, [...ALL, 'agent-telemetry-v1']);
    expect(steps).toContainEqual({ type: 'credentials-apply', provider: 'agent-telemetry', payload: AGENTS });
  });

  it('shares the context keys, and their refusal, with the Claude Code resource', () => {
    const claude = sessionTelemetrySettings(DEST, { user: 'cmuser01', box: 'cm_box-02' }).env.OTEL_RESOURCE_ATTRIBUTES;
    expect(claude).toBe(AGENTS.resourceAttributes.replace(',termag.session', ',service.name=termag-claude-session,termag.agent=claude,termag.session'));
    expect(agentTelemetrySettings(DEST, { user: 'u,x=y', box: 'b1' }).resourceAttributes)
      .toBe('telemetry.project_id=5f0c1e2d3a4b5c6d7e8f9a0b,termag.session.kind=interactive');
  });

  it("adds the owner's unix username beside the context keys, on every agent's resource", () => {
    const keys = { user: 'cmuser01', box: 'cm_box-02', name: 'alice' };
    expect(agentTelemetrySettings(DEST, keys).resourceAttributes)
      .toBe(`${AGENTS.resourceAttributes},termag.user.name=alice`);
    expect(sessionTelemetrySettings(DEST, keys).env.OTEL_RESOURCE_ATTRIBUTES)
      .toBe('telemetry.project_id=5f0c1e2d3a4b5c6d7e8f9a0b,service.name=termag-claude-session,termag.agent=claude,termag.session.kind=interactive,termag.user.id=cmuser01,termag.box.id=cm_box-02,termag.user.name=alice');
    // Every character the box's resource check (deploy/termag-credentials AGENT_RESOURCE) allows.
    expect(agentTelemetrySettings(DEST, keys).resourceAttributes).toMatch(/^[A-Za-z0-9._=,-]+$/);
  });

  it('leaves the username out when it would need escaping, is missing, or has no context keys to sit beside', () => {
    for (const name of ['a,b=c', 'al ice', '', null, undefined]) {
      expect(agentTelemetrySettings(DEST, { user: 'cmuser01', box: 'cm_box-02', name }).resourceAttributes).toBe(AGENTS.resourceAttributes);
    }
    expect(agentTelemetrySettings(DEST, { user: 'u,x=y', box: 'b1', name: 'alice' }).resourceAttributes)
      .toBe('telemetry.project_id=5f0c1e2d3a4b5c6d7e8f9a0b,termag.session.kind=interactive');
  });

  it('removes agent telemetry, with the reason, when the orchestrator ships none', () => {
    expect(planDelivery(OFF, [...ALL, 'agent-telemetry-v1']))
      .toContainEqual({ type: 'credentials-remove', provider: 'agent-telemetry', reason: REASONS.noAgentTelemetry });
  });

  it('sends an agent without agent-telemetry-v1 no step, whatever else it advertises', () => {
    const steps = planDelivery({ ...OFF, agentTelemetry: AGENTS }, [...ALL, 'telemetry-v1', 'telemetry-replay-v1']);
    expect(steps.some(s => s.provider === 'agent-telemetry')).toBe(false);
    expect(providersFor([...ALL, 'telemetry-v1'])).not.toContain('agent-telemetry');
    expect(providersFor([...ALL, 'agent-telemetry-v1'])).toContain('agent-telemetry');
  });
});

describe('planDelivery: mcp', () => {
  const MCP = { broker: 'https://mcp-broker.example.test', connectors: [{ id: 'c1', name: 'figma' }] };
  const CAPS = [...ALL, 'mcp-broker-v1'];

  it('sends an mcp-broker-v1 box the broker and connector ids and names, nothing secret', () => {
    const steps = planDelivery({ ...OFF, mcp: MCP }, CAPS);
    expect(steps).toContainEqual({ type: 'credentials-apply', provider: 'mcp', payload: MCP });
  });

  it('removes mcp with the reason when there is no broker', () => {
    expect(planDelivery(OFF, CAPS)).toContainEqual({ type: 'credentials-remove', provider: 'mcp', reason: REASONS.noMcpBroker });
  });

  it('sends no mcp step when the connectors could not be read, or to an agent without mcp-broker-v1', () => {
    expect(planDelivery({ ...OFF, mcpUnknown: true }, CAPS).some(s => s.provider === 'mcp')).toBe(false);
    expect(planDelivery({ ...OFF, mcp: MCP }, ALL).some(s => s.provider === 'mcp')).toBe(false);
    expect(providersFor(ALL)).not.toContain('mcp');
    expect(providersFor(CAPS)).toContain('mcp');
  });

  it('adds the agent list only for an mcp-broker-v2 box, empty when the flag left it out', () => {
    const V2 = [...CAPS, 'mcp-broker-v2'];
    const agents = ['codex', 'cursor'];
    expect(planDelivery({ ...OFF, mcp: { ...MCP, agents } }, V2))
      .toContainEqual({ type: 'credentials-apply', provider: 'mcp', payload: { ...MCP, agents } });
    expect(planDelivery({ ...OFF, mcp: MCP }, V2))
      .toContainEqual({ type: 'credentials-apply', provider: 'mcp', payload: { ...MCP, agents: [] } });
    // A v1 script refuses keys it does not know, so it never sees agents.
    expect(planDelivery({ ...OFF, mcp: { ...MCP, agents } }, CAPS))
      .toContainEqual({ type: 'credentials-apply', provider: 'mcp', payload: MCP });
    // mcp-broker-v2 alone is not mcp-broker-v1: no step.
    expect(planDelivery({ ...OFF, mcp: { ...MCP, agents } }, [...ALL, 'mcp-broker-v2']).some(s => s.provider === 'mcp')).toBe(false);
  });
});

describe('deliverToInstance: mcp', () => {
  const mcpSteps = () => (registry.sent as [string, string, { provider: string }][]).filter(([, , p]) => p.provider === 'mcp');

  it('delivers the connector name, never the display name, as the mcpServers key', async () => {
    process.env.MCP_BROKER_URL = 'https://mcp-broker.example.test/';
    try {
      registry.agent = { conn: ec2Box, capabilities: ['credentials-v1', 'mcp-broker-v1'] };
      mcp.connectors = [{ id: 'c1', name: 'claude-docs', displayName: 'Claude Docs' }];
      registry.sent = [];
      await deliverToInstance('i', 'u');
      expect(mcpSteps()).toEqual([['i', 'credentials-apply', { provider: 'mcp', payload: { broker: 'https://mcp-broker.example.test', connectors: [{ id: 'c1', name: 'claude-docs' }] } }, 30_000]]);
    } finally {
      delete process.env.MCP_BROKER_URL;
      mcp.connectors = [];
    }
  });

  it('applies the connectors when the broker is configured, and sends no step when they cannot be read', async () => {
    process.env.MCP_BROKER_URL = 'https://mcp-broker.example.test/';
    try {
      registry.agent = { conn: ec2Box, capabilities: ['credentials-v1', 'mcp-broker-v1'] };
      mcp.connectors = [{ id: 'c1', name: 'figma' }];
      registry.sent = [];
      await deliverToInstance('i', 'u');
      expect(mcpSteps()).toEqual([['i', 'credentials-apply', { provider: 'mcp', payload: { broker: 'https://mcp-broker.example.test', connectors: [{ id: 'c1', name: 'figma' }] } }, 30_000]]);
      mcp.fail = true;
      registry.sent = [];
      await deliverToInstance('i', 'u');
      expect(mcpSteps()).toEqual([]);
    } finally {
      delete process.env.MCP_BROKER_URL;
      mcp.fail = false;
    }
  });
});

describe('deliverToInstance: mcp for the other agents', () => {
  const mcpSteps = () => (registry.sent as [string, string, { provider: string }][]).filter(([, , p]) => p.provider === 'mcp');
  const BROKER = 'https://mcp-broker.example.test';

  it('names every bridged agent for a v2 box, and nothing extra for a v1 box', async () => {
    process.env.MCP_BROKER_URL = `${BROKER}/`;
    try {
      mcp.connectors = [{ id: 'c1', name: 'figma' }];
      registry.agent = { conn: ec2Box, capabilities: ['credentials-v1', 'mcp-broker-v1', 'mcp-broker-v2'] };
      registry.sent = [];
      await deliverToInstance('i', 'u');
      expect(mcpSteps()).toEqual([['i', 'credentials-apply', { provider: 'mcp', payload: {
        broker: BROKER, connectors: [{ id: 'c1', name: 'figma' }],
        agents: ['auggie', 'codex', 'cursor', 'devin', 'gemini', 'pi', 'vibe'],
      } }, 30_000]]);
      registry.agent = { conn: ec2Box, capabilities: ['credentials-v1', 'mcp-broker-v1'] };
      registry.sent = [];
      await deliverToInstance('i', 'u');
      expect(mcpSteps()).toEqual([['i', 'credentials-apply', { provider: 'mcp', payload: { broker: BROKER, connectors: [{ id: 'c1', name: 'figma' }] } }, 30_000]]);
    } finally {
      delete process.env.MCP_BROKER_URL;
    }
  });

  it('never delivers a connector of kind "api" (Google) as an MCP server', async () => {
    process.env.MCP_BROKER_URL = 'https://mcp-broker.example.test';
    try {
      mcp.connectors = [{ id: 'c1', name: 'figma' }, { id: 'cg', name: 'google', oauthMetadata: { api: 'google' } }];
      registry.agent = { conn: ec2Box, capabilities: ['credentials-v1', 'mcp-broker-v1'] };
      registry.sent = [];
      await deliverToInstance('i', 'u');
      expect(mcpSteps()).toEqual([['i', 'credentials-apply', { provider: 'mcp', payload: { broker: 'https://mcp-broker.example.test', connectors: [{ id: 'c1', name: 'figma' }] } }, 30_000]]);
    } finally {
      delete process.env.MCP_BROKER_URL;
      mcp.connectors = [];
    }
  });
});

describe('planDelivery: fireworks', () => {
  const FW = { baseUrl: 'https://claude-gateway.example.test/fireworks' };
  const CAPS = [...ALL, 'fireworks-v1'];

  it('sends a fireworks-v1 box the gateway base, nothing secret and no model list', () => {
    expect(planDelivery({ ...OFF, fireworks: FW }, CAPS)).toContainEqual({ type: 'credentials-apply', provider: 'fireworks', payload: FW });
  });

  it('removes fireworks with the reason when there is no gateway', () => {
    expect(planDelivery(OFF, CAPS)).toContainEqual({ type: 'credentials-remove', provider: 'fireworks', reason: REASONS.noFireworks });
  });

  it('sends no fireworks step to an agent without fireworks-v1', () => {
    expect(planDelivery({ ...OFF, fireworks: FW }, ALL).some(s => s.provider === 'fireworks')).toBe(false);
    expect(providersFor(ALL)).not.toContain('fireworks');
    expect(providersFor(CAPS)).toContain('fireworks');
  });
});

describe('deliverToInstance: fireworks', () => {
  const steps = () => (registry.sent as [string, string, { provider: string }][]).filter(([, , p]) => p.provider === 'fireworks');

  it('applies the gateway base (no model list) when it is configured', async () => {
    process.env.FIREWORKS_GATEWAY_URL = 'https://claude-gateway.example.test/fireworks/';
    try {
      registry.agent = { conn: ec2Box, capabilities: ['credentials-v1', 'fireworks-v1'] };
      registry.sent = [];
      await deliverToInstance('i', 'u');
      expect(steps()).toEqual([['i', 'credentials-apply', {
        provider: 'fireworks',
        payload: { baseUrl: 'https://claude-gateway.example.test/fireworks' },
      }, 30_000]]);
    } finally {
      delete process.env.FIREWORKS_GATEWAY_URL;
    }
  });
});

describe('bazel-cache', () => {
  it('is gated on bazel-cache-v2, not option A\'s -v1', () => {
    expect(providersFor([...ALL, 'bazel-cache-v2'])).toContain('bazel-cache');
    expect(providersFor([...ALL, 'bazel-cache-v1'])).not.toContain('bazel-cache');
  });

  it('is never in planDelivery: its step goes through its own queue', () => {
    expect(planDelivery(OFF, [...ALL, 'bazel-cache-v2']).some(s => s.provider === 'bazel-cache')).toBe(false);
  });

  it('is sent at connect, unchanged or not, to a managed bazel-cache-v2 box, and removed with the reason from a box that is not managed', async () => {
    const steps = () => (registry.sent as [string, string, Record<string, unknown>][]).filter(([, , p]) => p.provider === 'bazel-cache');
    process.env.BAZEL_CACHE_URL = 'https://termag-bazel-cache-1-us-east-2-an.s3.us-east-2.amazonaws.com';
    try {
      registry.agent = { conn: ec2Box, capabilities: ['credentials-v1', 'bazel-cache-v2'] };
      registry.sent = [];
      await deliverToInstance('i', 'u');
      await deliverToInstance('i', 'u');
      // No flag source here, so the flag is its fallback, off: a remove with seq and flushGeneration, at every connect.
      expect(steps()).toEqual([
        ['i', 'credentials-remove', { provider: 'bazel-cache', reason: expect.stringContaining('box-bazel-cache-enabled'), flushGeneration: 0, seq: expect.any(Number) }, 30_000],
        ['i', 'credentials-remove', { provider: 'bazel-cache', reason: expect.stringContaining('box-bazel-cache-enabled'), flushGeneration: 0, seq: expect.any(Number) }, 30_000],
      ]);
      registry.agent = { conn: externalBox, capabilities: ['credentials-v1', 'bazel-cache-v2'] };
      registry.sent = [];
      await deliverToInstance('i', 'u');
      expect(steps()).toEqual([['i', 'credentials-remove', { provider: 'bazel-cache', reason: REASONS.notManaged }, 30_000]]);
      registry.agent = { conn: ec2Box, capabilities: ['credentials-v1'] };
      registry.sent = [];
      await deliverToInstance('i', 'u');
      expect(steps()).toEqual([]);
    } finally {
      delete process.env.BAZEL_CACHE_URL;
    }
  });
});

describe('deliveryInFlight', () => {
  const tick = () => new Promise(r => setImmediate(r));

  it('names the delivery to a box while it runs and forgets it once it has settled, however it ended', async () => {
    expect(deliveryInFlight('i')).toBeNull();
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    const { sendToInstanceAgent } = await import('./agentRegistry');
    vi.mocked(sendToInstanceAgent).mockImplementationOnce(async () => { await held; throw new Error('box said no'); });
    registry.agent = { conn: externalBox, capabilities: V1 };
    registry.sent = [];
    const run = deliverToInstance('i', 'u');
    const waiting = deliveryInFlight('i');
    expect(waiting).not.toBeNull();
    release();
    await expect(run).rejects.toThrow('box said no');
    // The waiter settles (resolves) although the delivery failed: the failure is the starter's to log.
    await expect(waiting).resolves.toBeUndefined();
    await tick();
    expect(deliveryInFlight('i')).toBeNull();
  });

  it('settles only once every overlapping delivery to the box has (a claim and a credential change at once)', async () => {
    const pending: Array<() => void> = [];
    const { sendToInstanceAgent } = await import('./agentRegistry');
    vi.mocked(sendToInstanceAgent).mockImplementation(() => new Promise<void>(r => { pending.push(r); }));
    registry.agent = { conn: externalBox, capabilities: V1 };
    registry.sent = [];
    const first = deliverToInstance('i', 'u');
    const second = deliverToInstance('i', 'u');
    let settled = false;
    const waiting = deliveryInFlight('i')!.then(() => { settled = true; });
    await tick();
    // An external box gets two removes per delivery, sent one after the other.
    expect(pending.length).toBe(2);
    pending.shift()!(); await tick();   // first's remove 1 done, its remove 2 pending
    pending.shift()!(); await tick();   // second's remove 1 done, its remove 2 pending
    pending.shift()!(); await first; await tick();  // first finished entirely
    expect(settled).toBe(false);
    expect(deliveryInFlight('i')).not.toBeNull();
    pending.shift()!(); await second; await waiting;
    expect(settled).toBe(true);
    await tick();
    expect(deliveryInFlight('i')).toBeNull();
    vi.mocked(sendToInstanceAgent).mockImplementation(async (...args: unknown[]) => { registry.sent.push(args); });
  });
});

describe('cli-go', () => {
  it('is gated on cli-go-v1, and never in planDelivery: cliGoDelivery.ts sends it', () => {
    expect(providersFor([...ALL, 'cli-go-v1'])).toContain('cli-go');
    expect(providersFor(ALL)).not.toContain('cli-go');
    expect(planDelivery(OFF, [...ALL, 'cli-go-v1']).some(s => s.provider === 'cli-go')).toBe(false);
  });

  it('is sent at connect after every other step, github included, with a seq; removed with the reason from a box that is not managed; never to an older agent', async () => {
    const provs = () => (registry.sent as [string, string, Record<string, unknown>][]).map(([, , p]) => p.provider);
    const cliGo = () => (registry.sent as [string, string, Record<string, unknown>][]).filter(([, , p]) => p.provider === 'cli-go');
    registry.agent = { conn: ec2Box, capabilities: [...BOTH, 'cli-go-v1'] };
    registry.sent = [];
    await deliverToInstance('i', 'u');
    // No flag source here, so box-cli-go-enabled is its fallback, off: a remove, with a seq.
    expect(cliGo()).toEqual([['i', 'credentials-remove', { provider: 'cli-go', reason: expect.stringContaining('box-cli-go-enabled'), seq: expect.any(Number) }, 30_000]]);
    expect(provs().indexOf('cli-go')).toBe(provs().length - 1);
    expect(provs().indexOf('github')).toBeLessThan(provs().indexOf('cli-go'));
    registry.agent = { conn: externalBox, capabilities: [...BOTH, 'cli-go-v1'] };
    registry.sent = [];
    await deliverToInstance('i', 'u');
    expect(cliGo()).toEqual([['i', 'credentials-remove', { provider: 'cli-go', reason: REASONS.notManaged }, 30_000]]);
    registry.agent = { conn: ec2Box, capabilities: BOTH };
    registry.sent = [];
    await deliverToInstance('i', 'u');
    expect(cliGo()).toEqual([]);
  });
});
