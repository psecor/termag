/**
 * Adding a record by hand: `termag process input <ref> --kind --keys --file`,
 * POST /api/agent-processes/:ref/records ("Records and
 * messages"). It writes through `writeRecord`, the entry point every input
 * adapter uses, as `person:<userId>` with trust `person`. The process names
 * the project the record goes to, and is kept as its provenance.
 *
 * Who may: the project's editors and owners (UserProjectMember, through
 * projectAccess.ts), and only as a person: a box's own credential, or a CLI
 * sign-in made on a box, is refused. A non-member, or anyone with no role in the
 * process's files space, gets 404, as if the process didn't exist; a viewer gets 403.
 */
import type { RouteResult } from '../../routes/routeResult';
import { roleAtLeast, type SpaceRole } from '../spaces/spaceAccess';
import { DISABLED, isPerson, NOT_FOUND, refusal, type ProcessCaller } from './model';
import { writeRecord, type RecordRouter, type RecordStore } from './records';

export interface InputProcess {
  id: string;
  slug: string;
  /** The files space the process lives in. */
  spaceId: string;
  userProjectId: string;
}

export interface InputDeps {
  store: RecordStore;
  router: RecordRouter;
  /** An engine is configured and agent-processes-enabled is on for this person. */
  enabled(userId: string): Promise<boolean>;
  /** A process id, or `<space>:<slug>` (the space by id or name). */
  resolve(ref: string): Promise<InputProcess | null>;
  /** The person's role in the project (projectAccess.ts `roleOf`), null when they aren't a member. */
  roleIn(userId: string, userProjectId: string): Promise<SpaceRole | null>;
  /** The caller's role in the process's files space after its read-only cap (processesPrisma.ts `prismaProcessSpaces.role`), null for none: what starting an instance checks. */
  spaceRoleOf(caller: ProcessCaller, spaceId: string): Promise<SpaceRole | null>;
  log?: (line: string) => void;
}

const no = (status: number, code: string, error: string): RouteResult => ({ status, body: { error, code } });

export function recordInput(deps: InputDeps) {
  async function input(caller: ProcessCaller, ref: string, body: Record<string, unknown>): Promise<RouteResult> {
    if (!(await deps.enabled(caller.userId))) return no(DISABLED.status, DISABLED.code, DISABLED.error);
    const p = await deps.resolve(ref);
    const role = p ? await deps.roleIn(caller.userId, p.userProjectId) : null;
    if (!p || !role) return no(NOT_FOUND.status, NOT_FOUND.code, NOT_FOUND.error);
    // A process the caller has no role in the files space of is hidden, as it is from show and load: 404 before any 403.
    const spaceRole = await deps.spaceRoleOf(caller, p.spaceId);
    if (!spaceRole) return no(NOT_FOUND.status, NOT_FOUND.code, NOT_FOUND.error);
    if (!isPerson(caller)) {
      return no(403, 'not_a_person', caller.via === 'box'
        ? "A box's own credential can't add records: a project editor or owner does, from the browser or from `termag` signed in on a laptop"
        : 'This sign-in was made on a box, where every process can use it, so it can\'t add records: do this from the browser or from `termag` signed in on a laptop');
    }
    if (!roleAtLeast(role, 'editor')) return no(403, 'forbidden', `You are a ${role} of this project; adding a record needs an editor or owner`);
    // A record starts instances and ends waits, so the process's space must let the person start one (the same gate).
    const refused = refusal('start', caller, spaceRole);
    if (refused) return no(refused.status, refused.code, refused.error);

    const strings = (v: unknown) => (v === undefined ? [] : Array.isArray(v) ? v : null);
    const keys = strings(body.keys);
    const entities = strings(body.entities);
    if (!keys || !entities) return no(400, 'invalid_record', 'keys and entities must be lists of <type>:<value>');
    const r = await writeRecord(deps, {
      userProjectId: p.userProjectId, processId: p.id, kind: body.kind as string, keys: keys as string[], entities: entities as string[],
      body: body.body ?? null, source: `person:${caller.userId}`, trust: 'person',
      summary: typeof body.summary === 'string' ? body.summary : undefined,
      dedupeKey: typeof body.dedupeKey === 'string' ? body.dedupeKey : undefined,
    });
    if (!r.ok) return no(r.code === 'record_too_large' ? 413 : 400, r.code, r.error);
    (deps.log ?? console.log)(`[AGENT-PROCESSES] project ${p.userProjectId} (through process ${p.id}): record ${r.record.id} (${r.record.kind}) added by ${caller.userId}${r.created ? '' : ' (seen before)'}`);
    return {
      status: r.created ? 201 : 200,
      body: {
        record: { id: r.record.id, kind: r.record.kind, keys: r.record.keys, entities: r.record.entities, summary: r.record.summary, receivedAt: r.record.receivedAt.toISOString() },
        created: r.created,
        deliveries: r.deliveries.map((d) => ({ messageName: d.messageName, result: d.result, processInstanceId: d.processInstanceId })),
      },
    };
  }
  return { input };
}

export type RecordInputService = ReturnType<typeof recordInput>;
