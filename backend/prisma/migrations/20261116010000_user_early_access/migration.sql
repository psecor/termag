-- Try early: the opt-in flags a person switched on for
-- themselves, and the ones they switched off though the team's rollout gives
-- them, by flag key. Their flag user context carries both
-- (services/ldContext.ts). Written only under try-early-enabled. Additive: two
-- defaulted columns, empty for every existing row.
ALTER TABLE "users" ADD COLUMN "earlyAccess" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "users" ADD COLUMN "earlyAccessOff" TEXT[] DEFAULT ARRAY[]::TEXT[];
