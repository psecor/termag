import { Prisma } from '@prisma/client';

/** Prisma DateTime columns store UTC in a PostgreSQL timestamp without time zone. */
export function utcTimestamp(instant: Date): Prisma.Sql {
  return Prisma.sql`${instant.toISOString()}::timestamp`;
}

/** Convert a UTC DateTime column into wall time before grouping it by date. */
export function calendarTimestamp(column: Prisma.Sql, timeZone = 'UTC'): Prisma.Sql {
  return Prisma.sql`(${column} AT TIME ZONE 'UTC' AT TIME ZONE ${timeZone})`;
}
