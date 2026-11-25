-- KQ Classroom Pro, phase 6: breakout rooms (sessions, rooms, assignments, events, messages, help).
-- Additive: six new tables, two new columns on LiveBoard (backfilled). No row is deleted.
-- Safe to run more than once.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Whiteboards gain a scope so each breakout room can have its own board on the same engine.
-- Existing boards keep their class as their scope (no row is removed; every board keeps its data).
ALTER TABLE "LiveBoard" ADD COLUMN IF NOT EXISTS "breakoutRoomId" TEXT;
ALTER TABLE "LiveBoard" ADD COLUMN IF NOT EXISTS "scopeKey" TEXT;
UPDATE "LiveBoard" SET "scopeKey" = "liveClassId" WHERE "scopeKey" IS NULL;
ALTER TABLE "LiveBoard" ALTER COLUMN "scopeKey" SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "LiveBoard_scopeKey_key" ON "LiveBoard"("scopeKey");
CREATE INDEX IF NOT EXISTS "LiveBoard_liveClassId_idx" ON "LiveBoard"("liveClassId");
-- One board per class is now guaranteed by scopeKey; the old one-per-class index is replaced.
DROP INDEX IF EXISTS "LiveBoard_liveClassId_key";

-- CreateTable
CREATE TABLE IF NOT EXISTS "BreakoutSession" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "durationSec" INTEGER NOT NULL,
    "startedAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "closingAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "closeReason" TEXT,
    "allowReturn" BOOLEAN NOT NULL DEFAULT true,
    "allowDraw" BOOLEAN NOT NULL DEFAULT true,
    "allowScreenShare" BOOLEAN NOT NULL DEFAULT false,
    "autoAssignLate" BOOLEAN NOT NULL DEFAULT true,
    "assistantCanManage" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BreakoutSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "BreakoutRoom" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "capacity" INTEGER,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "livekitRoom" TEXT NOT NULL,
    "failReason" TEXT,
    "openedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BreakoutRoom_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "BreakoutAssignment" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "roomId" TEXT NOT NULL,
    "assignedBy" TEXT NOT NULL,
    "handRaisedAt" TIMESTAMP(3),
    "returnedAt" TIMESTAMP(3),
    "lastSeenAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BreakoutAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "BreakoutEvent" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "userId" TEXT,
    "fromRoomId" TEXT,
    "toRoomId" TEXT,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BreakoutEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "BreakoutMessage" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "roomId" TEXT,
    "userId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BreakoutMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "BreakoutHelpRequest" (
    "id" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "roomId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "resolvedBy" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BreakoutHelpRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BreakoutSession_liveClassId_status_idx" ON "BreakoutSession"("liveClassId", "status");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "BreakoutRoom_livekitRoom_key" ON "BreakoutRoom"("livekitRoom");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BreakoutRoom_sessionId_position_idx" ON "BreakoutRoom"("sessionId", "position");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BreakoutAssignment_roomId_idx" ON "BreakoutAssignment"("roomId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "BreakoutAssignment_sessionId_userId_key" ON "BreakoutAssignment"("sessionId", "userId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BreakoutEvent_sessionId_createdAt_idx" ON "BreakoutEvent"("sessionId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BreakoutMessage_sessionId_roomId_createdAt_idx" ON "BreakoutMessage"("sessionId", "roomId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "BreakoutMessage_sessionId_userId_clientId_key" ON "BreakoutMessage"("sessionId", "userId", "clientId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "BreakoutHelpRequest_sessionId_status_idx" ON "BreakoutHelpRequest"("sessionId", "status");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BreakoutSession_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "BreakoutSession" ADD CONSTRAINT "BreakoutSession_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BreakoutRoom_sessionId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "BreakoutRoom" ADD CONSTRAINT "BreakoutRoom_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "BreakoutSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BreakoutAssignment_sessionId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "BreakoutAssignment" ADD CONSTRAINT "BreakoutAssignment_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "BreakoutSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BreakoutAssignment_roomId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "BreakoutAssignment" ADD CONSTRAINT "BreakoutAssignment_roomId_fkey" FOREIGN KEY ("roomId") REFERENCES "BreakoutRoom"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BreakoutEvent_sessionId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "BreakoutEvent" ADD CONSTRAINT "BreakoutEvent_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "BreakoutSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BreakoutMessage_sessionId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "BreakoutMessage" ADD CONSTRAINT "BreakoutMessage_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "BreakoutSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'BreakoutHelpRequest_sessionId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "BreakoutHelpRequest" ADD CONSTRAINT "BreakoutHelpRequest_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "BreakoutSession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

COMMIT;
