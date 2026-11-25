import { prisma } from '@/lib/db';
import { BunnyServerError, bunnyApiBase, bunnyLibrary, getBunnyVideo } from '@/lib/bunny-upload-server';
import { RecordingStorageError, deleteRecordingSource, headRecording, openRecording } from '@/lib/recording-storage';
import { reconcileStale } from '@/lib/live-recording';
import { settleBreakouts } from '@/lib/live-breakout';
import { reconcileAttendance } from '@/lib/live-attendance';
import { runAccessJobs } from '@/lib/live-access-revocation';

/**
 * Recording processing job: private storage → Bunny Stream. Runs from the authenticated worker endpoint
 * (/api/internal/recordings/run, called by an external scheduler), never from a webhook or a timer inside
 * Next.js. Every step is resumable after a crash:
 *  - work is leased (lockedUntil) with SKIP LOCKED, so two runners never process the same recording;
 *  - the Bunny video id is stored BEFORE the upload, so a retry re-uploads into the same video and never
 *    creates a duplicate;
 *  - the file is streamed from storage to Bunny, never loaded into memory;
 *  - the source is deleted only after Bunny reports the video ready AND the retention period has passed.
 *
 *  queued → verified → uploading → bunny_processing → ready     (failures retry with backoff, then FAILED)
 */

const MAX_RETRIES = 8;
const LEASE_MINUTES = 90;
const BUNNY_WAIT_HOURS = 6;

const retentionDays = () => {
  if (process.env.RECORDING_SOURCE_RETENTION_DAYS === 'keep') return null;
  const v = Number(process.env.RECORDING_SOURCE_RETENTION_DAYS);
  return Number.isFinite(v) && v >= 1 ? v : 30;
};

async function log(recordingId: string, type: string, detail?: object) {
  await prisma.liveRecordingEvent.create({ data: { recordingId, source: 'worker', type, detail: detail ?? undefined } }).catch(() => undefined);
}

async function lease(limit: number) {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE "LiveRecording" SET "lockedUntil" = now() + make_interval(mins => ${LEASE_MINUTES}::int)
    WHERE id IN (
      SELECT id FROM "LiveRecording"
      WHERE status = 'PROCESSING' AND "processingStatus" IN ('queued', 'verified', 'uploading', 'bunny_processing')
        AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= now()) AND ("lockedUntil" IS NULL OR "lockedUntil" < now())
      ORDER BY "nextAttemptAt" ASC NULLS FIRST LIMIT ${limit}::int FOR UPDATE SKIP LOCKED)
    RETURNING id`;
  return rows.map(r => r.id);
}

async function later(id: string, seconds: number, data: Record<string, unknown> = {}) {
  await prisma.liveRecording.update({ where: { id }, data: { ...data, nextAttemptAt: new Date(Date.now() + seconds * 1000), lockedUntil: null } });
}

/** A failed step: retried with exponential backoff, then the recording is marked FAILED (file kept). */
async function retry(id: string, code: string, detail?: object) {
  const rec = await prisma.liveRecording.findUniqueOrThrow({ where: { id }, select: { retryCount: true } });
  const count = rec.retryCount + 1;
  await log(id, 'retry', { code, count, ...detail });
  if (count > MAX_RETRIES) {
    await prisma.liveRecording.update({ where: { id }, data: { status: 'FAILED', processingStatus: 'failed', errorCode: `processing_${code}`, retryCount: count, lockedUntil: null } });
    return 'failed';
  }
  await later(id, Math.min(3600, 30 * 2 ** (count - 1)), { retryCount: count, errorCode: code });
  return 'retry';
}

async function createBunnyVideo(title: string) {
  const { libraryId, apiKey } = bunnyLibrary();
  const r = await fetch(`${bunnyApiBase()}/library/${libraryId}/videos`, {
    method: 'POST', headers: { AccessKey: apiKey, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ title: title.slice(0, 200) }), cache: 'no-store', signal: AbortSignal.timeout(20_000),
  });
  const d = await r.json().catch(() => null);
  if (!r.ok || typeof d?.guid !== 'string') throw new BunnyServerError(502, 'تعذّر إنشاء فيديو في Bunny');
  return d.guid as string;
}

/** Streams the stored file into the existing Bunny video (PUT replaces, so a retry is safe). */
async function uploadToBunny(videoId: string, key: string) {
  const { libraryId, apiKey } = bunnyLibrary();
  const { body, size } = await openRecording(key);
  const r = await fetch(`${bunnyApiBase()}/library/${libraryId}/videos/${videoId}`, {
    method: 'PUT', headers: { AccessKey: apiKey, 'content-type': 'application/octet-stream', ...(size ? { 'content-length': String(size) } : {}) },
    body, duplex: 'half', cache: 'no-store', signal: AbortSignal.timeout(6 * 60 * 60_000),
  } as RequestInit & { duplex: 'half' });
  if (!r.ok) throw new BunnyServerError(502, `رفع Bunny أعاد ${r.status}`);
}

/** One step for one leased recording. Returns what happened (for the run summary and tests). */
export async function processRecording(id: string): Promise<string> {
  const rec = await prisma.liveRecording.findUniqueOrThrow({ where: { id }, include: { liveClass: { select: { title: true } } } });
  if (rec.status !== 'PROCESSING') { await prisma.liveRecording.update({ where: { id }, data: { lockedUntil: null } }); return 'skipped'; }
  try {
    if (rec.processingStatus === 'queued') {
      // The file must exist in private storage with the size LiveKit reported (an upload still in
      // flight, or a truncated object, is never treated as the recording).
      const head = await headRecording(rec.objectKey);
      if (!head) return retry(id, 'storage_missing');
      if (rec.fileSize !== null && head.size < Number(rec.fileSize)) return retry(id, 'storage_incomplete', { stored: head.size });
      if (head.size <= 0) return retry(id, 'storage_empty');
      await prisma.liveRecording.update({ where: { id }, data: { processingStatus: 'verified', errorCode: null } });
      await log(id, 'verified', { size: head.size });
      return processRecording(id);
    }
    if (rec.processingStatus === 'verified' || rec.processingStatus === 'uploading') {
      let videoId = rec.bunnyVideoId;
      if (!videoId) {
        const created = await createBunnyVideo(`${rec.liveClass.title}${rec.part > 1 ? ` — الجزء ${rec.part}` : ''}`);
        // Stored before uploading: a crash after this point re-uses this video instead of making another.
        const set = await prisma.liveRecording.updateMany({ where: { id, bunnyVideoId: null }, data: { bunnyVideoId: created } });
        videoId = set.count ? created : (await prisma.liveRecording.findUniqueOrThrow({ where: { id } })).bunnyVideoId;
        await log(id, 'bunny_video_created', { videoId });
      }
      await prisma.liveRecording.update({ where: { id }, data: { processingStatus: 'uploading' } });
      await uploadToBunny(videoId!, rec.objectKey);
      await log(id, 'uploaded');
      await later(id, 30, { processingStatus: 'bunny_processing', errorCode: null });
      return 'uploaded';
    }
    if (rec.processingStatus === 'bunny_processing') {
      const video = await getBunnyVideo(rec.bunnyVideoId!);
      if (video.state === 'ready') {
        await prisma.liveRecording.update({ where: { id }, data: { status: 'READY', processingStatus: 'ready', errorCode: null, lockedUntil: null, nextAttemptAt: null } });
        await log(id, 'ready');
        return 'ready';
      }
      if (video.state === 'failed') {
        await prisma.liveRecording.update({ where: { id }, data: { processingStatus: 'uploading' } });
        return retry(id, 'bunny_encoding_failed');
      }
      const uploaded = await prisma.liveRecordingEvent.findFirst({ where: { recordingId: id, type: 'uploaded' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
      if (uploaded && Date.now() - uploaded.createdAt.getTime() > BUNNY_WAIT_HOURS * 3600_000) return retry(id, 'bunny_timeout');
      await later(id, 60);
      return 'waiting';
    }
    await prisma.liveRecording.update({ where: { id }, data: { lockedUntil: null } });
    return 'skipped';
  } catch (error) {
    const code = error instanceof RecordingStorageError ? error.code : error instanceof BunnyServerError ? 'bunny_error' : 'unexpected';
    return retry(id, code, { status: (error as { status?: number }).status });
  }
}

/** Deletes source files of READY recordings past retention, after confirming Bunny still has them. */
export async function cleanupSources(limit = 5) {
  const days = retentionDays();
  if (days === null) return 0;
  const due = await prisma.liveRecording.findMany({
    where: { status: 'READY', sourceDeletedAt: null, bunnyVideoId: { not: null }, endedAt: { lt: new Date(Date.now() - days * 86_400_000) } },
    take: limit, select: { id: true, objectKey: true, bunnyVideoId: true },
  });
  let deleted = 0;
  for (const r of due) {
    try {
      if ((await getBunnyVideo(r.bunnyVideoId!)).state !== 'ready') continue;
      await deleteRecordingSource(r.objectKey);
      await prisma.liveRecording.update({ where: { id: r.id }, data: { sourceDeletedAt: new Date() } });
      await log(r.id, 'source_deleted', { retentionDays: days });
      deleted++;
    } catch { /* next run */ }
  }
  return deleted;
}

/** One scheduler tick: reconcile LiveKit state, advance processing jobs, apply retention. */
export async function runRecordingJobs(limit = 3) {
  let recording: Awaited<ReturnType<typeof recordingTick>> | null = null;
  let failure: unknown = null;
  try { recording = await recordingTick(limit); } catch (error) { failure = error; }
  // Attendance runs on every tick even when the recording work failed (Bunny/storage), and after it, so it
  // never delays a recording lease. It also has its own endpoint: /api/internal/attendance/run.
  const attendance = await reconcileAttendance().catch(() => null);
  // Revoked live access (ban / enrollment removed): pending removals retried, rooms swept.
  const access = await runAccessJobs().catch(() => null);
  if (failure) throw failure;
  return { ...recording!, attendance, access };
}

async function recordingTick(limit: number) {
  const reconciled = await reconcileStale().catch(() => 0);
  const results: Record<string, string> = {};
  for (const id of await lease(limit)) results[id] = await processRecording(id);
  const cleaned = await cleanupSources().catch(() => 0);
  // Breakout timers also close on schedule when nobody is polling (server clock).
  const breakouts = await settleBreakouts().catch(() => 0);
  return { reconciled, processed: results, cleaned, breakouts };
}
