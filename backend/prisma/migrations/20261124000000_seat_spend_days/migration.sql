-- A Claude Enterprise seat's spend per person per UTC day, as their box last
-- read it (services/seatReadings.ts): the spend pace's
-- history, and its latest reading across restarts.
-- Additive: one new table. Rollback: drop it (the pace then reads the last
-- reading from memory only, as before).
CREATE TABLE "seat_spend_days" (
    "userId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "usedUsd" DOUBLE PRECISION NOT NULL,
    "limitUsd" DOUBLE PRECISION NOT NULL,
    "limitReached" BOOLEAN NOT NULL DEFAULT false,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "readAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "seat_spend_days_pkey" PRIMARY KEY ("userId","date")
);

ALTER TABLE "seat_spend_days" ADD CONSTRAINT "seat_spend_days_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
