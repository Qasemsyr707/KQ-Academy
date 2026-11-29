-- Bunny Upload V3: durable upload operations in the database (they used to live only in files under
-- BUNNY_UPLOAD_STATE_DIR, lost on a redeploy without a persistent volume).
-- Additive: one new table, no change to existing tables or rows (lessons and their video links are untouched).
-- Safe to run more than once.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "BunnyUploadOperation" (
    "id" TEXT NOT NULL,
    "operationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "libraryId" TEXT NOT NULL,
    "courseId" TEXT,
    "purpose" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "fileName" TEXT,
    "fileSize" BIGINT,
    "fileType" TEXT,
    "fileFingerprint" TEXT,
    "status" TEXT NOT NULL DEFAULT 'CREATING',
    "videoId" TEXT,
    "createAttempts" INTEGER NOT NULL DEFAULT 1,
    "tusUploadUrl" TEXT,
    "tusExpiresAt" TIMESTAMP(3),
    "uploadedBytes" BIGINT NOT NULL DEFAULT 0,
    "bunnyStatus" INTEGER,
    "linkIntent" JSONB,
    "autoLink" BOOLEAN NOT NULL DEFAULT false,
    "linkedLessonId" TEXT,
    "linkAttempts" INTEGER NOT NULL DEFAULT 0,
    "checks" INTEGER NOT NULL DEFAULT 0,
    "nextCheckAt" TIMESTAMP(3),
    "lastErrorCode" TEXT,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "uploadedAt" TIMESTAMP(3),
    "readyAt" TIMESTAMP(3),
    "linkedAt" TIMESTAMP(3),

    CONSTRAINT "BunnyUploadOperation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "BunnyUploadOperation_videoId_key" ON "BunnyUploadOperation"("videoId");
CREATE UNIQUE INDEX IF NOT EXISTS "BunnyUploadOperation_userId_operationId_key" ON "BunnyUploadOperation"("userId", "operationId");
CREATE INDEX IF NOT EXISTS "BunnyUploadOperation_userId_courseId_status_idx" ON "BunnyUploadOperation"("userId", "courseId", "status");
CREATE INDEX IF NOT EXISTS "BunnyUploadOperation_status_nextCheckAt_idx" ON "BunnyUploadOperation"("status", "nextCheckAt");
CREATE INDEX IF NOT EXISTS "BunnyUploadOperation_userId_fileFingerprint_idx" ON "BunnyUploadOperation"("userId", "fileFingerprint");

COMMIT;
