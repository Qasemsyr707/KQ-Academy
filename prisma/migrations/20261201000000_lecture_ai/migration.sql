-- KQ Classroom Pro, phase 8: AI teaching assistant (transcripts, summaries, chapters, search index,
-- practice questions, flashcards, private Q&A history, usage records, audit log).
-- Additive: twelve new tables. No existing table or row is changed. Safe to run more than once.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE IF NOT EXISTS "LectureAIJob" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "dedupeKey" TEXT NOT NULL,
    "inputHash" TEXT NOT NULL,
    "transcriptVersion" INTEGER,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedUntil" TIMESTAMP(3),
    "errorCode" TEXT,
    "steps" JSONB NOT NULL DEFAULT '[]',
    "checkpoint" JSONB NOT NULL DEFAULT '{}',
    "provider" TEXT,
    "model" TEXT,
    "requestedBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "LectureAIJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LectureTranscript" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "origin" TEXT NOT NULL,
    "basedOnVersion" INTEGER,
    "provider" TEXT,
    "model" TEXT,
    "experimental" BOOLEAN NOT NULL DEFAULT false,
    "sources" JSONB NOT NULL,
    "sourceHash" TEXT NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "complete" BOOLEAN NOT NULL DEFAULT true,
    "publishedAt" TIMESTAMP(3),
    "publishedBy" TEXT,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LectureTranscript_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "TranscriptSegment" (
    "id" TEXT NOT NULL,
    "transcriptId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "startMs" INTEGER NOT NULL,
    "endMs" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "speaker" TEXT NOT NULL DEFAULT 'unknown',
    "edited" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "TranscriptSegment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LectureSummary" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "transcriptVersion" INTEGER NOT NULL,
    "content" JSONB NOT NULL,
    "complete" BOOLEAN NOT NULL DEFAULT true,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "stale" BOOLEAN NOT NULL DEFAULT false,
    "experimental" BOOLEAN NOT NULL DEFAULT false,
    "provider" TEXT,
    "model" TEXT,
    "reviewedBy" TEXT,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LectureSummary_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LectureChapter" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "transcriptVersion" INTEGER NOT NULL,
    "startMs" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "refs" JSONB NOT NULL DEFAULT '[]',
    "origin" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "stale" BOOLEAN NOT NULL DEFAULT false,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LectureChapter_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LectureKnowledgeChunk" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "transcriptId" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL,
    "segFrom" INTEGER NOT NULL,
    "segTo" INTEGER NOT NULL,
    "startMs" INTEGER NOT NULL,
    "endMs" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "norm" TEXT NOT NULL,

    CONSTRAINT "LectureKnowledgeChunk_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LectureAIQuestion" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "transcriptVersion" INTEGER NOT NULL,
    "kind" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "options" JSONB NOT NULL DEFAULT '[]',
    "answer" JSONB NOT NULL,
    "explanation" TEXT NOT NULL,
    "difficulty" TEXT NOT NULL,
    "refs" JSONB NOT NULL,
    "startMs" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "stale" BOOLEAN NOT NULL DEFAULT false,
    "experimental" BOOLEAN NOT NULL DEFAULT false,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LectureAIQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LectureFlashcard" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "transcriptVersion" INTEGER NOT NULL,
    "front" TEXT NOT NULL,
    "back" TEXT NOT NULL,
    "refs" JSONB NOT NULL,
    "startMs" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "stale" BOOLEAN NOT NULL DEFAULT false,
    "experimental" BOOLEAN NOT NULL DEFAULT false,
    "publishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LectureFlashcard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LectureAIConversation" (
    "id" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LectureAIConversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LectureAIMessage" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "citations" JSONB NOT NULL DEFAULT '[]',
    "grounded" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LectureAIMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "AIUsageRecord" (
    "id" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "liveClassId" TEXT,
    "instructorId" TEXT,
    "userId" TEXT,
    "kind" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "experimental" BOOLEAN NOT NULL DEFAULT false,
    "audioSec" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "costUsd" DOUBLE PRECISION,
    "jobId" TEXT,
    "ok" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AIUsageRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LectureAIEvent" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LectureAIEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LectureAIJob_dedupeKey_key" ON "LectureAIJob"("dedupeKey");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LectureAIJob_status_nextAttemptAt_idx" ON "LectureAIJob"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LectureAIJob_liveClassId_kind_createdAt_idx" ON "LectureAIJob"("liveClassId", "kind", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LectureTranscript_liveClassId_sourceHash_idx" ON "LectureTranscript"("liveClassId", "sourceHash");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LectureTranscript_liveClassId_version_key" ON "LectureTranscript"("liveClassId", "version");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "TranscriptSegment_transcriptId_position_key" ON "TranscriptSegment"("transcriptId", "position");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LectureSummary_liveClassId_createdAt_idx" ON "LectureSummary"("liveClassId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LectureChapter_liveClassId_startMs_idx" ON "LectureChapter"("liveClassId", "startMs");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LectureKnowledgeChunk_courseId_liveClassId_idx" ON "LectureKnowledgeChunk"("courseId", "liveClassId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LectureKnowledgeChunk_transcriptId_idx" ON "LectureKnowledgeChunk"("transcriptId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LectureAIQuestion_liveClassId_status_idx" ON "LectureAIQuestion"("liveClassId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LectureFlashcard_liveClassId_status_idx" ON "LectureFlashcard"("liveClassId", "status");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LectureAIConversation_userId_courseId_updatedAt_idx" ON "LectureAIConversation"("userId", "courseId", "updatedAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LectureAIMessage_conversationId_createdAt_idx" ON "LectureAIMessage"("conversationId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AIUsageRecord_courseId_createdAt_idx" ON "AIUsageRecord"("courseId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AIUsageRecord_instructorId_createdAt_idx" ON "AIUsageRecord"("instructorId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AIUsageRecord_userId_kind_createdAt_idx" ON "AIUsageRecord"("userId", "kind", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LectureAIEvent_liveClassId_createdAt_idx" ON "LectureAIEvent"("liveClassId", "createdAt");

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LectureAIJob_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LectureAIJob" ADD CONSTRAINT "LectureAIJob_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LectureTranscript_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LectureTranscript" ADD CONSTRAINT "LectureTranscript_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'TranscriptSegment_transcriptId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "TranscriptSegment" ADD CONSTRAINT "TranscriptSegment_transcriptId_fkey" FOREIGN KEY ("transcriptId") REFERENCES "LectureTranscript"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LectureSummary_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LectureSummary" ADD CONSTRAINT "LectureSummary_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LectureChapter_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LectureChapter" ADD CONSTRAINT "LectureChapter_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LectureKnowledgeChunk_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LectureKnowledgeChunk" ADD CONSTRAINT "LectureKnowledgeChunk_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LectureAIQuestion_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LectureAIQuestion" ADD CONSTRAINT "LectureAIQuestion_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LectureFlashcard_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LectureFlashcard" ADD CONSTRAINT "LectureFlashcard_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LectureAIConversation_userId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LectureAIConversation" ADD CONSTRAINT "LectureAIConversation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LectureAIConversation_courseId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LectureAIConversation" ADD CONSTRAINT "LectureAIConversation_courseId_fkey" FOREIGN KEY ("courseId") REFERENCES "Course"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LectureAIMessage_conversationId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LectureAIMessage" ADD CONSTRAINT "LectureAIMessage_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "LectureAIConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

-- AddForeignKey
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LectureAIEvent_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LectureAIEvent" ADD CONSTRAINT "LectureAIEvent_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;


-- Full-text search over Arabic-normalised text (normalisation happens in the application: diacritics,
-- tatweel, alef/ya/ta-marbuta forms; Latin terms such as Next.js or API are kept as written).
-- 'simple' configuration: no stemming that could corrupt Arabic or technical terms.
CREATE INDEX IF NOT EXISTS "LectureKnowledgeChunk_fts_idx" ON "LectureKnowledgeChunk" USING GIN (to_tsvector('simple', "norm"));

-- The AI audit log can be added to, never rewritten.
CREATE OR REPLACE FUNCTION kq_ai_audit_append_only() RETURNS trigger AS $f$
BEGIN
  RAISE EXCEPTION 'AI audit log is append-only';
END $f$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS "LectureAIEvent_no_update" ON "LectureAIEvent";
CREATE TRIGGER "LectureAIEvent_no_update" BEFORE UPDATE ON "LectureAIEvent" FOR EACH ROW EXECUTE FUNCTION kq_ai_audit_append_only();

COMMIT;
