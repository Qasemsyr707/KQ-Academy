import { hasPermission } from '@/lib/permission-check';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/db';
import { applyBunnyPhase, BunnyOperationError, createOrGetBunnyOperation, CreateRejected, IncompleteSearch, operationKey, operationRow, type BunnyPhase, type CreatedCandidate, type LinkIntent } from '@/lib/bunny-upload-operations';
import { parseBunnyEmbed } from '@/lib/bunny-embed';

const RESUME_SCOPE = 'kq-academy:bunny-resume:v2:';
const RESUME_TTL = 7 * 24 * 60 * 60;
export const BUNNY_AUTH_TTL = 24 * 60 * 60;
export const BUNNY_PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store' };
export interface UploadScope { operationId: string; courseId?: string; purpose: 'lesson' | 'preview' | 'short' }
export interface UploadUser { id: string; role: string }
export type BunnyVideoState = 'uploading' | 'processing' | 'ready' | 'failed';
/** `code` is a stable diagnostic id (shown to the instructor with the operation, never a secret). */
export class BunnyServerError extends Error {
  constructor(public readonly status: number, message: string, public readonly code = codeFor(status)) { super(message); }
}
function codeFor(status: number) {
  return status === 401 ? 'unauthenticated' : status === 403 ? 'forbidden' : status === 404 ? 'not_found' : status === 409 ? 'conflict'
    : status === 413 ? 'file_too_large' : status === 415 ? 'unsupported_type' : status === 503 ? 'service_unavailable' : status >= 500 ? 'bunny_unreachable' : 'invalid_request';
}

export function isBunnyVideoId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/**
 * Bunny Stream API origin. Production always uses Bunny itself; BUNNY_API_BASE_URL
 * exists only so a local, simulated TUS/API server can be used in tests. Anything
 * other than https, or plain http on the loopback interface, is refused.
 */
export function bunnyApiBase(value = process.env.BUNNY_API_BASE_URL): string {
  if (!value) return 'https://video.bunnycdn.com';
  try {
    const url = new URL(value);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if ((url.protocol === 'https:' || (url.protocol === 'http:' && loopback)) && !url.username && !url.password
      && (url.pathname === '/' || url.pathname === '') && !url.search && !url.hash) return url.origin;
  } catch { /* fall through */ }
  throw new BunnyServerError(503, 'إعداد خدمة الفيديو غير صالح');
}

/** Video containers Bunny Stream accepts, by extension, and the size limit (default 30 GiB). */
const VIDEO_EXTENSIONS = new Set(['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'wmv', 'flv', 'mpeg', 'mpg', '3gp', 'ts', 'mts', 'm2ts', 'ogv']);
export function maxUploadBytes(value = process.env.BUNNY_MAX_UPLOAD_BYTES): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 30 * 1024 ** 3;
}

/** The file to upload, checked BEFORE a Bunny video is created for it. */
export function validateUploadFile(file: unknown): { name: string; size: number; type: string } {
  if (!file || typeof file !== 'object') throw new BunnyServerError(400, 'بيانات الملف مطلوبة قبل بدء الرفع');
  const { name, size, type } = file as Record<string, unknown>;
  if (typeof name !== 'string' || !name || name.length > 255) throw new BunnyServerError(400, 'اسم الملف غير صالح');
  const extension = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  const mime = typeof type === 'string' ? type.toLowerCase() : '';
  if (!VIDEO_EXTENSIONS.has(extension) || (mime && !mime.startsWith('video/') && mime !== 'application/octet-stream')) {
    throw new BunnyServerError(415, 'نوع الملف غير مدعوم؛ اختر ملف فيديو (MP4 أو MOV أو MKV أو WEBM ...)');
  }
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) throw new BunnyServerError(400, 'حجم الملف غير صالح');
  const max = maxUploadBytes();
  if (size > max) throw new BunnyServerError(413, `حجم الفيديو أكبر من الحد المسموح (${Math.floor(max / 1024 ** 3)} GB)`);
  return { name, size, type: mime };
}

function configuration() {
  const libraryId = process.env.BUNNY_LIBRARY_ID;
  const apiKey = process.env.BUNNY_API_KEY;
  if (!libraryId || !/^\d+$/.test(libraryId) || !apiKey) throw new BunnyServerError(503, 'خدمة الفيديو غير متاحة حالياً، يرجى التواصل مع إدارة المنصة');
  return { libraryId, apiKey };
}

/** Library id and management key (server only). Used by the class-recording pipeline. */
export function bunnyLibrary() { return configuration(); }

export function createResumeToken(userId: string, libraryId: string, videoId: string, scope: UploadScope, apiKey: string, now = Math.floor(Date.now() / 1000)) {
  const payload = Buffer.from(JSON.stringify({ userId, libraryId, videoId, ...scope, expires: now + RESUME_TTL })).toString('base64url');
  const mac = createHmac('sha256', apiKey).update(RESUME_SCOPE + payload).digest('base64url');
  return `${payload}.${mac}`;
}

export function verifyResumeToken(token: unknown, userId: string, libraryId: string, videoId: string, scope: UploadScope, apiKey: string, now = Math.floor(Date.now() / 1000)) {
  if (typeof token !== 'string' || token.length > 4096) return false;
  const parts = token.split('.');
  if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) return false;
  const expected = createHmac('sha256', apiKey).update(RESUME_SCOPE + parts[0]).digest('base64url');
  if (!timingSafeEqual(Buffer.from(parts[1]), Buffer.from(expected))) return false;
  try {
    const data = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    return data.userId === userId && data.libraryId === libraryId && data.videoId === videoId
      && data.operationId === scope.operationId && data.courseId === scope.courseId && data.purpose === scope.purpose
      && Number.isSafeInteger(data.expires) && data.expires > now;
  } catch { return false; }
}

export function signBunnyUpload(libraryId: string, apiKey: string, videoId: string, resumeToken: string, operationId: string, now = Math.floor(Date.now() / 1000)) {
  const expireTime = now + BUNNY_AUTH_TTL;
  const signature = createHash('sha256').update(`${libraryId}${apiKey}${expireTime}${videoId}`).digest('hex');
  // The browser sends the bytes straight to Bunny's TUS endpoint (never through this server).
  return { success: true, state: 'uploading' as const, videoId, libraryId, signature, expireTime, resumeToken, operationId,
    tusEndpoint: `${bunnyApiBase()}/tusupload` };
}

export async function authorizeCourseUpload(user: UploadUser, scope: UploadScope) {
  const permission = scope.purpose === 'short' ? 'MODERATION' : 'COURSES';
  const staff = ['ADMIN', 'OWNER'].includes(user.role ?? '') && await hasPermission(user.id, permission);
  if (user.role === 'ADMIN' && !staff) throw new BunnyServerError(403, 'ليس لديك الإذن المطلوب');
  if (!scope.courseId) {
    if (scope.purpose !== 'short') throw new BunnyServerError(400, 'الكورس مطلوب لرفع الدرس أو المقدمة');
    return;
  }
  const course = await prisma.course.findUnique({ where: { id: scope.courseId }, select: { instructorId: true } });
  if (!course) throw new BunnyServerError(404, 'الكورس غير موجود');
  if (course.instructorId !== user.id && !staff) throw new BunnyServerError(403, 'هذا الكورس لا يخص المدرّب');
}

export interface BunnyVideoInfo { videoId: string; libraryId: string; state: BunnyVideoState; phase: BunnyPhase; bunnyStatus: number; embedUrl?: string }
/** Bunny status -> phase: 0 created, 1 uploaded (bytes received, not yet encoding), 2/3/7/8 processing, 4 ready, other failed. */
export function bunnyPhase(status: number): BunnyPhase {
  return status === 0 ? 'created' : status === 1 ? 'uploaded' : status === 4 ? 'ready' : [2, 3, 7, 8].includes(status) ? 'processing' : 'failed';
}

/** `state` keeps its V2 meaning for every caller (class recordings included); `phase` adds the finer V3 view. */
export async function getBunnyVideo(videoId: string): Promise<BunnyVideoInfo> {
  const { libraryId, apiKey } = configuration();
  if (!isBunnyVideoId(videoId)) throw new BunnyServerError(400, 'معرّف الفيديو غير صالح');
  let response: Response;
  let video;
  try {
    response = await fetch(`${bunnyApiBase()}/library/${libraryId}/videos/${videoId}`, {
      headers: { accept: 'application/json', AccessKey: apiKey }, cache: 'no-store', signal: AbortSignal.timeout(20000),
    });
    if (response.status === 404) throw new BunnyServerError(404, 'الفيديو غير موجود، يرجى التحقق من الرابط', 'video_missing');
    if (!response.ok) throw new BunnyServerError(502, 'تعذّر التحقق من الفيديو، يرجى المحاولة مجدداً', 'bunny_error');
    video = await response.json();
  } catch (error) {
    if (error instanceof BunnyServerError) throw error;
    throw new BunnyServerError(502, 'تعذّر الاتصال بخدمة الفيديو، يرجى المحاولة مجدداً', 'bunny_unreachable');
  }
  if (typeof video?.guid !== 'string' || video.guid.toLowerCase() !== videoId.toLowerCase()
    || String(video.videoLibraryId) !== libraryId || !Number.isInteger(video.status)) throw new BunnyServerError(502, 'تعذّر التحقق من الفيديو، يرجى المحاولة مجدداً');
  const state: BunnyVideoState = video.status === 0 ? 'uploading' : video.status === 4 ? 'ready'
    : [1, 2, 3, 7, 8].includes(video.status) ? 'processing' : 'failed';
  return { videoId, libraryId, state, phase: bunnyPhase(video.status), bunnyStatus: video.status,
    ...(state === 'ready' ? { embedUrl: `https://iframe.mediadelivery.net/embed/${libraryId}/${videoId}` } : {}),
  };
}

/**
 * Videos of the library with exactly this title, created after `since` (Bunny list API, newest first).
 * Used only to settle a create whose response was lost; never to pick a video for a lesson.
 */
export async function findCreatedVideos(title: string, since: Date): Promise<CreatedCandidate[]> {
  const { libraryId, apiKey } = configuration();
  const PER_PAGE = 100;
  const MAX_PAGES = 10;
  const out: CreatedCandidate[] = [];
  let seen = 0;
  // Every page of the search is read (order is not relied on). Any partial or malformed answer throws
  // IncompleteSearch: "nothing found" is only concluded from a complete, well-formed listing.
  for (let page = 1; ; page++) {
    if (page > MAX_PAGES) throw new IncompleteSearch('too many results to decide');
    const query = new URLSearchParams({ page: String(page), itemsPerPage: String(PER_PAGE), orderBy: 'date', search: title });
    const response = await fetch(`${bunnyApiBase()}/library/${libraryId}/videos?${query}`, {
      headers: { accept: 'application/json', AccessKey: apiKey }, cache: 'no-store', signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new BunnyServerError(502, 'تعذر البحث في مكتبة الفيديو', 'bunny_error');
    let data: { items?: unknown; totalItems?: unknown };
    try { data = await response.json(); } catch { throw new IncompleteSearch('unreadable search answer'); }
    if (!Array.isArray(data?.items) || !Number.isSafeInteger(data.totalItems) || (data.totalItems as number) < 0) throw new IncompleteSearch('malformed search answer');
    const total = data.totalItems as number;
    for (const item of data.items as Record<string, unknown>[]) {
      const raw = typeof item?.dateUploaded === 'string' ? item.dateUploaded : '';
      // Bunny reports UTC without a zone suffix.
      const createdAt = new Date(/(?:[zZ]|[+-]\d\d:\d\d)$/.test(raw) ? raw : `${raw}Z`);
      if (!isBunnyVideoId(item?.guid) || typeof item.title !== 'string' || String(item.videoLibraryId) !== libraryId || Number.isNaN(createdAt.getTime())) {
        throw new IncompleteSearch('malformed search item');
      }
      if (createdAt >= since && item.title === title) out.push({ videoId: (item.guid as string).toLowerCase(), title: item.title, createdAt });
    }
    seen += data.items.length;
    if (seen >= total) return out;
    // Bunny said there is more, but this page was short or empty: the listing is not complete.
    if (data.items.length < PER_PAGE) throw new IncompleteSearch('short page before the end of the listing');
  }
}

/** Guard writes of Bunny embeds, including manually pasted links. Other supported
 * external video URLs retain their existing application behavior. */
export async function assertBunnyVideoReady(videoUrl: unknown): Promise<void> {
  if (typeof videoUrl !== 'string' || !videoUrl) return;
  const embed = parseBunnyEmbed(videoUrl);
  if (!embed && !/mediadelivery\.net/i.test(videoUrl)) return;
  if (!embed || embed.libraryId !== configuration().libraryId) throw new BunnyServerError(400, 'يرجى إدخال رابط فيديو من مكتبة الأكاديمية');
  const video = await getBunnyVideo(embed.videoId);
  if (video.state === 'failed') throw new BunnyServerError(409, 'تعذّر تجهيز الفيديو، يرجى اختيار فيديو آخر');
  if (video.state !== 'ready') throw new BunnyServerError(409, 'جاري تجهيز الفيديو للمشاهدة... يرجى المحاولة بعد اكتمال التجهيز');
}

/**
 * One uploaded Bunny video belongs to one lesson. Linking the same video to a
 * second lesson (e.g. a pasted embed link) is refused; the lesson being edited
 * itself is excluded.
 */
export async function assertBunnyVideoUnused(videoUrl: unknown, exceptLessonId?: string): Promise<void> {
  if (typeof videoUrl !== 'string' || !videoUrl) return;
  const embed = parseBunnyEmbed(videoUrl);
  if (!embed) return;
  const other = await prisma.lesson.findFirst({
    where: { videoUrl: { contains: embed.videoId.toLowerCase(), mode: 'insensitive' }, ...(exceptLessonId ? { NOT: { id: exceptLessonId } } : {}) },
    select: { id: true },
  });
  if (other) throw new BunnyServerError(409, 'هذا الفيديو مرتبط بدرس آخر؛ ارفع فيديو جديداً لهذا الدرس');
}

const FINGERPRINT = /^[a-f0-9]{64}$/;
const SHORT_ID = /^[A-Za-z0-9_-]{1,200}$/;

/** What a lesson upload will be attached to, checked against the course NOW (and again when linking). */
async function parseLinkIntent(value: unknown, scope: UploadScope, title: string): Promise<LinkIntent | undefined> {
  if (value === undefined || value === null) return undefined;
  const link = value as Record<string, unknown>;
  if (scope.purpose !== 'lesson' || !scope.courseId || typeof link !== 'object') throw new BunnyServerError(400, 'وجهة ربط الفيديو غير صالحة', 'invalid_link');
  if (link.kind === 'lesson-update' && typeof link.lessonId === 'string' && SHORT_ID.test(link.lessonId)) {
    const lesson = await prisma.lesson.findUnique({ where: { id: link.lessonId }, select: { isLive: true, chapter: { select: { courseId: true } } } });
    if (!lesson || lesson.chapter.courseId !== scope.courseId || lesson.isLive) throw new BunnyServerError(400, 'الدرس غير موجود في هذا الكورس', 'invalid_link');
    return { kind: 'lesson-update', lessonId: link.lessonId, title };
  }
  if (link.kind === 'lesson-create' && typeof link.chapterId === 'string' && SHORT_ID.test(link.chapterId) && isBunnyVideoId(link.saveId)) {
    const chapter = await prisma.chapter.findUnique({ where: { id: link.chapterId }, select: { courseId: true } });
    if (!chapter || chapter.courseId !== scope.courseId) throw new BunnyServerError(400, 'الفصل غير موجود في هذا الكورس', 'invalid_link');
    return { kind: 'lesson-create', chapterId: link.chapterId, saveId: link.saveId, title };
  }
  throw new BunnyServerError(400, 'وجهة ربط الفيديو غير صالحة', 'invalid_link');
}

/** Bunny TUS resource URL reported by the browser: only Bunny's (or the loopback simulator's) /tusupload/. */
function reportedUploadUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 1000) return null;
  try {
    const url = new URL(value);
    const base = new URL(bunnyApiBase());
    return url.origin === base.origin && /^\/tusupload\/[A-Za-z0-9._~%-]+$/.test(url.pathname) && !url.search && !url.hash && !url.username ? url.href : null;
  } catch { return null; }
}

function parseScope(body: Record<string, unknown>): UploadScope {
  if (!isBunnyVideoId(body.operationId) || typeof body.purpose !== 'string' || !['lesson', 'preview', 'short'].includes(body.purpose)) throw new BunnyServerError(400, 'معرّف عملية الرفع أو نوعها غير صالح');
  if (body.courseId !== undefined && (typeof body.courseId !== 'string' || !body.courseId || body.courseId.length > 200)) throw new BunnyServerError(400, 'معرّف الكورس غير صالح');
  const scope = { operationId: body.operationId, purpose: body.purpose as UploadScope['purpose'], ...(body.courseId ? { courseId: body.courseId as string } : {}) };
  if (scope.purpose !== 'short' && !scope.courseId) throw new BunnyServerError(400, 'الكورس مطلوب');
  return scope;
}

/** The signed-in uploader with the CURRENT database role (a ban or downgrade applies at once). */
export async function currentUploader(): Promise<UploadUser> {
  const session = await getServerSession(authOptions);
  const id = session?.user?.id;
  const user = id ? await prisma.user.findUnique({ where: { id }, select: { id: true, role: true, isBanned: true } }) : null;
  if (!user || user.isBanned || !['INSTRUCTOR', 'ADMIN', 'OWNER'].includes(user.role)) throw new BunnyServerError(401, 'غير مصرح لك برفع الفيديو', 'unauthenticated');
  if (user.role === 'ADMIN' && !await hasPermission(user.id, 'COURSES')) throw new BunnyServerError(403, 'ليس لديك الإذن المطلوب', 'forbidden');
  return { id: user.id, role: user.role };
}

export async function handleBunnyUploadRequest(action: 'create' | 'refresh' | 'status' | 'report' | 'find', req: Request) {
  try {
    const session = await getServerSession(authOptions);
    const identity = session?.user;
    const user = identity?.id ? await prisma.user.findUnique({ where: { id: identity.id }, select: { id: true, role: true, isBanned: true } }) : null;
    if (user?.isBanned) throw new BunnyServerError(401, 'Unauthorized');
    if (typeof user?.id !== 'string' || !user.id || !user.role || !['INSTRUCTOR', 'ADMIN', 'OWNER'].includes(user.role)) throw new BunnyServerError(401, 'غير مصرح لك برفع الفيديو');
    let body: Record<string, unknown>;
    try {
      body = await req.json();
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid body');
    } catch { throw new BunnyServerError(400, 'طلب غير صالح'); }
    if (action === 'find') return await findResumable(user as UploadUser, body);
    const scope = parseScope(body);
    if (user.role === 'ADMIN' && !await hasPermission(user.id, scope.purpose === 'short' ? 'MODERATION' : 'COURSES')) throw new BunnyServerError(403, 'Permission denied');
    await authorizeCourseUpload(user as UploadUser, scope);
    const { libraryId, apiKey } = configuration();
    if (action === 'create') {
      if (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 1000) throw new BunnyServerError(400, 'عنوان الفيديو مطلوب وبحد أقصى 1000 حرف');
      const title = body.title.trim();
      // Type and size first: no Bunny video is created for a file that cannot be uploaded.
      const file = validateUploadFile(body.file);
      if (body.fingerprint !== undefined && (typeof body.fingerprint !== 'string' || !FINGERPRINT.test(body.fingerprint))) throw new BunnyServerError(400, 'بصمة الملف غير صالحة');
      const linkIntent = await parseLinkIntent(body.link, scope, title);
      const operation = await createOrGetBunnyOperation({ userId: user.id, libraryId, ...scope, title, file,
        fingerprint: body.fingerprint as string | undefined, linkIntent }, async () => {
        const response = await fetch(`${bunnyApiBase()}/library/${libraryId}/videos`, {
          method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', AccessKey: apiKey },
          body: JSON.stringify({ title }), cache: 'no-store', signal: AbortSignal.timeout(20000),
        });
        // A definitive refusal (4xx except 408/429) created nothing; 5xx/408/429 may have created it.
        if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) throw new CreateRejected(response.status);
        if (!response.ok) throw new BunnyServerError(502, 'تعذر حسم إنشاء الفيديو؛ أعد نفس عملية الرفع دون إنشاء نسخة أخرى', 'create_uncertain');
        const data = await response.json();
        if (!isBunnyVideoId(data?.guid) || (data.videoLibraryId !== undefined && String(data.videoLibraryId) !== libraryId)) throw new BunnyServerError(502, 'استجابة إنشاء الفيديو غير صالحة');
        return data.guid;
      }, findCreatedVideos);
      const resumeToken = createResumeToken(user.id, libraryId, operation.videoId, scope, apiKey);
      if (!operation.created) {
        const video = await getBunnyVideo(operation.videoId);
        const row = await prisma.bunnyUploadOperation.findUnique({ where: operationKey(user.id, scope.operationId), select: { id: true } });
        if (row) await applyBunnyPhase(row.id, video.phase, video.bunnyStatus);
        if (video.state !== 'uploading') return NextResponse.json({ ...video, operationId: scope.operationId, resumeToken }, { headers: BUNNY_PRIVATE_HEADERS });
      }
      return NextResponse.json(signBunnyUpload(libraryId, apiKey, operation.videoId, resumeToken, scope.operationId), { headers: BUNNY_PRIVATE_HEADERS });
    }
    if (!isBunnyVideoId(body.videoId)) throw new BunnyServerError(400, 'معرّف الفيديو غير صالح');
    if (!verifyResumeToken(body.resumeToken, user.id, libraryId, body.videoId, scope, apiKey)) throw new BunnyServerError(403, 'إذن الاستكمال منتهٍ أو لا يخص المستخدم والكورس والفيديو', 'resume_token_invalid');
    const row = await operationRow({ userId: user.id, libraryId, ...scope, videoId: body.videoId });
    if (action === 'report') {
      // Progress report from the browser (no Bunny call): where the TUS session is and how far it got,
      // so a reload, another browser profile or cleared storage can still resume the same session.
      if (!row) throw new BunnyServerError(409, 'عملية الرفع غير معروفة', 'operation_unknown');
      const transferred = body.transferred === true;
      if (['CREATED', 'UPLOADING', 'FAILED'].includes(row.status)) {
        const uploadUrl = reportedUploadUrl(body.uploadUrl);
        const expire = Number(body.sessionExpireTime);
        const offset = Number(body.offset);
        await prisma.bunnyUploadOperation.update({ where: { id: row.id }, data: {
          status: transferred ? 'UPLOADED' : 'UPLOADING',
          ...(uploadUrl && Number.isSafeInteger(expire) && !transferred ? { tusUploadUrl: uploadUrl, tusExpiresAt: new Date(expire * 1000) } : {}),
          ...(Number.isSafeInteger(offset) && offset >= 0 ? { uploadedBytes: BigInt(offset) } : {}),
          // The follow-up worker confirms with Bunny right away; the browser may be closed from here on.
          ...(transferred ? { uploadedAt: new Date(), tusUploadUrl: null, tusExpiresAt: null, nextCheckAt: new Date() } : {}),
          lastErrorCode: null, lastError: null,
        } });
      }
      return NextResponse.json({ ok: true }, { headers: BUNNY_PRIVATE_HEADERS });
    }
    const video = await getBunnyVideo(body.videoId);
    if (row) await applyBunnyPhase(row.id, video.phase, video.bunnyStatus);
    // Signing cannot resurrect parts after the old server-side TUS resource dies.
    if (action === 'refresh' && video.state === 'uploading') return NextResponse.json(signBunnyUpload(libraryId, apiKey, body.videoId, body.resumeToken as string, scope.operationId), { headers: BUNNY_PRIVATE_HEADERS });
    return NextResponse.json({ ...video, operationId: scope.operationId, resumeToken: body.resumeToken }, { headers: BUNNY_PRIVATE_HEADERS });
  } catch (error) {
    const known = error instanceof BunnyServerError || error instanceof BunnyOperationError;
    if (!known) console.error('Bunny upload request failed', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ error: known ? error.message : 'تعذر إتمام طلب الرفع؛ أعد نفس العملية لاحقاً', code: known ? error.code : 'server_error' },
      { status: known ? error.status : 500, headers: BUNNY_PRIVATE_HEADERS });
  }
}

/**
 * The browser lost its record (cleared storage, another profile, the same file on another device):
 * find the user's unfinished operation for the SAME file (content digest + size) in the same course and
 * purpose, and hand back a fresh resume proof for it, so the upload resumes instead of creating a
 * second video.
 */
async function findResumable(user: UploadUser, body: Record<string, unknown>) {
  const purpose = body.purpose;
  if (typeof purpose !== 'string' || !['lesson', 'preview', 'short'].includes(purpose)) throw new BunnyServerError(400, 'نوع عملية الرفع غير صالح');
  if (body.courseId !== undefined && (typeof body.courseId !== 'string' || !body.courseId || body.courseId.length > 200)) throw new BunnyServerError(400, 'معرّف الكورس غير صالح');
  if (typeof body.fingerprint !== 'string' || !FINGERPRINT.test(body.fingerprint)) throw new BunnyServerError(400, 'بصمة الملف غير صالحة');
  const size = Number(body.size);
  if (!Number.isSafeInteger(size) || size <= 0) throw new BunnyServerError(400, 'حجم الملف غير صالح');
  const courseId = body.courseId as string | undefined;
  if (purpose !== 'short' && !courseId) throw new BunnyServerError(400, 'الكورس مطلوب');
  await authorizeCourseUpload(user, { operationId: '', purpose: purpose as UploadScope['purpose'], ...(courseId ? { courseId } : {}) });
  const { libraryId, apiKey } = configuration();
  const row = await prisma.bunnyUploadOperation.findFirst({
    where: { userId: user.id, libraryId, purpose, courseId: courseId ?? null, fileFingerprint: body.fingerprint, fileSize: BigInt(size),
      videoId: { not: null }, status: { in: ['CREATED', 'UPLOADING', 'UPLOADED', 'PROCESSING', 'READY'] },
      createdAt: { gt: new Date(Date.now() - (RESUME_TTL - 3600) * 1000) } },
    orderBy: { createdAt: 'desc' },
  });
  if (!row?.videoId) return NextResponse.json({ found: false }, { headers: BUNNY_PRIVATE_HEADERS });
  const scope: UploadScope = { operationId: row.operationId, purpose: row.purpose as UploadScope['purpose'], ...(row.courseId ? { courseId: row.courseId } : {}) };
  const sessionValid = row.tusUploadUrl && row.tusExpiresAt && row.tusExpiresAt.getTime() > Date.now() + 120_000;
  return NextResponse.json({ found: true, operationId: row.operationId, videoId: row.videoId, libraryId: row.libraryId, title: row.title, status: row.status,
    transferred: ['UPLOADED', 'PROCESSING', 'READY'].includes(row.status),
    resumeToken: createResumeToken(user.id, libraryId, row.videoId, scope, apiKey),
    ...(sessionValid ? { uploadUrl: row.tusUploadUrl, sessionExpireTime: Math.floor(row.tusExpiresAt!.getTime() / 1000) } : {}),
  }, { headers: BUNNY_PRIVATE_HEADERS });
}
