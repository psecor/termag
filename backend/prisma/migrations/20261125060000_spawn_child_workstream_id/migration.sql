-- A spawn's child workstream by id: a later workstream that takes the child's name
-- isn't the spawn's. Nullable, no backfill, no foreign key (an id that names no row is a child that went away).
ALTER TABLE "agent_spawns" ADD COLUMN "childWorkstreamId" TEXT;
CREATE INDEX "agent_spawns_childWorkstreamId_idx" ON "agent_spawns"("childWorkstreamId");
