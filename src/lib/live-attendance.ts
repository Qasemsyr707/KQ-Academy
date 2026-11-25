import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { classroomAccess, roomService } from '@/lib/live-classroom';
import { managesLessonCourse } from '@/lib/lesson-playback';
import {
  NO_POLICY, STATUSES, buildIntervals, classify, parsePolicy, summarize,
  type AttendanceFact, type AttendanceKind, type AttendanceStatus, type Policy, type Summary, type Window,
} from '@/lib/attendance-model';

/**
 * KQ Classroom Pro — attendance engine.
 * Source of truth: LiveAttendanceEvent (server-time connection facts from signed LiveKit webhooks,
 * reconciliation against LiveKit and the class end). Intervals and summaries are derived from them under a
 * per-student lock, so redelivered, late or out-of-order events always converge to the same result.
 * A token being issued or a page being open is never attendance. Course progress and certificates are
 * never touched. No IP address, user agent or device data is stored.
 */

export class AttendanceError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}
type Actor = { id: string; role?: string | null };
const ID = /^[A-Za-z0-9_-]{1,200}$/;
const MAX_SKEW_MS = 24 * 3600_000;
const SEEN_BUCKET_MS = 5 * 60_000;
const ADJUSTABLE = new Set<string>(STATUSES);
export const RETENTION_DAYS = () => {
  const n = Number(process.env.ATTENDANCE_EVENT_RETENTION_DAYS);
  return Number.isInteger(n) && n >= 30 ? n : 730;
};

// ---------- recording facts ----------

type Fact = { liveClassId: string; userId: string; scope: string; kind: AttendanceKind; sid?: string | null; source: 'webhook' | 'reconcile' | 'system'; eventKey: string; occurredAt: Date };

const keyHash = (s: string) => createHash('sha256').update(s).digest('base64url').slice(0, 40);

/** Stores facts once (eventKey is unique) and rebuilds the affected students. Returns how many were new. */
export async function recordFacts(facts: Fact[]) {
  if (!facts.length) return 0;
  const { count } = await prisma.liveAttendanceEvent.createMany({
    data: facts.map(f => ({ liveClassId: f.liveClassId, userId: f.userId, scope: f.scope, kind: f.kind, participantSid: f.sid ?? null, source: f.source, eventKey: f.eventKey, occurredAt: f.occurredAt })),
    skipDuplicates: true,
  });
  const pairs = new Map(facts.map(f => [`${f.liveClassId}\u0000${f.userId}`, f]));
  for (const f of pairs.values()) await rebuild(f.liveClassId, f.userId);
  return count;
}

/** Maps a LiveKit room name to the class and the room inside it ("main" or a breakout room id). */
async function resolveRoom(name: string | undefined) {
  if (!name) return null;
  if (name.startsWith('live_')) {
    const id = name.slice(5);
    if (!ID.test(id)) return null;
    const c = await prisma.liveClass.findUnique({ where: { id }, select: { id: true } });
    return c ? { liveClassId: c.id, scope: 'main' } : null;
  }
  if (name.startsWith('bo_')) {
    const r = await prisma.breakoutRoom.findUnique({ where: { livekitRoom: name }, select: { id: true, liveClassId: true } });
    return r ? { liveClassId: r.liveClassId, scope: r.id } : null;
  }
  return null;
}

/** Only a real person with a seat in this class counts: never the recorder, an agent, SIP, or the host. */
function isPerson(kind: unknown) {
  return kind === undefined || kind === null || kind === 0 || kind === 'STANDARD';
}

type WebhookLike = {
  event?: string; id?: string; createdAt?: number | bigint | string;
  room?: { name?: string }; participant?: { identity?: string; sid?: string; kind?: unknown };
};
const KINDS: Record<string, AttendanceKind> = { participant_joined: 'join', participant_left: 'leave', participant_connection_aborted: 'abort', room_finished: 'room_finished' };

/** Applies one signed LiveKit webhook to attendance. Idempotent: a redelivery is a no-op. */
export async function attendanceFromWebhook(event: WebhookLike, now = Date.now()) {
  const kind = event.event ? KINDS[event.event] : undefined;
  if (!kind) return 0;
  const where = await resolveRoom(event.room?.name);
  if (!where) return 0;
  const created = Number(event.createdAt) * 1000;
  // LiveKit's server time; ours if it is missing or implausible. Never a browser clock.
  const occurredAt = new Date(Number.isFinite(created) && created > 0 && Math.abs(created - now) < MAX_SKEW_MS ? created : now);
  const base = event.id ? `lk:${event.id}` : `lk:${keyHash(`${event.event}|${event.room?.name}|${event.participant?.identity}|${event.participant?.sid}|${event.createdAt}`)}`;
  if (kind === 'room_finished') {
    const open = await prisma.liveAttendanceInterval.findMany({ where: { liveClassId: where.liveClassId, scope: where.scope, leftAt: null }, select: { userId: true } });
    return recordFacts(open.map(o => ({ ...where, userId: o.userId, kind, source: 'webhook' as const, eventKey: `${base}:${o.userId}`.slice(0, 190), occurredAt })));
  }
  const identity = event.participant?.identity;
  if (!identity || !ID.test(identity) || !isPerson(event.participant?.kind)) return 0;
  const seat = await prisma.liveClassParticipant.findUnique({ where: { liveClassId_userId: { liveClassId: where.liveClassId, userId: identity } }, select: { id: true } });
  if (!seat) return 0;
  const sid = typeof event.participant?.sid === 'string' ? event.participant.sid.slice(0, 64) : null;
  return recordFacts([{ ...where, userId: identity, kind, sid, source: 'webhook', eventKey: base.slice(0, 190), occurredAt }]);
}

// ---------- derivation ----------

export function windowOf(c: { startedAt: Date | null; endedAt: Date | null; status: string }): Window {
  return { start: c.startedAt?.getTime() ?? null, end: c.status === 'live' || c.status === 'upcoming' ? null : (c.endedAt?.getTime() ?? null) };
}

/** Rebuilds one student's intervals and summary from the stored facts (under a per-student lock). */
export async function rebuild(liveClassId: string, userId: string, now = Date.now()) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`att:${liveClassId}:${userId}`}))`;
    const c = await tx.liveClass.findUnique({ where: { id: liveClassId }, select: { startedAt: true, endedAt: true, status: true, courseId: true } });
    if (!c) return null;
    // Past the retention window the raw facts may be gone: the stored summary is the record, keep it.
    if (c.endedAt && now - c.endedAt.getTime() > RETENTION_DAYS() * 86400_000) return null;
    const events = await tx.liveAttendanceEvent.findMany({ where: { liveClassId, userId }, orderBy: { occurredAt: 'asc' } });
    const intervals = buildIntervals(events.map(e => ({ kind: e.kind as AttendanceKind, scope: e.scope, sid: e.participantSid, at: e.occurredAt.getTime() } satisfies AttendanceFact)));
    const policy = await effectivePolicy(liveClassId, c.courseId, tx);
    const s = summarize(intervals, windowOf(c), policy.graceSec, now);
    const data = summaryData(s, now);
    await tx.liveAttendanceSession.upsert({ where: { liveClassId_userId: { liveClassId, userId } }, create: { liveClassId, userId, ...data }, update: data });
    await tx.liveAttendanceInterval.deleteMany({ where: { liveClassId, userId } });
    if (intervals.length) await tx.liveAttendanceInterval.createMany({ data: intervals.map(iv => ({
      liveClassId, userId, scope: iv.scope, joinedAt: new Date(iv.start), leftAt: iv.end === null ? null : new Date(iv.end), endReason: iv.endReason, certainty: iv.certainty,
    })) });
    return s;
  }, { timeout: 20_000 });
}

function summaryData(s: Summary, now: number) {
  return {
    firstJoinAt: s.firstJoinAt === null ? null : new Date(s.firstJoinAt), lastLeaveAt: s.lastLeaveAt === null ? null : new Date(s.lastLeaveAt),
    connected: s.connected, totalSec: s.totalSec, mainSec: s.mainSec, breakoutSec: s.breakoutSec, bridgedSec: s.bridgedSec,
    estimatedSec: s.estimatedSec, unknownSec: s.unknownSec, disconnects: s.disconnects, reconnects: s.reconnects, rooms: s.rooms as Prisma.InputJsonValue, computedAt: new Date(now),
  };
}

// ---------- policy ----------

type Db = Prisma.TransactionClient | typeof prisma;
const policyOf = (row: { minPercent: number | null; absentBelowPercent: number | null; lateAfterSec: number | null; earlyLeaveSec: number | null; graceSec: number }): Policy =>
  ({ minPercent: row.minPercent, absentBelowPercent: row.absentBelowPercent, lateAfterSec: row.lateAfterSec, earlyLeaveSec: row.earlyLeaveSec, graceSec: row.graceSec });

/** The class's own policy, else the course's, else none (no thresholds are invented). */
export async function effectivePolicy(liveClassId: string, courseId: string, db: Db = prisma): Promise<Policy & { source: 'class' | 'course' | 'none' }> {
  const rows = await db.liveAttendancePolicy.findMany({ where: { scopeKey: { in: [`class:${liveClassId}`, `course:${courseId}`] } } });
  const own = rows.find(r => r.scopeKey.startsWith('class:'));
  const course = rows.find(r => r.scopeKey.startsWith('course:'));
  if (own) return { ...policyOf(own), source: 'class' };
  if (course) return { ...policyOf(course), source: 'course' };
  return { ...NO_POLICY, source: 'none' };
}

async function audit(liveClassId: string, actorId: string, action: string, targetUserId: string | null, detail: object) {
  await prisma.liveClassAuditLog.create({ data: { liveClassId, actorId, action, targetUserId, detail: detail as Prisma.InputJsonValue } });
}

/** Host-only: the class session and the actor's power over it. */
async function requireClassHost(actor: Actor, liveClassId: string) {
  let access;
  try { access = await classroomAccess(actor, liveClassId); }
  catch (e) { const x = e as { status?: number; message?: string }; throw new AttendanceError(x.status ?? 400, x.message ?? 'الجلسة غير صالحة'); }
  if (access.power !== 'host') throw new AttendanceError(403, 'تقارير الحضور متاحة لمدرّس الحصة والإدارة فقط');
  const c = await prisma.liveClass.findUnique({ where: { id: liveClassId }, select: { id: true, title: true, courseId: true, status: true, startedAt: true, endedAt: true, scheduledAt: true, course: { select: { title: true, instructorId: true } } } });
  return c!;
}

async function requireCourseManager(actor: Actor, courseId: string) {
  if (!ID.test(courseId)) throw new AttendanceError(400, 'الكورس غير صالح');
  const course = await prisma.course.findUnique({ where: { id: courseId }, select: { id: true, title: true, instructorId: true } });
  if (!course) throw new AttendanceError(404, 'الكورس غير موجود');
  if (!(await managesLessonCourse(course, { id: actor.id, role: actor.role ?? undefined }))) throw new AttendanceError(403, 'تقارير الحضور متاحة لمدرّس الكورس والإدارة فقط');
  return course;
}

/** Sets (or clears with null) the policy of one class or a whole course. Recorded in the audit log. */
export async function setPolicy(actor: Actor, target: { liveClassId?: string; courseId?: string }, raw: unknown) {
  let scopeKey: string; let auditClass: string | null = null;
  if (target.liveClassId) { const c = await requireClassHost(actor, target.liveClassId); scopeKey = `class:${c.id}`; auditClass = c.id; }
  else if (target.courseId) { const c = await requireCourseManager(actor, target.courseId); scopeKey = `course:${c.id}`; }
  else throw new AttendanceError(400, 'النطاق غير صالح');
  if (raw === null) { await prisma.liveAttendancePolicy.deleteMany({ where: { scopeKey } }); }
  else {
    const p = parsePolicy(raw);
    if (!p) throw new AttendanceError(400, 'إعدادات الحضور غير صالحة');
    const data = { ...p, updatedBy: actor.id };
    await prisma.liveAttendancePolicy.upsert({ where: { scopeKey }, create: { scopeKey, liveClassId: target.liveClassId ?? null, courseId: target.courseId ?? null, ...data }, update: data });
  }
  if (auditClass) await audit(auditClass, actor.id, 'attendance_policy', null, { policy: raw as object });
  return { ok: true };
}

// ---------- class end, finalisation, corrections ----------

/** Closes every open interval at the class end and freezes the results under the policy in force. */
export async function closeClassAttendance(liveClassId: string, actorId = 'system', now = Date.now()) {
  const c = await prisma.liveClass.findUnique({ where: { id: liveClassId }, select: { endedAt: true, status: true } });
  if (!c || c.status === 'live' || c.status === 'upcoming') return 0;
  const at = c.endedAt ?? new Date(now);
  const users = await prisma.liveAttendanceSession.findMany({ where: { liveClassId }, select: { userId: true } });
  const extra = await prisma.liveAttendanceEvent.findMany({ where: { liveClassId }, distinct: ['userId'], select: { userId: true } });
  const all = [...new Set([...users, ...extra].map(u => u.userId))];
  // recordFacts rebuilds every listed student, also when the end event was already stored.
  await recordFacts(all.map(userId => ({ liveClassId, userId, scope: 'main', kind: 'class_ended' as const, source: 'system' as const, eventKey: `sys:end:${liveClassId}:${userId}`.slice(0, 190), occurredAt: at })));
  return finalize(liveClassId, actorId, false, now);
}

/** Freezes status + percent + the policy used. `force` (host "recompute") re-applies today's policy, audited. */
export async function finalize(liveClassId: string, actorId: string, force: boolean, now = Date.now()) {
  const c = await prisma.liveClass.findUnique({ where: { id: liveClassId }, select: { id: true, courseId: true, startedAt: true, endedAt: true, status: true } });
  if (!c) return 0;
  const policy = await effectivePolicy(c.id, c.courseId);
  // Every enrolled student and every seat gets a row, so absences are part of the frozen record.
  const [enrolled, seats, assistants] = await Promise.all([
    prisma.enrollment.findMany({ where: { courseId: c.courseId }, select: { userId: true } }),
    prisma.liveClassParticipant.findMany({ where: { liveClassId, role: 'student' }, select: { userId: true } }),
    prisma.liveClassParticipant.findMany({ where: { liveClassId, role: 'assistant' }, select: { userId: true } }),
  ]);
  const staff = new Set(assistants.map(a => a.userId)); // assistants help run the class; they are not graded on it
  for (const userId of new Set([...enrolled, ...seats].map(x => x.userId))) {
    if (staff.has(userId)) continue;
    await prisma.liveAttendanceSession.upsert({ where: { liveClassId_userId: { liveClassId, userId } }, create: { liveClassId, userId }, update: {} });
  }
  const rows = await prisma.liveAttendanceSession.findMany({ where: { liveClassId, ...(force ? {} : { finalizedAt: null }) } });
  const w = windowOf(c);
  for (const r of rows) {
    const { status, percent } = classify(summaryOf(r), policy, w, now);
    await prisma.liveAttendanceSession.update({ where: { id: r.id }, data: { finalStatus: status, finalPercent: percent, finalPolicy: policy as unknown as Prisma.InputJsonValue, finalizedAt: new Date(now) } });
  }
  if (force) await audit(liveClassId, actorId, 'attendance_recompute', null, { policy, rows: rows.length });
  return rows.length;
}

export function summaryOf(r: { firstJoinAt: Date | null; lastLeaveAt: Date | null; connected: boolean; totalSec: number; mainSec: number; breakoutSec: number; bridgedSec: number; estimatedSec: number; unknownSec?: number; disconnects: number; reconnects: number; rooms: unknown }): Summary {
  return { firstJoinAt: r.firstJoinAt?.getTime() ?? null, lastLeaveAt: r.lastLeaveAt?.getTime() ?? null, connected: r.connected, totalSec: r.totalSec, mainSec: r.mainSec,
    breakoutSec: r.breakoutSec, bridgedSec: r.bridgedSec, estimatedSec: r.estimatedSec, unknownSec: r.unknownSec ?? 0, disconnects: r.disconnects, reconnects: r.reconnects,
    rooms: Array.isArray(r.rooms) ? r.rooms as Summary['rooms'] : [] };
}

/** Instructor correction: never edits history, adds a reasoned, audited override. */
export async function adjustAttendance(actor: Actor, liveClassId: string, raw: unknown) {
  const c = await requireClassHost(actor, liveClassId);
  const b = (raw ?? {}) as { userId?: unknown; status?: unknown; reason?: unknown };
  if (typeof b.userId !== 'string' || !ID.test(b.userId)) throw new AttendanceError(400, 'الطالب غير صالح');
  if (typeof b.status !== 'string' || !ADJUSTABLE.has(b.status)) throw new AttendanceError(400, 'الحالة غير صالحة');
  const reason = typeof b.reason === 'string' ? b.reason.replace(/\s+/g, ' ').trim() : '';
  if (reason.length < 5 || reason.length > 500) throw new AttendanceError(400, 'اكتب سبب التعديل (5 أحرف على الأقل)');
  const userId = b.userId; const status = b.status;
  const related = await prisma.enrollment.findUnique({ where: { userId_courseId: { userId, courseId: c.courseId } }, select: { id: true } })
    ?? await prisma.liveClassParticipant.findUnique({ where: { liveClassId_userId: { liveClassId, userId } }, select: { id: true } });
  if (!related) throw new AttendanceError(404, 'الطالب ليس من هذه الحصة');
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`att:${liveClassId}:${userId}`}))`;
    const s = await tx.liveAttendanceSession.upsert({ where: { liveClassId_userId: { liveClassId, userId } }, create: { liveClassId, userId }, update: {} });
    await tx.liveAttendanceAdjustment.create({ data: { liveClassId, userId, actorId: actor.id, previousStatus: s.overrideStatus ?? s.finalStatus, newStatus: status, reason } });
    await tx.liveAttendanceSession.update({ where: { id: s.id }, data: { overrideStatus: status } });
  });
  await audit(liveClassId, actor.id, 'attendance_adjust', userId, { status });
  return { ok: true };
}

// ---------- reconciliation (scheduled; never a timer inside Next.js) ----------

/**
 * One reconciliation pass, guarded by a database try-lock so overlapping scheduler ticks never run twice.
 * - ended classes with intervals still open are closed at their end time;
 * - live classes are compared with LiveKit's participant list (when configured): a missing person's open
 *   interval is closed at the last proven instant (estimated), a present person without one is "seen";
 * - raw events past the retention window are deleted (summaries and corrections are kept).
 * State lives in PostgreSQL only, so a restart loses nothing.
 */
export async function reconcileAttendance(now = Date.now()) {
  const result = { skipped: false, closed: 0, seen: 0, missing: 0, pruned: 0 };
  const got = await prisma.$queryRaw<{ ok: boolean }[]>`SELECT pg_try_advisory_lock(hashtext('att:reconcile')) AS ok`;
  if (!got[0]?.ok) return { ...result, skipped: true };
  try {
    const stale = await prisma.liveAttendanceInterval.findMany({ where: { leftAt: null, session: { liveClass: { status: { in: ['ended', 'cancelled'] } } } }, distinct: ['liveClassId'], select: { liveClassId: true } });
    for (const s of stale) { await closeClassAttendance(s.liveClassId, 'system', now); result.closed++; }
    const unfinalized = await prisma.liveClass.findMany({ where: { status: 'ended', attendance: { some: { finalizedAt: null } } }, select: { id: true }, take: 20 });
    for (const c of unfinalized) await finalize(c.id, 'system', false, now);

    const svc = roomService();
    if (svc) {
      const live = await prisma.liveClass.findMany({ where: { status: 'live' }, select: { id: true }, take: 200 });
      for (const c of live) {
        const rooms = [{ name: `live_${c.id}`, scope: 'main' }, ...(await prisma.breakoutRoom.findMany({ where: { liveClassId: c.id, status: 'OPEN' }, select: { id: true, livekitRoom: true } })).map(r => ({ name: r.livekitRoom, scope: r.id }))];
        for (const room of rooms) {
          let present: { identity: string; sid?: string; kind?: unknown }[];
          try { present = await withTimeout(svc.listParticipants(room.name), 10_000); }
          catch (e) { const x = e as { status?: number; code?: string }; if (x?.status === 404 || x?.code === 'not_found') present = []; else continue; } // unknown: decide nothing
          const people = new Map(present.filter(p => ID.test(p.identity) && isPerson(p.kind)).map(p => [p.identity, p]));
          const open = await prisma.liveAttendanceInterval.findMany({ where: { liveClassId: c.id, scope: room.scope, leftAt: null }, select: { userId: true, joinedAt: true } });
          const facts: Fact[] = [];
          for (const o of open) if (!people.has(o.userId)) {
            facts.push({ liveClassId: c.id, userId: o.userId, scope: room.scope, kind: 'missing', source: 'reconcile', eventKey: `rc:miss:${keyHash(`${c.id}|${room.scope}|${o.userId}|${o.joinedAt.getTime()}`)}`, occurredAt: new Date(now) });
            result.missing++;
          }
          if (people.size) {
            const seats = new Set((await prisma.liveClassParticipant.findMany({ where: { liveClassId: c.id, userId: { in: [...people.keys()] } }, select: { userId: true } })).map(s => s.userId));
            const bucket = Math.floor(now / SEEN_BUCKET_MS);
            for (const [identity, p] of people) if (seats.has(identity)) {
              facts.push({ liveClassId: c.id, userId: identity, scope: room.scope, kind: 'seen', sid: typeof p.sid === 'string' ? p.sid.slice(0, 64) : null, source: 'reconcile', eventKey: `rc:seen:${keyHash(`${c.id}|${room.scope}|${identity}|${bucket}`)}`, occurredAt: new Date(now) });
              result.seen++;
            }
          }
          await recordFacts(facts);
        }
      }
    }
    const cutoff = new Date(now - RETENTION_DAYS() * 86400_000);
    const old = await prisma.liveClass.findMany({ where: { status: { in: ['ended', 'cancelled'] }, endedAt: { lt: cutoff }, attendanceEvents: { some: {} } }, select: { id: true }, take: 50 });
    for (const c of old) {
      result.pruned += (await prisma.liveAttendanceEvent.deleteMany({ where: { liveClassId: c.id } })).count;
      await prisma.liveAttendanceInterval.deleteMany({ where: { liveClassId: c.id } });
    }
    return result;
  } finally {
    await prisma.$queryRaw`SELECT pg_advisory_unlock(hashtext('att:reconcile'))`.catch(() => undefined);
  }
}

/** A hung LiveKit call must not stall the scheduled pass: after `ms` it counts as "unknown". */
function withTimeout<T>(promise: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); })]).finally(() => clearTimeout(timer));
}

// ---------- reports ----------

export type Row = {
  userId: string; name: string; status: AttendanceStatus; provisional: boolean; corrected: boolean; percent: number;
  firstJoinAt: string | null; lastLeaveAt: string | null; connected: boolean; totalSec: number; mainSec: number; breakoutSec: number;
  bridgedSec: number; estimatedSec: number; unknownSec: number; disconnects: number; reconnects: number; rooms: { scope: string; name: string; sec: number }[];
  polls: number; quizzes: { title: string; score: number | null; total: number | null }[]; questions: number; qaVotes: number; help: number;
};

async function activityByUser(liveClassId: string) {
  const [votes, attempts, questions, qaVotes, help] = await Promise.all([
    prisma.livePollVote.groupBy({ by: ['userId'], where: { poll: { liveClassId } }, _count: { _all: true } }),
    prisma.liveQuizAttempt.findMany({ where: { quiz: { liveClassId }, submittedAt: { not: null } }, select: { userId: true, score: true, total: true, quiz: { select: { id: true, title: true } } }, orderBy: { attemptNo: 'asc' } }),
    prisma.liveQuestion.groupBy({ by: ['userId'], where: { liveClassId }, _count: { _all: true } }),
    prisma.liveQuestionVote.groupBy({ by: ['userId'], where: { question: { liveClassId } }, _count: { _all: true } }),
    prisma.breakoutHelpRequest.groupBy({ by: ['userId'], where: { session: { liveClassId } }, _count: { _all: true } }),
  ]);
  const count = (list: { userId: string; _count: { _all: number } }[]) => new Map(list.map(x => [x.userId, x._count._all]));
  // Best submitted attempt per quiz per student.
  const quiz = new Map<string, Map<string, { title: string; score: number | null; total: number | null }>>();
  for (const a of attempts) {
    const m = quiz.get(a.userId) ?? new Map(); quiz.set(a.userId, m);
    const prev = m.get(a.quiz.id);
    if (!prev || (a.score ?? -1) > (prev.score ?? -1)) m.set(a.quiz.id, { title: a.quiz.title, score: a.score, total: a.total });
  }
  return { votes: count(votes), quiz, questions: count(questions), qaVotes: count(qaVotes), help: count(help) };
}

/** Effective status: a correction wins, then the frozen result, then today's provisional result. */
function statusOf(r: { overrideStatus: string | null; finalStatus: string | null; finalPercent: number | null }, live: { status: AttendanceStatus; percent: number }) {
  if (r.overrideStatus) return { status: r.overrideStatus as AttendanceStatus, provisional: false, corrected: true, percent: r.finalPercent ?? live.percent };
  if (r.finalStatus) return { status: r.finalStatus as AttendanceStatus, provisional: false, corrected: false, percent: r.finalPercent ?? live.percent };
  return { ...live, provisional: true, corrected: false };
}

async function classRows(c: { id: string; courseId: string; startedAt: Date | null; endedAt: Date | null; status: string }, now: number) {
  const policy = await effectivePolicy(c.id, c.courseId);
  const [enrolled, seats, sessions, act, rooms] = await Promise.all([
    prisma.enrollment.findMany({ where: { courseId: c.courseId }, select: { userId: true } }),
    prisma.liveClassParticipant.findMany({ where: { liveClassId: c.id, role: 'student' }, select: { userId: true } }),
    prisma.liveAttendanceSession.findMany({ where: { liveClassId: c.id } }),
    activityByUser(c.id),
    prisma.breakoutRoom.findMany({ where: { liveClassId: c.id }, select: { id: true, name: true } }),
  ]);
  const roomName = new Map(rooms.map(r => [r.id, r.name]));
  const bySession = new Map(sessions.map(s => [s.userId, s]));
  // Students only: enrolled or seated as student. Hosts, assistants and system participants are not counted.
  const assistants = new Set((await prisma.liveClassParticipant.findMany({ where: { liveClassId: c.id, role: 'assistant' }, select: { userId: true } })).map(x => x.userId));
  const ids = [...new Set([...enrolled, ...seats].map(x => x.userId))].filter(id => !assistants.has(id));
  const users = new Map((await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map(u => [u.id, u.name || 'طالب']));
  const w = windowOf(c);
  const rows: Row[] = ids.map(userId => {
    const s = bySession.get(userId);
    const summary = s ? summaryOf(s) : summarize([], w, policy.graceSec, now);
    const eff = statusOf(s ?? { overrideStatus: null, finalStatus: null, finalPercent: null }, classify(summary, policy, w, now));
    return {
      userId, name: users.get(userId) ?? 'طالب', ...eff,
      firstJoinAt: summary.firstJoinAt ? new Date(summary.firstJoinAt).toISOString() : null, lastLeaveAt: summary.lastLeaveAt ? new Date(summary.lastLeaveAt).toISOString() : null,
      connected: summary.connected, totalSec: summary.totalSec, mainSec: summary.mainSec, breakoutSec: summary.breakoutSec, bridgedSec: summary.bridgedSec,
      estimatedSec: summary.estimatedSec, unknownSec: summary.unknownSec, disconnects: summary.disconnects, reconnects: summary.reconnects,
      rooms: summary.rooms.map(r => ({ ...r, name: r.scope === 'main' ? 'الفصل الرئيسي' : roomName.get(r.scope) ?? 'مجموعة' })),
      polls: act.votes.get(userId) ?? 0, quizzes: [...(act.quiz.get(userId)?.values() ?? [])], questions: act.questions.get(userId) ?? 0,
      qaVotes: act.qaVotes.get(userId) ?? 0, help: act.help.get(userId) ?? 0,
    };
  });
  rows.sort((a, b) => a.name.localeCompare(b.name, 'ar'));
  return { policy, rows };
}

/** Full class report for the host (dashboard, exports). Every number comes from the database. */
export async function classAttendance(actor: Actor, liveClassId: string, now = Date.now()) {
  const c = await requireClassHost(actor, liveClassId);
  const { policy, rows } = await classRows(c, now);
  const w = windowOf(c);
  const attended = rows.filter(r => r.totalSec > 0);
  const [polls, quizzes, questionCount, breakouts] = await Promise.all([
    prisma.livePoll.findMany({ where: { liveClassId }, select: { id: true, question: true, _count: { select: { votes: true } } }, orderBy: { createdAt: 'asc' } }),
    prisma.liveQuiz.findMany({ where: { liveClassId }, select: { id: true, title: true, status: true, attempts: { where: { submittedAt: { not: null } }, select: { userId: true, score: true, total: true } } }, orderBy: { createdAt: 'asc' } }),
    prisma.liveQuestion.count({ where: { liveClassId } }),
    breakoutAnalytics(liveClassId),
  ]);
  const count = (s: string) => rows.filter(r => r.status === s).length;
  const participants = rows.filter(r => r.polls + r.quizzes.length + r.questions + r.qaVotes > 0).length;
  return {
    liveClass: { id: c.id, title: c.title, courseId: c.courseId, courseTitle: c.course.title, status: c.status, startedAt: c.startedAt, endedAt: c.endedAt, scheduledAt: c.scheduledAt },
    durationSec: w.start === null ? 0 : Math.round(((w.end ?? now) - w.start) / 1000),
    policy, finalized: rows.length > 0 && rows.every(r => !r.provisional),
    summary: {
      registered: rows.length, connectedNow: rows.filter(r => r.connected).length,
      present: rows.length - count('absent'), absent: count('absent'), late: count('late'), partial: count('partial'), leftEarly: count('left_early'), needsReview: count('needs_review'),
      averageSec: attended.length ? Math.round(attended.reduce((s, r) => s + r.totalSec, 0) / attended.length) : 0,
      disconnects: rows.reduce((s, r) => s + r.disconnects, 0), activityParticipants: participants, questions: questionCount,
      help: rows.reduce((s, r) => s + r.help, 0),
    },
    polls: polls.map(p => ({ id: p.id, question: p.question, votes: p._count.votes })),
    quizzes: quizzes.map(q => {
      const best = new Map<string, number>();
      for (const a of q.attempts) if (a.total) best.set(a.userId, Math.max(best.get(a.userId) ?? 0, (a.score ?? 0) / a.total));
      const scores = [...best.values()];
      return { id: q.id, title: q.title, status: q.status, students: best.size, averagePercent: scores.length ? Math.round((scores.reduce((s, x) => s + x, 0) / scores.length) * 1000) / 10 : null };
    }),
    rows, breakouts,
  };
}

/** Raw intervals of one student in one class (host only): "connection details". */
export async function studentIntervals(actor: Actor, liveClassId: string, userId: string) {
  await requireClassHost(actor, liveClassId);
  if (!ID.test(userId)) throw new AttendanceError(400, 'الطالب غير صالح');
  const [intervals, adjustments, rooms] = await Promise.all([
    prisma.liveAttendanceInterval.findMany({ where: { liveClassId, userId }, orderBy: { joinedAt: 'asc' } }),
    prisma.liveAttendanceAdjustment.findMany({ where: { liveClassId, userId }, orderBy: { createdAt: 'asc' } }),
    prisma.breakoutRoom.findMany({ where: { liveClassId }, select: { id: true, name: true } }),
  ]);
  const names = new Map(rooms.map(r => [r.id, r.name]));
  const actors = new Map((await prisma.user.findMany({ where: { id: { in: adjustments.map(a => a.actorId) } }, select: { id: true, name: true } })).map(u => [u.id, u.name]));
  return {
    intervals: intervals.map(i => ({ room: i.scope === 'main' ? 'الفصل الرئيسي' : names.get(i.scope) ?? 'مجموعة', joinedAt: i.joinedAt, leftAt: i.leftAt, endReason: i.endReason, certainty: i.certainty })),
    adjustments: adjustments.map(a => ({ at: a.createdAt, by: actors.get(a.actorId) ?? 'مدرّس', previousStatus: a.previousStatus, newStatus: a.newStatus, reason: a.reason })),
  };
}

/** Group participation (no chat content is ever read here). */
export async function breakoutAnalytics(liveClassId: string) {
  const sessions = await prisma.breakoutSession.findMany({ where: { liveClassId }, orderBy: { createdAt: 'asc' },
    include: { rooms: { orderBy: { position: 'asc' }, include: { assignments: { select: { userId: true } } } }, events: { orderBy: { createdAt: 'asc' }, select: { type: true, userId: true, fromRoomId: true, toRoomId: true, createdAt: true } }, help: { select: { roomId: true, status: true } } } });
  if (!sessions.length) return [];
  const intervals = await prisma.liveAttendanceInterval.findMany({ where: { liveClassId, scope: { not: 'main' } }, select: { userId: true, scope: true, joinedAt: true, leftAt: true } });
  const ids = new Set<string>([...intervals.map(i => i.userId), ...sessions.flatMap(s => [...s.rooms.flatMap(r => r.assignments.map(a => a.userId)), ...s.events.map(e => e.userId).filter((x): x is string => !!x)])]);
  const names = new Map((await prisma.user.findMany({ where: { id: { in: [...ids] } }, select: { id: true, name: true } })).map(u => [u.id, u.name || 'طالب']));
  const now = Date.now();
  return sessions.map(s => {
    const roomNames = new Map(s.rooms.map(r => [r.id, r.name]));
    return {
      id: s.id, status: s.status, startedAt: s.startedAt, closedAt: s.closedAt, closeReason: s.closeReason, plannedSec: s.durationSec,
      actualSec: s.startedAt ? Math.round(((s.closedAt ?? new Date(now)).getTime() - s.startedAt.getTime()) / 1000) : 0,
      completed: s.closeReason === 'timer', earlyClose: !!s.closedAt && s.closeReason !== 'timer' && s.closeReason !== null,
      rooms: s.rooms.map(r => {
        const own = intervals.filter(i => i.scope === r.id);
        const users = new Set([...r.assignments.map(a => a.userId), ...own.map(i => i.userId)]);
        return {
          id: r.id, name: r.name, status: r.status,
          members: [...users].map(u => {
            const ranges = own.filter(i => i.userId === u).map(i => ({ start: i.joinedAt.getTime(), end: (i.leftAt ?? new Date(now)).getTime(), scope: r.id }));
            return { userId: u, name: names.get(u) ?? 'طالب', assigned: r.assignments.some(a => a.userId === u), sec: Math.round(unionMs(ranges) / 1000) };
          }),
          help: s.help.filter(h => h.roomId === r.id).length,
        };
      }),
      events: s.events.map(e => ({ type: e.type, at: e.createdAt, user: e.userId ? names.get(e.userId) ?? 'طالب' : null,
        from: e.fromRoomId ? roomNames.get(e.fromRoomId) ?? null : null, to: e.toRoomId ? roomNames.get(e.toRoomId) ?? null : null })),
    };
  });
}
function unionMs(ranges: { start: number; end: number }[]) {
  let sum = 0; let end = -Infinity;
  for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
    if (r.end <= end) continue;
    sum += r.end - Math.max(r.start, end); end = r.end;
  }
  return sum;
}

/**
 * The attendance part of classRows for MANY classes at once: one query per table for the whole course
 * (enrolments, seats, sessions, policies, names) instead of ~12 per class. Same rules: students only
 * (assistants excluded per class), correction > frozen result > provisional status under the class policy.
 */
async function courseRows<C extends { id: string; courseId: string; startedAt: Date | null; endedAt: Date | null; status: string }>(courseId: string, classes: C[], now: number) {
  const ids = classes.map(c => c.id);
  const [enrolled, seats, sessions, policies] = await Promise.all([
    prisma.enrollment.findMany({ where: { courseId }, select: { userId: true } }),
    prisma.liveClassParticipant.findMany({ where: { liveClassId: { in: ids }, role: { in: ['student', 'assistant'] } }, select: { liveClassId: true, userId: true, role: true } }),
    prisma.liveAttendanceSession.findMany({ where: { liveClassId: { in: ids } } }),
    prisma.liveAttendancePolicy.findMany({ where: { scopeKey: { in: [`course:${courseId}`, ...ids.map(id => `class:${id}`)] } } }),
  ]);
  const coursePolicy = policies.find(x => x.scopeKey === `course:${courseId}`);
  const allIds = [...new Set([...enrolled.map(e => e.userId), ...seats.map(s => s.userId)])];
  const users = new Map((await prisma.user.findMany({ where: { id: { in: allIds } }, select: { id: true, name: true } })).map(u => [u.id, u.name || 'طالب']));
  return classes.map(c => {
    const own = policies.find(x => x.scopeKey === `class:${c.id}`);
    const policy = own ? { ...policyOf(own), source: 'class' as const } : coursePolicy ? { ...policyOf(coursePolicy), source: 'course' as const } : { ...NO_POLICY, source: 'none' as const };
    const classSeats = seats.filter(s => s.liveClassId === c.id);
    const assistants = new Set(classSeats.filter(s => s.role === 'assistant').map(s => s.userId));
    const bySession = new Map(sessions.filter(s => s.liveClassId === c.id).map(s => [s.userId, s]));
    const w = windowOf(c);
    const rows = [...new Set([...enrolled.map(e => e.userId), ...classSeats.filter(s => s.role === 'student').map(s => s.userId)])]
      .filter(id => !assistants.has(id)).map(userId => {
        const s = bySession.get(userId);
        const summary = s ? summaryOf(s) : summarize([], w, policy.graceSec, now);
        const eff = statusOf(s ?? { overrideStatus: null, finalStatus: null, finalPercent: null }, classify(summary, policy, w, now));
        return { userId, name: users.get(userId) ?? 'طالب', status: eff.status, percent: eff.percent, totalSec: summary.totalSec };
      });
    return { c, policy, rows };
  });
}

/** Course-wide report: every class × every enrolled student. */
export async function courseAttendance(actor: Actor, courseId: string, now = Date.now()) {
  const course = await requireCourseManager(actor, courseId);
  const classes = await prisma.liveClass.findMany({ where: { courseId, status: { in: ['live', 'ended'] } }, orderBy: { scheduledAt: 'asc' }, select: { id: true, title: true, courseId: true, status: true, startedAt: true, endedAt: true, scheduledAt: true } });
  const perClass = await courseRows(courseId, classes, now);
  const students = new Map<string, { userId: string; name: string; classes: number; attended: number; totalSec: number; percentSum: number; statuses: Record<string, number> }>();
  for (const { rows } of perClass) for (const r of rows) {
    const s = students.get(r.userId) ?? { userId: r.userId, name: r.name, classes: 0, attended: 0, totalSec: 0, percentSum: 0, statuses: {} };
    s.classes++; if (r.status !== 'absent') s.attended++; s.totalSec += r.totalSec; s.percentSum += r.percent;
    s.statuses[r.status] = (s.statuses[r.status] ?? 0) + 1;
    students.set(r.userId, s);
  }
  return {
    course: { id: course.id, title: course.title },
    classes: perClass.map(({ c, rows }) => ({ id: c.id, title: c.title, status: c.status, startedAt: c.startedAt, endedAt: c.endedAt,
      registered: rows.length, present: rows.filter(r => r.status !== 'absent').length, absent: rows.filter(r => r.status === 'absent').length })),
    students: [...students.values()].map(s => ({ userId: s.userId, name: s.name, classes: s.classes, attended: s.attended, totalSec: s.totalSec,
      averagePercent: s.classes ? Math.round((s.percentSum / s.classes) * 10) / 10 : 0, statuses: s.statuses })).sort((a, b) => a.name.localeCompare(b.name, 'ar')),
  };
}

/** One student across a course, seen by the course's instructor/admin. */
export async function studentInCourse(actor: Actor, courseId: string, userId: string, now = Date.now()) {
  await requireCourseManager(actor, courseId);
  if (!ID.test(userId)) throw new AttendanceError(400, 'الطالب غير صالح');
  const enrolled = await prisma.enrollment.findUnique({ where: { userId_courseId: { userId, courseId } }, select: { id: true } });
  if (!enrolled) throw new AttendanceError(404, 'الطالب غير مشترك في هذا الكورس');
  return learningReport(userId, { courseId, staff: true }, now);
}

/** The student's own report (own data only; quiz results only where the quiz allows showing them). */
export async function myAttendance(viewer: Actor | null, now = Date.now()) {
  if (!viewer) throw new AttendanceError(401, 'يرجى تسجيل الدخول');
  return learningReport(viewer.id, { staff: false }, now);
}

async function learningReport(userId: string, o: { courseId?: string; staff: boolean }, now: number) {
  const enrollments = await prisma.enrollment.findMany({ where: { userId, ...(o.courseId ? { courseId: o.courseId } : {}) }, select: { courseId: true } });
  const courseIds = enrollments.map(e => e.courseId);
  const classes = await prisma.liveClass.findMany({ where: { courseId: { in: courseIds }, status: { in: ['live', 'ended'] } }, orderBy: { scheduledAt: 'desc' }, take: 200,
    select: { id: true, title: true, courseId: true, status: true, startedAt: true, endedAt: true, scheduledAt: true, course: { select: { title: true } } } });
  const ids = classes.map(c => c.id);
  const [sessions, votes, attempts, questions, helps, recordings, progress] = await Promise.all([
    prisma.liveAttendanceSession.findMany({ where: { userId, liveClassId: { in: ids } } }),
    prisma.livePollVote.findMany({ where: { userId, poll: { liveClassId: { in: ids } } }, select: { poll: { select: { liveClassId: true } } } }),
    prisma.liveQuizAttempt.findMany({ where: { userId, submittedAt: { not: null }, quiz: { liveClassId: { in: ids } } }, select: { score: true, total: true, quiz: { select: { id: true, title: true, liveClassId: true, showResults: true, status: true } } } }),
    prisma.liveQuestion.findMany({ where: { userId, liveClassId: { in: ids } }, select: { liveClassId: true, text: true, answered: true } }),
    prisma.breakoutHelpRequest.findMany({ where: { userId, session: { liveClassId: { in: ids } } }, select: { session: { select: { liveClassId: true } } } }),
    prisma.liveRecording.findMany({ where: { liveClassId: { in: ids }, ...(o.staff ? {} : { visibility: 'course', status: 'READY' }) }, select: { id: true, liveClassId: true, courseId: true } }),
    prisma.liveRecordingProgress.findMany({ where: { userId, recording: { liveClassId: { in: ids } } }, select: { completed: true, recording: { select: { liveClassId: true } } } }),
  ]);
  const by = <T,>(list: T[], key: (x: T) => string) => { const m = new Map<string, T[]>(); for (const x of list) { const k = key(x); m.set(k, [...(m.get(k) ?? []), x]); } return m; };
  const sess = new Map(sessions.map(s => [s.liveClassId, s]));
  const v = by(votes, x => x.poll.liveClassId); const a = by(attempts, x => x.quiz.liveClassId); const q = by(questions, x => x.liveClassId);
  const h = by(helps, x => x.session.liveClassId); const rec = by(recordings, x => x.liveClassId); const prog = by(progress, x => x.recording.liveClassId);
  const policies = new Map<string, Policy>();
  const items = [];
  for (const c of classes) {
    const pol = policies.get(c.id) ?? await effectivePolicy(c.id, c.courseId); policies.set(c.id, pol);
    const s = sess.get(c.id);
    const w = windowOf(c);
    const summary = s ? summaryOf(s) : summarize([], w, pol.graceSec, now);
    const eff = statusOf(s ?? { overrideStatus: null, finalStatus: null, finalPercent: null }, classify(summary, pol, w, now));
    items.push({
      liveClassId: c.id, title: c.title, courseId: c.courseId, courseTitle: c.course.title, status: c.status, date: c.startedAt ?? c.scheduledAt,
      attendance: { ...eff, totalSec: summary.totalSec, mainSec: summary.mainSec, breakoutSec: summary.breakoutSec, firstJoinAt: summary.firstJoinAt ? new Date(summary.firstJoinAt) : null, lastLeaveAt: summary.lastLeaveAt ? new Date(summary.lastLeaveAt) : null },
      participation: { polls: v.get(c.id)?.length ?? 0, quizzes: a.get(c.id)?.length ?? 0, questions: q.get(c.id)?.length ?? 0, help: h.get(c.id)?.length ?? 0, breakout: summary.breakoutSec > 0 },
      // Performance: shown only where the quiz's own setting allows it (a closed quiz for "full").
      performance: (a.get(c.id) ?? []).filter(x => o.staff || x.quiz.showResults !== 'none').map(x => ({ title: x.quiz.title, score: x.score, total: x.total })),
      questions: (q.get(c.id) ?? []).map(x => ({ text: x.text, answered: x.answered })),
      recordings: (rec.get(c.id) ?? []).length,
      // Replay is reported separately: watching a recording is never counted as live attendance.
      replayWatched: (prog.get(c.id) ?? []).some(p => p.completed),
    });
  }
  const attendedItems = items.filter(i => i.attendance.status !== 'absent');
  return {
    totals: {
      classes: items.length, attended: attendedItems.length, totalSec: items.reduce((s, i) => s + i.attendance.totalSec, 0),
      polls: items.reduce((s, i) => s + i.participation.polls, 0), quizzes: items.reduce((s, i) => s + i.participation.quizzes, 0),
      questions: items.reduce((s, i) => s + i.participation.questions, 0), help: items.reduce((s, i) => s + i.participation.help, 0),
    },
    classes: items,
  };
}
