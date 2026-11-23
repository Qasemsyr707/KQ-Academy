import { prisma } from '@/lib/db';
import { getBunnyPlaybackUrl } from '@/lib/bunny-playback';
import { bunnyLibrary } from '@/lib/bunny-upload-server';
import { managesLessonCourse } from '@/lib/lesson-playback';
import { consume } from '@/lib/rate-limit';

/**
 * Class recordings inside a course. Every request re-checks the real relation: course managers see all
 * recordings; enrolled students see the course's visible ones; nobody else sees anything (paid content).
 * Playback goes only through Bunny's signed embed (1 h token), issued per request and never cached.
 * Replay progress is stored separately and never changes lesson progress, completion or certificates.
 */

export class ReplayError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}
type Viewer = { id: string; role?: string | null };
const PROGRESS_RULE = { name: 'recording-progress', burst: 10, perMinute: 30 } as const;
const ID = /^[A-Za-z0-9_-]{1,80}$/;

async function courseAccess(viewer: Viewer | null, courseId: string) {
  if (!ID.test(courseId)) throw new ReplayError(400, 'الكورس غير صالح');
  const course = await prisma.course.findUnique({ where: { id: courseId }, select: { id: true, instructorId: true, title: true } });
  if (!course) throw new ReplayError(404, 'الكورس غير موجود');
  if (!viewer) throw new ReplayError(401, 'يرجى تسجيل الدخول');
  if (await managesLessonCourse(course, { id: viewer.id, role: viewer.role ?? undefined })) return { course, manager: true };
  const enrolled = await prisma.enrollment.findUnique({ where: { userId_courseId: { userId: viewer.id, courseId } }, select: { id: true } });
  if (!enrolled) throw new ReplayError(403, 'تسجيلات الحصص متاحة للمشتركين في الكورس فقط');
  return { course, manager: false };
}

const VISIBLE_TO_STUDENTS = ['PROCESSING', 'READY', 'FAILED'];

export async function courseRecordings(viewer: Viewer | null, courseId: string) {
  const { course, manager } = await courseAccess(viewer, courseId);
  const rows = await prisma.liveRecording.findMany({
    where: { courseId, ...(manager ? {} : { visibility: 'course', status: { in: VISIBLE_TO_STUDENTS } }) },
    include: { liveClass: { select: { id: true, title: true, scheduledAt: true, startedAt: true, lesson: { select: { order: true, chapter: { select: { order: true, title: true } } } } } },
      progress: { where: { userId: viewer!.id }, select: { positionSec: true, durationSec: true, completed: true } } },
  });
  const cdn = process.env.BUNNY_CDN_HOSTNAME?.trim();
  const items = rows.map(r => ({
    id: r.id, liveClassId: r.liveClass.id, title: r.liveClass.title, part: r.part,
    classDate: r.liveClass.startedAt ?? r.liveClass.scheduledAt,
    chapter: r.liveClass.lesson ? { title: r.liveClass.lesson.chapter.title, order: r.liveClass.lesson.chapter.order, lessonOrder: r.liveClass.lesson.order } : null,
    state: r.status === 'READY' ? 'ready' : r.status === 'FAILED' || r.status === 'CANCELLED' ? 'failed' : r.status === 'PROCESSING' ? 'processing' : 'recording',
    durationSec: r.durationMs ? Math.round(r.durationMs / 1000) : null,
    thumbnail: r.status === 'READY' && r.bunnyVideoId && cdn && /^[a-z0-9.-]+$/i.test(cdn) ? `https://${cdn}/${r.bunnyVideoId}/thumbnail.jpg` : null,
    progress: r.progress[0] ?? null,
    ...(manager ? { visibility: r.visibility, status: r.status, processingStatus: r.processingStatus, errorCode: r.errorCode } : {}),
  }));
  // By chapter order (classes scheduled from a chapter), then by class date, then by part.
  items.sort((a, b) => (a.chapter?.order ?? 1e9) - (b.chapter?.order ?? 1e9) || (a.chapter?.lessonOrder ?? 0) - (b.chapter?.lessonOrder ?? 0)
    || new Date(a.classDate).getTime() - new Date(b.classDate).getTime() || a.part - b.part);
  return { course: { id: course.id, title: course.title }, manager, recordings: items };
}

async function recordingFor(viewer: Viewer | null, recordingId: string) {
  if (!ID.test(recordingId)) throw new ReplayError(400, 'التسجيل غير صالح');
  const rec = await prisma.liveRecording.findUnique({ where: { id: recordingId } });
  if (!rec) throw new ReplayError(404, 'التسجيل غير موجود');
  const { manager } = await courseAccess(viewer, rec.courseId);
  if (!manager && (rec.visibility !== 'course' || !VISIBLE_TO_STUDENTS.includes(rec.status))) throw new ReplayError(404, 'التسجيل غير موجود');
  return { rec, manager };
}

/** Signed player URL + resume position + timeline. Fresh token on every call; nothing is cached. */
export async function recordingPlayback(viewer: Viewer | null, recordingId: string) {
  const { rec, manager } = await recordingFor(viewer, recordingId);
  if (rec.status !== 'READY' || !rec.bunnyVideoId) throw new ReplayError(409, rec.status === 'FAILED' ? 'تعذّرت معالجة هذا التسجيل' : 'التسجيل قيد المعالجة');
  const { libraryId } = bunnyLibrary();
  const url = getBunnyPlaybackUrl(`https://iframe.mediadelivery.net/embed/${libraryId}/${rec.bunnyVideoId}`);
  const progress = await prisma.liveRecordingProgress.findUnique({ where: { recordingId_userId: { recordingId: rec.id, userId: viewer!.id } } });
  const markers = await prisma.liveRecordingMarker.findMany({ where: { recordingId: rec.id }, orderBy: { offsetMs: 'asc' }, take: 500 });
  // Question markers carry text only for questions that were not hidden, never the author; quiz and
  // poll markers carry their title only (never answers or results).
  const questionIds = markers.filter(m => m.kind === 'question' && m.refId).map(m => m.refId!);
  const visibleQuestions = new Map((await prisma.liveQuestion.findMany({ where: { id: { in: questionIds }, hidden: false }, select: { id: true, text: true } })).map(q => [q.id, q.text]));
  return {
    url, expiresInSec: 3600, startAt: progress && !progress.completed ? progress.positionSec : 0,
    durationSec: rec.durationMs ? Math.round(rec.durationMs / 1000) : null,
    markers: markers.flatMap(m => {
      if (m.kind === 'question') {
        const text = m.refId ? visibleQuestions.get(m.refId) : undefined;
        return text || manager ? [{ atSec: Math.floor(m.offsetMs / 1000), kind: m.kind, label: (text ?? '').slice(0, 120) || 'سؤال' }] : [];
      }
      return [{ atSec: Math.floor(m.offsetMs / 1000), kind: m.kind, label: m.label }];
    }),
    liveClassId: rec.liveClassId,
  };
}

export async function saveReplayProgress(viewer: Viewer | null, recordingId: string, body: unknown) {
  if (viewer && !consume(PROGRESS_RULE, viewer.id).allowed) throw new ReplayError(429, 'طلبات كثيرة');
  const { rec } = await recordingFor(viewer, recordingId);
  if (rec.status !== 'READY') throw new ReplayError(409, 'التسجيل غير جاهز');
  const raw = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const known = rec.durationMs ? Math.round(rec.durationMs / 1000) : null;
  const position = Number(raw.positionSec);
  if (!Number.isFinite(position) || position < 0) throw new ReplayError(400, 'الموضع غير صالح');
  // The recording's own duration bounds the position; a client cannot claim more than exists.
  const durationSec = known ?? (Number.isFinite(Number(raw.durationSec)) ? Math.min(Math.round(Number(raw.durationSec)), 24 * 3600) : null);
  const positionSec = Math.round(durationSec ? Math.min(position, durationSec) : Math.min(position, 24 * 3600));
  const completed = !!durationSec && positionSec >= durationSec * 0.95;
  const saved = await prisma.liveRecordingProgress.upsert({
    where: { recordingId_userId: { recordingId: rec.id, userId: viewer!.id } },
    update: { positionSec, durationSec, completed }, create: { recordingId: rec.id, userId: viewer!.id, positionSec, durationSec, completed },
  });
  return { positionSec: saved.positionSec, completed: saved.completed };
}
