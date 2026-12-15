-- Try early: the opt-in flag a piece of feedback is about,
-- when it was sent from that feature's row in What's new. Written only under
-- try-early-enabled. Additive: one nullable column.
ALTER TABLE "feedback" ADD COLUMN "feature" TEXT;
