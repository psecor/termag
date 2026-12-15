-- Each reading of a person's Claude Enterprise seat (services/seatReadings.ts),
-- at most one per person per 5 minutes: the spend pace's
-- line and rate. Replaces seat_spend_days, which the app no longer writes (left
-- in place: dropping it is destructive, and it never held a row in production).
-- Additive: one new table. Rollback: drop it.
CREATE TABLE "seat_spend_samples" (
    "userId" TEXT NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL,
    "usedUsd" DOUBLE PRECISION NOT NULL,
    "limitUsd" DOUBLE PRECISION NOT NULL,
    "limitReached" BOOLEAN NOT NULL DEFAULT false,
    "currency" TEXT NOT NULL DEFAULT 'USD',

    CONSTRAINT "seat_spend_samples_pkey" PRIMARY KEY ("userId","readAt")
);

ALTER TABLE "seat_spend_samples" ADD CONSTRAINT "seat_spend_samples_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
