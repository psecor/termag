import { describe, expect, it } from 'vitest';
import type { SpaceRole } from '../spaces/spaceAccess';
import { recordInput } from './input';
import type { ProcessCaller } from './model';
import { memoryRecordStore } from './recordsTestkit';

function setup(opts: { enabled?: boolean; spaceRoles?: Record<string, SpaceRole> } = {}) {
  const mem = memoryRecordStore();
  const roles = new Map<string, SpaceRole>([['owner1', 'owner'], ['editor1', 'editor'], ['viewer1', 'viewer']]);
  const routed: string[] = [];
  const svc = recordInput({
    store: mem.store,
    router: { route: async (r) => { routed.push(r.id); return []; } },
    enabled: async () => opts.enabled ?? true,
    resolve: async (ref) => (ref === 'p1' || ref === 'shop:ci' ? { id: 'p1', slug: 'ci', spaceId: 'sp1', userProjectId: 'up1' } : null),
    // The caller's role in the process's files space, after its read-only cap (as for starting an instance).
    spaceRoleOf: async (caller, spaceId) => (spaceId === 'sp1' ? (opts.spaceRoles ?? { owner1: 'owner', editor1: 'editor', viewer1: 'viewer' })[caller.userId] ?? null : null),
    roleIn: async (userId, up) => (up === 'up1' ? roles.get(userId) ?? null : null),
    log: () => {},
  });
  return { svc, mem, routed };
}
const body = { kind: 'ci-result', keys: ['sha:ab12'], body: { conclusion: 'success' } };
const person = (userId: string): ProcessCaller => ({ userId, via: 'device' });

describe('termag process input: who may add a record', () => {
  it("lets the project's editors and owners add one, as a person", async () => {
    const { svc, mem, routed } = setup();
    for (const u of ['owner1', 'editor1']) {
      const r = await svc.input({ userId: u, via: u === 'owner1' ? 'browser' : 'device' }, 'shop:ci', { ...body, body: { by: u } });
      expect(r.status, u).toBe(201);
    }
    expect(mem.records.map((r) => [r.producer, r.trust])).toEqual([['person:owner1', 'person'], ['person:editor1', 'person']]);
    expect(routed).toHaveLength(2);
  });

  it('refuses a non-member with 404, as if there were no process', async () => {
    const { svc, mem } = setup();
    const r = await svc.input(person('stranger'), 'p1', body);
    expect(r).toMatchObject({ status: 404, body: { code: 'not_found' } });
    expect(await svc.input(person('owner1'), 'nope', body)).toMatchObject({ status: 404, body: { code: 'not_found' } });
    expect(mem.records).toHaveLength(0);
  });

  it('refuses a viewer with 403', async () => {
    const { svc, mem } = setup();
    expect(await svc.input(person('viewer1'), 'p1', body)).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    expect(mem.records).toHaveLength(0);
  });

  it("needs an editor or owner of the process's files space too, as starting an instance does", async () => {
    // A project owner the space's owner demoted to viewer, or removed from the space: refused like a start.
    const demoted = setup({ spaceRoles: { owner1: 'viewer', editor1: 'editor' } });
    expect(await demoted.svc.input(person('owner1'), 'p1', body)).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    const removed = setup({ spaceRoles: { editor1: 'editor' } });
    expect(await removed.svc.input(person('owner1'), 'p1', body)).toMatchObject({ status: 404, body: { code: 'not_found' } });
    expect(await removed.svc.input(person('editor1'), 'p1', body)).toMatchObject({ status: 201 });
    // A read-only space caps everyone at viewer.
    const frozen = setup({ spaceRoles: { owner1: 'viewer', editor1: 'viewer' } });
    for (const u of ['owner1', 'editor1']) expect(await frozen.svc.input(person(u), 'p1', body), u).toMatchObject({ status: 403, body: { code: 'forbidden' } });
    for (const m of [demoted, removed, frozen]) expect(m.routed.length).toBeLessThanOrEqual(1);
    expect(demoted.mem.records).toHaveLength(0);
    expect(frozen.mem.records).toHaveLength(0);
  });

  it("answers 404, as if there were no process, to a caller with no role in its files space, whoever they are", async () => {
    const { svc, mem } = setup({ spaceRoles: {} });
    for (const c of [person('viewer1'), person('owner1'), { userId: 'owner1', via: 'box' as const, instanceId: 'i-1' }, { userId: 'owner1', via: 'box-device' as const }]) {
      expect(await svc.input(c, 'p1', body)).toMatchObject({ status: 404, body: { code: 'not_found' } });
    }
    expect(mem.records).toHaveLength(0);
  });

  it("refuses a box's own credential and a sign-in made on a box, even the owner's", async () => {
    const { svc, mem } = setup();
    expect(await svc.input({ userId: 'owner1', via: 'box', instanceId: 'i-1' }, 'p1', body)).toMatchObject({ status: 403, body: { code: 'not_a_person' } });
    expect(await svc.input({ userId: 'owner1', via: 'box-device' }, 'p1', body)).toMatchObject({ status: 403, body: { code: 'not_a_person' } });
    expect(mem.records).toHaveLength(0);
  });

  it('answers 404 agent_processes_disabled with the flag off', async () => {
    const { svc } = setup({ enabled: false });
    expect(await svc.input(person('owner1'), 'p1', body)).toMatchObject({ status: 404, body: { code: 'agent_processes_disabled' } });
  });

  it('answers 400 for a bad record and 200 for one seen before', async () => {
    const { svc } = setup();
    expect(await svc.input(person('owner1'), 'p1', { ...body, keys: 'sha:ab12' })).toMatchObject({ status: 400, body: { code: 'invalid_record' } });
    expect(await svc.input(person('owner1'), 'p1', { ...body, keys: ['termagRecordId:x'] })).toMatchObject({ status: 400 });
    expect((await svc.input(person('owner1'), 'p1', body)).status).toBe(201);
    expect(await svc.input(person('editor1'), 'p1', body)).toMatchObject({ status: 200, body: { created: false } });
  });
});
