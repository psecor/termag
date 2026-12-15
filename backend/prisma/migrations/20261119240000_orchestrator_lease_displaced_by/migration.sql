-- Which holder a claim displaced, so only that holder may write the drain
-- mark (settlePending matches releasedBy against its exact predecessor).
-- Additive: one nullable column, which an older process neither reads nor
-- writes, and every claim from a newer process sets it.
ALTER TABLE "orchestrator_leases" ADD COLUMN "displacedBy" TEXT;
