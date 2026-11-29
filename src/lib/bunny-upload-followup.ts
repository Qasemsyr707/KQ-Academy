import { createHash, timingSafeEqual } from 'node:crypto';
import { prisma } from '@/lib/db';
import { hasPermission } from '@/lib/permission-check';
import { notifySafely } from '@/lib/notifications';
import { normalizeLessonVideoReference } from '@/lib/lesson-video';
import { applyBunnyPhase, isActiveStatus, type LinkIntent } from '@/lib/bunny-upload-operations';
import { assertBunnyVideoReady, assertBunnyVideoUnused, authorizeCourseUpload, BunnyServerError, getBunnyVideo, isBunnyVideoId, type UploadScope, type UploadUser } from '@/lib/bunny-upload-server';

/**
 * Bunny Upload V3 — what happens after the bytes left the browser, without the instructor's page:
 *  - follow-up: operations whose transfer finished (or went quiet) are checked at Bunny with back-off,
 *    by the worker tick, by a Bunny webhook (a hint only: the state is always re-read from Bunny's API),
 *    and whenever the instructor opens the uploads list;
 *  - linking: a READY video is attached to its lesson from the stored intent, at the instructor's
 *    explicit request ("link now", or "link automatically when ready"), with the same checks as a
 *    normal lesson save. A failed save is retried by linking again: the video is never uploaded twice.
 * Nothing here deletes a Bunny video or a lesson.
 */

type Row = NonNullable<Awaited<ReturnType<typeof prisma.bunnyUploadOperation.findUnique>>>;
const STALE_TRANSFER_MS = 30 * 60_000;
const MAX_FOLLOW_MS = 7 * 24 * 3600_000;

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
    return fail(current, 'processing_timeout', 'لم يكتمل تجهيز الفيديو لدى Bunny خلال 7 أيام', { status: 'NEEDS_REVIEW', nextCheckAt: null });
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

/** Due operations: transfer done and waiting for Bunny, a transfer quiet for 30 minutes, or READY + auto-link. */
export async function followUpUploads({ userId, limit = 25 }: { userId?: string; limit?: number } = {}) {
  const now = new Date(Date.now());
  const due = await prisma.bunnyUploadOperation.findMany({
    where: { ...(userId ? { userId } : {}), videoId: { not: null }, OR: [
      { status: { in: ['UPLOADED', 'PROCESSING'] }, OR: [{ nextCheckAt: null }, { nextCheckAt: { lte: now } }] },
      { status: 'READY', autoLink: true, linkedLessonId: null, OR: [{ nextCheckAt: null }, { nextCheckAt: { lte: now } }] },
      { status: { in: ['CREATED', 'UPLOADING'] }, updatedAt: { lt: new Date(now.getTime() - STALE_TRANSFER_MS) }, createdAt: { gt: new Date(now.getTime() - MAX_FOLLOW_MS) } },
    ] },
    orderBy: { updatedAt: 'asc' }, take: limit,
  });
  let changed = 0;
  for (const row of due) {
    const after = await checkOperation(row).catch(() => row);
    if (after.status !== row.status) changed++;
    // A quiet transfer that Bunny still shows as "created" is looked at again in 30 minutes, not every tick.
    else if (['CREATED', 'UPLOADING'].includes(after.status)) await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: { checks: { increment: 1 } } });
  }
  return { due: due.length, changed };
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

/**
 * Bunny Stream webhook (POST { VideoLibraryId, VideoGuid, Status }). Bunny does not sign it, so it is only a
 * hint: the operation is re-read from Bunny's API with the library key. Optional shared token in the URL
 * (?token=BUNNY_WEBHOOK_TOKEN). Videos that are not upload operations (e.g. class recordings) are ignored.
 */
export async function handleBunnyWebhook(req: Request) {
  const expected = process.env.BUNNY_WEBHOOK_TOKEN?.trim();
  if (expected) {
    const given = Buffer.from(new URL(req.url).searchParams.get('token') ?? '');
    const want = Buffer.from(expected);
    if (given.length !== want.length || !timingSafeEqual(given, want)) return Response.json({ ok: false }, { status: 401 });
  }
  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return Response.json({ ok: false }, { status: 400 }); }
  const videoId = typeof body?.VideoGuid === 'string' ? body.VideoGuid.toLowerCase() : '';
  if (!isBunnyVideoId(videoId) || String(body.VideoLibraryId) !== process.env.BUNNY_LIBRARY_ID) return Response.json({ ok: true });
  const row = await prisma.bunnyUploadOperation.findUnique({ where: { videoId } });
  // A burst of webhooks for one video re-reads Bunny at most once every 5 seconds.
  if (row && (isActiveStatus(row.status) || row.status === 'FAILED') && Date.now() - row.updatedAt.getTime() > 5000) await checkOperation(row).catch(() => null);
  return Response.json({ ok: true });
}
