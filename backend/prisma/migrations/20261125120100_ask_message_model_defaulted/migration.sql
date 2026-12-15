-- An ask message whose model was termag's default for asks (ask-default-model), not one anyone asked for
-- (services/askDefault.ts): its start runs on the box's default Claude model where Fireworks can't run, instead
-- of failing with fireworks_unavailable. Additive: one column with a default, so an overlapping deploy's old
-- process writes false. Rollback: drop it.
ALTER TABLE "agent_messages" ADD COLUMN "modelDefaulted" BOOLEAN NOT NULL DEFAULT false;
