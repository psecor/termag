ALTER TABLE "chat_held_messages"
  ADD COLUMN "selfhostAuthorized" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "selfhost_turn_grants" (
  "id" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "workstreamId" TEXT NOT NULL,
  "boxId" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "selfhost_turn_grants_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "selfhost_turn_grants_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "selfhost_turn_grants_workstreamId_fkey" FOREIGN KEY ("workstreamId") REFERENCES "workstreams"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "selfhost_turn_grants_tokenHash_key" ON "selfhost_turn_grants"("tokenHash");
CREATE INDEX "selfhost_turn_grants_expiresAt_idx" ON "selfhost_turn_grants"("expiresAt");
CREATE INDEX "selfhost_turn_grants_userId_idx" ON "selfhost_turn_grants"("userId");
CREATE INDEX "selfhost_turn_grants_workstreamId_idx" ON "selfhost_turn_grants"("workstreamId");
