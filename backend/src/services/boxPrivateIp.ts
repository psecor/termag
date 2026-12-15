/**
 * Each EC2 box's primary private IPv4 (Instance.privateIp), the address the
 * gateway's checks bind its token to (services/boxSourceBinding.ts).
 *
 * It is written from EC2's own answer, never from what a box says about
 * itself: at launch (DescribeInstances after RunInstances, boxProvisioner.ts),
 * from every describe the power sweep makes of a starting, stopping or
 * hibernating box (boxPower.ts), for every box not yet terminated when the
 * orchestrator starts (backfillPrivateIps), and on demand when a check sees a
 * box token from another address (refreshPrivateIp, at most once a minute per
 * box). EC2 keeps a VPC instance's primary private address across stop and
 * start; a box that comes back as a new instance is a new launch, recorded
 * by the launch path. `Instance.hostname` is not used for this: it is the private DNS name
 * when EC2 has one, recorded once, and diagnostic only.
 */

import { DescribeInstancesCommand, type EC2Client } from '@aws-sdk/client-ec2';
import type { Instance } from '@prisma/client';
import { prisma } from '../db';
import { getBoxConfig } from './boxProvisioner';
import { ec2For } from './ec2Box';
import { primaryPrivateIp } from './ec2PrivateIp';
import { rememberPrivateIp } from './boxSourceBinding';

export { primaryPrivateIp };

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Writes the box's address when it differs from the recorded one; true when it changed. Never throws. */
export async function recordPrivateIp(instanceId: string, ip: string | null): Promise<boolean> {
  if (!ip) return false;
  try {
    const { count } = await prisma.instance.updateMany({
      where: { id: instanceId, OR: [{ privateIp: null }, { privateIp: { not: ip } }] },
      data: { privateIp: ip },
    });
    if (count) {
      console.log(`[BOX-IP] instance=${instanceId} private IP ${ip}`);
      rememberPrivateIp(instanceId, ip);
    }
    return count > 0;
  } catch (err) {
    console.error(`[BOX-IP] instance=${instanceId} could not record private IP ${ip}:`, errMsg(err));
    return false;
  }
}

/** DescribeInstances for one instance: its primary private IPv4, or null. Throws what EC2 threw. */
export async function describePrivateIp(ec2: EC2Client, ec2InstanceId: string): Promise<string | null> {
  const res = await ec2.send(new DescribeInstancesCommand({ InstanceIds: [ec2InstanceId] }));
  return primaryPrivateIp(res.Reservations?.[0]?.Instances?.[0]);
}

export const REFRESH_EVERY_MS = 60_000;
const lastRefresh = new Map<string, number>();

export interface RefreshDeps {
  describe(box: Pick<Instance, 'ec2InstanceId' | 'region'>): Promise<string | null>;
  record(instanceId: string, ip: string | null): Promise<boolean>;
  now(): number;
}

const defaultRefreshDeps: RefreshDeps = {
  describe: box => describePrivateIp(ec2For(box), box.ec2InstanceId!),
  record: recordPrivateIp,
  now: Date.now,
};

/**
 * The box's address as EC2 has it now, recorded. `undefined` when it was not
 * asked: not an EC2 box, no instance yet, box provisioning not configured,
 * EC2 failed, or the box was asked within REFRESH_EVERY_MS. The wait is what keeps
 * a copied token, presented over and over from another host, from turning
 * into a DescribeInstances per request.
 */
export async function refreshPrivateIp(
  box: Pick<Instance, 'id' | 'kind' | 'ec2InstanceId' | 'region'>,
  deps: RefreshDeps = defaultRefreshDeps,
): Promise<string | null | undefined> {
  if (box.kind !== 'ec2' || !box.ec2InstanceId) return undefined;
  if (deps === defaultRefreshDeps && !getBoxConfig()) return undefined;
  const now = deps.now();
  const last = lastRefresh.get(box.id);
  if (last !== undefined && now - last < REFRESH_EVERY_MS) return undefined;
  lastRefresh.set(box.id, now);
  for (const [id, at] of lastRefresh) if (now - at >= REFRESH_EVERY_MS) lastRefresh.delete(id);
  try {
    const ip = await deps.describe(box);
    await deps.record(box.id, ip);
    return ip;
  } catch (err) {
    console.error(`[BOX-IP] instance=${box.id} describe for its private IP failed:`, errMsg(err));
    return undefined;
  }
}

export function resetPrivateIpRefreshForTests(): void {
  lastRefresh.clear();
}

/**
 * At startup: every EC2 box that is not terminated gets its address from
 * DescribeInstances, 100 instances a call per region. An instance-id filter
 * rather than InstanceIds, so one instance EC2 no longer has does not fail
 * the whole call. Returns how many rows changed.
 */
export async function backfillPrivateIps(): Promise<number> {
  const cfg = getBoxConfig();
  if (!cfg) return 0;
  const rows = await prisma.instance.findMany({
    where: { kind: 'ec2', ec2InstanceId: { not: null }, status: { not: 'terminated' } },
    select: { id: true, ec2InstanceId: true, region: true },
  });
  const byRegion = new Map<string, typeof rows>();
  for (const r of rows) {
    const region = r.region ?? cfg.region;
    byRegion.set(region, [...(byRegion.get(region) ?? []), r]);
  }
  let changed = 0;
  for (const [region, list] of byRegion) {
    const ec2 = ec2For({ region });
    for (let i = 0; i < list.length; i += 100) {
      const chunk = list.slice(i, i + 100);
      try {
        const res = await ec2.send(new DescribeInstancesCommand({ Filters: [{ Name: 'instance-id', Values: chunk.map(r => r.ec2InstanceId!) }] }));
        const ipOf = new Map<string, string | null>();
        for (const resv of res.Reservations ?? []) for (const inst of resv.Instances ?? []) {
          if (inst.InstanceId) ipOf.set(inst.InstanceId, primaryPrivateIp(inst));
        }
        for (const r of chunk) if (await recordPrivateIp(r.id, ipOf.get(r.ec2InstanceId!) ?? null)) changed++;
      } catch (err) {
        console.error(`[BOX-IP] backfill of ${chunk.length} box(es) in ${region} failed:`, errMsg(err));
      }
    }
  }
  console.log(`[BOX-IP] backfill: ${rows.length} box(es) described, ${changed} address(es) recorded`);
  return changed;
}
