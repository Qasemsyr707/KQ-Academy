import { DataPacket_Kind } from 'livekit-server-sdk';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { ClassroomError, classroomAccess, roomName, roomService, isSystemParticipant } from '@/lib/live-classroom';
import { consume } from '@/lib/rate-limit';

/**
 * KQ Classroom Pro — breakout rooms.
 *
 * PostgreSQL decides who is in which group. LiveKit rooms are named "bo_<roomId>" (never "live_", so no
 * existing path takes them for a class) and only carry media. A student never chooses a room: the server
 * resolves the assignment and the token route signs a token for that one room only (5-minute TTL). The
 * join webhook removes anyone who is not assigned there; a move or a close kicks the old connection.
 *
 * Session: DRAFT → OPENING → ACTIVE → CLOSING (short return grace) → CLOSED. Rooms: DRAFT → OPEN | FAILED → CLOSED.
 * A room is OPEN only after LiveKit created it; a database row alone never counts as open.
 * Timers use the server clock only. Every action is idempotent and serialised per class.
 */

type Actor = { id: string; role?: string | null };
export class BreakoutError extends ClassroomError {}
export const BREAKOUT_TOPIC = 'kq-breakout';
export const breakoutRoomName = (roomId: string) => `bo_${roomId}`;

const MAX_ROOMS = 20;
const MAX_CAPACITY = 50;
const MAX_DURATION_SEC = 3 * 3600;
const RETURN_GRACE_SEC = 15;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const CLIENT_ID = /^[A-Za-z0-9_-]{6,64}$/;
const STAFF_RULE = { name: 'breakout-staff', burst: 60, perMinute: 240 } as const;
const CHAT_RULE = { name: 'breakout-chat', burst: 10, perMinute: 40 } as const;
const STUDENT_RULE = { name: 'breakout-student', burst: 10, perMinute: 30 } as const;

const fail = (status: number, message: string): never => { throw new BreakoutError(status, message); };
const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : fail(400, 'الطلب غير صالح'));
const id = (v: unknown, label = 'المعرّف') => (typeof v === 'string' && ID.test(v) ? v : fail(400, `${label} غير صالح`));
const clean = (v: unknown, max: number, label: string) => {
  if (typeof v !== 'string') return fail(400, `${label} غير صالح`);
  const s = v.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim();
  if (!s || s.length > max) return fail(400, `${label} بين 1 و${max} حرفاً`);
  return s;
};
const limit = (rule: { name: string; burst: number; perMinute: number }, key: string) => { if (!consume(rule, key).allowed) fail(429, 'طلبات كثيرة خلال وقت قصير'); };
const now = () => new Date();
const OPEN_SESSION = ['DRAFT', 'OPENING', 'ACTIVE', 'CLOSING'];

// ------------------------------------------------------------------ access

/** host, assistant (with or without management rights), or a student with an admitted seat. */
async function who(actor: Actor, liveId: string) {
  if (!ID.test(liveId)) fail(400, 'الجلسة غير صالحة');
  const { session, power, seat } = await classroomAccess(actor, liveId);
  if (power) return { session, power };
  const enrolled = await prisma.enrollment.findUnique({ where: { userId_courseId: { userId: actor.id, courseId: session.course.id } }, select: { id: true } });
  if (seat?.status !== 'admitted' || !enrolled) fail(403, 'لا تملك صلاحية الوصول إلى هذه الحصة');
  return { session, power: 'student' as const };
}

async function current(liveId: string, db: Prisma.TransactionClient | typeof prisma = prisma) {
  return db.breakoutSession.findFirst({ where: { liveClassId: liveId, status: { in: OPEN_SESSION } }, orderBy: { createdAt: 'desc' } });
}

/** The assistant may act only if the host allowed it for this activity. */
async function requireManager(actor: Actor, liveId: string, hostOnly = false) {
  const { session, power } = await who(actor, liveId);
  if (power === 'host') return { session, power };
  if (power === 'assistant' && !hostOnly) {
    const s = await current(liveId);
    if (s?.assistantCanManage) return { session, power };
    fail(403, 'لم يمنحك المدرّب صلاحية إدارة الغرف الفرعية');
  }
  return fail(403, 'إدارة الغرف الفرعية للمدرّب');
}

async function event(sessionId: string, type: string, actorId: string, extra: { userId?: string; fromRoomId?: string | null; toRoomId?: string | null; detail?: object } = {}) {
  await prisma.breakoutEvent.create({ data: { sessionId, type, actorId, userId: extra.userId ?? null, fromRoomId: extra.fromRoomId ?? null, toRoomId: extra.toRoomId ?? null,
    detail: extra.detail as Prisma.InputJsonValue | undefined } });
}
async function audit(liveId: string, actorId: string, action: string, detail?: object, targetUserId?: string) {
  await prisma.liveClassAuditLog.create({ data: { liveClassId: liveId, actorId, action, targetUserId: targetUserId ?? null, detail: detail as Prisma.InputJsonValue | undefined } }).catch(() => undefined);
}

/** Serialises every breakout change of one class (two hosts/assistants acting at once see each other). */
async function locked<T>(liveId: string, fn: (tx: Prisma.TransactionClient) => Promise<T>) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bo:${liveId}`}))`;
    return fn(tx);
  }, { timeout: 20_000 });
}

/** "Something changed": data-free notifications; clients refetch the real state from the server. */
async function notify(liveId: string, roomIds: string[] = [], t = 'state') {
  const svc = roomService();
  if (!svc) return;
  const body = new TextEncoder().encode(JSON.stringify({ t }));
  // Group chat concerns only that group: notifying the whole class made every student reload on every message.
  for (const room of [...(t === 'chat' ? [] : [roomName(liveId)]), ...roomIds.map(breakoutRoomName)]) {
    await svc.sendData(room, body, DataPacket_Kind.RELIABLE, { topic: BREAKOUT_TOPIC }).catch(() => undefined);
  }
}

async function kick(roomId: string, identity: string) {
  const svc = roomService();
  if (!svc) return;
  // "Not there" is fine; the token route and the join webhook refuse the old room anyway.
  await svc.removeParticipant(breakoutRoomName(roomId), identity).catch(() => undefined);
}

// ------------------------------------------------------------------ timers (server clock)

/** Moves timed-out sessions to CLOSING, and CLOSING sessions past their grace to CLOSED. */
const HEARTBEAT_MS = 8000;
const SETTLE_EVERY_MS = 1000;
const lastSettle = new Map<string, number>();
/**
 * Read paths call this on every poll; per class it runs at most once a second per server process. Timers
 * stay exact to within that second (and the scheduled worker settles them too); writes are unaffected.
 */
async function settleSoon(liveId: string) {
  const t = Date.now();
  if (t - (lastSettle.get(liveId) ?? 0) < SETTLE_EVERY_MS) return 0;
  lastSettle.set(liveId, t);
  if (lastSettle.size > 2000) lastSettle.delete(lastSettle.keys().next().value as string);
  return settleBreakouts(liveId);
}

export async function settleBreakouts(liveId?: string) {
  const t = now();
  const where = liveId ? { liveClassId: liveId } : {};
  const expired = await prisma.breakoutSession.findMany({ where: { ...where, status: 'ACTIVE', endsAt: { lte: t } }, select: { id: true, liveClassId: true } });
  for (const s of expired) {
    const r = await prisma.breakoutSession.updateMany({ where: { id: s.id, status: 'ACTIVE' }, data: { status: 'CLOSING', closingAt: new Date(t.getTime() + RETURN_GRACE_SEC * 1000), closeReason: 'timer' } });
    if (r.count) { await event(s.id, 'timer_expired', 'system'); await notify(s.liveClassId, await openRoomIds(s.id)); }
  }
  const due = await prisma.breakoutSession.findMany({ where: { ...where, status: 'CLOSING', closingAt: { lte: t } }, select: { id: true, liveClassId: true } });
  for (const s of due) await finishClose(s.id, s.liveClassId, 'system');
  return expired.length + due.length;
}

async function openRoomIds(sessionId: string) {
  return (await prisma.breakoutRoom.findMany({ where: { sessionId, status: 'OPEN' }, select: { id: true } })).map(r => r.id);
}

/** Deletes the LiveKit rooms and closes everything. Idempotent: closing twice changes nothing. */
async function finishClose(sessionId: string, liveId: string, actorId: string) {
  const rooms = await prisma.breakoutRoom.findMany({ where: { sessionId, status: { not: 'CLOSED' } }, select: { id: true, livekitRoom: true, status: true } });
  const svc = roomService();
  for (const r of rooms) {
    if (svc && r.status === 'OPEN') await svc.deleteRoom(r.livekitRoom).catch(() => undefined);
    await prisma.breakoutRoom.update({ where: { id: r.id }, data: { status: 'CLOSED', closedAt: now() } });
  }
  const done = await prisma.breakoutSession.updateMany({ where: { id: sessionId, status: { not: 'CLOSED' } }, data: { status: 'CLOSED', closedAt: now() } });
  if (done.count) {
    await event(sessionId, 'closed', actorId, { detail: { rooms: rooms.length } });
    await prisma.breakoutHelpRequest.updateMany({ where: { sessionId, status: 'open' }, data: { status: 'resolved', resolvedAt: now(), resolvedBy: 'system' } });
    await notify(liveId);
  }
}

/** Ending the class closes every breakout room at once (no grace: the class itself is over). */
export async function closeAllBreakouts(liveId: string, actorId: string) {
  const sessions = await prisma.breakoutSession.findMany({ where: { liveClassId: liveId, status: { in: OPEN_SESSION } }, select: { id: true } });
  for (const s of sessions) {
    await prisma.breakoutSession.updateMany({ where: { id: s.id }, data: { closeReason: 'class_ended' } });
    await finishClose(s.id, liveId, actorId);
  }
  return sessions.length;
}

// ------------------------------------------------------------------ distribution

/** Admitted students of the class (assistants stay with the host by default). */
async function eligibleStudents(liveId: string, db: Prisma.TransactionClient | typeof prisma = prisma) {
  const seats = await db.liveClassParticipant.findMany({ where: { liveClassId: liveId, status: 'admitted', role: 'student' }, select: { userId: true }, orderBy: { firstJoinedAt: 'asc' } });
  return seats.map(s => s.userId);
}

/** Even split respecting capacities; already-assigned students keep their group. Pure, exported for tests. */
export function distribute(students: string[], rooms: { id: string; capacity: number | null; count: number }[]) {
  const load = new Map(rooms.map(r => [r.id, r.count]));
  const out: [string, string][] = [];
  for (const userId of students) {
    const target = rooms.filter(r => r.capacity === null || (load.get(r.id) ?? 0) < r.capacity)
      .sort((a, b) => (load.get(a.id)! - load.get(b.id)!) || 0)[0];
    if (!target) break;
    load.set(target.id, load.get(target.id)! + 1);
    out.push([userId, target.id]);
  }
  return out;
}

async function assignUnassigned(tx: Prisma.TransactionClient, s: { id: string; liveClassId: string }, actorId: string, only?: string[]) {
  const rooms = await tx.breakoutRoom.findMany({ where: { sessionId: s.id, status: { in: ['DRAFT', 'OPEN'] } }, select: { id: true, capacity: true, _count: { select: { assignments: true } } }, orderBy: { position: 'asc' } });
  const assigned = new Set((await tx.breakoutAssignment.findMany({ where: { sessionId: s.id }, select: { userId: true } })).map(a => a.userId));
  const pool = (only ?? await eligibleStudents(s.liveClassId, tx)).filter(u => !assigned.has(u));
  const plan = distribute(pool, rooms.map(r => ({ id: r.id, capacity: r.capacity, count: r._count.assignments })));
  for (const [userId, roomId] of plan) {
    await tx.breakoutAssignment.create({ data: { sessionId: s.id, userId, roomId, assignedBy: actorId } });
    await tx.breakoutEvent.create({ data: { sessionId: s.id, type: 'assign', actorId, userId, toRoomId: roomId } });
  }
  return plan.length;
}

// ------------------------------------------------------------------ staff actions

export async function breakoutAction(actor: Actor, liveId: string, body: unknown) {
  const raw = obj(body);
  const action = typeof raw.action === 'string' ? raw.action : '';
  const STUDENT = new Set(['help', 'hand', 'return', 'rejoin', 'chat']);
  if (STUDENT.has(action)) return studentAction(actor, liveId, raw, action);
  if (action === 'resolveHelp' || action === 'announce' || action === 'assign' || action === 'unassign' || action === 'staffChat') {
    const { power } = await requireManager(actor, liveId);
    limit(STAFF_RULE, actor.id);
    return managerAction(actor, liveId, raw, action, power);
  }
  const { session } = await requireManager(actor, liveId, true);
  limit(STAFF_RULE, actor.id);
  await settleBreakouts(liveId);
  switch (action) {
    case 'create': {
      if (session.status !== 'live') fail(409, 'ابدأ البث أولاً');
      const count = Number(raw.count);
      if (!Number.isInteger(count) || count < 1 || count > MAX_ROOMS) fail(400, `عدد المجموعات بين 1 و${MAX_ROOMS}`);
      const capacity = raw.capacity === undefined || raw.capacity === null ? null : Number(raw.capacity);
      if (capacity !== null && !(Number.isInteger(capacity) && capacity >= 1 && capacity <= MAX_CAPACITY)) fail(400, `سعة المجموعة بين 1 و${MAX_CAPACITY}`);
      const durationSec = Number(raw.durationSec);
      if (!Number.isInteger(durationSec) || durationSec < 60 || durationSec > MAX_DURATION_SEC) fail(400, 'مدة النشاط بين دقيقة و3 ساعات');
      const names = Array.isArray(raw.names) ? raw.names : [];
      const created = await locked(liveId, async tx => {
        if (await current(liveId, tx)) fail(409, 'يوجد نشاط غرف فرعية قائم؛ أغلقه أولاً');
        const s = await tx.breakoutSession.create({ data: { liveClassId: liveId, createdBy: actor.id, durationSec,
          allowReturn: raw.allowReturn !== false, allowDraw: raw.allowDraw !== false, allowScreenShare: raw.allowScreenShare === true,
          autoAssignLate: raw.autoAssignLate !== false, assistantCanManage: raw.assistantCanManage === true } });
        for (let i = 0; i < count; i++) {
          const name = typeof names[i] === 'string' && (names[i] as string).trim() ? clean(names[i], 60, 'اسم المجموعة') : `المجموعة ${i + 1}`;
          const room = await tx.breakoutRoom.create({ data: { sessionId: s.id, liveClassId: liveId, name, position: i, capacity, livekitRoom: `pending-${s.id}-${i}` } });
          await tx.breakoutRoom.update({ where: { id: room.id }, data: { livekitRoom: breakoutRoomName(room.id) } });
        }
        if (raw.mode !== 'manual') await assignUnassigned(tx, s, actor.id);
        await tx.breakoutEvent.create({ data: { sessionId: s.id, type: 'created', actorId: actor.id, detail: { count, capacity, durationSec } } });
        return s;
      });
      await audit(liveId, actor.id, 'breakout.create', { sessionId: created.id, count });
      return { sessionId: created.id };
    }
    case 'autoAssign': {
      const n = await locked(liveId, async tx => {
        const s = await current(liveId, tx);
        if (!s || !['DRAFT', 'ACTIVE'].includes(s.status)) return fail(409, 'لا يوجد نشاط قابل للتوزيع');
        return assignUnassigned(tx, s, actor.id);
      });
      await notify(liveId);
      return { assigned: n };
    }
    case 'redistribute': {
      // Clears the plan and splits everyone again; the history of moves is kept in BreakoutEvent.
      await locked(liveId, async tx => {
        const s = await current(liveId, tx);
        if (s?.status !== 'DRAFT') fail(409, 'إعادة التوزيع الكاملة قبل فتح الغرف فقط');
        await tx.breakoutEvent.create({ data: { sessionId: s!.id, type: 'redistribute', actorId: actor.id } });
        await tx.breakoutAssignment.deleteMany({ where: { sessionId: s!.id } });
        await assignUnassigned(tx, s!, actor.id);
      });
      return { ok: true };
    }
    case 'rename': {
      const name = clean(raw.name, 60, 'اسم المجموعة');
      const r = await prisma.breakoutRoom.updateMany({ where: { id: id(raw.roomId), liveClassId: liveId, status: { not: 'CLOSED' } }, data: { name } });
      if (!r.count) fail(404, 'المجموعة غير موجودة');
      await notify(liveId, [String(raw.roomId)]);
      return { ok: true };
    }
    case 'settings': {
      const s = await current(liveId) ?? fail(404, 'لا يوجد نشاط');
      const data: Prisma.BreakoutSessionUpdateInput = {};
      for (const key of ['allowReturn', 'allowDraw', 'allowScreenShare', 'autoAssignLate', 'assistantCanManage'] as const) if (typeof raw[key] === 'boolean') data[key] = raw[key] as boolean;
      await prisma.breakoutSession.update({ where: { id: s!.id }, data });
      await event(s!.id, 'settings', actor.id, { detail: data as object });
      await notify(liveId, await openRoomIds(s!.id));
      return { ok: true };
    }
    case 'open':
      return openRooms(actor, liveId);
    case 'retryRoom':
      return openRooms(actor, liveId, id(raw.roomId));
    case 'timer': {
      const delta = Number(raw.deltaSec);
      if (!Number.isInteger(delta) || Math.abs(delta) > MAX_DURATION_SEC || delta === 0) fail(400, 'قيمة غير صالحة');
      const s = await current(liveId);
      if (s?.status !== 'ACTIVE' || !s.endsAt) return fail(409, 'لا يوجد نشاط جارٍ');
      // Never shorter than 30 s from now, never longer than the maximum.
      const ends = Math.min(Math.max(s.endsAt.getTime() + delta * 1000, Date.now() + 30_000), (s.startedAt ?? now()).getTime() + MAX_DURATION_SEC * 1000);
      await prisma.breakoutSession.updateMany({ where: { id: s.id, status: 'ACTIVE' }, data: { endsAt: new Date(ends) } });
      await event(s.id, 'timer', actor.id, { detail: { deltaSec: delta } });
      await notify(liveId, await openRoomIds(s.id));
      return { endsAt: new Date(ends) };
    }
    case 'close': {
      // Recall / close: everyone gets a short grace to return; repeated calls are harmless.
      const grace = raw.graceSec === 0 ? 0 : RETURN_GRACE_SEC;
      const s = await current(liveId);
      if (!s) return { closed: true };
      if (s.status === 'DRAFT') { await finishClose(s.id, liveId, actor.id); return { closed: true }; }
      if (s.status === 'ACTIVE' || (s.status === 'CLOSING' && grace === 0)) {
        await prisma.breakoutSession.updateMany({ where: { id: s.id, status: { in: ['ACTIVE', 'CLOSING'] } },
          data: { status: 'CLOSING', closingAt: new Date(Date.now() + grace * 1000), closeReason: raw.reason === 'recall' ? 'recall' : 'host' } });
        await event(s.id, 'closing', actor.id, { detail: { graceSec: grace } });
        await audit(liveId, actor.id, 'breakout.close', { sessionId: s.id, graceSec: grace });
        await notify(liveId, await openRoomIds(s.id));
      }
      if (grace === 0) await finishClose(s.id, liveId, actor.id);
      return { closing: true, graceSec: grace };
    }
  }
  return fail(400, 'إجراء غير معروف');
}

/** Opens (or re-tries) LiveKit rooms. The session is ACTIVE only if at least one room really opened. */
async function openRooms(actor: Actor, liveId: string, onlyRoomId?: string) {
  const svc = roomService();
  if (!svc) fail(503, 'خدمة البث غير مهيأة على الخادم؛ لا يمكن فتح الغرف الفرعية');
  const s = await locked(liveId, async tx => {
    const found = await current(liveId, tx);
    if (!found) return fail(404, 'لا يوجد نشاط');
    if (onlyRoomId ? found.status !== 'ACTIVE' : !['DRAFT', 'ACTIVE'].includes(found.status)) return fail(409, 'لا يمكن فتح الغرف الآن');
    if (found.status === 'DRAFT') await tx.breakoutSession.update({ where: { id: found.id }, data: { status: 'OPENING' } });
    return found;
  });
  if (!onlyRoomId && s.status === 'ACTIVE') return { status: 'ACTIVE', alreadyOpen: true };
  const rooms = await prisma.breakoutRoom.findMany({ where: { sessionId: s.id, ...(onlyRoomId ? { id: onlyRoomId, status: 'FAILED' } : { status: 'DRAFT' }) }, select: { id: true, livekitRoom: true, capacity: true } });
  let opened = 0;
  for (const r of rooms) {
    try {
      await svc!.createRoom({ name: r.livekitRoom, emptyTimeout: 10 * 60, departureTimeout: 120, maxParticipants: (r.capacity ?? MAX_CAPACITY) + 6 });
      await prisma.breakoutRoom.update({ where: { id: r.id }, data: { status: 'OPEN', openedAt: now(), failReason: null } });
      opened++;
    } catch (error) {
      await prisma.breakoutRoom.update({ where: { id: r.id }, data: { status: 'FAILED', failReason: String((error as Error)?.message ?? 'error').replace(/https?:\/\/\S+/g, '[url]').slice(0, 120) } });
    }
  }
  if (!onlyRoomId) {
    const anyOpen = await prisma.breakoutRoom.count({ where: { sessionId: s.id, status: 'OPEN' } });
    if (!anyOpen) {
      // Nothing opened: back to DRAFT (rooms back to DRAFT too) so the host can try again.
      await prisma.breakoutRoom.updateMany({ where: { sessionId: s.id, status: 'FAILED' }, data: { status: 'DRAFT' } });
      await prisma.breakoutSession.update({ where: { id: s.id }, data: { status: 'DRAFT' } });
      await event(s.id, 'open_failed', actor.id);
      return fail(502, 'تعذّر فتح الغرف على خادم البث؛ بقي الجميع في الحصة الرئيسية');
    }
    const t = now();
    await prisma.breakoutSession.update({ where: { id: s.id }, data: { status: 'ACTIVE', startedAt: t, endsAt: new Date(t.getTime() + s.durationSec * 1000) } });
    await event(s.id, 'opened', actor.id, { detail: { opened, failed: rooms.length - opened } });
    await audit(liveId, actor.id, 'breakout.open', { sessionId: s.id, opened, failed: rooms.length - opened });
  } else await event(s.id, 'room_retry', actor.id, { toRoomId: onlyRoomId, detail: { opened } });
  await notify(liveId);
  return { status: 'ACTIVE', opened, failed: rooms.length - opened };
}

async function managerAction(actor: Actor, liveId: string, raw: Record<string, unknown>, action: string, power: string) {
  await settleBreakouts(liveId);
  const s = await current(liveId) ?? fail(404, 'لا يوجد نشاط غرف فرعية');
  if (action === 'assign' || action === 'unassign') {
    const userId = id(raw.userId, 'الطالب');
    const result = await locked(liveId, async tx => {
      const live = await tx.breakoutSession.findUniqueOrThrow({ where: { id: s!.id } });
      if (!['DRAFT', 'ACTIVE'].includes(live.status)) fail(409, 'النشاط ليس قابلاً للتعديل الآن');
      const seat = await tx.liveClassParticipant.findUnique({ where: { liveClassId_userId: { liveClassId: liveId, userId } }, select: { status: true, role: true } });
      if (seat?.status !== 'admitted') fail(404, 'الطالب ليس في الحصة');
      const before = await tx.breakoutAssignment.findUnique({ where: { sessionId_userId: { sessionId: live.id, userId } } });
      if (action === 'unassign') {
        if (before) await tx.breakoutAssignment.delete({ where: { id: before.id } });
        await tx.breakoutEvent.create({ data: { sessionId: live.id, type: 'unassign', actorId: actor.id, userId, fromRoomId: before?.roomId ?? null } });
        return { from: before?.roomId ?? null, to: null };
      }
      const room = await tx.breakoutRoom.findFirst({ where: { id: id(raw.roomId, 'المجموعة'), sessionId: live.id, status: { in: ['DRAFT', 'OPEN'] } },
        select: { id: true, capacity: true, _count: { select: { assignments: true } } } });
      if (!room) return fail(404, 'المجموعة غير متاحة');
      if (before?.roomId === room.id) return { from: room.id, to: room.id };
      if (room.capacity !== null && room._count.assignments >= room.capacity) fail(409, 'المجموعة ممتلئة');
      await tx.breakoutAssignment.upsert({ where: { sessionId_userId: { sessionId: live.id, userId } },
        update: { roomId: room.id, assignedBy: actor.id, returnedAt: null, handRaisedAt: null }, create: { sessionId: live.id, userId, roomId: room.id, assignedBy: actor.id } });
      await tx.breakoutEvent.create({ data: { sessionId: live.id, type: before ? 'move' : 'assign', actorId: actor.id, userId, fromRoomId: before?.roomId ?? null, toRoomId: room.id, detail: { by: power } } });
      return { from: before?.roomId ?? null, to: room.id };
    });
    // The old connection is ended; the student's client then follows the server to the new room.
    if (result.from && result.from !== result.to) await kick(result.from, userId);
    await audit(liveId, actor.id, `breakout.${action}`, { from: result.from, to: result.to }, userId);
    await notify(liveId, [result.from, result.to].filter(Boolean) as string[]);
    return result;
  }
  if (action === 'announce') {
    const text = clean(raw.text, 500, 'الإعلان');
    const clientId = typeof raw.clientId === 'string' && CLIENT_ID.test(raw.clientId) ? raw.clientId : fail(400, 'معرّف الطلب غير صالح');
    try {
      await prisma.breakoutMessage.create({ data: { sessionId: s!.id, roomId: null, userId: actor.id, kind: 'announcement', text, clientId } });
    } catch (error) { if ((error as { code?: string }).code !== 'P2002') throw error; return { duplicate: true }; }
    await audit(liveId, actor.id, 'breakout.announce', { sessionId: s!.id });
    await notify(liveId, await openRoomIds(s!.id), 'announcement');
    return { duplicate: false };
  }
  if (action === 'staffChat') return postChat(actor, liveId, s!.id, id(raw.roomId, 'المجموعة'), raw, true);
  // resolveHelp
  const r = await prisma.breakoutHelpRequest.updateMany({ where: { id: id(raw.helpId), sessionId: s!.id, status: 'open' }, data: { status: 'resolved', resolvedAt: now(), resolvedBy: actor.id } });
  await notify(liveId);
  return { resolved: r.count > 0 };
}

// ------------------------------------------------------------------ student actions

/** The student's assignment in the running activity (null when not in a group right now). */
async function myAssignment(userId: string, liveId: string) {
  const s = await current(liveId);
  if (!s || s.status !== 'ACTIVE') return { s, a: null, room: null };
  const a = await prisma.breakoutAssignment.findUnique({ where: { sessionId_userId: { sessionId: s.id, userId } } });
  const room = a ? await prisma.breakoutRoom.findUnique({ where: { id: a.roomId } }) : null;
  return { s, a, room };
}

async function postChat(actor: Actor, liveId: string, sessionId: string, roomId: string, raw: Record<string, unknown>, staff: boolean) {
  limit(CHAT_RULE, actor.id);
  const text = clean(raw.text, 500, 'الرسالة');
  const clientId = typeof raw.clientId === 'string' && CLIENT_ID.test(raw.clientId) ? raw.clientId : fail(400, 'معرّف الرسالة غير صالح');
  const room = await prisma.breakoutRoom.findFirst({ where: { id: roomId, sessionId, status: 'OPEN' }, select: { id: true } });
  if (!room) fail(409, 'المجموعة مغلقة');
  if (!staff) {
    const a = await prisma.breakoutAssignment.findUnique({ where: { sessionId_userId: { sessionId, userId: actor.id } } });
    if (a?.roomId !== roomId || a.returnedAt) fail(403, 'لست عضواً في هذه المجموعة');
  }
  try {
    // The sender is always the session user; nothing in the body can change it.
    await prisma.breakoutMessage.create({ data: { sessionId, roomId, userId: actor.id, kind: 'chat', text, clientId } });
  } catch (error) { if ((error as { code?: string }).code !== 'P2002') throw error; return { duplicate: true }; }
  await notify(liveId, [roomId], 'chat');
  return { duplicate: false };
}

async function studentAction(actor: Actor, liveId: string, raw: Record<string, unknown>, action: string) {
  const { power } = await who(actor, liveId);
  if (power !== 'student') fail(403, 'هذا الإجراء للطلاب');
  limit(STUDENT_RULE, actor.id);
  await settleBreakouts(liveId);
  const { s, a, room } = await myAssignment(actor.id, liveId);
  if (!s || !a || !room) return fail(409, 'لست في مجموعة الآن');
  switch (action) {
    case 'chat':
      return postChat(actor, liveId, s.id, room.id, raw, false);
    case 'hand': {
      if (typeof raw.raised !== 'boolean') fail(400, 'قيمة غير صالحة');
      await prisma.breakoutAssignment.update({ where: { id: a.id }, data: { handRaisedAt: raw.raised ? (a.handRaisedAt ?? now()) : null } });
      await notify(liveId, [room.id]);
      return { raised: raw.raised };
    }
    case 'help': {
      // One open request per student: asking again returns the same request (no repeated alerts).
      const existing = await locked(liveId, async tx => {
        const open = await tx.breakoutHelpRequest.findFirst({ where: { sessionId: s.id, userId: actor.id, status: 'open' } });
        if (open) return { open, fresh: false };
        return { open: await tx.breakoutHelpRequest.create({ data: { sessionId: s.id, roomId: room.id, userId: actor.id } }), fresh: true };
      });
      if (existing.fresh) { await event(s.id, 'help', actor.id, { userId: actor.id, toRoomId: room.id }); await notify(liveId, [], 'help'); }
      return { helpId: existing.open.id, duplicate: !existing.fresh };
    }
    case 'return': {
      if (!s.allowReturn) fail(403, 'لم يسمح المدرّب بالعودة قبل انتهاء النشاط');
      if (!a.returnedAt) {
        await prisma.breakoutAssignment.update({ where: { id: a.id }, data: { returnedAt: now() } });
        await event(s.id, 'returned', actor.id, { userId: actor.id, fromRoomId: room.id });
        await kick(room.id, actor.id);
        await notify(liveId, [room.id]);
      }
      return { mode: 'main' };
    }
    case 'rejoin': {
      if (a.returnedAt) {
        await prisma.breakoutAssignment.update({ where: { id: a.id }, data: { returnedAt: null } });
        await event(s.id, 'rejoined', actor.id, { userId: actor.id, toRoomId: room.id });
        await notify(liveId, [room.id]);
      }
      return { mode: 'room' };
    }
  }
  return fail(400, 'إجراء غير معروف');
}

// ------------------------------------------------------------------ reads

/**
 * The student's view: where the server says they are. Also records "last seen" and, for a late joiner,
 * places them in the least-full group when the host enabled that.
 */
export async function myBreakout(actor: Actor, liveId: string) {
  const { power } = await who(actor, liveId);
  await settleSoon(liveId);
  let { s, a, room } = await myAssignment(actor.id, liveId);
  if (power === 'student' && s?.status === 'ACTIVE' && !a && s.autoAssignLate) {
    await locked(liveId, tx => assignUnassigned(tx, s!, 'system', [actor.id]));
    ({ s, a, room } = await myAssignment(actor.id, liveId));
    if (a) await notify(liveId, [a.roomId]);
  }
  // Presence heartbeat: the dashboard treats "seen within 15 s" as present, so rewriting the row on every
  // 4 s poll is unnecessary; refreshing it once it is 8 s old keeps it under 12 s old in the worst case.
  if (a && (!a.lastSeenAt || now().getTime() - a.lastSeenAt.getTime() >= HEARTBEAT_MS)) await prisma.breakoutAssignment.update({ where: { id: a.id }, data: { lastSeenAt: now() } });
  const latest = await current(liveId);
  const inRoom = power === 'student' && !!a && !a.returnedAt && room?.status === 'OPEN' && s?.status === 'ACTIVE';
  const members = inRoom ? await prisma.breakoutAssignment.findMany({ where: { roomId: room!.id, returnedAt: null }, select: { userId: true, handRaisedAt: true } }) : [];
  const names = new Map((await prisma.user.findMany({ where: { id: { in: members.map(m => m.userId) } }, select: { id: true, name: true } })).map(u => [u.id, u.name]));
  const announcements = latest ? await prisma.breakoutMessage.findMany({ where: { sessionId: latest.id, kind: 'announcement' }, orderBy: { createdAt: 'desc' }, take: 5, select: { id: true, text: true, createdAt: true } }) : [];
  const help = s && power === 'student' ? await prisma.breakoutHelpRequest.findFirst({ where: { sessionId: s.id, userId: actor.id, status: 'open' }, select: { id: true } }) : null;
  return {
    serverNow: now(), power,
    session: latest ? { id: latest.id, status: latest.status, endsAt: latest.endsAt, closingAt: latest.closingAt, allowReturn: latest.allowReturn, allowScreenShare: latest.allowScreenShare } : null,
    mode: inRoom ? 'room' : 'main',
    canRejoin: power === 'student' && !!a?.returnedAt && room?.status === 'OPEN' && s?.status === 'ACTIVE',
    // Only the student's own group: its name and members. Nothing about other groups.
    room: inRoom ? { id: room!.id, name: room!.name, members: members.map(m => ({ userId: m.userId, name: names.get(m.userId) ?? '', handRaised: !!m.handRaisedAt, me: m.userId === actor.id })) } : null,
    announcements, helpOpen: !!help,
  };
}

/** Host / assistant dashboard: every group, members, presence, help requests and the unassigned. */
export async function breakoutDashboard(actor: Actor, liveId: string) {
  const { power } = await who(actor, liveId);
  if (power === 'student') fail(403, 'لوحة الغرف الفرعية للمدرّب والمساعد');
  await settleBreakouts(liveId);
  const s = await current(liveId) ?? await prisma.breakoutSession.findFirst({ where: { liveClassId: liveId }, orderBy: { createdAt: 'desc' } });
  const students = await eligibleStudents(liveId);
  if (!s) return { serverNow: now(), power, session: null, rooms: [], unassigned: students.map(u => ({ userId: u })), help: [], announcements: [] };
  const rooms = await prisma.breakoutRoom.findMany({ where: { sessionId: s.id }, orderBy: { position: 'asc' }, include: { assignments: true } });
  const ids = [...new Set([...students, ...rooms.flatMap(r => r.assignments.map(a => a.userId))])];
  const names = new Map((await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map(u => [u.id, u.name]));
  const svc = roomService();
  const online = new Map<string, Set<string>>();
  for (const r of rooms.filter(x => x.status === 'OPEN')) {
    try { online.set(r.id, new Set((svc ? await svc.listParticipants(r.livekitRoom) : []).map(p => p.identity))); } catch { /* unknown */ }
  }
  const assigned = new Set(rooms.flatMap(r => r.assignments.map(a => a.userId)));
  const help = await prisma.breakoutHelpRequest.findMany({ where: { sessionId: s.id, status: 'open' }, orderBy: { createdAt: 'asc' } });
  const roomNames = new Map(rooms.map(r => [r.id, r.name]));
  const announcements = await prisma.breakoutMessage.findMany({ where: { sessionId: s.id, kind: 'announcement' }, orderBy: { createdAt: 'desc' }, take: 10, select: { id: true, text: true, createdAt: true } });
  const seen = (d: Date | null) => !!d && Date.now() - d.getTime() < 15_000;
  return {
    serverNow: now(), power, livekit: !!svc,
    session: { id: s.id, status: s.status, durationSec: s.durationSec, startedAt: s.startedAt, endsAt: s.endsAt, closingAt: s.closingAt, allowReturn: s.allowReturn,
      allowDraw: s.allowDraw, allowScreenShare: s.allowScreenShare, autoAssignLate: s.autoAssignLate, assistantCanManage: s.assistantCanManage, closeReason: s.closeReason },
    rooms: rooms.map(r => ({ id: r.id, name: r.name, status: r.status, capacity: r.capacity, failReason: r.failReason,
      members: r.assignments.map(a => ({ userId: a.userId, name: names.get(a.userId) ?? '', handRaised: !!a.handRaisedAt, returned: !!a.returnedAt,
        connected: online.get(r.id)?.has(a.userId) ?? null, recentlySeen: seen(a.lastSeenAt) })),
      connectedCount: online.has(r.id) ? [...online.get(r.id)!].filter(x => r.assignments.some(a => a.userId === x)).length : null,
      help: help.filter(h => h.roomId === r.id).length })),
    unassigned: students.filter(u => !assigned.has(u)).map(u => ({ userId: u, name: names.get(u) ?? '' })),
    help: help.map(h => ({ id: h.id, roomId: h.roomId, roomName: roomNames.get(h.roomId) ?? '', userId: h.userId, name: names.get(h.userId) ?? '', at: h.createdAt })),
    announcements,
  };
}

/** Group chat (+ announcements): members of that group, and the host/assistants. Never other groups. */
export async function roomMessages(actor: Actor, liveId: string, roomId: string, after?: string | null) {
  const { power } = await who(actor, liveId);
  const room = await prisma.breakoutRoom.findFirst({ where: { id: id(roomId), liveClassId: liveId }, select: { id: true, sessionId: true } }) ?? fail(404, 'المجموعة غير موجودة');
  if (power === 'student') {
    const a = await prisma.breakoutAssignment.findUnique({ where: { sessionId_userId: { sessionId: room!.sessionId, userId: actor.id } } });
    if (a?.roomId !== room!.id) fail(403, 'هذه محادثة مجموعة أخرى');
  }
  const since = after ? new Date(after) : null;
  const rows = await prisma.breakoutMessage.findMany({
    where: { sessionId: room!.sessionId, OR: [{ roomId: room!.id }, { roomId: null }], ...(since && !Number.isNaN(since.getTime()) ? { createdAt: { gt: since } } : {}) },
    orderBy: { createdAt: 'asc' }, take: 200,
  });
  const names = new Map((await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map(r => r.userId))] } }, select: { id: true, name: true } })).map(u => [u.id, u.name]));
  return { messages: rows.map(r => ({ id: r.id, kind: r.kind, text: r.text, from: names.get(r.userId) ?? '', mine: r.userId === actor.id, at: r.createdAt })) };
}

// ------------------------------------------------------------------ tokens and LiveKit enforcement

/**
 * Which breakout room the caller may join (never chosen by the browser for a student). Staff may visit an
 * open room explicitly. Returns null for a student who is not in a group right now (they belong in the main room).
 */
export async function breakoutTokenAccess(actor: Actor, liveId: string, visitRoomId: string | null) {
  const { power } = await who(actor, liveId);
  await settleBreakouts(liveId);
  if (power !== 'student') {
    if (!visitRoomId) return null;
    if (power === 'assistant') await requireManager(actor, liveId);
    const room = await prisma.breakoutRoom.findFirst({ where: { id: id(visitRoomId), liveClassId: liveId, status: 'OPEN', session: { status: 'ACTIVE' } }, select: { id: true, livekitRoom: true, name: true, session: { select: { allowScreenShare: true } } } });
    if (!room) fail(409, 'المجموعة غير مفتوحة');
    return { room: room!.livekitRoom, roomId: room!.id, name: room!.name, staff: true, screen: true, host: power === 'host' };
  }
  const { s, a, room } = await myAssignment(actor.id, liveId);
  if (!s || !a || a.returnedAt || room?.status !== 'OPEN') return null;
  return { room: room.livekitRoom, roomId: room.id, name: room.name, staff: false, screen: s.allowScreenShare, host: false };
}

/** Join webhook for "bo_" rooms: anyone who may not be there now is removed (throws on failure → retry). */
export async function enforceBreakoutJoin(livekitRoom: string | undefined, identity: string | undefined, kind?: unknown) {
  if (!livekitRoom?.startsWith('bo_') || !identity || isSystemParticipant(kind)) return false;
  const room = await prisma.breakoutRoom.findUnique({ where: { livekitRoom }, select: { id: true, status: true, liveClassId: true, sessionId: true, session: { select: { status: true, assistantCanManage: true } } } });
  let allowed = false;
  if (room && room.status === 'OPEN' && room.session.status === 'ACTIVE' && ID.test(identity)) {
    const user = await prisma.user.findUnique({ where: { id: identity }, select: { id: true, role: true, isBanned: true } });
    if (user && !user.isBanned) {
      const { power } = await classroomAccess(user, room.liveClassId);
      if (power === 'host' || (power === 'assistant' && room.session.assistantCanManage)) allowed = true;
      else {
        const seat = await prisma.liveClassParticipant.findUnique({ where: { liveClassId_userId: { liveClassId: room.liveClassId, userId: identity } }, select: { status: true } });
        const a = await prisma.breakoutAssignment.findUnique({ where: { sessionId_userId: { sessionId: room.sessionId, userId: identity } } });
        // Enrollment is re-checked here too: a student whose enrollment was removed loses the group as well.
        const courseId = (await prisma.liveClass.findUnique({ where: { id: room.liveClassId }, select: { courseId: true } }))?.courseId;
        const enrolled = !!courseId && !!(await prisma.enrollment.findUnique({ where: { userId_courseId: { userId: identity, courseId } }, select: { id: true } }));
        allowed = seat?.status === 'admitted' && enrolled && a?.roomId === room.id && !a.returnedAt;
      }
    }
  }
  if (allowed) return false;
  const svc = roomService();
  if (!svc) return false;
  try { await svc.removeParticipant(livekitRoom, identity); }
  catch (error) { const e = error as { status?: number; code?: string }; if (!(e?.status === 404 || e?.code === 'not_found')) throw error; }
  if (room) await event(room.sessionId, 'enforce_removal', 'system', { userId: ID.test(identity) ? identity : undefined, fromRoomId: room.id }).catch(() => undefined);
  return true;
}

/** A student removed from the class is taken out of any group too. */
export async function evictFromBreakouts(liveId: string, userId: string) {
  const assignments = await prisma.breakoutAssignment.findMany({ where: { userId, session: { liveClassId: liveId, status: { in: OPEN_SESSION } } } });
  for (const a of assignments) {
    await prisma.breakoutAssignment.delete({ where: { id: a.id } });
    await event(a.sessionId, 'evicted', 'system', { userId, fromRoomId: a.roomId });
    await kick(a.roomId, userId);
  }
  return assignments.length;
}
