import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Instance } from '@prisma/client';

// ── An in-memory Instance table with the Prisma semantics the provisioner uses ──

/** An in-memory `shared_role_denies` table, with the Prisma calls boxSharedRole makes. */
const sharedRoleDenyTable = vi.hoisted(() => function sharedRoleDenyTable() {
  const rows: Array<Record<string, any>> = [];
  const hit = (r: Record<string, any>, where: Record<string, any>) => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) return v.in.includes(r[k]);
      if ('lte' in v) return r[k] != null && r[k] <= v.lte;
    }
    return (r[k] ?? null) === v;
  });
  const delegate = {
    findMany: async ({ where }: any) => rows.filter(r => hit(r, where)).map(r => ({ ...r })),
    upsert: async ({ where: { roleName_ec2InstanceId: key }, create, update }: any) => {
      const row = rows.find(r => r.roleName === key.roleName && r.ec2InstanceId === key.ec2InstanceId);
      if (row) Object.assign(row, update); else rows.push({ releaseAfter: null, ...create });
      return {};
    },
    updateMany: async ({ where, data }: any) => {
      const hits = rows.filter(r => hit(r, where));
      for (const r of hits) Object.assign(r, data);
      return { count: hits.length };
    },
    deleteMany: async ({ where }: any) => {
      const gone = rows.filter(r => hit(r, where));
      for (const r of gone) rows.splice(rows.indexOf(r), 1);
      return { count: gone.length };
    },
  };
  return { rows, delegate };
});
const denies = vi.hoisted(() => ({ table: null as null | { rows: Array<Record<string, any>>; delegate: any } }));

const rows = new Map<string, Record<string, any>>();
/** Makes prisma.instance.update throw for the data it matches. */
let failUpdate: ((data: Record<string, any>) => boolean) | null = null;

function matches(row: Record<string, any>, where: Record<string, any>): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === 'AND') return (v as any[]).every(w => matches(row, w));
    if (k === 'OR') return (v as any[]).some(w => matches(row, w));
    if (v && typeof v === 'object' && !(v instanceof Date)) {
      if ('in' in v) return v.in.includes(row[k]);
      if ('notIn' in v) return !v.notIn.includes(row[k]);
      if ('not' in v) return row[k] !== v.not;
      if ('lt' in v) return row[k] != null && row[k] < v.lt;
    }
    if (v instanceof Date) return row[k] instanceof Date && row[k].getTime() === v.getTime();
    return (row[k] ?? null) === v;
  });
}

const byAttemptThenCreated = (a: Record<string, any>, b: Record<string, any>) => {
  const at = a.cleanupAttemptedAt?.getTime() ?? -Infinity;
  const bt = b.cleanupAttemptedAt?.getTime() ?? -Infinity;
  return at - bt || a.createdAt.getTime() - b.createdAt.getTime();
};

vi.mock('../db', () => ({
  prisma: {
    instance: {
      update: async ({ where, data }: any) => {
        const row = rows.get(where.id);
        if (!row) throw new Error('Record to update not found');
        if (failUpdate?.(data)) throw new Error('connection terminated unexpectedly');
        Object.assign(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0;
        for (const row of rows.values()) if (matches(row, where)) { Object.assign(row, data); count++; }
        return { count };
      },
      findUnique: async ({ where }: any) => (rows.has(where.id) ? { ...rows.get(where.id) } : null),
      findMany: async ({ where, take }: any) =>
        [...rows.values()].filter(r => matches(r, where)).sort(byAttemptThenCreated).slice(0, take).map(r => ({ ...r })),
    },
    // The shared role's deny list (boxSharedRole.withSharedRoleLock) and its table.
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ $executeRaw: async () => 0, sharedRoleDeny: denies.table!.delegate }),
    get sharedRoleDeny() { return denies.table!.delegate; },
  },
}));
const remembered = vi.hoisted(() => [] as Array<[string, string]>);
vi.mock('./boxSourceBinding', () => ({ rememberPrivateIp: (id: string, ip: string) => { remembered.push([id, ip]); } }));
vi.mock('./sshKeySync', () => ({ ownerAuthorizedKeyLines: async () => [] }));
const resumed = vi.hoisted(() => [] as string[]);
vi.mock('./boxQuarantine', () => ({ resumeQuarantineAfterLaunch: async (id: string) => { resumed.push(id); } }));

// ── Fake EC2 + IAM, with the NotFound / DeleteConflict behavior of the real ones ──

const aws = {
  instances: new Map<string, string>(),
  sgs: new Set<string>(),
  roles: new Map<string, { inline: Set<string>; attached: Set<string> }>(),
  profiles: new Map<string, Set<string>>(),
  fail: new Map<string, string>(),   // command name -> error name it throws
  before: new Map<string, () => unknown>(), // command name -> runs (and is awaited) once, before it is handled
  refuseRun: null as ((input: any) => string | null) | null, // RunInstances input -> error name it throws
  runs: [] as { type: string; subnet: string }[],
  launchedProfiles: [] as (string | undefined)[], // IamInstanceProfile.Name of each RunInstances
  policyDocs: new Map<string, string>(), // `<role>/<policy>` -> inline policy document
  named: new Map<string, string>(), // Name tag -> a live instance RunInstances made without termag hearing back
  sent: [] as string[],
  seq: 0,
  sgInUse: 0, // DeleteSecurityGroup answers DependencyViolation this many more times (the ENI still detaching)
};
const awsError = (name: string) => Object.assign(new Error(name), { name });

function command(name: string) {
  return class { name = name; constructor(public input: any) {} };
}

vi.mock('@aws-sdk/client-ec2', () => {
  const names = ['DescribeImages', 'CreateSecurityGroup', 'AuthorizeSecurityGroupIngress', 'RevokeSecurityGroupIngress',
    'DeleteSecurityGroup', 'RunInstances', 'TerminateInstances', 'DescribeInstances', 'DescribeSecurityGroups'];
  const mod: Record<string, unknown> = Object.fromEntries(names.map(n => [`${n}Command`, command(n)]));
  mod.EC2Client = class {
    async send(cmd: { name: string; input: any }) {
      aws.sent.push(cmd.name);
      const hook = aws.before.get(cmd.name);
      if (hook) { aws.before.delete(cmd.name); await hook(); }
      const forced = aws.fail.get(cmd.name);
      if (forced) throw awsError(forced);
      const i = cmd.input;
      switch (cmd.name) {
        case 'DescribeImages':
          return { Images: [{ ImageId: 'ami-1', CreationDate: '2026-10-01T00:00:00Z', RootDeviceName: '/dev/sda1', BlockDeviceMappings: [] }] };
        case 'CreateSecurityGroup': { const id = `sg-${++aws.seq}`; aws.sgs.add(id); return { GroupId: id }; }
        case 'RunInstances': {
          aws.runs.push({ type: i.InstanceType, subnet: i.SubnetId });
          aws.launchedProfiles.push(i.IamInstanceProfile?.Name);
          const refused = aws.refuseRun?.(i);
          if (refused) throw awsError(refused);
          const id = `i-${++aws.seq}`; aws.instances.set(id, 'running'); return { Instances: [{ InstanceId: id }] }; }
        case 'DescribeInstances': {
          if (i.Filters) {
            const name = i.Filters.find((f: any) => f.Name === 'tag:Name').Values[0];
            const id = aws.named.get(name);
            return { Reservations: id ? [{ Instances: [{ InstanceId: id }] }] : [] };
          }
          const state = aws.instances.get(i.InstanceIds[0]);
          if (!state) throw awsError('InvalidInstanceID.NotFound');
          return { Reservations: [{ Instances: [{ State: { Name: state }, PrivateDnsName: 'ip-10-0-0-1.internal', PrivateIpAddress: '10.0.7.7' }] }] };
        }
        case 'TerminateInstances':
          if (!aws.instances.has(i.InstanceIds[0])) throw awsError('InvalidInstanceID.NotFound');
          aws.instances.set(i.InstanceIds[0], 'terminated');
          return {};
        case 'DescribeSecurityGroups': return { SecurityGroups: [] };
        case 'DeleteSecurityGroup':
          if (aws.sgInUse > 0 && aws.sgs.has(i.GroupId)) { aws.sgInUse--; throw awsError('DependencyViolation'); }
          if (!aws.sgs.delete(i.GroupId)) throw awsError('InvalidGroup.NotFound');
          return {};
        default: return {};
      }
    }
  };
  return mod;
});

vi.mock('@aws-sdk/client-iam', () => {
  const names = ['CreateRole', 'AttachRolePolicy', 'DetachRolePolicy', 'PutRolePolicy', 'GetRolePolicy', 'DeleteRolePolicy', 'ListRolePolicies',
    'CreateInstanceProfile', 'AddRoleToInstanceProfile', 'RemoveRoleFromInstanceProfile', 'DeleteInstanceProfile', 'DeleteRole'];
  const mod: Record<string, unknown> = Object.fromEntries(names.map(n => [`${n}Command`, command(n)]));
  mod.IAMClient = class {
    async send(cmd: { name: string; input: any }) {
      aws.sent.push(cmd.name);
      const hook = aws.before.get(cmd.name);
      if (hook) { aws.before.delete(cmd.name); hook(); }
      const forced = aws.fail.get(cmd.name);
      if (forced) throw awsError(forced);
      const i = cmd.input;
      const role = () => {
        const r = aws.roles.get(i.RoleName);
        if (!r) throw awsError('NoSuchEntityException');
        return r;
      };
      const profile = () => {
        const p = aws.profiles.get(i.InstanceProfileName);
        if (!p) throw awsError('NoSuchEntityException');
        return p;
      };
      switch (cmd.name) {
        case 'CreateRole': aws.roles.set(i.RoleName, { inline: new Set(), attached: new Set() }); return {};
        case 'AttachRolePolicy': role().attached.add(i.PolicyArn); return {};
        case 'DetachRolePolicy': if (!role().attached.delete(i.PolicyArn)) throw awsError('NoSuchEntityException'); return {};
        case 'PutRolePolicy': role().inline.add(i.PolicyName); aws.policyDocs.set(`${i.RoleName}/${i.PolicyName}`, i.PolicyDocument); return {};
        case 'GetRolePolicy': {
          if (!role().inline.has(i.PolicyName)) throw awsError('NoSuchEntityException');
          return { PolicyDocument: encodeURIComponent(aws.policyDocs.get(`${i.RoleName}/${i.PolicyName}`) ?? '{}') };
        }
        case 'DeleteRolePolicy': if (!role().inline.delete(i.PolicyName)) throw awsError('NoSuchEntityException'); aws.policyDocs.delete(`${i.RoleName}/${i.PolicyName}`); return {};
        case 'ListRolePolicies': return { PolicyNames: [...role().inline], IsTruncated: false };
        case 'CreateInstanceProfile': aws.profiles.set(i.InstanceProfileName, new Set()); return {};
        case 'AddRoleToInstanceProfile': role(); profile().add(i.RoleName); return {};
        case 'RemoveRoleFromInstanceProfile': role(); if (!profile().delete(i.RoleName)) throw awsError('NoSuchEntityException'); return {};
        case 'DeleteInstanceProfile': profile(); aws.profiles.delete(i.InstanceProfileName); return {};
        case 'DeleteRole': {
          const r = role();
          const inProfile = [...aws.profiles.values()].some(p => p.has(i.RoleName));
          if (r.inline.size || r.attached.size || inProfile) throw awsError('DeleteConflictException');
          aws.roles.delete(i.RoleName);
          return {};
        }
        default: return {};
      }
    }
  };
  return mod;
});

const { terminateBox, sweepUncleanedTeardowns, sweepFailedLaunches, sweepExpiredSharedRoleDenies, provisionPoolBox, resetSubnetRotationForTests } = await import('./boxProvisioner');
const { denySharedRoleInstance, sweepSharedRoleDenies } = await import('./boxSharedRole');
const { IAMClient } = await import('@aws-sdk/client-iam');

const PREFIX = 'termag-e2e-box';
const ENV = {
  AWS_REGION: 'us-east-2',
  AGENT_WS_URL: 'ws://127.0.0.1:3040/termag/ws/agent',
  BOX_RESOURCE_PREFIX: PREFIX,
  BOX_PERMISSIONS_BOUNDARY_ARN: 'arn:aws:iam::000000000000:policy/boundary',
  BOX_VPC_ID: 'vpc-1',
  BOX_SUBNET_ID: 'subnet-1',
};
const SSM = 'arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore';
const NOW = new Date('2026-10-06T12:00:00Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

/** A terminated box whose EC2 instance, SG, role, profile and policies all still exist. */
function liveBox(id: string, extra: Record<string, any> = {}): Instance {
  const roleName = `${PREFIX}-${id}`;
  const ec2InstanceId = `i-${id}`;
  const securityGroupId = `sg-${id}`;
  aws.instances.set(ec2InstanceId, 'running');
  aws.sgs.add(securityGroupId);
  aws.roles.set(roleName, { inline: new Set(['termag-git-token-read', 'termag-box-ecr-pull']), attached: new Set([SSM]) });
  aws.profiles.set(roleName, new Set([roleName]));
  return seed(id, { ec2InstanceId, securityGroupId, iamRoleName: roleName, iamInstanceProfileName: roleName, ...extra });
}

function seed(id: string, extra: Record<string, any> = {}): Instance {
  const row = {
    id, name: `box-${id}`, userId: 'u1', kind: 'ec2', status: 'terminated', region: 'us-east-2',
    ec2InstanceId: null, securityGroupId: null, iamRoleName: null, iamInstanceProfileName: null, hostname: null, provisioningError: null,
    createdAt: minutesAgo(120), terminatedAt: minutesAgo(60), cleanedUpAt: null, cleanupAttemptedAt: null,
    ...extra,
  };
  rows.set(id, row);
  return { ...row } as unknown as Instance;
}

const awsIsEmpty = () => {
  expect([...aws.instances.values()].every(s => s === 'terminated')).toBe(true);
  expect(aws.sgs.size).toBe(0);
  expect(aws.roles.size).toBe(0);
  expect(aws.profiles.size).toBe(0);
};

beforeEach(() => {
  rows.clear();
  failUpdate = null;
  aws.instances.clear(); aws.sgs.clear(); aws.roles.clear(); aws.profiles.clear(); aws.fail.clear(); aws.before.clear();
  denies.table = sharedRoleDenyTable();
  aws.refuseRun = null; aws.runs = []; aws.launchedProfiles = []; aws.named.clear(); aws.policyDocs.clear();
  aws.sent = []; aws.seq = 0; aws.sgInUse = 0;
  resumed.length = 0;
  for (const k of Object.keys(process.env)) if (k.startsWith('BOX_') || k === 'HOST_SECURITY_GROUP_ID') delete process.env[k];
  Object.assign(process.env, ENV);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('terminateBox', () => {
  it('deletes every resource and stamps cleanedUpAt', async () => {
    const box = liveBox('a');
    expect(await terminateBox(box)).toBe(true);
    awsIsEmpty();
    expect(rows.get('a')!.cleanedUpAt).toBeInstanceOf(Date);
    expect(rows.get('a')!.cleanupAttemptedAt).toBeInstanceOf(Date);
  });

  it('waits out DependencyViolation on the SG with a growing backoff, then deletes it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const box = liveBox('a');
      aws.sgInUse = 3;
      const done = terminateBox(box);
      await vi.advanceTimersByTimeAsync(5_000 + 10_000 + 20_000);
      expect(await done).toBe(true);
      expect(aws.sent.filter(n => n === 'DeleteSecurityGroup')).toHaveLength(4);
      expect(aws.sgs.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up on the SG after its bounded retries, and leaves the teardown to the sweep', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      const box = liveBox('a');
      aws.sgInUse = 100;
      const done = terminateBox(box);
      await vi.advanceTimersByTimeAsync(115_000);
      expect(await done).toBe(false);
      expect(aws.sent.filter(n => n === 'DeleteSecurityGroup')).toHaveLength(6);
      expect(rows.get('a')!.cleanedUpAt).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a termination-protected instance keeps its SG but loses its path to the backend, unfinished for a person', async () => {
    const box = liveBox('a');
    process.env.HOST_SECURITY_GROUP_ID = 'sg-host';
    aws.fail.set('TerminateInstances', 'OperationNotPermitted');
    expect(await terminateBox(box)).toBe(false);
    // The still-running instance's :3040 ingress is revoked, so it cannot reach the backend listener even
    // though Termag no longer trusts it. The SG stays (its ENI holds it) and protection is never turned off.
    expect(aws.sent).toContain('RevokeSecurityGroupIngress');
    expect(aws.sent).not.toContain('DeleteSecurityGroup');
    expect(aws.sent).not.toContain('ModifyInstanceAttribute');
    expect(aws.sgs.has('sg-a')).toBe(true);
    expect(rows.get('a')!.cleanedUpAt).toBeNull();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('termination protection is on'));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(':3040 ingress revoked'));
  });

  it('does not retry an SG delete EC2 refuses for any other reason', async () => {
    const box = liveBox('a');
    aws.fail.set('DeleteSecurityGroup', 'UnauthorizedOperation');
    expect(await terminateBox(box)).toBe(false);
    expect(aws.sent.filter(n => n === 'DeleteSecurityGroup')).toHaveLength(1);
  });

  it('deletes every inline policy the role has, including ones this file never names', async () => {
    const box = liveBox('a');
    aws.roles.get(`${PREFIX}-a`)!.inline.add('added-by-hand');
    expect(await terminateBox(box)).toBe(true);
    expect(aws.roles.size).toBe(0);
  });

  it('treats resources that are already gone as done, without retrying the SG delete', async () => {
    // Every handle recorded, nothing left in AWS: a re-run of a finished teardown.
    const box = seed('a', { ec2InstanceId: 'i-gone', securityGroupId: 'sg-gone', iamRoleName: `${PREFIX}-a` });
    expect(await terminateBox(box)).toBe(true);
    expect(rows.get('a')!.cleanedUpAt).toBeInstanceOf(Date);
    expect(aws.sent.filter(n => n === 'DeleteSecurityGroup')).toHaveLength(1);
    expect(aws.sent).not.toContain('DescribeInstances');
  });

  it('finishes a teardown an earlier run cut short', async () => {
    const box = liveBox('a');
    // The first run got as far as terminating the instance and deleting the SG.
    aws.instances.set('i-a', 'terminated');
    aws.sgs.delete('sg-a');
    expect(await terminateBox(box)).toBe(true);
    awsIsEmpty();
  });

  it('tears down the deterministic role when the launch never recorded it', async () => {
    const box = liveBox('a', { iamRoleName: null, iamInstanceProfileName: null });
    expect(await terminateBox(box)).toBe(true);
    expect(aws.roles.size).toBe(0);
    expect(aws.profiles.size).toBe(0);
  });

  it('leaves cleanedUpAt unset when a step fails, so the sweep retries', async () => {
    const box = liveBox('a');
    aws.fail.set('DeleteRole', 'AccessDenied');
    expect(await terminateBox(box)).toBe(false);
    expect(rows.get('a')!.cleanedUpAt).toBeNull();
    expect(rows.get('a')!.cleanupAttemptedAt).toBeInstanceOf(Date);
    // Steps after the failure's predecessors still ran.
    expect(aws.sgs.size).toBe(0);
  });

  it('falls back to the git-token and ECR pull policy names when listing inline policies fails', async () => {
    const box = liveBox('a');
    aws.fail.set('ListRolePolicies', 'AccessDenied');
    expect(await terminateBox(box)).toBe(true);
    expect(aws.roles.size).toBe(0);
  });

  it('does not stamp a row whose handles changed while it ran', async () => {
    const box = liveBox('a');
    // A launch still in flight recorded a newer instance after this snapshot.
    rows.get('a')!.ec2InstanceId = 'i-later';
    expect(await terminateBox(box)).toBe(false);
    expect(rows.get('a')!.cleanedUpAt).toBeNull();
  });

  it('leaves a row in the sweep when a launch creates the instance profile after teardown deleted it', async () => {
    const roleName = `${PREFIX}-a`;
    // The launch had recorded its role but not yet created the profile.
    const box = liveBox('a', { iamInstanceProfileName: null });
    aws.profiles.delete(roleName);
    aws.roles.get(roleName)!.attached.clear();
    aws.roles.get(roleName)!.inline.clear();
    // Teardown's profile steps found nothing; the launch creates and records it
    // now, then fails AddRoleToInstanceProfile because teardown deletes the role.
    aws.before.set('DetachRolePolicy', () => {
      aws.profiles.set(roleName, new Set());
      rows.get('a')!.iamInstanceProfileName = roleName;
    });
    expect(await terminateBox(box)).toBe(false);
    expect(rows.get('a')!.cleanedUpAt).toBeNull();
    expect(aws.profiles.size).toBe(1);

    expect(await terminateBox({ ...rows.get('a')! } as Instance)).toBe(true);
    awsIsEmpty();
  });

  it('does nothing when box provisioning is not configured', async () => {
    const box = liveBox('a');
    delete process.env.BOX_SUBNET_ID;
    expect(await terminateBox(box)).toBe(false);
    expect(aws.sent).toEqual([]);
    expect(rows.get('a')!.cleanupAttemptedAt).toBeNull();
  });
});

describe('sweepUncleanedTeardowns', () => {
  const settle = () => new Promise(r => setTimeout(r, 20));

  it('re-runs teardown for a terminated box that was never cleaned up', async () => {
    liveBox('a');
    expect(await sweepUncleanedTeardowns(NOW)).toBe(1);
    await settle();
    awsIsEmpty();
    expect(rows.get('a')!.cleanedUpAt).toBeInstanceOf(Date);
  });

  it('skips cleaned, live, external, recently terminated and recently attempted boxes', async () => {
    liveBox('cleaned', { cleanedUpAt: minutesAgo(50) });
    liveBox('live', { status: 'ready', terminatedAt: null });
    seed('external', { kind: 'external' });
    liveBox('fresh', { terminatedAt: minutesAgo(2) });
    liveBox('inflight', { cleanupAttemptedAt: minutesAgo(3) });
    expect(await sweepUncleanedTeardowns(NOW)).toBe(0);
    expect(aws.sent).toEqual([]);
  });

  it('includes a terminated row from before terminatedAt existed', async () => {
    liveBox('old', { terminatedAt: null });
    expect(await sweepUncleanedTeardowns(NOW)).toBe(1);
  });

  it('retries a failed attempt once the window has passed', async () => {
    liveBox('a', { cleanupAttemptedAt: minutesAgo(11) });
    expect(await sweepUncleanedTeardowns(NOW)).toBe(1);
  });

  it('honors BOX_TEARDOWN_RETRY_SECONDS', async () => {
    process.env.BOX_TEARDOWN_RETRY_SECONDS = '30';
    liveBox('a', { terminatedAt: minutesAgo(1), cleanupAttemptedAt: minutesAgo(1) });
    expect(await sweepUncleanedTeardowns(NOW)).toBe(1);
  });

  it('takes a few per tick, never-attempted first, then the longest since an attempt', async () => {
    liveBox('tried-long-ago', { cleanupAttemptedAt: minutesAgo(500) });
    liveBox('tried-recently', { cleanupAttemptedAt: minutesAgo(20) });
    liveBox('never-1');
    liveBox('never-2');
    const seeded = new Map([...rows.values()].map(r => [r.id, r.cleanupAttemptedAt?.getTime()]));
    expect(await sweepUncleanedTeardowns(NOW)).toBe(3);
    const claimed = [...rows.values()].filter(r => r.cleanupAttemptedAt?.getTime() !== seeded.get(r.id)).map(r => r.id).sort();
    expect(claimed).toEqual(['never-1', 'never-2', 'tried-long-ago']);
  });

  it('starts one teardown when two sweeps race for the same row', async () => {
    liveBox('a');
    const [first, second] = await Promise.all([sweepUncleanedTeardowns(NOW), sweepUncleanedTeardowns(NOW)]);
    expect(first + second).toBe(1);
  });

  it('does nothing when box provisioning is not configured', async () => {
    liveBox('a');
    delete process.env.AWS_REGION;
    expect(await sweepUncleanedTeardowns(NOW)).toBe(0);
  });
});

describe('sweepFailedLaunches', () => {
  const VCPU = 'VcpuLimitExceeded';
  /** A pool launch RunInstances refused, made `minutes` before NOW: its SG, role and profile are left behind. */
  const failedPoolLaunch = async (id: string, minutes = 120) => {
    aws.fail.set('RunInstances', VCPU);
    await provisionPoolBox({
      instance: seed(id, { status: 'warming', userId: null, terminatedAt: null, region: null, createdAt: minutesAgo(minutes) }) as Instance,
      token: 'tmag_test',
      poolSpecHash: 'hash',
    });
    aws.fail.delete('RunInstances');
    aws.sent = [];
  };

  it('gives back the SG, instance profile and role of a launch that never got an instance, and keeps the row failed', async () => {
    await failedPoolLaunch('a');
    expect(rows.get('a')).toMatchObject({ status: 'failed', securityGroupId: 'sg-1', iamRoleName: `${PREFIX}-a`, ec2InstanceId: null });
    expect(aws.roles.size).toBe(1);

    expect(await sweepFailedLaunches(NOW)).toBe(1);
    awsIsEmpty();
    expect(rows.get('a')).toMatchObject({ status: 'failed', cleanupAttemptedAt: NOW });
    expect(rows.get('a')!.cleanedUpAt).toBeInstanceOf(Date);
    expect(await sweepFailedLaunches(new Date(NOW.getTime() + 60 * 60_000))).toBe(0);
  });

  it('releases a failed box that has only its SG', async () => {
    aws.sgs.add('sg-x');
    seed('sg-only', { status: 'failed', terminatedAt: null, securityGroupId: 'sg-x' });
    expect(await sweepFailedLaunches(NOW)).toBe(1);
    awsIsEmpty();
  });

  it('skips a fresh failure, one with an instance, one with nothing to release, a live box, a released one and one just attempted', async () => {
    await failedPoolLaunch('fresh', 2);
    liveBox('with-instance', { status: 'failed', terminatedAt: null });
    seed('nothing', { status: 'failed', terminatedAt: null });
    liveBox('ready', { status: 'ready', terminatedAt: null, ec2InstanceId: null });
    seed('released', { status: 'failed', terminatedAt: null, securityGroupId: 'sg-gone', cleanedUpAt: minutesAgo(30) });
    seed('inflight', { status: 'failed', terminatedAt: null, securityGroupId: 'sg-gone', cleanupAttemptedAt: minutesAgo(3) });
    expect(await sweepFailedLaunches(NOW)).toBe(0);
    expect(aws.sent).toEqual([]);
  });

  it('leaves the SG and role of a launch whose instance EC2 made after all, for an operator', async () => {
    await failedPoolLaunch('a');
    aws.named.set(`${PREFIX}-a`, 'i-unrecorded');
    expect(await sweepFailedLaunches(NOW)).toBe(0);
    expect(aws.roles.has(`${PREFIX}-a`)).toBe(true);
    expect(aws.sgs.has('sg-1')).toBe(true);
    expect(rows.get('a')!.cleanedUpAt).toBeNull();
  });

  it('releases nothing when EC2 cannot say whether an instance was made after all', async () => {
    await failedPoolLaunch('a');
    aws.fail.set('DescribeInstances', 'Throttling');
    expect(await sweepFailedLaunches(NOW)).toBe(0);
    expect(aws.sent).toEqual(['DescribeInstances']);
    expect(aws.roles.has(`${PREFIX}-a`)).toBe(true);
    expect(rows.get('a')!.cleanedUpAt).toBeNull();
    aws.fail.clear();
    expect(await sweepFailedLaunches(new Date(NOW.getTime() + 11 * 60_000))).toBe(1);
    awsIsEmpty();
  });

  it('retries a release that did not finish once the window has passed', async () => {
    await failedPoolLaunch('a');
    aws.fail.set('DeleteRole', 'Throttling');
    expect(await sweepFailedLaunches(NOW)).toBe(0);
    expect(rows.get('a')!.cleanedUpAt).toBeNull();
    aws.fail.clear();
    expect(await sweepFailedLaunches(new Date(NOW.getTime() + 5 * 60_000))).toBe(0);
    expect(await sweepFailedLaunches(new Date(NOW.getTime() + 11 * 60_000))).toBe(1);
    awsIsEmpty();
  });

  it('waits an hour after a launch began, past the stuck sweep failing a row whose launch is still waiting on AWS', async () => {
    await failedPoolLaunch('a', 30);
    expect(await sweepFailedLaunches(NOW)).toBe(0);
    expect(await sweepFailedLaunches(new Date(NOW.getTime() + 31 * 60_000))).toBe(1);
  });

  it('never releases a launch still running in this process', async () => {
    let midLaunch = -1;
    aws.before.set('RunInstances', async () => {
      rows.get('a')!.status = 'failed'; // the stuck sweep, while RunInstances is still out
      midLaunch = await sweepFailedLaunches(NOW);
    });
    aws.fail.set('RunInstances', VCPU);
    await provisionPoolBox({
      instance: seed('a', { status: 'warming', userId: null, terminatedAt: null, region: null }) as Instance,
      token: 'tmag_test',
      poolSpecHash: 'hash',
    });
    expect(midLaunch).toBe(0);
    expect(aws.roles.has(`${PREFIX}-a`)).toBe(true);
    aws.fail.clear();
    expect(await sweepFailedLaunches(NOW)).toBe(1);
    awsIsEmpty();
  });

  it('takes a few per tick', async () => {
    for (let n = 0; n < 4; n++) { aws.sgs.add(`sg-${n}`); seed(`b${n}`, { status: 'failed', terminatedAt: null, securityGroupId: `sg-${n}` }); }
    expect(await sweepFailedLaunches(NOW, 3)).toBe(3);
    expect(aws.sgs.size).toBe(1);
  });

  it('lets the owner remove a released box, and its teardown still finishes', async () => {
    await failedPoolLaunch('a');
    await sweepFailedLaunches(NOW);
    const row = rows.get('a')!;
    row.status = 'terminated';
    expect(await terminateBox({ ...row } as Instance)).toBe(true);
    expect(rows.get('a')!.cleanedUpAt.getTime()).toBeGreaterThan(NOW.getTime() - 1);
  });

  it('does nothing when box provisioning is not configured', async () => {
    await failedPoolLaunch('a');
    delete process.env.AWS_REGION;
    expect(await sweepFailedLaunches(NOW)).toBe(0);
  });
});

describe('launchBox records each handle as it is created', () => {
  const pool = (id: string) => provisionPoolBox({
    instance: seed(id, { status: 'warming', userId: null, terminatedAt: null, region: null }) as Instance,
    token: 'tmag_test',
    poolSpecHash: 'hash',
  });

  it('records the SG and the role before a failed RunInstances, so teardown finds both', async () => {
    aws.fail.set('RunInstances', 'InsufficientInstanceCapacity');
    expect(await pool('a')).toBe(false);
    const row = rows.get('a')!;
    expect(row).toMatchObject({ status: 'failed', region: 'us-east-2', securityGroupId: 'sg-1', iamRoleName: `${PREFIX}-a`, ec2InstanceId: null });

    row.status = 'terminated';
    expect(await terminateBox({ ...row } as Instance)).toBe(true);
    awsIsEmpty();
  });

  it('records the role as soon as it exists, before its profile', async () => {
    aws.fail.set('CreateInstanceProfile', 'LimitExceeded');
    expect(await pool('a')).toBe(false);
    expect(rows.get('a')).toMatchObject({ securityGroupId: 'sg-1', iamRoleName: `${PREFIX}-a`, iamInstanceProfileName: null });
  });

  it('records the instance profile as soon as it exists, before adding the role to it', async () => {
    aws.fail.set('AddRoleToInstanceProfile', 'ServiceFailure');
    expect(await pool('a')).toBe(false);
    expect(rows.get('a')).toMatchObject({ iamRoleName: `${PREFIX}-a`, iamInstanceProfileName: `${PREFIX}-a` });
  });

  it('records the SG even when the host ingress rule fails', async () => {
    process.env.HOST_SECURITY_GROUP_ID = 'sg-host';
    aws.fail.set('AuthorizeSecurityGroupIngress', 'RulesPerSecurityGroupLimitExceeded');
    expect(await pool('a')).toBe(false);
    expect(rows.get('a')).toMatchObject({ securityGroupId: 'sg-1', iamRoleName: null });
  });

  it('records the instance and its DNS on success', async () => {
    expect(await pool('a')).toBe(true);
    expect(rows.get('a')).toMatchObject({ ec2InstanceId: 'i-2', hostname: 'ip-10-0-0-1.internal', status: 'warming' });
    // A pool box never reads anyone's box-image flag: it is always the published image.
    expect(rows.get('a')).toMatchObject({ imageId: 'ami-1', imageSource: 'published' });
  });

  it("records the instance's private IP and tells the binding's caches", async () => {
    remembered.length = 0;
    expect(await pool('a')).toBe(true);
    expect(rows.get('a')).toMatchObject({ privateIp: '10.0.7.7' });
    expect(remembered).toEqual([['a', '10.0.7.7']]);
  });

  it('does not fail a running box when only the hostname write fails', async () => {
    failUpdate = data => 'hostname' in data;
    expect(await pool('a')).toBe(true);
    expect(rows.get('a')).toMatchObject({ ec2InstanceId: 'i-2', hostname: null, status: 'warming', provisioningError: null });
  });

  it('never boots an instance for a box quarantined while its SG and role were made', async () => {
    aws.before.set('CreateInstanceProfile', () => { rows.get('a')!.status = 'quarantined'; });
    expect(await pool('a')).toBe(false);
    expect(aws.sent).not.toContain('RunInstances');
    expect(rows.get('a')).toMatchObject({ status: 'quarantined', securityGroupId: 'sg-1', iamRoleName: `${PREFIX}-a`, ec2InstanceId: null });
    expect(resumed).toEqual([]);
  });

  it('contains an instance whose launch was in flight when the box was quarantined', async () => {
    aws.before.set('RunInstances', () => { rows.get('a')!.status = 'quarantined'; });
    expect(await pool('a')).toBe(false);
    expect(rows.get('a')).toMatchObject({ status: 'quarantined', ec2InstanceId: 'i-2' });
    expect(resumed).toEqual(['a']);
  });

  it('never moves a quarantined box to failed when its launch fails', async () => {
    aws.before.set('CreateRole', () => { rows.get('a')!.status = 'quarantined'; });
    aws.fail.set('CreateRole', 'ServiceFailure');
    expect(await pool('a')).toBe(false);
    expect(rows.get('a')!.status).toBe('quarantined');
  });

  it('reopens a finished teardown when a launch records a resource after it', async () => {
    seed('a', { status: 'terminated', cleanedUpAt: minutesAgo(1) });
    // The launch for this row is still running and creates its SG now.
    aws.fail.set('CreateRole', 'ServiceFailure');
    await provisionPoolBox({ instance: { ...rows.get('a')! } as Instance, token: 'tmag_test', poolSpecHash: 'hash' });
    const row = rows.get('a')!;
    expect(row.securityGroupId).toBe('sg-1');
    expect(row.cleanedUpAt).toBeNull();
    // ...and the failure does not move it out of `terminated`, where the sweep looks.
    expect(row.status).toBe('terminated');
  });
});

describe('launchBox falls back on capacity refusals', () => {
  const pool = (id: string) => provisionPoolBox({
    instance: seed(id, { status: 'warming', userId: null, terminatedAt: null, region: null }) as Instance,
    token: 'tmag_test',
    poolSpecHash: 'hash',
  });
  beforeEach(() => {
    process.env.BOX_INSTANCE_TYPE = 'm9g.2xlarge';
    process.env.BOX_FALLBACK_SUBNET_IDS = 'subnet-2,subnet-3';
    process.env.BOX_FALLBACK_INSTANCE_TYPES = 'm8g.2xlarge';
    resetSubnetRotationForTests();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('starts each launch in the next subnet, wrapping around', async () => {
    for (const id of ['a', 'b', 'c', 'd']) expect(await pool(id)).toBe(true);
    expect(aws.runs.map(r => r.subnet)).toEqual(['subnet-1', 'subnet-2', 'subnet-3', 'subnet-1']);
  });

  it('walks on from where the rotation started, wrapping to the first subnet', async () => {
    expect(await pool('a')).toBe(true);
    aws.runs.length = 0;
    aws.refuseRun = i => (i.SubnetId !== 'subnet-1' ? 'InsufficientInstanceCapacity' : null);
    expect(await pool('b')).toBe(true);
    expect(aws.runs.map(r => r.subnet)).toEqual(['subnet-2', 'subnet-3', 'subnet-1']);
  });

  it('tries the configured type in every subnet before the next type', async () => {
    aws.refuseRun = i => (i.InstanceType === 'm9g.2xlarge' ? 'InsufficientInstanceCapacity' : null);
    expect(await pool('a')).toBe(true);
    expect(aws.runs).toEqual([
      { type: 'm9g.2xlarge', subnet: 'subnet-1' },
      { type: 'm9g.2xlarge', subnet: 'subnet-2' },
      { type: 'm9g.2xlarge', subnet: 'subnet-3' },
      { type: 'm8g.2xlarge', subnet: 'subnet-1' },
    ]);
    expect(rows.get('a')).toMatchObject({ status: 'warming', ec2InstanceId: expect.stringMatching(/^i-/) });
  });

  it('stops at the first subnet with room', async () => {
    aws.refuseRun = i => (i.SubnetId === 'subnet-1' ? 'InsufficientInstanceCapacity' : null);
    expect(await pool('a')).toBe(true);
    expect(aws.runs.map(r => r.subnet)).toEqual(['subnet-1', 'subnet-2']);
  });

  it('does not walk on for the vCPU quota, which every candidate shares', async () => {
    aws.refuseRun = () => 'VcpuLimitExceeded';
    expect(await pool('a')).toBe(false);
    expect(aws.runs).toHaveLength(1);
    expect(rows.get('a')).toMatchObject({ status: 'failed', provisioningError: 'VcpuLimitExceeded' });
  });

  it('fails with the last refusal once every candidate is out of capacity', async () => {
    aws.refuseRun = () => 'InsufficientInstanceCapacity';
    expect(await pool('a')).toBe(false);
    expect(aws.runs).toHaveLength(6);
    expect(rows.get('a')).toMatchObject({ status: 'failed', provisioningError: 'InsufficientInstanceCapacity' });
  });
});

describe('the shared box role (BOX_SHARED_ROLE_NAME, BOX_INSTANCE_PROFILE_NAME)', () => {
  const SHARED_ROLE = 'termag-termag-box-instance';
  const SHARED_PROFILE = 'termag-termag-box-instance';
  const DENY = 'termag-quarantine-deny-instances';
  /** The shared role and profile, as terraform makes them, and the config that names them. */
  const shareRole = () => {
    process.env.BOX_SHARED_ROLE_NAME = SHARED_ROLE;
    process.env.BOX_INSTANCE_PROFILE_NAME = SHARED_PROFILE;
    aws.roles.set(SHARED_ROLE, { inline: new Set(), attached: new Set([SSM]) });
    aws.profiles.set(SHARED_PROFILE, new Set([SHARED_ROLE]));
  };
  const sharedIntact = () => {
    expect(aws.roles.get(SHARED_ROLE)?.attached.has(SSM)).toBe(true);
    expect(aws.profiles.get(SHARED_PROFILE)?.has(SHARED_ROLE)).toBe(true);
  };
  const pool = (id: string) => provisionPoolBox({
    instance: seed(id, { status: 'warming', userId: null, terminatedAt: null, region: null }) as Instance,
    token: 'tmag_test',
    poolSpecHash: 'hash',
  });
  /** A terminated box launched on the shared role, its instance and SG still up. */
  const sharedBox = (id: string, ec2InstanceId: string, extra: Record<string, any> = {}) => {
    aws.instances.set(ec2InstanceId, 'running');
    aws.sgs.add(`sg-${id}`);
    return seed(id, { ec2InstanceId, securityGroupId: `sg-${id}`, iamRoleShared: true, iamRoleName: SHARED_ROLE, iamInstanceProfileName: SHARED_PROFILE, ...extra });
  };
  const denied = () => {
    const doc = aws.policyDocs.get(`${SHARED_ROLE}/${DENY}`);
    return doc ? JSON.parse(doc).Statement[0].Condition.StringLike['aws:userid'] : [];
  };

  it('launches with the shared instance profile and creates no role or profile', async () => {
    shareRole();
    expect(await pool('a')).toBe(true);
    expect(aws.launchedProfiles).toEqual([SHARED_PROFILE]);
    expect(aws.sent.filter(n => ['CreateRole', 'AttachRolePolicy', 'PutRolePolicy', 'CreateInstanceProfile', 'AddRoleToInstanceProfile'].includes(n))).toEqual([]);
    expect(rows.get('a')).toMatchObject({ iamRoleShared: true, iamRoleName: SHARED_ROLE, iamInstanceProfileName: SHARED_PROFILE, ec2InstanceId: 'i-2' });
    expect(aws.roles.size).toBe(1);
    expect(aws.profiles.size).toBe(1);
  });

  it('keeps making a role of its own per box when only one of the two names is set', async () => {
    process.env.BOX_SHARED_ROLE_NAME = SHARED_ROLE;
    expect(await pool('a')).toBe(true);
    expect(aws.launchedProfiles).toEqual([`${PREFIX}-a`]);
    expect(rows.get('a')!.iamRoleShared).toBeUndefined();
    expect(aws.roles.has(`${PREFIX}-a`)).toBe(true);
  });

  it('never deletes the shared role or profile when a box on it is torn down', async () => {
    shareRole();
    const box = sharedBox('a', 'i-0aaaaaaaaaaaaaaa1');
    expect(await terminateBox(box)).toBe(true);
    sharedIntact();
    expect(aws.sgs.size).toBe(0);
    expect(aws.instances.get('i-0aaaaaaaaaaaaaaa1')).toBe('terminated');
    expect(aws.sent.filter(n => ['RemoveRoleFromInstanceProfile', 'DeleteInstanceProfile', 'DetachRolePolicy', 'DeleteRolePolicy', 'DeleteRole'].includes(n))).toEqual([]);
    expect(rows.get('a')!.cleanedUpAt).toBeInstanceOf(Date);
  });

  it('spares the shared role even if the box is torn down with the shared config gone', async () => {
    shareRole();
    delete process.env.BOX_SHARED_ROLE_NAME;
    delete process.env.BOX_INSTANCE_PROFILE_NAME;
    expect(await terminateBox(sharedBox('a', 'i-0aaaaaaaaaaaaaaa1'))).toBe(true);
    sharedIntact();
  });

  it('spares a role under the shared names even on a row that lost its mark', async () => {
    shareRole();
    expect(await terminateBox(sharedBox('a', 'i-0aaaaaaaaaaaaaaa1', { iamRoleShared: false }))).toBe(true);
    sharedIntact();
  });

  it('still deletes the own role of a box launched before the shared role was configured', async () => {
    const old = liveBox('old');
    shareRole();
    expect(await terminateBox(old)).toBe(true);
    expect(aws.roles.has(`${PREFIX}-old`)).toBe(false);
    expect(aws.profiles.has(`${PREFIX}-old`)).toBe(false);
    sharedIntact();
  });

  it('releases a failed launch on the shared role without touching the role', async () => {
    shareRole();
    aws.fail.set('RunInstances', 'VcpuLimitExceeded');
    await provisionPoolBox({
      instance: seed('a', { status: 'warming', userId: null, terminatedAt: null, region: null, createdAt: minutesAgo(120) }) as Instance,
      token: 'tmag_test',
      poolSpecHash: 'hash',
    });
    aws.fail.clear();
    expect(rows.get('a')).toMatchObject({ status: 'failed', iamRoleShared: true, ec2InstanceId: null });
    expect(await sweepFailedLaunches(NOW)).toBe(1);
    expect(aws.sgs.size).toBe(0);
    sharedIntact();
  });

  it("keeps a quarantined box's deny for the retention after its instance is gone, then the sweep drops only that entry", async () => {
    shareRole();
    // Two quarantined boxes on the shared role, denied the way the quarantine does it.
    await denySharedRoleInstance(new IAMClient({}), SHARED_ROLE, 'i-0aaaaaaaaaaaaaaa1');
    await denySharedRoleInstance(new IAMClient({}), SHARED_ROLE, 'i-0bbbbbbbbbbbbbbb2');
    const box = sharedBox('a', 'i-0aaaaaaaaaaaaaaa1', { quarantinedAt: minutesAgo(90) });
    expect(await terminateBox(box)).toBe(true);
    // Credentials copied off the box before the deny landed stay refused after the terminate.
    expect(denied()).toEqual(['*:i-0aaaaaaaaaaaaaaa1', '*:i-0bbbbbbbbbbbbbbb2']);

    const terminated = denies.table!.rows.find(r => r.ec2InstanceId === 'i-0aaaaaaaaaaaaaaa1')!.releaseAfter as Date;
    expect(await sweepSharedRoleDenies(new IAMClient({}), SHARED_ROLE, new Date(terminated.getTime() - 1))).toBe(0);
    expect(denied()).toEqual(['*:i-0aaaaaaaaaaaaaaa1', '*:i-0bbbbbbbbbbbbbbb2']);
    expect(await sweepSharedRoleDenies(new IAMClient({}), SHARED_ROLE, terminated)).toBe(1);
    expect(denied()).toEqual(['*:i-0bbbbbbbbbbbbbbb2']);
    sharedIntact();
  });

  it('the provisioning sweep takes off only entries past their retention', async () => {
    shareRole();
    await denySharedRoleInstance(new IAMClient({}), SHARED_ROLE, 'i-0aaaaaaaaaaaaaaa1');
    await denySharedRoleInstance(new IAMClient({}), SHARED_ROLE, 'i-0bbbbbbbbbbbbbbb2');
    expect(await terminateBox(sharedBox('a', 'i-0aaaaaaaaaaaaaaa1', { quarantinedAt: minutesAgo(90) }))).toBe(true);
    expect(await sweepExpiredSharedRoleDenies(new Date())).toBe(0);
    expect(await sweepExpiredSharedRoleDenies(new Date(Date.now() + 25 * 60 * 60_000))).toBe(1);
    expect(denied()).toEqual(['*:i-0bbbbbbbbbbbbbbb2']);
  });

  it('keeps the deny entry while the instance is not yet terminated, and retries', async () => {
    shareRole();
    await denySharedRoleInstance(new IAMClient({}), SHARED_ROLE, 'i-0aaaaaaaaaaaaaaa1');
    const box = sharedBox('a', 'i-0aaaaaaaaaaaaaaa1', { quarantinedAt: minutesAgo(90) });
    aws.fail.set('TerminateInstances', 'Throttling');
    expect(await terminateBox(box)).toBe(false);
    expect(denied()).toEqual(['*:i-0aaaaaaaaaaaaaaa1']);
    // No release is scheduled while the instance may still be running.
    expect(denies.table!.rows[0].releaseAfter ?? null).toBeNull();
    expect(rows.get('a')!.cleanedUpAt).toBeNull();
  });
});
