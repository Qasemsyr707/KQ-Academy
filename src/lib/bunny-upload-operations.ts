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
export type OperationStatus = 'CREATING' | 'CREATED' | 'UPLOADING' | 'UPLOADED' | 'PROCESSING' | 'READY' | 'LINKED' | 'FAILED' | 'NEEDS_ATTENTION' | 'CANCELLED';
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
/** At most this many Bunny creates for one operation, ever — a retry only after Bunny REJECTED the previous one. */
export const MAX_CREATE_ATTEMPTS = 3;
/** How long an uncertain create keeps being searched for before a person has to decide (NEEDS_ATTENTION). */
export const RECONCILE_WINDOW_MS = 15 * 60_000;

/**
 * Bunny answered the create with a definitive refusal (4xx other than 408/429): no video was created, so
 * creating again is safe. Every other failure (no answer, timeout, 5xx, 408, 429) is UNCERTAIN.
 */
export class CreateRejected extends BunnyOperationError {
  constructor(public readonly upstreamStatus: number) { super(502, 'رفضت خدمة الفيديو إنشاء الفيديو؛ أعد المحاولة', 'create_rejected'); }
}
/** The Bunny search answer was partial or malformed: no decision may be taken on it. */
export class IncompleteSearch extends Error {}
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

type FindCreated = (title: string, since: Date) => Promise<CreatedCandidate[]>;
const ATTENTION_MESSAGE = 'تعذر التأكد هل أُنشئ الفيديو لدى Bunny؛ لم يُنشأ فيديو ثانٍ تلقائياً. أخفِ هذه العملية وابدأ رفعاً جديداً، أو راجع مكتبة الفيديو';

/**
 * One Bunny video per operation as far as the platform can prove it, across retries, concurrent requests,
 * workers and redeploys. Bunny's create API has no idempotency key, so exactly-once AT BUNNY is not
 * guaranteed: when the platform cannot tell whether a create happened, it never creates again on its
 * own — it searches, adopts a single match, and otherwise asks a person (NEEDS_ATTENTION).
 */
export async function createOrGetBunnyOperation(
  operation: BunnyOperation,
  createVideo: () => Promise<string>,
  findCreated?: FindCreated,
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
    if (row.status === 'CANCELLED') throw new BunnyOperationError(409, 'أُلغيت عملية الرفع هذه؛ ابدأ رفعاً جديداً', 'operation_cancelled');
    if (row.status === 'CREATING' && row.lastErrorCode === 'create_rejected') {
      // Bunny refused the previous create: nothing exists, a bounded retry is safe. One request at a time.
      if (row.createAttempts >= MAX_CREATE_ATTEMPTS) {
        await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { status: 'NEEDS_ATTENTION', lastErrorCode: 'create_attempts_exhausted' } });
        throw new BunnyOperationError(409, 'رفضت خدمة الفيديو إنشاء الفيديو عدة مرات؛ راجع إعدادات Bunny أو الدعم', 'needs_attention');
      }
      const retry = await prisma.bunnyUploadOperation.updateMany({
        where: { id: row.id, status: 'CREATING', videoId: null, lastErrorCode: 'create_rejected', updatedAt: row.updatedAt },
        data: { createAttempts: { increment: 1 }, lastErrorCode: 'creating' },
      });
      if (retry.count !== 1) throw new BunnyOperationError(409, 'عملية الرفع قيد الإنشاء؛ أعد المحاولة بعد لحظات', 'create_in_progress');
    } else {
      // Unknown outcome (or a V2 operation imported without its result): search, never create again.
      return { videoId: await reconcileUncertainCreate(row, findCreated), created: false };
    }
  }

  let videoId: string;
  try { videoId = await createVideo(); }
  catch (error) {
    const rejected = error instanceof CreateRejected;
    // A refusal can be retried; any other failure leaves the outcome unknown (reconciliation decides).
    await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: rejected
      ? { lastErrorCode: 'create_rejected', lastError: `Bunny refused the create (HTTP ${(error as CreateRejected).upstreamStatus})` }
      : { lastErrorCode: 'create_uncertain', lastError: 'Bunny create response not received' } }).catch(() => {});
    throw error;
  }
  await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { videoId, status: 'CREATED', lastErrorCode: null, lastError: null } });
  return { videoId, created: true };
}

/**
 * Settles a create whose outcome is unknown, by searching Bunny — at most one search at a time per
 * operation, at least CREATE_GRACE_MS apart (a search interrupted by a crash is retaken after that delay):
 *  - exactly one unclaimed video with this title created after the claim -> adopted;
 *  - several -> NEEDS_ATTENTION (never guessed);
 *  - none (yet) -> still uncertain; after RECONCILE_WINDOW_MS -> NEEDS_ATTENTION, and a video that shows
 *    up later is still adopted by a later search;
 *  - partial/malformed search answer or Bunny unreachable -> no decision.
 * Never creates a video. Returns the adopted video id or throws a BunnyOperationError.
 */
export async function reconcileUncertainCreate(row: Row, findCreated?: FindCreated): Promise<string> {
  if (row.videoId) return row.videoId;
  const attention = row.status === 'NEEDS_ATTENTION';
  if (attention && row.lastErrorCode !== 'create_not_found') throw new BunnyOperationError(409, ATTENTION_MESSAGE, 'needs_attention');
  if (!attention && row.status !== 'CREATING') throw new BunnyOperationError(409, 'حالة عملية الرفع لا تسمح بالتحقق', 'conflict');
  if (!findCreated || Date.now() - row.updatedAt.getTime() < CREATE_GRACE_MS) {
    if (attention) throw new BunnyOperationError(409, ATTENTION_MESSAGE, 'needs_attention');
    throw new BunnyOperationError(409, 'نتيجة إنشاء الفيديو لم تُحسم بعد؛ أعد نفس العملية بعد دقيقتين دون إنشاء فيديو مكرر', 'create_uncertain');
  }
  // The claim: exactly one request wins the conditional update (it also restarts the grace delay).
  const claim = await prisma.bunnyUploadOperation.updateMany({
    where: { id: row.id, status: row.status, videoId: null, updatedAt: row.updatedAt },
    data: { lastErrorCode: attention ? 'create_not_found' : 'reconciling' },
  });
  if (claim.count !== 1) throw new BunnyOperationError(409, 'جاري التحقق من نتيجة إنشاء الفيديو؛ أعد المحاولة بعد لحظات', 'create_in_progress');
  let candidates: CreatedCandidate[];
  try {
    const since = new Date(row.createdAt.getTime() - 60_000);
    const found = (await findCreated(row.title, since)).filter(c => c.title === row.title && c.createdAt >= since);
    const owned = found.length ? await prisma.bunnyUploadOperation.findMany({ where: { videoId: { in: found.map(c => c.videoId) } }, select: { videoId: true } }) : [];
    const taken = new Set(owned.map(o => o.videoId));
    candidates = found.filter(c => !taken.has(c.videoId));
  } catch (error) {
    await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { lastErrorCode: attention ? 'create_not_found' : 'create_uncertain' } }).catch(() => {});
    if (attention) throw new BunnyOperationError(409, ATTENTION_MESSAGE, 'needs_attention');
    const partial = error instanceof IncompleteSearch;
    throw new BunnyOperationError(503, partial
      ? 'نتيجة البحث في مكتبة الفيديو غير مكتملة؛ لم يُتخذ قرار ولم يُنشأ فيديو مكرر. أعد المحاولة لاحقاً'
      : 'تعذر التحقق من نتيجة إنشاء الفيديو لدى Bunny؛ أعد المحاولة لاحقاً دون إنشاء فيديو مكرر', partial ? 'search_incomplete' : 'bunny_unreachable');
  }
  if (candidates.length === 1) {
    try {
      await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { videoId: candidates[0].videoId, status: 'CREATED', lastErrorCode: 'create_reconciled', lastError: null } });
    } catch (error) {
      // Another operation adopted the same video at the same moment (unique videoId): no decision here.
      if ((error as { code?: string })?.code === 'P2002') throw new BunnyOperationError(409, 'جاري التحقق من نتيجة إنشاء الفيديو؛ أعد المحاولة بعد لحظات', 'create_in_progress');
      throw error;
    }
    return candidates[0].videoId;
  }
  if (candidates.length > 1) {
    await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { status: 'NEEDS_ATTENTION', lastErrorCode: 'create_ambiguous', lastError: `${candidates.length} candidate videos` } });
    throw new BunnyOperationError(409, ATTENTION_MESSAGE, 'needs_attention');
  }
  if (attention || Date.now() - row.createdAt.getTime() >= RECONCILE_WINDOW_MS) {
    await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { status: 'NEEDS_ATTENTION', lastErrorCode: 'create_not_found', lastError: 'No matching video found at Bunny' } });
    throw new BunnyOperationError(409, ATTENTION_MESSAGE, 'needs_attention');
  }
  await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { lastErrorCode: 'create_uncertain' } });
  throw new BunnyOperationError(409, 'لم يظهر الفيديو في مكتبة Bunny بعد؛ تتحقق المنصة مجدداً دون إنشاء فيديو مكرر. أعد المحاولة بعد دقيقتين', 'create_uncertain');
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
  const forward = target === 'FAILED' || order.indexOf(target) >= order.indexOf(row.status as OperationStatus) || row.status === 'FAILED' || row.status === 'NEEDS_ATTENTION';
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
