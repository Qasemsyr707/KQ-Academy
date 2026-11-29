-- Bunny Upload V3 hardening: a processing lease on upload operations (one worker/webhook at a time) and the
-- record of handled Bunny webhook events (EventId de-duplication).
-- Additive and limited to Bunny Upload V3 tables (BunnyUploadOperation is itself new in 20261203000000);
-- no existing table or row is changed. Safe to run more than once.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "BunnyUploadOperation" ADD COLUMN IF NOT EXISTS "leaseUntil" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "BunnyWebhookEvent" (
    "eventId" TEXT NOT NULL,
    "libraryId" TEXT NOT NULL,
    "videoId" TEXT NOT NULL,
    "status" INTEGER NOT NULL,
    "eventAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "outcome" TEXT NOT NULL,

    CONSTRAINT "BunnyWebhookEvent_pkey" PRIMARY KEY ("eventId")
);

CREATE INDEX IF NOT EXISTS "BunnyWebhookEvent_receivedAt_idx" ON "BunnyWebhookEvent"("receivedAt");

COMMIT;
