import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'module';
import { CODEX_PANE_MEMORY_CAPABILITY, CODEX_PANE_MEMORY_FLAG, withCodexPaneMemory } from './codexPaneMemory';
import { FLAG_REGISTRY } from '../flags';

const host = { userId: 'u1', instanceId: 'box1' };
const capable = () => [CODEX_PANE_MEMORY_CAPABILITY];
const start = { sessionName: 'ada-web-agent', cwd: '/home/ada/termag/projects/web', project: 'web', workstream: 'main' };

describe('codex-pane-space-memory-enabled', () => {
  it('is registered, default off, read for the owner and box, and by the browser for What\'s new', () => {
    expect(FLAG_REGISTRY[CODEX_PANE_MEMORY_FLAG]).toMatchObject({ kind: 'boolean', fallback: false, server: ['user+box'], client: true, lifecycle: 'release' });
  });

  it('on: the pane start carries spaceMemory: true, read for the project\'s owner and box', async () => {
    const flagOn = vi.fn(async () => true);
    expect(await withCodexPaneMemory(host, start, { capabilities: capable, flagOn })).toEqual({ ...start, spaceMemory: true });
    expect(flagOn).toHaveBeenCalledWith(host);
  });

  it('off: the payload is as before, and a spaceMemory a caller set is dropped', async () => {
    expect(await withCodexPaneMemory(host, start, { capabilities: capable, flagOn: async () => false })).toEqual(start);
    expect(await withCodexPaneMemory(host, { ...start, spaceMemory: true }, { capabilities: capable, flagOn: async () => false })).toEqual(start);
  });

  it('an agent that does not announce codex-pane-memory-v1 gets the payload as before, and the flag is not read', async () => {
    const flagOn = vi.fn(async () => true);
    expect(await withCodexPaneMemory(host, { ...start, spaceMemory: true }, { capabilities: () => ['space-memory-v1'], flagOn })).toEqual(start);
    expect(flagOn).not.toHaveBeenCalled();
  });

  it('the capability is the one the agent announces', () => {
    const { helloCapabilities } = createRequire(import.meta.url)('../../../agent/hello-capabilities.js') as { helloCapabilities: () => string[] };
    expect(helloCapabilities()).toContain(CODEX_PANE_MEMORY_CAPABILITY);
  });

  it('a flag that cannot be read loads nothing, and the pane still starts', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await withCodexPaneMemory(host, start, { capabilities: capable, flagOn: async () => { throw new Error('ld down'); } })).toEqual(start);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('ld down'));
    warn.mockRestore();
  });
});
