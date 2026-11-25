-- KQ Classroom Pro: durable removal of users from live rooms after their access is revoked.
-- Additive: one new table, no change to existing tables or rows. Safe to run more than once.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "LiveAccessRevocation" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "livekitRoom" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "doneAt" TIMESTAMP(3),

    CONSTRAINT "LiveAccessRevocation_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "LiveAccessRevocation_status_nextAttemptAt_idx" ON "LiveAccessRevocation"("status", "nextAttemptAt");
CREATE INDEX IF NOT EXISTS "LiveAccessRevocation_userId_livekitRoom_status_idx" ON "LiveAccessRevocation"("userId", "livekitRoom", "status");

COMMIT;
