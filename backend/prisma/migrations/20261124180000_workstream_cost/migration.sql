-- What a session's chat turns have cost: each
-- turn's own cost added up at its turn end, and that turn's end, so a turn-end
-- heard twice counts once. An ask's is its chat workstream's.
-- Additive and nullable: null before the first counted turn. Rollback: drop the columns.
ALTER TABLE "workstreams" ADD COLUMN "costUsd" DOUBLE PRECISION;
ALTER TABLE "workstreams" ADD COLUMN "costTurnAt" TIMESTAMP(3);
