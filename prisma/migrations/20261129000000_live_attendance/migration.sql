-- KQ Classroom Pro, phase 7: attendance & learning analytics.
-- Additive: five new tables, indexes and two append-only triggers. No existing table or row is changed.
-- Safe to run more than once.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveAttendanceEvent" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "participantSid" TEXT,
    "source" TEXT NOT NULL,
    "eventKey" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LiveAttendanceEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveAttendanceInterval" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "joinedAt" TIMESTAMP(3) NOT NULL,
    "leftAt" TIMESTAMP(3),
    "endReason" TEXT,
    "certainty" TEXT NOT NULL DEFAULT 'confirmed',

    CONSTRAINT "LiveAttendanceInterval_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveAttendanceSession" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "firstJoinAt" TIMESTAMP(3),
    "lastLeaveAt" TIMESTAMP(3),
    "connected" BOOLEAN NOT NULL DEFAULT false,
    "totalSec" INTEGER NOT NULL DEFAULT 0,
    "mainSec" INTEGER NOT NULL DEFAULT 0,
    "breakoutSec" INTEGER NOT NULL DEFAULT 0,
    "bridgedSec" INTEGER NOT NULL DEFAULT 0,
    "estimatedSec" INTEGER NOT NULL DEFAULT 0,
    "disconnects" INTEGER NOT NULL DEFAULT 0,
    "reconnects" INTEGER NOT NULL DEFAULT 0,
    "rooms" JSONB NOT NULL DEFAULT '[]',
    "computedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finalStatus" TEXT,
    "finalPercent" DOUBLE PRECISION,
    "finalPolicy" JSONB,
    "finalizedAt" TIMESTAMP(3),
    "overrideStatus" TEXT,

    CONSTRAINT "LiveAttendanceSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveAttendancePolicy" (
    "id" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "courseId" TEXT,
    "liveClassId" TEXT,
    "minPercent" INTEGER,
    "absentBelowPercent" INTEGER,
    "lateAfterSec" INTEGER,
    "earlyLeaveSec" INTEGER,
    "graceSec" INTEGER NOT NULL DEFAULT 20,
    "updatedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LiveAttendancePolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveAttendanceAdjustment" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "previousStatus" TEXT,
    "newStatus" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LiveAttendanceAdjustment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveAttendanceEvent_eventKey_key" ON "LiveAttendanceEvent"("eventKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveAttendanceEvent_liveClassId_userId_occurredAt_idx" ON "LiveAttendanceEvent"("liveClassId", "userId", "occurredAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveAttendanceEvent_receivedAt_idx" ON "LiveAttendanceEvent"("receivedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveAttendanceInterval_liveClassId_userId_joinedAt_idx" ON "LiveAttendanceInterval"("liveClassId", "userId", "joinedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveAttendanceSession_userId_idx" ON "LiveAttendanceSession"("userId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveAttendanceSession_liveClassId_userId_key" ON "LiveAttendanceSession"("liveClassId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveAttendancePolicy_scopeKey_key" ON "LiveAttendancePolicy"("scopeKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveAttendanceAdjustment_liveClassId_userId_createdAt_idx" ON "LiveAttendanceAdjustment"("liveClassId", "userId", "createdAt");

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveAttendanceEvent_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveAttendanceEvent" ADD CONSTRAINT "LiveAttendanceEvent_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveAttendanceInterval_liveClassId_userId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveAttendanceInterval" ADD CONSTRAINT "LiveAttendanceInterval_liveClassId_userId_fkey" FOREIGN KEY ("liveClassId", "userId") REFERENCES "LiveAttendanceSession"("liveClassId", "userId") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveAttendanceSession_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveAttendanceSession" ADD CONSTRAINT "LiveAttendanceSession_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveAttendanceSession_userId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveAttendanceSession" ADD CONSTRAINT "LiveAttendanceSession_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveAttendanceAdjustment_liveClassId_userId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveAttendanceAdjustment" ADD CONSTRAINT "LiveAttendanceAdjustment_liveClassId_userId_fkey" FOREIGN KEY ("liveClassId", "userId") REFERENCES "LiveAttendanceSession"("liveClassId", "userId") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;


-- Additive integrity rules (not expressible in Prisma).
-- At most one OPEN interval per student per room: a connection can never be counted twice.
CREATE UNIQUE INDEX IF NOT EXISTS "LiveAttendanceInterval_open_key" ON "LiveAttendanceInterval"("liveClassId", "userId", "scope") WHERE "leftAt" IS NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveAttendanceInterval_order_check' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveAttendanceInterval" ADD CONSTRAINT "LiveAttendanceInterval_order_check" CHECK ("leftAt" IS NULL OR "leftAt" >= "joinedAt");
  END IF;
END $$;

-- Corrections and raw events are history: rows can be added, never rewritten.
CREATE OR REPLACE FUNCTION kq_attendance_append_only() RETURNS trigger AS $f$
BEGIN
  RAISE EXCEPTION 'attendance history is append-only';
END $f$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "LiveAttendanceAdjustment_no_update" ON "LiveAttendanceAdjustment";
CREATE TRIGGER "LiveAttendanceAdjustment_no_update" BEFORE UPDATE ON "LiveAttendanceAdjustment" FOR EACH ROW EXECUTE FUNCTION kq_attendance_append_only();
DROP TRIGGER IF EXISTS "LiveAttendanceEvent_no_update" ON "LiveAttendanceEvent";
CREATE TRIGGER "LiveAttendanceEvent_no_update" BEFORE UPDATE ON "LiveAttendanceEvent" FOR EACH ROW EXECUTE FUNCTION kq_attendance_append_only();

COMMIT;
