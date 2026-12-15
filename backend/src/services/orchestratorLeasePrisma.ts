import { prisma } from '../db';
import { LEASE_ID, type ClaimResult, type LeaseHolder, type LeaseStore } from './orchestratorLease';

/** A row read for a claim, as the holder the claim would displace. */
function holderOf(row: { holderId: string; holderLabel: string; heartbeatAt: Date; releasedBy: string | null }): LeaseHolder {
  return { holderId: row.holderId, label: row.holderLabel, heartbeatAt: row.heartbeatAt, releasedBy: row.releasedBy };
}
const NOT_TAKEN: ClaimResult = { taken: false, displaced: null };
const TAKEN_FRESH: ClaimResult = { taken: true, displaced: null };

export const prismaLeaseStore: LeaseStore = {
  async claim(holderId, label, now, startedAt) {
    const previous = await prisma.orchestratorLease.findUnique({ where: { id: LEASE_ID }, select: { holderId: true } });
    const data = {
      holderId, holderLabel: label, claimedAt: startedAt, heartbeatAt: now, releasedBy: null,
      displacedBy: previous && previous.holderId !== holderId ? previous.holderId : null,
    };
    await prisma.orchestratorLease.upsert({ where: { id: LEASE_ID }, create: { id: LEASE_ID, ...data }, update: data });
  },

  async heartbeat(holderId, now) {
    const { count } = await prisma.orchestratorLease.updateMany({
      where: { id: LEASE_ID, holderId },
      data: { heartbeatAt: now },
    });
    return count > 0;
  },

  async claimIfOlder(holderId, label, now, startedAt) {
    // A few rounds, because another process can create or take the row
    // between any two of these statements; each round re-applies the age rule.
    // The update names the holder it read as its where, so the row's
    // `displacedBy` names the holder this claim really displaced: only that
    // one may then write the drain mark.
    for (let round = 0; round < 3; round++) {
      const row = await prisma.orchestratorLease.findUnique({
        where: { id: LEASE_ID }, select: { holderId: true, holderLabel: true, heartbeatAt: true, releasedBy: true, claimedAt: true },
      });
      if (row) {
        if (row.holderId === holderId) return TAKEN_FRESH;
        // Held by a process that started later: it keeps the lease.
        if (row.claimedAt >= startedAt) return NOT_TAKEN;
        const { count } = await prisma.orchestratorLease.updateMany({
          where: { id: LEASE_ID, holderId: row.holderId, claimedAt: { lt: startedAt } },
          data: { holderId, holderLabel: label, claimedAt: startedAt, heartbeatAt: now, releasedBy: null, displacedBy: row.holderId },
        });
        // The where names the holder read above, so this is who it displaced.
        if (count > 0) return { taken: true, displaced: holderOf(row) };
        // Another process took the row between the read and the update: go
        // round again and re-apply the age rule to the new holder.
        continue;
      }
      const created = await prisma.orchestratorLease.createMany({
        data: [{ id: LEASE_ID, holderId, holderLabel: label, claimedAt: startedAt, heartbeatAt: now }],
        skipDuplicates: true,
      });
      if (created.count > 0) return TAKEN_FRESH;
    }
    return NOT_TAKEN;
  },

  async current() {
    const row = await prisma.orchestratorLease.findUnique({
      where: { id: LEASE_ID }, select: { holderId: true, holderLabel: true, heartbeatAt: true, releasedBy: true },
    });
    return row && { holderId: row.holderId, label: row.holderLabel, heartbeatAt: row.heartbeatAt, releasedBy: row.releasedBy };
  },

  async release(holderId) {
    // Only a row another process holds, and only when that process displaced
    // this one: a holder displaced two claims ago must not overwrite the
    // newer holder's predecessor's mark (settlePending matches on it).
    const { count } = await prisma.orchestratorLease.updateMany({
      where: { id: LEASE_ID, holderId: { not: holderId }, displacedBy: holderId },
      data: { releasedBy: holderId },
    });
    return count > 0;
  },

  async reclaimIfStale(holderId, label, now, staleBefore, startedAt) {
    for (let round = 0; round < 3; round++) {
      const row = await prisma.orchestratorLease.findUnique({
        where: { id: LEASE_ID }, select: { holderId: true, holderLabel: true, heartbeatAt: true, releasedBy: true },
      });
      if (!row) {
        // Nobody holds it at all (the row was deleted by hand).
        const created = await prisma.orchestratorLease.createMany({
          data: [{ id: LEASE_ID, holderId, holderLabel: label, claimedAt: startedAt, heartbeatAt: now }],
          skipDuplicates: true,
        });
        if (created.count > 0) return TAKEN_FRESH;
        continue;
      }
      if (row.holderId === holderId) return TAKEN_FRESH;
      if (row.heartbeatAt >= staleBefore) return NOT_TAKEN;
      const { count } = await prisma.orchestratorLease.updateMany({
        where: { id: LEASE_ID, holderId: row.holderId, heartbeatAt: { lt: staleBefore } },
        data: { holderId, holderLabel: label, claimedAt: startedAt, heartbeatAt: now, releasedBy: null, displacedBy: row.holderId },
      });
      // The where names the holder read above, so this is who it displaced.
      if (count > 0) return { taken: true, displaced: holderOf(row) };
      // The row moved between the read and the update: re-apply.
    }
    return NOT_TAKEN;
  },
};
