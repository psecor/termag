-- Planned vs unplanned orchestrator takeovers: a displaced lease holder marks
-- the row with its own id when it drains, and the new holder reads the mark
-- (services/orchestratorTakeover.ts). Additive: one nullable column, which an
-- older process neither reads nor writes.
ALTER TABLE "orchestrator_leases" ADD COLUMN "releasedBy" TEXT;
