import { createHmac, timingSafeEqual } from 'node:crypto';
import { EgressClient, EgressStatus, EncodedFileOutput, EncodedFileType, EncodingOptionsPreset, S3Upload, type EgressInfo } from 'livekit-server-sdk';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { ClassroomError, classroomAccess, roomName } from '@/lib/live-classroom';
import { consume } from '@/lib/rate-limit';
import { RECORDING_SETUP_MESSAGE, egressUploadTarget, recordingObjectKey, storageConfig } from '@/lib/recording-storage';

/**
 * KQ Classroom Pro — recording engine (LiveKit Egress, room composite → private S3 storage).
 *
 * Lifecycle: PENDING → STARTING → RECORDING → STOPPING → PROCESSING → READY, or FAILED / CANCELLED.
 *  - "Requested" (STARTING) is never shown as "recording": RECORDING needs LiveKit's confirmation
 *    (webhook egress_started/updated, or a reconcile that reads the egress itself).
 *  - States only move forward, so a late or repeated webhook can never move a recording back.
 *  - One active recording per class (advisory lock + check); start and stop are idempotent.
 *  - A file is handed to processing only when LiveKit reports it COMPLETE (or limit reached) with a
 *    size and a duration; FAILED/ABORTED egresses are never processed.
 */

type Actor = { id: string; role?: string | null };
export class RecordingError extends ClassroomError {}

export const ACTIVE = ['PENDING', 'STARTING', 'RECORDING', 'STOPPING'] as const;
const RANK: Record<string, number> = { PENDING: 0, STARTING: 1, RECORDING: 2, STOPPING: 3, PROCESSING: 4, READY: 5, FAILED: 9, CANCELLED: 9 };
const TERMINAL = new Set(['READY', 'FAILED', 'CANCELLED']);
const CONTROL_RULE = { name: 'live-recording', burst: 6, perMinute: 20 } as const;
const KEY = /^[A-Za-z0-9_-]{8,64}$/;

const env = (name: string, fallback: number) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : fallback; };
export const maxMinutes = () => env('RECORDING_MAX_MINUTES', 240);
const maxConcurrent = () => env('RECORDING_MAX_CONCURRENT', 2);

/** null when LiveKit or the private storage is not configured. */
export function egressClient(): EgressClient | null {
  const key = process.env.LIVEKIT_API_KEY?.trim();
  const secret = process.env.LIVEKIT_API_SECRET?.trim();
  const raw = process.env.NEXT_PUBLIC_LIVEKIT_URL?.trim();
  if (!key || !secret || !raw || !storageConfig()) return null;
  try {
    const url = new URL(raw);
    url.protocol = url.protocol === 'ws:' ? 'http:' : 'https:';
    return new EgressClient(url.origin, key, secret);
  } catch { return null; }
}

/** Never store or show a raw LiveKit error: it can contain URLs with tokens. */
export const safeError = (value: unknown) => String(value ?? '').replace(/https?:\/\/\S+/g, '[url]').replace(/[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{10,}\S*/g, '[token]').slice(0, 200);

// ---------------------------------------------------------------- template token

function templateSecret() {
  const own = process.env.RECORDING_TEMPLATE_SECRET?.trim();
  if (own && own.length >= 32) return own;
  const auth = process.env.NEXTAUTH_SECRET?.trim();
  return auth ? createHmac('sha256', auth).update('kq-recording-template-v1').digest('hex') : null;
}

/** Read-only, class-scoped, expiring credential for the recording template (given to LiveKit only). */
export function templateToken(liveClassId: string, recordingId: string, ttlSec = (maxMinutes() + 30) * 60, now = Date.now()) {
  const secret = templateSecret();
  if (!secret) return null;
  const payload = Buffer.from(JSON.stringify({ l: liveClassId, r: recordingId, e: Math.floor(now / 1000) + ttlSec })).toString('base64url');
  return `${payload}.${createHmac('sha256', secret).update(payload).digest('base64url')}`;
}

/** Valid only for this class, before expiry, and while that recording is still being made. */
export async function verifyTemplateToken(token: unknown, liveClassId: string, now = Date.now()) {
  const secret = templateSecret();
  if (!secret || typeof token !== 'string' || token.length > 600) return null;
  const [payload, mac] = token.split('.');
  if (!payload || !mac) return null;
  const expected = createHmac('sha256', secret).update(payload).digest();
  const given = Buffer.from(mac, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let data: { l?: string; r?: string; e?: number };
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch { return null; }
  if (data.l !== liveClassId || typeof data.r !== 'string' || typeof data.e !== 'number' || data.e * 1000 < now) return null;
  const rec = await prisma.liveRecording.findFirst({ where: { id: data.r, liveClassId, status: { in: ['STARTING', 'RECORDING', 'STOPPING'] } }, select: { id: true } });
  return rec ? rec.id : null;
}

// ---------------------------------------------------------------- start / stop

/** Host, or a student of the course (enrolled). Anyone else learns nothing about the class. */
async function requireMember(actor: Actor, liveId: string) {
  const { session, power } = await classroomAccess(actor, liveId);
  if (power) return { session, power };
  const enrolled = await prisma.enrollment.findUnique({ where: { userId_courseId: { userId: actor.id, courseId: session.course.id } }, select: { id: true } });
  if (!enrolled) throw new RecordingError(403, 'لا تملك صلاحية الوصول إلى هذه الحصة');
  return { session, power };
}

async function requireHost(actor: Actor, liveId: string) {
  const { session, power } = await classroomAccess(actor, liveId);
  if (power !== 'host') throw new RecordingError(403, 'تسجيل الحصة للمدرّب أو الإدارة المخوّلة فقط');
  return session;
}

async function event(recordingId: string, source: string, type: string, detail?: object, eventKey?: string) {
  await prisma.liveRecordingEvent.create({ data: { recordingId, source, type, eventKey: eventKey ?? null, detail: detail as Prisma.InputJsonValue | undefined } });
}
async function audit(liveClassId: string, actorId: string, action: string, detail?: object) {
  await prisma.liveClassAuditLog.create({ data: { liveClassId, actorId, action, detail: detail as Prisma.InputJsonValue | undefined } }).catch(() => undefined);
}

function templateUrl(liveId: string, recordingId: string) {
  if (process.env.RECORDING_TEMPLATE === 'off') return undefined;
  const base = process.env.NEXTAUTH_URL || process.env.NEXT_PUBLIC_APP_URL;
  const token = templateToken(liveId, recordingId);
  if (!base || !token) return undefined;
  try {
    const url = new URL(`/live/record/${encodeURIComponent(liveId)}`, base);
    if (url.protocol !== 'https:') return undefined; // LiveKit Cloud cannot open a local address
    url.searchParams.set('rt', token);
    return url.toString();
  } catch { return undefined; }
}

const ambiguous = (error: unknown) => {
  const status = (error as { status?: number })?.status;
  return !status || status >= 500 || status === 408 || status === 429;
};

/** Creates the row (idempotent on requestKey) and asks LiveKit to start. Used for parts 2+ as well. */
async function begin(liveId: string, courseId: string, instructorId: string, actorId: string, requestKey: string, part: number) {
  const client = egressClient();
  if (!client) throw new RecordingError(503, RECORDING_SETUP_MESSAGE);
  const created = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`rec:${liveId}`}))`;
    const same = await tx.liveRecording.findUnique({ where: { requestKey } });
    if (same) return { recording: same, fresh: false };
    const active = await tx.liveRecording.findFirst({ where: { liveClassId: liveId, status: { in: [...ACTIVE] } } });
    if (active) throw new RecordingError(409, 'يوجد تسجيل جارٍ لهذه الحصة بالفعل');
    const running = await tx.liveRecording.count({ where: { status: { in: [...ACTIVE] } } });
    if (running >= maxConcurrent()) throw new RecordingError(429, 'وصلت المنصة إلى الحد الأقصى للتسجيلات المتزامنة؛ حاول بعد قليل');
    const id = `rec${requestKey.replace(/[^A-Za-z0-9]/g, '').slice(0, 20)}${Date.now().toString(36)}`;
    const recording = await tx.liveRecording.create({ data: { id, liveClassId: liveId, courseId, instructorId, part, requestKey, objectKey: recordingObjectKey(liveId, id, part) } });
    return { recording, fresh: true };
  });
  if (!created.fresh) return created.recording;
  const rec = created.recording;
  const custom = templateUrl(liveId, rec.id);
  const preset = process.env.RECORDING_QUALITY === '1080p' ? EncodingOptionsPreset.H264_1080P_30 : EncodingOptionsPreset.H264_720P_30;
  try {
    const output = new EncodedFileOutput({ fileType: EncodedFileType.MP4, filepath: rec.objectKey, output: { case: 's3', value: new S3Upload(egressUploadTarget()) } });
    const info = await client.startRoomCompositeEgress(roomName(liveId), output, { layout: 'speaker', encodingOptions: preset, ...(custom ? { customBaseUrl: custom } : {}) });
    await prisma.liveRecording.update({ where: { id: rec.id }, data: { egressId: info.egressId, status: 'STARTING', egressStatus: info.status, lastEventAt: new Date() } });
    await event(rec.id, 'api', 'start_requested', { template: !!custom, part });
    await applyEgressInfo(info, 'api');
  } catch (error) {
    if (ambiguous(error)) {
      // LiveKit may have started it anyway: keep STARTING and let reconcile find it by its file path.
      await prisma.liveRecording.update({ where: { id: rec.id }, data: { status: 'STARTING', errorCode: 'start_unconfirmed', lastEventAt: new Date() } });
      await event(rec.id, 'api', 'start_unconfirmed', { error: safeError((error as Error)?.message) });
    } else {
      await prisma.liveRecording.update({ where: { id: rec.id }, data: { status: 'FAILED', errorCode: 'egress_start_rejected' } });
      await event(rec.id, 'api', 'start_rejected', { error: safeError((error as Error)?.message) });
      throw new RecordingError(502, 'رفض LiveKit بدء التسجيل؛ البث مستمر دون تسجيل');
    }
  }
  await audit(liveId, actorId, 'recording.start', { recordingId: rec.id, part });
  return prisma.liveRecording.findUniqueOrThrow({ where: { id: rec.id } });
}

export async function startRecording(actor: Actor, liveId: string, body: unknown) {
  if (!consume(CONTROL_RULE, actor.id).allowed) throw new RecordingError(429, 'طلبات كثيرة خلال وقت قصير');
  const raw = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  if (typeof raw.requestKey !== 'string' || !KEY.test(raw.requestKey)) throw new RecordingError(400, 'معرّف الطلب غير صالح');
  const session = await requireHost(actor, liveId);
  if (session.status !== 'live') throw new RecordingError(409, 'ابدأ البث أولاً ثم التسجيل');
  return view(await begin(liveId, session.course.id, session.instructorId, actor.id, raw.requestKey, 1));
}

async function requestStop(recordingId: string, reason: string) {
  const rec = await prisma.liveRecording.findUniqueOrThrow({ where: { id: recordingId } });
  // Already stopped, or a stop is already in progress: idempotent, nothing is sent to LiveKit again.
  if (!ACTIVE.includes(rec.status as (typeof ACTIVE)[number]) || (rec.status === 'STOPPING' && rec.stopRequestedAt)) return rec;
  await prisma.liveRecording.updateMany({ where: { id: rec.id, status: { in: [...ACTIVE] } }, data: { stopRequestedAt: rec.stopRequestedAt ?? new Date() } });
  if (rec.status === 'PENDING' && !rec.egressId) {
    await prisma.liveRecording.updateMany({ where: { id: rec.id, status: 'PENDING' }, data: { status: 'CANCELLED' } });
    return prisma.liveRecording.findUniqueOrThrow({ where: { id: rec.id } });
  }
  await advance(rec.id, 'STOPPING');
  const client = egressClient();
  if (client && rec.egressId) {
    try { await applyEgressInfo(await client.stopEgress(rec.egressId), 'api'); }
    catch (error) {
      // Already ended or unreachable: the real state is read back instead of guessed.
      await event(rec.id, 'api', 'stop_error', { reason, error: safeError((error as Error)?.message) });
      await reconcileOne(rec.id).catch(() => undefined);
    }
  }
  await event(rec.id, 'api', 'stop_requested', { reason });
  return prisma.liveRecording.findUniqueOrThrow({ where: { id: rec.id } });
}

export async function stopRecording(actor: Actor, liveId: string, body: unknown) {
  if (!consume(CONTROL_RULE, actor.id).allowed) throw new RecordingError(429, 'طلبات كثيرة خلال وقت قصير');
  await requireHost(actor, liveId);
  const raw = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const rec = await prisma.liveRecording.findFirst({ where: { id: typeof raw.recordingId === 'string' ? raw.recordingId : '', liveClassId: liveId } });
  if (!rec) throw new RecordingError(404, 'التسجيل غير موجود');
  const result = await requestStop(rec.id, 'host');
  await audit(liveId, actor.id, 'recording.stop', { recordingId: rec.id });
  return view(result);
}

/** Called when the class ends: every active recording is stopped (LiveKit would end it with the room too). */
export async function stopActiveRecordings(liveId: string, actorId: string) {
  const active = await prisma.liveRecording.findMany({ where: { liveClassId: liveId, status: { in: [...ACTIVE] } }, select: { id: true } });
  for (const r of active) {
    await requestStop(r.id, 'class_ended').catch(() => undefined);
    await audit(liveId, actorId, 'recording.stop', { recordingId: r.id, reason: 'class_ended' });
  }
  return active.length;
}

// ---------------------------------------------------------------- state machine

/** Moves forward only. Returns true when the status changed. */
async function advance(id: string, to: string, data: Prisma.LiveRecordingUpdateManyMutationInput = {}) {
  const allowedFrom = Object.keys(RANK).filter(s => !TERMINAL.has(s) && RANK[s] < RANK[to]);
  const r = await prisma.liveRecording.updateMany({ where: { id, status: { in: allowedFrom } }, data: { ...data, status: to, lastEventAt: new Date() } });
  return r.count > 0;
}

const nsDate = (ns: bigint | number | undefined) => (ns && Number(ns) > 0 ? new Date(Number(BigInt(ns) / BigInt(1_000_000))) : null);

/**
 * Applies LiveKit's view of an egress (webhook or API). Idempotent: an eventKey already seen is skipped,
 * and states never move backwards, so duplicated or out-of-order deliveries are harmless.
 */
export async function applyEgressInfo(info: EgressInfo, source: 'webhook' | 'api' | 'reconcile', eventKey?: string) {
  let rec = info.egressId ? await prisma.liveRecording.findUnique({ where: { egressId: info.egressId } }) : null;
  if (!rec) {
    // An unconfirmed start: match by the private file path this app chose.
    const text = JSON.stringify(info, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    const candidates = await prisma.liveRecording.findMany({ where: { egressId: null, status: { in: ['PENDING', 'STARTING', 'STOPPING'] }, liveClassId: info.roomName?.startsWith('live_') ? info.roomName.slice(5) : '__none__' } });
    rec = candidates.find(c => text.includes(c.objectKey)) ?? null;
    if (rec && info.egressId) await prisma.liveRecording.update({ where: { id: rec.id }, data: { egressId: info.egressId, errorCode: null } });
  }
  if (!rec) return null;
  if (eventKey) {
    try { await event(rec.id, source, `egress_${EgressStatus[info.status] ?? info.status}`, { status: info.status }, eventKey); }
    catch (error) { if ((error as { code?: string }).code === 'P2002') return rec.id; throw error; }
  }
  await prisma.liveRecording.update({ where: { id: rec.id }, data: { egressStatus: info.status } });
  switch (info.status) {
    case EgressStatus.EGRESS_STARTING:
      await advance(rec.id, 'STARTING');
      break;
    case EgressStatus.EGRESS_ACTIVE:
      await advance(rec.id, 'RECORDING', { startedAt: nsDate(info.startedAt) ?? new Date(), errorCode: null });
      // A stop was requested before LiveKit confirmed the start (e.g. the start reply was lost).
      if (rec.stopRequestedAt && rec.egressId) await egressClient()?.stopEgress(rec.egressId).catch(() => undefined);
      break;
    case EgressStatus.EGRESS_ENDING:
      await advance(rec.id, 'STOPPING');
      break;
    case EgressStatus.EGRESS_COMPLETE:
    case EgressStatus.EGRESS_LIMIT_REACHED: {
      const file = info.fileResults?.[0];
      const size = file ? Number(file.size) : 0;
      const durationMs = file ? Math.round(Number(file.duration) / 1_000_000) : 0;
      const endedAt = nsDate(info.endedAt) ?? new Date();
      if (!(size > 0 && durationMs > 0)) {
        // Never hand an empty or unmeasured file to processing as a valid recording.
        await advance(rec.id, 'FAILED', { errorCode: 'incomplete_file', endedAt });
        break;
      }
      const moved = await advance(rec.id, 'PROCESSING', { fileSize: BigInt(size), durationMs, endedAt, processingStatus: 'queued', nextAttemptAt: new Date(), startedAt: rec.startedAt ?? nsDate(info.startedAt) });
      if (moved && info.status === EgressStatus.EGRESS_LIMIT_REACHED) await continueLongClass(rec.id);
      break;
    }
    case EgressStatus.EGRESS_FAILED:
      await advance(rec.id, 'FAILED', { errorCode: 'egress_failed', endedAt: nsDate(info.endedAt) ?? new Date() });
      await event(rec.id, source, 'egress_error', { error: safeError(info.error), code: info.errorCode });
      break;
    case EgressStatus.EGRESS_ABORTED:
      await advance(rec.id, rec.stopRequestedAt ? 'CANCELLED' : 'FAILED', { errorCode: rec.stopRequestedAt ? null : 'egress_aborted', endedAt: nsDate(info.endedAt) ?? new Date() });
      break;
  }
  return rec.id;
}

/** LiveKit ended the file at its duration limit while the class goes on: record the next part. */
async function continueLongClass(recordingId: string) {
  const rec = await prisma.liveRecording.findUniqueOrThrow({ where: { id: recordingId }, include: { liveClass: { select: { status: true } } } });
  if (rec.liveClass.status !== 'live' || rec.stopRequestedAt) return null;
  if (rec.part >= 12) return null;
  try {
    return await begin(rec.liveClassId, rec.courseId, rec.instructorId, 'system', `${rec.id}-next`, rec.part + 1);
  } catch (error) {
    await event(rec.id, 'api', 'continuation_failed', { error: safeError((error as Error)?.message) });
    return null;
  }
}

// ---------------------------------------------------------------- reconcile

/** Reads the egress from LiveKit and applies it (after a lost webhook, a timeout or a restart). */
export async function reconcileOne(recordingId: string) {
  const client = egressClient();
  if (!client) return null;
  const rec = await prisma.liveRecording.findUniqueOrThrow({ where: { id: recordingId } });
  const list = rec.egressId ? await client.listEgress({ egressId: rec.egressId }) : await client.listEgress({ roomName: roomName(rec.liveClassId) });
  let applied = null;
  for (const info of list) applied = (await applyEgressInfo(info, 'reconcile')) ?? applied;
  if (!applied && !rec.egressId && Date.now() - rec.createdAt.getTime() > 5 * 60_000) {
    // The start was never confirmed and LiveKit knows nothing about it: it did not happen.
    await advance(rec.id, 'FAILED', { errorCode: 'start_not_confirmed' });
  }
  // Cost guard: a recording running past the configured maximum is stopped (not continued).
  const fresh = await prisma.liveRecording.findUniqueOrThrow({ where: { id: recordingId } });
  if (fresh.status === 'RECORDING' && fresh.startedAt && Date.now() - fresh.startedAt.getTime() > maxMinutes() * 60_000 && !fresh.stopRequestedAt) {
    await event(fresh.id, 'reconcile', 'max_duration');
    await requestStop(fresh.id, 'max_duration');
  }
  return applied;
}

/** Recordings whose LiveKit state may be stale (no event for 2 minutes). */
export async function reconcileStale(limit = 20) {
  const stale = await prisma.liveRecording.findMany({
    where: { status: { in: ['STARTING', 'RECORDING', 'STOPPING'] }, OR: [{ lastEventAt: null }, { lastEventAt: { lt: new Date(Date.now() - 2 * 60_000) } }] },
    select: { id: true }, take: limit, orderBy: { updatedAt: 'asc' },
  });
  let done = 0;
  for (const r of stale) { try { await reconcileOne(r.id); done++; } catch { /* next run */ } }
  return done;
}

// ---------------------------------------------------------------- read, markers, notice

type Row = Prisma.LiveRecordingGetPayload<object>;
export function view(r: Row) {
  return {
    id: r.id, part: r.part, status: r.status, processingStatus: r.processingStatus, errorCode: r.errorCode, visibility: r.visibility,
    startedAt: r.startedAt, endedAt: r.endedAt, durationMs: r.durationMs, fileSize: r.fileSize === null ? null : Number(r.fileSize),
    retryCount: r.retryCount, createdAt: r.createdAt, stopRequested: !!r.stopRequestedAt,
  };
}

/** Host: every recording of the class. Everyone else in the class: only whether recording is on. */
export async function recordingState(actor: Actor, liveId: string) {
  const { power } = await requireMember(actor, liveId);
  const rows = await prisma.liveRecording.findMany({ where: { liveClassId: liveId }, orderBy: { createdAt: 'desc' }, take: 20 });
  // A stale "starting" is checked against LiveKit when the host looks at it.
  if (power === 'host') for (const r of rows.filter(x => x.status === 'STARTING' && Date.now() - x.updatedAt.getTime() > 20_000)) await reconcileOne(r.id).catch(() => undefined);
  const fresh = power === 'host' ? await prisma.liveRecording.findMany({ where: { liveClassId: liveId }, orderBy: { createdAt: 'desc' }, take: 20 }) : rows;
  const live = fresh.find(r => r.status === 'RECORDING');
  const pending = fresh.find(r => r.status === 'STARTING' || r.status === 'PENDING');
  return {
    serverNow: new Date(), configured: !!egressClient(), setupMessage: egressClient() ? null : RECORDING_SETUP_MESSAGE,
    recording: live ? { since: live.startedAt } : null, starting: !!pending,
    ...(power === 'host' ? { recordings: fresh.map(view) } : {}),
  };
}

/** Timeline marker on the class's current recording (board page/stage, poll, quiz, question). Best effort. */
export async function markRecording(liveId: string, kind: 'page' | 'stage' | 'poll' | 'quiz' | 'question', refId: string | null, label: string | null) {
  try {
    const rec = await prisma.liveRecording.findFirst({ where: { liveClassId: liveId, status: 'RECORDING', startedAt: { not: null } }, orderBy: { createdAt: 'desc' } });
    if (!rec?.startedAt) return;
    await prisma.liveRecordingMarker.create({ data: { recordingId: rec.id, offsetMs: Math.max(0, Date.now() - rec.startedAt.getTime()), kind, refId, label: label?.slice(0, 120) ?? null } });
  } catch { /* markers never break the class */ }
}

/** A student confirms they saw the recording notice (audited; their media stays off until they do). */
export async function acknowledgeRecording(actor: Actor, liveId: string) {
  await requireMember(actor, liveId);
  const rec = await prisma.liveRecording.findFirst({ where: { liveClassId: liveId, status: { in: ['STARTING', 'RECORDING'] } }, select: { id: true } });
  if (!rec) return { acknowledged: false };
  await audit(liveId, actor.id, 'recording.notice_ack', { recordingId: rec.id });
  return { acknowledged: true };
}

export async function setVisibility(actor: Actor, liveId: string, body: unknown) {
  await requireHost(actor, liveId);
  const raw = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  if (raw.visibility !== 'course' && raw.visibility !== 'hidden') throw new RecordingError(400, 'قيمة غير صالحة');
  const r = await prisma.liveRecording.updateMany({ where: { id: String(raw.recordingId ?? ''), liveClassId: liveId }, data: { visibility: raw.visibility } });
  if (!r.count) throw new RecordingError(404, 'التسجيل غير موجود');
  await audit(liveId, actor.id, 'recording.visibility', { recordingId: raw.recordingId, visibility: raw.visibility });
  return { visibility: raw.visibility };
}

/** Host retries processing of a failed recording (the file is kept until it is safely in Bunny). */
export async function retryProcessing(actor: Actor, liveId: string, body: unknown) {
  await requireHost(actor, liveId);
  const id = String((body as Record<string, unknown> | null)?.recordingId ?? '');
  const rec = await prisma.liveRecording.findFirst({ where: { id, liveClassId: liveId } });
  if (!rec) throw new RecordingError(404, 'التسجيل غير موجود');
  if (!(rec.status === 'PROCESSING' || (rec.status === 'FAILED' && rec.fileSize !== null && rec.errorCode?.startsWith('processing')))) {
    throw new RecordingError(409, 'لا يمكن إعادة معالجة هذا التسجيل');
  }
  await prisma.liveRecording.update({ where: { id }, data: { status: 'PROCESSING', processingStatus: rec.bunnyVideoId ? 'uploading' : 'queued', retryCount: 0, nextAttemptAt: new Date(), lockedUntil: null, errorCode: null } });
  await audit(liveId, actor.id, 'recording.retry', { recordingId: id });
  return view(await prisma.liveRecording.findUniqueOrThrow({ where: { id } }));
}
