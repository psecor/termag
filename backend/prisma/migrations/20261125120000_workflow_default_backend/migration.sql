-- What a Workflow with no backend or model picked (termag's default) last resolved to
-- (services/inferenceDefault.ts): 'fireworks' or 'claude', NULL when never resolved. Nothing writes it yet;
-- the callers that resolve the default keep a resumed conversation on it (design: fireworks-default §2.1).
-- Additive: one nullable column. Rollback: drop it.
ALTER TABLE "workflows" ADD COLUMN "defaultBackend" TEXT;
