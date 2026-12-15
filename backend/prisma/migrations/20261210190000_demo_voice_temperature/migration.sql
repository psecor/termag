ALTER TABLE "users"
  ADD COLUMN "demoVoiceTemperature" DOUBLE PRECISION,
  ADD COLUMN "demoVoiceTemperatureRevision" INTEGER NOT NULL DEFAULT 0;
