-- KQ Classroom Pro, phase 7 fix: time whose end was never proven is kept apart from attendance.
-- Additive: one column with a default. Safe to run more than once.
ALTER TABLE "LiveAttendanceSession" ADD COLUMN IF NOT EXISTS "unknownSec" INTEGER NOT NULL DEFAULT 0;
