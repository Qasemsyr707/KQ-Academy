-- KQ Classroom Pro, phase 5: recordings (egress lifecycle, events, replay markers, replay progress).
-- Additive only: four new tables. No existing table or row is changed (lesson progress is untouched).
-- Safe to run more than once.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveRecording" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "instructorId" TEXT NOT NULL,
    "part" INTEGER NOT NULL DEFAULT 1,
    "requestKey" TEXT NOT NULL,
    "egressId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "egressStatus" INTEGER,
    "objectKey" TEXT NOT NULL,
    "fileSize" BIGINT,
    "durationMs" INTEGER,
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),
    "stopRequestedAt" TIMESTAMP(3),
    "processingStatus" TEXT NOT NULL DEFAULT 'none',
    "bunnyVideoId" TEXT,
    "errorCode" TEXT,
    "retryCount" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "lockedUntil" TIMESTAMP(3),
    "visibility" TEXT NOT NULL DEFAULT 'course',
    "sourceDeletedAt" TIMESTAMP(3),
    "lastEventAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LiveRecording_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveRecordingEvent" (
    "id" TEXT NOT NULL,
    "recordingId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "eventKey" TEXT,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LiveRecordingEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveRecordingMarker" (
    "id" TEXT NOT NULL,
    "recordingId" TEXT NOT NULL,
    "offsetMs" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "refId" TEXT,
    "label" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LiveRecordingMarker_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveRecordingProgress" (
    "id" TEXT NOT NULL,
    "recordingId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "positionSec" INTEGER NOT NULL DEFAULT 0,
    "durationSec" INTEGER,
    "completed" BOOLEAN NOT NULL DEFAULT false,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LiveRecordingProgress_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveRecording_requestKey_key" ON "LiveRecording"("requestKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveRecording_egressId_key" ON "LiveRecording"("egressId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveRecording_objectKey_key" ON "LiveRecording"("objectKey");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveRecording_bunnyVideoId_key" ON "LiveRecording"("bunnyVideoId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveRecording_liveClassId_status_idx" ON "LiveRecording"("liveClassId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveRecording_courseId_status_idx" ON "LiveRecording"("courseId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveRecording_processingStatus_nextAttemptAt_idx" ON "LiveRecording"("processingStatus", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveRecordingEvent_eventKey_key" ON "LiveRecordingEvent"("eventKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveRecordingEvent_recordingId_createdAt_idx" ON "LiveRecordingEvent"("recordingId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveRecordingMarker_recordingId_offsetMs_idx" ON "LiveRecordingMarker"("recordingId", "offsetMs");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveRecordingProgress_recordingId_userId_key" ON "LiveRecordingProgress"("recordingId", "userId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveRecording_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveRecording" ADD CONSTRAINT "LiveRecording_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveRecordingEvent_recordingId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveRecordingEvent" ADD CONSTRAINT "LiveRecordingEvent_recordingId_fkey" FOREIGN KEY ("recordingId") REFERENCES "LiveRecording"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveRecordingMarker_recordingId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveRecordingMarker" ADD CONSTRAINT "LiveRecordingMarker_recordingId_fkey" FOREIGN KEY ("recordingId") REFERENCES "LiveRecording"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveRecordingProgress_recordingId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveRecordingProgress" ADD CONSTRAINT "LiveRecordingProgress_recordingId_fkey" FOREIGN KEY ("recordingId") REFERENCES "LiveRecording"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

COMMIT;
