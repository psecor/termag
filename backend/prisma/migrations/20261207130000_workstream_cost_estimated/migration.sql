-- A chat turn the engine priced nothing for (a Fireworks Auto turn's costUsd is null) is estimated from its
-- turn-end record's tokens at its serving model's list price (services/chatTurnCost.ts turnEstimateOf). Kept beside
-- Workstream.costUsd, never mixed into it; the same costTurnAt guards a turn counted once.
ALTER TABLE "workstreams" ADD COLUMN "costEstimatedUsd" DOUBLE PRECISION;
