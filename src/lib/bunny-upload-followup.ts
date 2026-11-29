import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { prisma } from '@/lib/db';
import { hasPermission } from '@/lib/permission-check';
import { notifySafely } from '@/lib/notifications';
import { normalizeLessonVideoReference } from '@/lib/lesson-video';
import { applyBunnyPhase, CREATE_GRACE_MS, isActiveStatus, reconcileUncertainCreate, type LinkIntent } from '@/lib/bunny-upload-operations';
import { assertBunnyVideoReady, assertBunnyVideoUnused, authorizeCourseUpload, BunnyServerError, findCreatedVideos, getBunnyVideo, isBunnyVideoId, type UploadScope, type UploadUser } from '@/lib/bunny-upload-server';

/**
 * Bunny Upload V3 — what happens after the bytes left the browser, without the instructor's page:
 *  - follow-up: operations whose transfer finished (or went quiet) are checked at Bunny with back-off,
 *    by the worker tick, by a SIGNED Bunny webhook (still only a trigger: the state is re-read from Bunny's API),
 *    and whenever the instructor opens the uploads list;
 *  - linking: a READY video is attached to its lesson from the stored intent, at the instructor's
 *    explicit request ("link now", or "link automatically when ready"), with the same checks as a
 *    normal lesson save. A failed save is retried by linking again: the video is never uploaded twice.
 * Nothing here deletes a Bunny video or a lesson.
 */

type Row = NonNullable<Awaited<ReturnType<typeof prisma.bunnyUploadOperation.findUnique>>>;
const STALE_TRANSFER_MS = 30 * 60_000;
const MAX_FOLLOW_MS = 7 * 24 * 3600_000;
const ATTENTION_RECHECK_MS = 30 * 60_000;

const embedOf = (row: Row) => `https://iframe.mediadelivery.net/embed/${row.libraryId}/${row.videoId}`;
/** The id the lessons API gives a new lesson for (user, save operation): both paths create the same lesson. */
export const lessonIdFor = (userId: string, saveId: string) => `c${createHash('sha256').update(JSON.stringify([userId, saveId])).digest('hex').slice(0, 24)}`;

async function fail(row: Row, code: string, message: string, extra: Record<string, unknown> = {}) {
  return prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { lastErrorCode: code, lastError: message.slice(0, 300), ...extra } });
}

/** Re-reads the video at Bunny and moves the operation; links it when the instructor asked for that. */
export async function checkOperation(row: Row): Promise<Row> {
  if (!row.videoId || !isActiveStatus(row.status) && row.status !== 'FAILED') return row;
  let current: Row | null;
  try {
    const video = await getBunnyVideo(row.videoId);
    current = await applyBunnyPhase(row.id, video.phase, video.bunnyStatus);
  } catch (error) {
    const missing = error instanceof BunnyServerError && error.status === 404;
    const checks = row.checks + 1;
    return fail(row, missing ? 'video_missing' : 'bunny_unreachable', missing ? 'الفيديو غير موجود في مكتبة Bunny' : 'تعذر الاتصال بخدمة Bunny مؤقتاً', missing
      ? { status: 'FAILED', nextCheckAt: null }
      : { checks, nextCheckAt: new Date(Date.now() + Math.min(30 * 60_000, 30_000 * 2 ** Math.min(checks, 6))) });
  }
  if (!current) return row;
  if (current.status === 'READY' && !current.linkedLessonId) {
    const settled = await settleIfUsed(current);
    if (settled.status === 'LINKED') return settled;
    if (current.autoLink && current.linkIntent) return (await linkOperation(current).catch(() => null)) ?? current;
  }
  if (Date.now() - current.createdAt.getTime() > MAX_FOLLOW_MS && ['UPLOADED', 'PROCESSING'].includes(current.status)) {
    return fail(current, 'processing_timeout', 'لم يكتمل تجهيز الفيديو لدى Bunny خلال 7 أيام', { status: 'NEEDS_ATTENTION', nextCheckAt: null });
  }
  return current;
}

/**
 * Where the video is used already: the instructor's own page saved the lesson, the course preview or the
 * short. Recorded as LINKED (`linkedLessonId` = the lesson id, or `preview:<courseId>` / `short:<id>`)
 * instead of linking it again.
 */
async function settleIfUsed(row: Row): Promise<Row> {
  if (!row.videoId || row.status !== 'READY' || row.linkedLessonId) return row;
  const contains = { contains: row.videoId.toLowerCase(), mode: 'insensitive' as const };
  const lesson = await prisma.lesson.findFirst({ where: { videoUrl: contains }, select: { id: true } });
  const preview = lesson ? null : await prisma.course.findFirst({ where: { previewVideoUrl: contains }, select: { id: true } });
  const short = lesson || preview ? null : await prisma.short.findFirst({ where: { videoUrl: contains }, select: { id: true } });
  const usedBy = lesson?.id ?? (preview ? `preview:${preview.id}` : short ? `short:${short.id}` : null);
  if (!usedBy) return row;
  return prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { status: 'LINKED', linkedLessonId: usedBy, linkedAt: new Date(Date.now()), autoLink: false, nextCheckAt: null, lastErrorCode: null, lastError: null } });
}

/**
 * One worker tick. Due operations:
 *  - transfer done, waiting for Bunny (UPLOADED / PROCESSING) or READY with auto-link;
 *  - a transfer quiet for 30 minutes (the browser may have finished without reporting);
 *  - an uncertain create (CREATING) past its grace delay, and NEEDS_ATTENTION "not found" every 30 min
 *    for 7 days: searched at Bunny, never created again (reconcileUncertainCreate).
 * Each operation is handled under a lease, so overlapping ticks never process the same one twice. Nothing
 * is lost when the scheduler stops: due rows simply wait for the next tick (or the uploads list).
 */
export async function followUpUploads({ userId, limit = 25 }: { userId?: string; limit?: number } = {}) {
  const now = new Date(Date.now());
  const recent = { gt: new Date(now.getTime() - MAX_FOLLOW_MS) };
  const due = await prisma.bunnyUploadOperation.findMany({
    where: { ...(userId ? { userId } : {}), videoId: { not: null }, OR: [
      { status: { in: ['UPLOADED', 'PROCESSING'] }, OR: [{ nextCheckAt: null }, { nextCheckAt: { lte: now } }] },
      { status: 'READY', autoLink: true, linkedLessonId: null, OR: [{ nextCheckAt: null }, { nextCheckAt: { lte: now } }] },
      { status: { in: ['CREATED', 'UPLOADING'] }, updatedAt: { lt: new Date(now.getTime() - STALE_TRANSFER_MS) }, createdAt: recent },
    ] },
    orderBy: { updatedAt: 'asc' }, take: limit,
  });
  let changed = 0;
  let busy = 0;
  for (const row of due) {
    const after = await checkLeased(row.id).catch(() => row);
    if (after === null) { busy++; continue; }
    if (after.status !== row.status) changed++;
  }
  // Uncertain creates: the search's own conditional claim is the lock (no lease, it would move updatedAt).
  const uncertain = await prisma.bunnyUploadOperation.findMany({
    where: { ...(userId ? { userId } : {}), videoId: null, createdAt: recent, OR: [
      { status: 'CREATING', NOT: { lastErrorCode: 'create_rejected' }, updatedAt: { lt: new Date(now.getTime() - CREATE_GRACE_MS) } },
      { status: 'NEEDS_ATTENTION', lastErrorCode: 'create_not_found', updatedAt: { lt: new Date(now.getTime() - ATTENTION_RECHECK_MS) } },
    ] },
    orderBy: { updatedAt: 'asc' }, take: limit,
  });
  let reconciled = 0;
  for (const row of uncertain) {
    try { await reconcileUncertainCreate(row, findCreatedVideos); reconciled++; changed++; }
    catch { /* still uncertain, needs attention, or claimed by another request */ }
  }
  // Handled webhook events are kept 30 days (Bunny retries for about 4 hours).
  if (!userId) { try { await prisma.bunnyWebhookEvent.deleteMany({ where: { receivedAt: { lt: new Date(now.getTime() - 30 * 86400_000) } } }); } catch { /* best effort */ } }
  return { due: due.length, changed, busy, uncertain: uncertain.length, reconciled };
}

/** Current rights of the operation's owner (role, ban and course ownership can change after the upload). */
async function ownerOf(row: Row): Promise<UploadUser> {
  const user = await prisma.user.findUnique({ where: { id: row.userId }, select: { id: true, role: true, isBanned: true } });
  if (!user || user.isBanned || !['INSTRUCTOR', 'ADMIN', 'OWNER'].includes(user.role)) throw new BunnyServerError(403, 'صاحب عملية الرفع لم يعد يملك صلاحية إضافة الفيديو', 'forbidden');
  if (user.role === 'ADMIN' && !await hasPermission(user.id, 'COURSES')) throw new BunnyServerError(403, 'ليس لديك الإذن المطلوب', 'forbidden');
  await authorizeCourseUpload(user, { operationId: row.operationId, purpose: row.purpose as UploadScope['purpose'], ...(row.courseId ? { courseId: row.courseId } : {}) });
  return user;
}

/**
 * Attaches a READY video to the lesson named by the stored intent. Idempotent: linking again after a
 * lost response, or after the instructor's own save succeeded, changes nothing.
 */
export async function linkOperation(row: Row): Promise<Row> {
  const intent = row.linkIntent as LinkIntent | null;
  if (row.status === 'LINKED') return row;
  if (row.status !== 'READY' || !row.videoId) throw new BunnyServerError(409, 'الفيديو لم يجهز بعد للربط بالدرس', 'not_ready');
  if (!intent || row.purpose !== 'lesson' || !row.courseId) throw new BunnyServerError(409, 'لا توجد وجهة ربط محفوظة لهذا الفيديو؛ احفظه من نافذة الدرس', 'no_link_target');
  await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { linkAttempts: { increment: 1 } } });
  try {
    await ownerOf(row);
    const reference = normalizeLessonVideoReference(embedOf(row), 'file');
    let lessonId: string;
    if (intent.kind === 'lesson-update') {
      const lesson = await prisma.lesson.findUnique({ where: { id: intent.lessonId }, select: { id: true, isLive: true, videoUrl: true, chapter: { select: { courseId: true } } } });
      if (!lesson || lesson.chapter.courseId !== row.courseId) throw new BunnyServerError(404, 'الدرس لم يعد موجوداً في هذا الكورس', 'link_target_missing');
      if (lesson.isLive) throw new BunnyServerError(400, 'لا يمكن ربط فيديو بدرس مباشر', 'link_target_live');
      if (lesson.videoUrl !== reference) {
        await assertBunnyVideoReady(reference);
        await assertBunnyVideoUnused(reference, lesson.id);
        await prisma.lesson.update({ where: { id: lesson.id }, data: { videoUrl: reference, ...(intent.title ? { title: intent.title } : {}) } });
      }
      lessonId = lesson.id;
    } else {
      lessonId = lessonIdFor(row.userId, intent.saveId);
      const existing = await prisma.lesson.findUnique({ where: { id: lessonId }, select: { videoUrl: true } });
      if (existing && existing.videoUrl !== reference) throw new BunnyServerError(409, 'تم استخدام طلب حفظ هذا الدرس لفيديو آخر', 'link_conflict');
      if (!existing) {
        const chapter = await prisma.chapter.findUnique({ where: { id: intent.chapterId }, select: { courseId: true } });
        if (!chapter || chapter.courseId !== row.courseId) throw new BunnyServerError(404, 'الفصل لم يعد موجوداً في هذا الكورس', 'link_target_missing');
        await assertBunnyVideoReady(reference);
        await assertBunnyVideoUnused(reference, lessonId); // a concurrent link may have just created THIS lesson
        const order = await prisma.lesson.count({ where: { chapterId: intent.chapterId } });
        try {
          await prisma.lesson.create({ data: { id: lessonId, title: intent.title, videoUrl: reference, chapterId: intent.chapterId, order, isLive: false } });
          await notifyNewLesson(intent.chapterId, lessonId, intent.title);
        } catch (error) {
          // The instructor's page created the same lesson at the same moment (same id): that is the link.
          if ((error as { code?: string })?.code !== 'P2002') throw error;
          const raced = await prisma.lesson.findUnique({ where: { id: lessonId }, select: { videoUrl: true } });
          if (raced?.videoUrl !== reference) throw new BunnyServerError(409, 'تم استخدام طلب حفظ هذا الدرس لفيديو آخر', 'link_conflict');
        }
      }
    }
    return prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { status: 'LINKED', linkedLessonId: lessonId, linkedAt: new Date(Date.now()), nextCheckAt: null, lastErrorCode: null, lastError: null } });
  } catch (error) {
    const known = error instanceof BunnyServerError;
    // A permanent refusal stops automatic linking (the instructor sees why); a temporary one is retried.
    const temporary = !known || error.status >= 500 || error.code === 'bunny_unreachable';
    await fail(row, known ? error.code : 'link_failed', known ? error.message : 'تعذر ربط الفيديو بالدرس', temporary
      ? { nextCheckAt: new Date(Date.now() + Math.min(30 * 60_000, 30_000 * 2 ** Math.min(row.linkAttempts, 6))) }
      : { autoLink: false, nextCheckAt: null });
    throw known ? error : new BunnyServerError(500, 'تعذر ربط الفيديو بالدرس؛ أعد المحاولة', 'link_failed');
  }
}

async function notifyNewLesson(chapterId: string, lessonId: string, title: string) {
  try {
    const course = await prisma.course.findFirst({
      where: { chapters: { some: { id: chapterId } }, status: 'PUBLISHED' },
      select: { id: true, title: true, enrollments: { select: { userId: true }, take: 5000 } },
    });
    if (course) {
      await notifySafely(...course.enrollments.map(enrollment => ({
        userId: enrollment.userId, title: 'درس جديد في كورسك', message: `أُضيف «${title}» إلى كورس «${course.title}».`,
        link: `/courses/${course.id}/learn?lessonId=${lessonId}`, dedupeKey: `new-lesson:${lessonId}`,
      })));
    }
  } catch { /* never fails the link */ }
}

/** What the instructor's uploads list shows (no tokens, no TUS URLs, no keys). */
export function publicOperation(row: Row) {
  const intent = row.linkIntent as LinkIntent | null;
  return {
    operationId: row.operationId, title: row.title, purpose: row.purpose, courseId: row.courseId, status: row.status,
    fileName: row.fileName, fileSize: row.fileSize === null ? null : Number(row.fileSize), uploadedBytes: Number(row.uploadedBytes),
    link: intent ? { kind: intent.kind, ...(intent.kind === 'lesson-update' ? { lessonId: intent.lessonId } : { chapterId: intent.chapterId }) } : null,
    autoLink: row.autoLink, linkedLessonId: row.linkedLessonId,
    error: row.lastErrorCode && !['reconciling', 'create_reconciled', 'adopted_from_v2'].includes(row.lastErrorCode) ? { code: row.lastErrorCode, message: row.lastError } : null,
    diagnostic: `KQ-UP-${row.operationId.slice(0, 8)}${row.lastErrorCode ? `-${row.lastErrorCode}` : ''}`,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

/** The user's recent operations (optionally one course), fresh: due ones are checked first. */
export async function listOperations(user: UploadUser, courseId?: string) {
  if (courseId) await authorizeCourseUpload(user, { operationId: '', purpose: 'lesson', courseId });
  await followUpUploads({ userId: user.id, limit: 5 }).catch(() => null);
  const found = await prisma.bunnyUploadOperation.findMany({
    where: { userId: user.id, ...(courseId ? { courseId } : {}), createdAt: { gt: new Date(Date.now() - 30 * 86400_000) },
      OR: [{ status: { notIn: ['LINKED', 'CANCELLED'] } }, { updatedAt: { gt: new Date(Date.now() - 86400_000) } }] },
    orderBy: { createdAt: 'desc' }, take: 50,
  });
  const rows: Row[] = [];
  for (const row of found) rows.push(row.status === 'READY' ? await settleIfUsed(row).catch(() => row) : row);
  return rows.filter(r => r.status !== 'CREATING' || Date.now() - r.updatedAt.getTime() > 60_000).map(publicOperation);
}

/** check | link (now) | auto-link (when ready) | dismiss (hide; the Bunny video is never deleted). */
export async function operationAction(user: UploadUser, operationId: string, action: string) {
  const row = await prisma.bunnyUploadOperation.findUnique({ where: { userId_operationId: { userId: user.id, operationId } } });
  if (!row) throw new BunnyServerError(404, 'عملية الرفع غير موجودة', 'operation_unknown');
  if (row.courseId) await authorizeCourseUpload(user, { operationId, purpose: row.purpose as UploadScope['purpose'], courseId: row.courseId });
  if (action === 'check') return publicOperation(await checkOperation(row));
  if (action === 'link') {
    const fresh = row.status === 'READY' ? row : await checkOperation(row);
    return publicOperation(await linkOperation(fresh));
  }
  if (action === 'auto-link') {
    if (!row.linkIntent || row.purpose !== 'lesson') throw new BunnyServerError(409, 'لا توجد وجهة ربط محفوظة لهذا الفيديو', 'no_link_target');
    if (!isActiveStatus(row.status)) throw new BunnyServerError(409, 'لا يمكن ربط هذه العملية تلقائياً', 'not_linkable');
    const updated = await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { autoLink: true, nextCheckAt: new Date(Date.now()), lastErrorCode: null, lastError: null } });
    return publicOperation(updated.status === 'READY' ? await linkOperation(updated).catch(() => updated) : updated);
  }
  if (action === 'dismiss') {
    if (row.status === 'LINKED') return publicOperation(row);
    return publicOperation(await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { status: 'CANCELLED', autoLink: false, nextCheckAt: null } }));
  }
  throw new BunnyServerError(400, 'إجراء غير معروف', 'invalid_request');
}

/** Largest webhook body accepted (Bunny's video webhook is a few hundred bytes). */
const MAX_WEBHOOK_BYTES = 16 * 1024;
/** Events older than this are acknowledged but not acted on (Bunny stops retrying after about 4 hours). */
const STALE_EVENT_MS = 24 * 3600_000;
const json = (body: object, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/**
 * Verifies a Bunny Stream webhook as documented by Bunny (https://docs.bunny.net/docs/stream-webhook):
 * X-BunnyStream-Signature-Version = "v1", X-BunnyStream-Signature-Algorithm = "hmac-sha256",
 * X-BunnyStream-Signature = lowercase hex HMAC-SHA256 of the RAW request body, keyed with the library's
 * Read-Only API key (BUNNY_STREAM_READONLY_API_KEY). Constant-time comparison. Never logs secrets.
 */
export function verifyBunnyWebhookSignature(raw: Buffer, headers: Headers, secret: string): boolean {
  if (headers.get('x-bunnystream-signature-version') !== 'v1') return false;
  if ((headers.get('x-bunnystream-signature-algorithm') ?? '').toLowerCase() !== 'hmac-sha256') return false;
  const given = headers.get('x-bunnystream-signature') ?? '';
  if (!/^[0-9a-f]{64}$/.test(given)) return false;
  const expected = createHmac('sha256', secret).update(raw).digest('hex');
  return timingSafeEqual(Buffer.from(given, 'utf8'), Buffer.from(expected, 'utf8'));
}

/**
 * Bunny Stream video webhook. Accepted only with a valid signature; each EventId is handled once (Bunny
 * keeps it on redelivery); events older than 24 h are acknowledged without action; the library and video
 * must match an upload operation of THIS library. Even then the webhook's Status is not trusted as the new
 * state (its numbering also differs from the API's): it only makes the operation due, and the state is
 * re-read from Bunny's API. Answers fast (Bunny expects a quick 2xx); the check runs right after.
 * Videos that are not upload operations (e.g. class recordings) are acknowledged and ignored.
 */
export async function handleBunnyWebhook(req: Request) {
  const secret = process.env.BUNNY_STREAM_READONLY_API_KEY?.trim();
  if (!secret) return json({ ok: false, error: 'not configured' }, 503);
  // Optional extra gate; never sufficient on its own (the signature is the proof of origin).
  const token = process.env.BUNNY_WEBHOOK_TOKEN?.trim();
  if (token) {
    const given = Buffer.from(new URL(req.url).searchParams.get('token') ?? '');
    const want = Buffer.from(token);
    if (given.length !== want.length || !timingSafeEqual(given, want)) return json({ ok: false }, 401);
  }
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > MAX_WEBHOOK_BYTES) return json({ ok: false }, 413);
  const raw = Buffer.from(await req.arrayBuffer());
  if (raw.length > MAX_WEBHOOK_BYTES) return json({ ok: false }, 413);
  if (!verifyBunnyWebhookSignature(raw, req.headers, secret)) return json({ ok: false }, 401);

  let body: Record<string, unknown>;
  try { body = JSON.parse(raw.toString('utf8')); } catch { return json({ ok: false }, 400); }
  if (!body || typeof body !== 'object') return json({ ok: false }, 400);
  if (body.IsLiveStreamWebhook === true) return json({ ok: true, ignored: 'live' });
  const libraryId = String(body.VideoLibraryId ?? '');
  const videoId = typeof body.VideoGuid === 'string' ? body.VideoGuid.toLowerCase() : '';
  const eventId = typeof body.EventId === 'string' ? body.EventId : '';
  const status = Number(body.Status);
  const eventAt = new Date(typeof body.Timestamp === 'string' ? body.Timestamp : '');
  if (!isBunnyVideoId(videoId) || !/^[A-Za-z0-9-]{1,100}$/.test(eventId) || !Number.isSafeInteger(status) || Number.isNaN(eventAt.getTime())) return json({ ok: false }, 400);
  // Signed by this library's key but for another library: acknowledge, do nothing.
  if (libraryId !== process.env.BUNNY_LIBRARY_ID) return json({ ok: true, ignored: 'library' });

  const row = await prisma.bunnyUploadOperation.findUnique({ where: { videoId } });
  const stale = Date.now() - eventAt.getTime() > STALE_EVENT_MS;
  const outcome = stale ? 'stale' : !row || row.libraryId !== libraryId ? 'unknown_video' : (isActiveStatus(row.status) || row.status === 'FAILED') ? 'queued' : 'ignored';
  try {
    await prisma.bunnyWebhookEvent.create({ data: { eventId, libraryId, videoId, status, eventAt, outcome } });
  } catch (error) {
    if ((error as { code?: string })?.code === 'P2002') return json({ ok: true, duplicate: true }); // redelivery
    throw error;
  }
  if (outcome === 'queued' && row) {
    await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { nextCheckAt: new Date(Date.now()) } });
    void checkLeased(row.id).catch(() => null);
  }
  return json({ ok: true });
}

/** Lease: one worker / webhook processes an operation at a time; an expired lease (crash) is retaken. */
const LEASE_MS = 2 * 60_000;
async function takeLease(id: string) {
  const now = new Date(Date.now());
  const taken = await prisma.bunnyUploadOperation.updateMany({
    where: { id, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
    data: { leaseUntil: new Date(now.getTime() + LEASE_MS) },
  });
  return taken.count === 1;
}
async function releaseLease(id: string) {
  await prisma.bunnyUploadOperation.updateMany({ where: { id }, data: { leaseUntil: null } }).catch(() => {});
}

/** checkOperation under the lease; null when another worker holds it. */
export async function checkLeased(id: string): Promise<Row | null> {
  if (!await takeLease(id)) return null;
  try {
    const row = await prisma.bunnyUploadOperation.findUnique({ where: { id } });
    return row ? await checkOperation(row) : null;
  } finally { await releaseLease(id); }
}
