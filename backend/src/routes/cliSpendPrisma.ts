/** routes/cliSpend.ts over the database: /api/usage/spend[...]'s own flags and reads. */
import { prisma } from '../db';
import { boolVariation } from '../services/featureFlags';
import { spendBreakdown } from '../services/usageSpendBreakdown';
import { sessionSpend, sessionSpendSplit } from '../services/usageSpendSessions';
import { spendSummary } from '../services/usageSpendSummary';
import type { BoolFlagKey } from '../flags';
import type { CliUser } from '../services/cliStore';
import type { CliSpend } from './cliSpend';
import { CURSOR_SPEND_ESTIMATE_FLAG, SESSION_SPEND_FLAG, spendTimeZone, USAGE_SPEND_FLAG } from './usageSpend';

/** The flag for the person's own row; off for a person termag has no row for. */
async function flagFor(flag: BoolFlagKey, user: CliUser): Promise<boolean> {
  const row = await prisma.user.findUnique({ where: { id: user.id } });
  return row ? boolVariation(flag, row, false) : false;
}

export function createPrismaCliSpend(): CliSpend {
  return {
    enabled: user => flagFor(USAGE_SPEND_FLAG, user),
    // A zone the desktop sends is recorded as the web's is (routes/usageSpend.ts spendTimeZone).
    summary: async (user, now, tz) => spendSummary(user, now, {
      timeZone: spendTimeZone(user, tz) ?? 'UTC', cursorEstimate: await flagFor(CURSOR_SPEND_ESTIMATE_FLAG, user),
    }),
    breakdown: (user, now, by, days) => spendBreakdown(user, now, by, days),
    sessionsEnabled: user => flagFor(SESSION_SPEND_FLAG, user),
    sessions: (user, ids, now) => sessionSpend(user.id, ids, now),
    sessionsSplit: (user, ids, now) => sessionSpendSplit(user.id, ids, now),
  };
}
