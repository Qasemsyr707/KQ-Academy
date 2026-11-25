-- KQ Classroom Pro, phase 4: interactive learning (live polls, live quizzes, Q&A).
-- Additive only: seven new tables. No existing table or row is changed (course quizzes are untouched).
-- Safe to run more than once.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE IF NOT EXISTS "LivePoll" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "question" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "options" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "allowChange" BOOLEAN NOT NULL DEFAULT false,
    "showResults" TEXT NOT NULL DEFAULT 'after',
    "closesAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LivePoll_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LivePollVote" (
    "id" TEXT NOT NULL,
    "pollId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "choices" JSONB NOT NULL,
    "clientVoteId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LivePollVote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveQuiz" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "durationSec" INTEGER NOT NULL,
    "showResults" TEXT NOT NULL DEFAULT 'score',
    "maxAttempts" INTEGER NOT NULL DEFAULT 1,
    "sourceQuizId" TEXT,
    "openedAt" TIMESTAMP(3),
    "endsAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LiveQuiz_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveQuizQuestion" (
    "id" TEXT NOT NULL,
    "quizId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "options" JSONB NOT NULL,
    "correct" INTEGER NOT NULL,
    "points" DOUBLE PRECISION NOT NULL DEFAULT 1,

    CONSTRAINT "LiveQuizQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveQuizAttempt" (
    "id" TEXT NOT NULL,
    "quizId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "attemptNo" INTEGER NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deadline" TIMESTAMP(3) NOT NULL,
    "answers" JSONB NOT NULL DEFAULT '{}',
    "submittedAt" TIMESTAMP(3),
    "autoSubmitted" BOOLEAN NOT NULL DEFAULT false,
    "score" DOUBLE PRECISION,
    "total" DOUBLE PRECISION,

    CONSTRAINT "LiveQuizAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveQuestion" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "pinned" BOOLEAN NOT NULL DEFAULT false,
    "answered" BOOLEAN NOT NULL DEFAULT false,
    "hidden" BOOLEAN NOT NULL DEFAULT false,
    "hiddenReason" TEXT,
    "hiddenByRole" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LiveQuestion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveQuestionVote" (
    "id" TEXT NOT NULL,
    "questionId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LiveQuestionVote_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LivePoll_liveClassId_createdAt_idx" ON "LivePoll"("liveClassId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LivePollVote_pollId_userId_key" ON "LivePollVote"("pollId", "userId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveQuiz_liveClassId_createdAt_idx" ON "LiveQuiz"("liveClassId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveQuizQuestion_quizId_position_idx" ON "LiveQuizQuestion"("quizId", "position");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveQuizAttempt_quizId_userId_idx" ON "LiveQuizAttempt"("quizId", "userId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveQuizAttempt_quizId_userId_attemptNo_key" ON "LiveQuizAttempt"("quizId", "userId", "attemptNo");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveQuestion_liveClassId_createdAt_idx" ON "LiveQuestion"("liveClassId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveQuestion_liveClassId_userId_clientId_key" ON "LiveQuestion"("liveClassId", "userId", "clientId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveQuestionVote_questionId_userId_key" ON "LiveQuestionVote"("questionId", "userId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LivePoll_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LivePoll" ADD CONSTRAINT "LivePoll_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LivePollVote_pollId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LivePollVote" ADD CONSTRAINT "LivePollVote_pollId_fkey" FOREIGN KEY ("pollId") REFERENCES "LivePoll"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveQuiz_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveQuiz" ADD CONSTRAINT "LiveQuiz_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveQuizQuestion_quizId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveQuizQuestion" ADD CONSTRAINT "LiveQuizQuestion_quizId_fkey" FOREIGN KEY ("quizId") REFERENCES "LiveQuiz"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveQuizAttempt_quizId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveQuizAttempt" ADD CONSTRAINT "LiveQuizAttempt_quizId_fkey" FOREIGN KEY ("quizId") REFERENCES "LiveQuiz"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveQuestion_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveQuestion" ADD CONSTRAINT "LiveQuestion_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveQuestionVote_questionId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveQuestionVote" ADD CONSTRAINT "LiveQuestionVote_questionId_fkey" FOREIGN KEY ("questionId") REFERENCES "LiveQuestion"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

COMMIT;
