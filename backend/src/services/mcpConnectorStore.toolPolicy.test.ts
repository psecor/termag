import { beforeEach, describe, expect, it, vi } from 'vitest';

// toolPolicyForUser reads the mcp-tool-policy flag the way upstreamAllowlistForUser
// reads the allowlist: a flag the orchestrator never loaded is `loaded: false`.

let ldEnabled = true;
let served: { value: unknown } | null = { value: {} };
vi.mock('../db', () => ({ prisma: { user: { findUnique: vi.fn(async () => null) } } }));
vi.mock('./featureFlags', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./featureFlags')>()),
  flagSourceEnabled: () => ldEnabled,
  jsonVariationOrUnknown: vi.fn(async () => served),
}));

// A fresh store module per test: it warns once per process that the flag never loaded.
let toolPolicyForUser: typeof import('./mcpConnectorStore').toolPolicyForUser;
let toolPolicyForUserId: typeof import('./mcpConnectorStore').toolPolicyForUserId;
let toolRulesFor: typeof import('./mcpToolPolicy').toolRulesFor;
let TOOL_POLICY_NOT_LOADED: string;

const user = { id: 'u1' } as Parameters<typeof toolPolicyForUser>[0];
const URL = 'https://mcp.example.test/mcp';

beforeEach(async () => {
  ldEnabled = true;
  served = { value: {} };
  vi.restoreAllMocks();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.resetModules();
  ({ toolPolicyForUser, toolPolicyForUserId } = await import('./mcpConnectorStore'));
  ({ toolRulesFor, TOOL_POLICY_NOT_LOADED } = await import('./mcpToolPolicy'));
});

describe('toolPolicyForUser', () => {
  it('restricts nothing for a loaded {}', async () => {
    const p = await toolPolicyForUser(user);
    expect(p.loaded).toBe(true);
    expect(toolRulesFor(p, URL)).toEqual([]);
  });

  it('is loaded: false, refusing every tools/call, with no SDK key', async () => {
    ldEnabled = false;
    const p = await toolPolicyForUser(user);
    expect(p.loaded).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('never loaded'));
    expect(toolRulesFor(p, URL)).toEqual([{ allow: [], why: TOOL_POLICY_NOT_LOADED }]);
  });

  it('is loaded: false when the evaluation errored (SDK not initialised or failed, flag missing)', async () => {
    served = null;
    const p = await toolPolicyForUser(user);
    expect(p.loaded).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('never loaded'));
  });

  it('refuses every tools/call for a loaded value that is not an object', async () => {
    served = { value: ['x'] };
    const p = await toolPolicyForUser(user);
    expect(p.loaded).toBe(true);
    expect(toolRulesFor(p, URL)[0].allow).toEqual([]);
  });

  it('refuses every tools/call when its owner is unknown', async () => {
    expect((await toolPolicyForUserId('nobody')).loaded).toBe(false);
  });
});
