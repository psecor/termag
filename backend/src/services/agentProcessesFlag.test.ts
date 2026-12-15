import { describe, expect, it, vi } from 'vitest';

const ld = vi.hoisted(() => ({ on: new Set<string>(), calls: [] as unknown[][] }));
vi.mock('./featureFlags', async importOriginal => ({ ...(await importOriginal<typeof import('./featureFlags')>()),
  boolVariation: vi.fn(async (key: string, ...rest: unknown[]) => { ld.calls.push([key, ...rest]); return ld.on.has(key); }),
}));
const engine = vi.hoisted(() => ({ configured: true }));
vi.mock('./agentProcesses/engine', () => ({ engineConfigured: () => engine.configured }));

import { AGENT_PROCESSES_FLAG, agentProcessesEnabled } from './agentProcessesFlag';

const user = { id: 'u1' } as unknown as Parameters<typeof agentProcessesEnabled>[0];
const box = { id: 'b1', name: 'box', kind: 'ec2' } as unknown as NonNullable<Parameters<typeof agentProcessesEnabled>[1]>;

describe('agent-processes-enabled', () => {
  it('is off by default and on where the flag source says, read for the owner and the box', async () => {
    engine.configured = true;
    ld.on = new Set();
    expect(await agentProcessesEnabled(user, box)).toBe(false);
    ld.on = new Set([AGENT_PROCESSES_FLAG]);
    expect(await agentProcessesEnabled(user, box)).toBe(true);
    expect(ld.calls.at(-1)).toEqual([AGENT_PROCESSES_FLAG, user, false, box]);
  });

  it('reads for the owner alone where no box acts', async () => {
    engine.configured = true;
    ld.on = new Set([AGENT_PROCESSES_FLAG]);
    expect(await agentProcessesEnabled(user)).toBe(true);
    expect(ld.calls.at(-1)).toEqual([AGENT_PROCESSES_FLAG, user, false, null]);
  });

  it('is off with no engine configured, without evaluating the flag', async () => {
    engine.configured = false;
    ld.on = new Set([AGENT_PROCESSES_FLAG]);
    ld.calls = [];
    expect(await agentProcessesEnabled(user, box)).toBe(false);
    expect(ld.calls).toEqual([]);
  });
});
