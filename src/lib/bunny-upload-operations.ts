import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { prisma } from '@/lib/db';

/**
 * Bunny Upload V3 — the durable record of an upload operation (operation id -> Bunny video).
 *
 * V2 kept this record in files under BUNNY_UPLOAD_STATE_DIR (default: inside the container). A Coolify
 * redeploy without a persistent volume erased it, and the next retry of the SAME operation created a
 * second Bunny video. V3 keeps it in PostgreSQL:
 *  - the unique (userId, operationId) row is the claim: only the request that inserted it POSTs to Bunny;
 *  - an uncertain create (response lost) is never retried blindly: after a grace period one request at a
 *    time looks for the video at Bunny (same title, created after the claim, not owned by another
 *    operation) and adopts it; only when Bunny has no such video is the create retried (bounded);
 *  - V2 file records are imported read-only on first use (never deleted), so uploads started before the
 *    upgrade keep their video.
 * Metadata only: never the Bunny API key, never video bytes.
 */

export type UploadPurpose = 'lesson' | 'preview' | 'short';
export type OperationStatus = 'CREATING' | 'CREATED' | 'UPLOADING' | 'UPLOADED' | 'PROCESSING' | 'READY' | 'LINKED' | 'FAILED' | 'NEEDS_REVIEW' | 'CANCELLED';
/** Bunny's own phases (status 0 / 1 / 2,3,7,8 / 4 / 5,6). */
export type BunnyPhase = 'created' | 'uploaded' | 'processing' | 'ready' | 'failed';

export type LinkIntent =
  | { kind: 'lesson-update'; lessonId: string; title: string }
  | { kind: 'lesson-create'; chapterId: string; saveId: string; title: string };

export interface BunnyOperation {
  userId: string;
  libraryId: string;
  operationId: string;
  courseId?: string;
  purpose: UploadPurpose;
  title: string;
  file?: { name: string; size: number; type: string };
  fingerprint?: string;
  linkIntent?: LinkIntent;
}

export interface CreatedCandidate { videoId: string; title: string; createdAt: Date }

export class BunnyOperationError extends Error {
  constructor(public readonly status: number, message: string, public readonly code = 'operation_error') { super(message); }
}

/** A create whose outcome is unknown is left alone this long before Bunny is searched for it. */
export const CREATE_GRACE_MS = 90_000;
/** At most this many Bunny creates for one operation, ever (each one only after Bunny showed no video). */
export const MAX_CREATE_ATTEMPTS = 3;
const ACTIVE: OperationStatus[] = ['CREATED', 'UPLOADING', 'UPLOADED', 'PROCESSING', 'READY'];
const SETTLED: OperationStatus[] = ['LINKED', 'CANCELLED'];

export const operationKey = (userId: string, operationId: string) => ({ userId_operationId: { userId, operationId } });

function legacyDirectory(userId: string, operationId: string) {
  const base = path.resolve(process.env.BUNNY_UPLOAD_STATE_DIR || path.join(process.cwd(), '.data', 'bunny-uploads'));
  return path.join(base, createHash('sha256').update(userId).digest('hex'), operationId);
}

/**
 * A V2 operation still on disk becomes a row (read-only: the files stay where they are). A finished V2
 * create keeps its video; an unfinished one is imported as "uncertain" so it goes through reconciliation
 * instead of a blind second create.
 */
async function importLegacy(operation: BunnyOperation) {
  const directory = legacyDirectory(operation.userId, operation.operationId);
  let legacy: Partial<BunnyOperation>;
  try { legacy = JSON.parse(await readFile(path.join(directory, 'operation.json'), 'utf8')); }
  catch {
    // A V2 claim directory without its operation file: the V2 create may have been in flight.
    try { await stat(directory); } catch { return null; }
    legacy = { ...operation };
  }
  let videoId: string | undefined;
  try {
    const result = JSON.parse(await readFile(path.join(directory, 'video.json'), 'utf8'));
    if (typeof result?.videoId === 'string') videoId = result.videoId;
  } catch { /* uncertain V2 create */ }
  const data = {
    operationId: operation.operationId, userId: operation.userId,
    libraryId: typeof legacy.libraryId === 'string' ? legacy.libraryId : operation.libraryId,
    courseId: typeof legacy.courseId === 'string' ? legacy.courseId : null,
    purpose: typeof legacy.purpose === 'string' ? legacy.purpose : operation.purpose,
    title: typeof legacy.title === 'string' ? legacy.title : operation.title,
    status: videoId ? 'CREATED' : 'CREATING', videoId: videoId ?? null,
    lastErrorCode: videoId ? null : 'legacy_uncertain',
  };
  try { return await prisma.bunnyUploadOperation.create({ data }); }
  catch (error) {
    if ((error as { code?: string })?.code !== 'P2002') throw error;
    return prisma.bunnyUploadOperation.findUnique({ where: operationKey(operation.userId, operation.operationId) });
  }
}

type Row = NonNullable<Awaited<ReturnType<typeof prisma.bunnyUploadOperation.findUnique>>>;

/** The stored operation must be the same upload: same library, course, purpose and title. */
function sameOperation(row: Row, operation: BunnyOperation) {
  return row.libraryId === operation.libraryId && (row.courseId ?? undefined) === operation.courseId
    && row.purpose === operation.purpose && (row.title === '' || row.title === operation.title);
}

/**
 * Exactly one Bunny video per operation, across retries, concurrent requests, workers and redeploys.
 * `findCreated` lists Bunny videos with this title created after a moment (used only to settle an
 * uncertain create); without it an uncertain create stays refused.
 */
export async function createOrGetBunnyOperation(
  operation: BunnyOperation,
  createVideo: () => Promise<string>,
  findCreated?: (title: string, since: Date) => Promise<CreatedCandidate[]>,
): Promise<{ videoId: string; created: boolean }> {
  if (!/^[0-9a-f-]{36}$/i.test(operation.operationId)) throw new BunnyOperationError(400, 'Invalid operation ID', 'invalid_operation');
  const key = operationKey(operation.userId, operation.operationId);
  let row = await prisma.bunnyUploadOperation.findUnique({ where: key }) ?? await importLegacy(operation);
  let claimed = false;
  if (!row) {
    try {
      row = await prisma.bunnyUploadOperation.create({ data: {
        operationId: operation.operationId, userId: operation.userId, libraryId: operation.libraryId,
        courseId: operation.courseId ?? null, purpose: operation.purpose, title: operation.title,
        fileName: operation.file?.name ?? null, fileSize: operation.file ? BigInt(operation.file.size) : null,
        fileType: operation.file?.type || null, fileFingerprint: operation.fingerprint ?? null,
        linkIntent: operation.linkIntent ?? undefined, status: 'CREATING',
      } });
      claimed = true;
    } catch (error) {
      if ((error as { code?: string })?.code !== 'P2002') throw error;
      row = await prisma.bunnyUploadOperation.findUnique({ where: key });
      if (!row) throw new BunnyOperationError(409, 'عملية الرفع قيد الإنشاء؛ أعد المحاولة بعد لحظات', 'create_in_progress');
    }
  }

  if (!claimed) {
    if (!sameOperation(row, operation)) throw new BunnyOperationError(409, 'معرّف عملية الرفع مرتبط بملف أو كورس آخر', 'operation_mismatch');
    if (row.videoId) return { videoId: row.videoId, created: false };
    if (row.status === 'NEEDS_REVIEW') throw new BunnyOperationError(409, 'عملية الرفع تحتاج مراجعة من الإدارة قبل المتابعة؛ لم يُنشأ فيديو مكرر', 'needs_review');
    if (row.status === 'CANCELLED') throw new BunnyOperationError(409, 'أُلغيت عملية الرفع هذه؛ ابدأ رفعاً جديداً', 'operation_cancelled');
    if (Date.now() - row.updatedAt.getTime() < CREATE_GRACE_MS || !findCreated) {
      throw new BunnyOperationError(409, 'نتيجة إنشاء الفيديو لم تُحسم بعد؛ أعد نفس العملية بعد دقيقتين دون إنشاء فيديو مكرر', 'create_uncertain');
    }
    // One reconciliation at a time: the conditional update succeeds for exactly one request.
    const claim = await prisma.bunnyUploadOperation.updateMany({
      where: { id: row.id, status: 'CREATING', videoId: null, updatedAt: row.updatedAt },
      data: { lastErrorCode: 'reconciling' },
    });
    if (claim.count !== 1) throw new BunnyOperationError(409, 'جاري التحقق من نتيجة إنشاء الفيديو؛ أعد المحاولة بعد لحظات', 'create_in_progress');
    let candidates: CreatedCandidate[];
    try {
      const since = new Date(row.createdAt.getTime() - 60_000);
      const found = (await findCreated(row.title, since)).filter(c => c.title === row!.title && c.createdAt >= since);
      const owned = found.length ? await prisma.bunnyUploadOperation.findMany({ where: { videoId: { in: found.map(c => c.videoId) } }, select: { videoId: true } }) : [];
      const taken = new Set(owned.map(o => o.videoId));
      candidates = found.filter(c => !taken.has(c.videoId));
    } catch {
      await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { lastErrorCode: 'create_uncertain' } });
      throw new BunnyOperationError(503, 'تعذر التحقق من نتيجة إنشاء الفيديو لدى Bunny؛ أعد المحاولة لاحقاً دون إنشاء فيديو مكرر', 'bunny_unreachable');
    }
    if (candidates.length === 1) {
      await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { videoId: candidates[0].videoId, status: 'CREATED', lastErrorCode: 'create_reconciled', lastError: null } });
      return { videoId: candidates[0].videoId, created: false };
    }
    if (candidates.length > 1 || row.createAttempts >= MAX_CREATE_ATTEMPTS) {
      await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { status: 'NEEDS_REVIEW', lastErrorCode: candidates.length > 1 ? 'create_ambiguous' : 'create_attempts_exhausted' } });
      throw new BunnyOperationError(409, 'عملية الرفع تحتاج مراجعة من الإدارة قبل المتابعة؛ لم يُنشأ فيديو مكرر', 'needs_review');
    }
    // Bunny has no video for this operation: the earlier create never happened. Retry it (bounded).
    await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { createAttempts: { increment: 1 }, lastErrorCode: null } });
  }

  let videoId: string;
  try { videoId = await createVideo(); }
  catch (error) {
    // Outcome unknown: the row stays CREATING (no automatic second create; reconciliation decides later).
    await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { lastErrorCode: 'create_uncertain', lastError: 'Bunny create response not received' } }).catch(() => {});
    throw error;
  }
  await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { videoId, status: 'CREATED', lastErrorCode: null, lastError: null } });
  return { videoId, created: true };
}

/** The row for an operation proven by a resume token. Operations started before V3 get one on first use. */
export async function operationRow(operation: Omit<BunnyOperation, 'title'> & { title?: string; videoId: string }) {
  const key = operationKey(operation.userId, operation.operationId);
  const row = await prisma.bunnyUploadOperation.findUnique({ where: key })
    ?? await importLegacy({ ...operation, title: operation.title ?? '' });
  if (row) return row.videoId === operation.videoId ? row : null;
  try {
    return await prisma.bunnyUploadOperation.create({ data: {
      operationId: operation.operationId, userId: operation.userId, libraryId: operation.libraryId,
      courseId: operation.courseId ?? null, purpose: operation.purpose, title: operation.title ?? '',
      videoId: operation.videoId, status: 'CREATED', lastErrorCode: 'adopted_from_v2',
    } });
  } catch { return prisma.bunnyUploadOperation.findUnique({ where: key }); }
}

/** When a phase is first seen, and how soon the follow-up worker looks again. */
const nextCheck = (checks: number) => new Date(Date.now() + Math.min(10 * 60_000, 15_000 * 2 ** Math.min(checks, 6)));

/**
 * Applies what Bunny reports for the video to the operation. Never moves a LINKED or CANCELLED
 * operation, and never goes backwards (an UPLOADED video stays at least UPLOADED).
 */
export async function applyBunnyPhase(rowId: string, phase: BunnyPhase, bunnyStatus: number | undefined) {
  const row = await prisma.bunnyUploadOperation.findUnique({ where: { id: rowId } });
  if (!row || SETTLED.includes(row.status as OperationStatus)) return row;
  const now = new Date(Date.now());
  const order: OperationStatus[] = ['CREATING', 'CREATED', 'UPLOADING', 'UPLOADED', 'PROCESSING', 'READY'];
  const target: OperationStatus = phase === 'ready' ? 'READY' : phase === 'failed' ? 'FAILED' : phase === 'processing' ? 'PROCESSING'
    : phase === 'uploaded' ? 'UPLOADED' : (row.status === 'UPLOADING' ? 'UPLOADING' : 'CREATED');
  const forward = target === 'FAILED' || order.indexOf(target) >= order.indexOf(row.status as OperationStatus) || row.status === 'FAILED' || row.status === 'NEEDS_REVIEW';
  const status = forward ? target : row.status;
  const waiting = status === 'UPLOADED' || status === 'PROCESSING';
  return prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: {
    status, bunnyStatus: bunnyStatus ?? row.bunnyStatus,
    checks: waiting ? { increment: 1 } : row.checks,
    nextCheckAt: waiting ? nextCheck(row.checks) : status === 'READY' && row.autoLink && !row.linkedLessonId ? now : null,
    ...(status === 'FAILED' && row.status !== 'FAILED' ? { lastErrorCode: 'processing_failed', lastError: 'Bunny could not process the video' } : {}),
    ...(['UPLOADED', 'PROCESSING', 'READY'].includes(status) && !row.uploadedAt ? { uploadedAt: now, tusUploadUrl: null, tusExpiresAt: null } : {}),
    ...(status === 'READY' && !row.readyAt ? { readyAt: now } : {}),
  } });
}

export const isActiveStatus = (status: string) => ACTIVE.includes(status as OperationStatus);
