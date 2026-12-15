// seat_spend_samples through prisma (services/seatReadings.ts SeatSampleStore).
import type { PrismaClient } from '@prisma/client';
import type { SeatSampleStore, StoredSeatSample } from './seatReadings';

export function prismaSeatSampleStore(prisma: PrismaClient): SeatSampleStore {
  return {
    async userIdFor(unixUsername) {
      const row = await prisma.user.findUnique({ where: { unixUsername }, select: { id: true } });
      return row?.id ?? null;
    },
    async addSample(userId, s) {
      try {
        await prisma.seatSpendSample.create({ data: { userId, ...s } });
      } catch (err) {
        // The same reading stored twice (two orchestrators relaying one notice): the first is kept.
        if ((err as { code?: string }).code !== 'P2002') throw err;
      }
    },
    async samplesSince(userId, since) {
      const rows = await prisma.seatSpendSample.findMany({ where: { userId, readAt: { gte: since } }, orderBy: { readAt: 'asc' } });
      return rows.map((r): StoredSeatSample => ({ usedUsd: r.usedUsd, limitUsd: r.limitUsd, limitReached: r.limitReached, currency: r.currency, readAt: r.readAt }));
    },
    async prune(userId, before) {
      await prisma.seatSpendSample.deleteMany({ where: { userId, readAt: { lt: before } } });
    },
  };
}
