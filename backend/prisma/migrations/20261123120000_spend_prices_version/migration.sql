-- The newest DEFAULT_PRICES version the settings have taken (spend/config.ts
-- PRICES_VERSION): a bump tops up the price table's missing default rows once.
-- Default 1, not 0: a settings row that predates this column already holds the
-- v1 Claude catalog, and a 0 would send the per-version top-up after v1 too,
-- restoring any default price an admin deleted or replaced. Fresh installs
-- claim the seed and jump straight to PRICES_VERSION, so they never read the
-- default.
ALTER TABLE "spend_settings" ADD COLUMN "pricesVersion" INTEGER NOT NULL DEFAULT 1;
