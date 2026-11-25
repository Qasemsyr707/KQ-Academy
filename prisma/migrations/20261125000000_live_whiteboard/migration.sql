-- KQ Classroom Pro, phase 3: whiteboard (operations log, snapshots, pages, drawing grants, PDF files).
-- Additive only: six new tables. No existing table or row is changed. Safe to run more than once.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveBoard" (
    "id" TEXT NOT NULL,
    "liveClassId" TEXT NOT NULL,
    "courseId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL DEFAULT 0,
    "theme" TEXT NOT NULL DEFAULT 'light',
    "stage" TEXT NOT NULL DEFAULT 'video',
    "activePageId" TEXT,
    "editLocked" BOOLEAN NOT NULL DEFAULT false,
    "allowExport" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LiveBoard_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveBoardPage" (
    "id" TEXT NOT NULL,
    "boardId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'blank',
    "fileId" TEXT,
    "pdfPage" INTEGER,
    "width" INTEGER NOT NULL DEFAULT 1600,
    "height" INTEGER NOT NULL DEFAULT 900,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LiveBoardPage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveBoardOp" (
    "id" TEXT NOT NULL,
    "boardId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "pageId" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "clientOpId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "elementId" TEXT,
    "data" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LiveBoardOp_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveBoardSnapshot" (
    "id" TEXT NOT NULL,
    "boardId" TEXT NOT NULL,
    "upToSeq" INTEGER NOT NULL,
    "state" JSONB NOT NULL,
    "sha256" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LiveBoardSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveBoardGrant" (
    "id" TEXT NOT NULL,
    "boardId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "allowed" BOOLEAN NOT NULL,
    "setBy" TEXT NOT NULL,
    "setByRole" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LiveBoardGrant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE IF NOT EXISTS "LiveBoardFile" (
    "id" TEXT NOT NULL,
    "boardId" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "pages" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LiveBoardFile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveBoard_liveClassId_key" ON "LiveBoard"("liveClassId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveBoardPage_boardId_position_idx" ON "LiveBoardPage"("boardId", "position");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveBoardOp_boardId_seq_key" ON "LiveBoardOp"("boardId", "seq");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveBoardOp_boardId_actorId_clientOpId_key" ON "LiveBoardOp"("boardId", "actorId", "clientOpId");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveBoardSnapshot_boardId_upToSeq_key" ON "LiveBoardSnapshot"("boardId", "upToSeq");

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "LiveBoardGrant_boardId_userId_key" ON "LiveBoardGrant"("boardId", "userId");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "LiveBoardFile_boardId_idx" ON "LiveBoardFile"("boardId");

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveBoard_liveClassId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveBoard" ADD CONSTRAINT "LiveBoard_liveClassId_fkey" FOREIGN KEY ("liveClassId") REFERENCES "LiveClass"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveBoardPage_boardId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveBoardPage" ADD CONSTRAINT "LiveBoardPage_boardId_fkey" FOREIGN KEY ("boardId") REFERENCES "LiveBoard"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveBoardOp_boardId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveBoardOp" ADD CONSTRAINT "LiveBoardOp_boardId_fkey" FOREIGN KEY ("boardId") REFERENCES "LiveBoard"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveBoardSnapshot_boardId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveBoardSnapshot" ADD CONSTRAINT "LiveBoardSnapshot_boardId_fkey" FOREIGN KEY ("boardId") REFERENCES "LiveBoard"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveBoardGrant_boardId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveBoardGrant" ADD CONSTRAINT "LiveBoardGrant_boardId_fkey" FOREIGN KEY ("boardId") REFERENCES "LiveBoard"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'LiveBoardFile_boardId_fkey' AND connamespace = current_schema()::regnamespace) THEN
    ALTER TABLE "LiveBoardFile" ADD CONSTRAINT "LiveBoardFile_boardId_fkey" FOREIGN KEY ("boardId") REFERENCES "LiveBoard"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

COMMIT;
