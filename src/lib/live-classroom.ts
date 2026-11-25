import { DataPacket_Kind, RoomServiceClient, TrackSource } from 'livekit-server-sdk';
import { prisma } from '@/lib/db';
import { hasPermission } from '@/lib/permission-check';
import { consume } from '@/lib/rate-limit';

/**
 * KQ Classroom Pro — participant management for a live session.
 * Every decision here is enforced on the server (database + LiveKit RoomService);
 * the classroom UI only reflects it.
 */

export class ClassroomError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}

type Actor = { id: string; role?: string | null };
const ID = /^[A-Za-z0-9_-]{1,200}$/;
const MODERATION_RULE = { name: 'live-moderation', burst: 40, perMinute: 120 } as const;
const HAND_RULE = { name: 'live-hand', burst: 6, perMinute: 20 } as const;
const CHAT_RULE = { name: 'live-chat', burst: 10, perMinute: 40 } as const;
const REACTION_RULE = { name: 'live-reaction', burst: 8, perMinute: 30 } as const;
export const REACTION_EMOJIS = ['👏', '👍', '❤️', '🎉', '💡'] as const;
export const CHAT_TOPIC = 'kq-chat';
export const REACTION_TOPIC = 'kq-reaction';

export const SETTINGS = ['locked', 'waitingRoom', 'chatEnabled', 'reactionsEnabled', 'screenShareAllowed'] as const;
export type Setting = (typeof SETTINGS)[number];
export type ClassroomSettings = Record<Setting, boolean>;

/** Actions a limited assistant may take; everything else is for the host only. */
const ASSISTANT_ACTIONS = new Set(['admit', 'deny', 'lowerHand', 'mute', 'grant', 'revoke']);
const ACTIONS = new Set(['admit', 'deny', 'lowerHand', 'mute', 'muteAll', 'grant', 'revoke', 'remove', 'setAssistant', 'unsetAssistant', 'settings']);
const GRANTS = { microphone: [TrackSource.MICROPHONE], camera: [TrackSource.MICROPHONE, TrackSource.CAMERA],
  screen: [TrackSource.MICROPHONE, TrackSource.CAMERA, TrackSource.SCREEN_SHARE, TrackSource.SCREEN_SHARE_AUDIO] } as const;

const SESSION_SELECT = {
  id: true, status: true, instructorId: true, locked: true, waitingRoom: true, chatEnabled: true,
  reactionsEnabled: true, screenShareAllowed: true, course: { select: { id: true, instructorId: true } },
} as const;

export const roomName = (id: string) => `live_${id}`;

export function settingsOf(row: Partial<ClassroomSettings>): ClassroomSettings {
  return { locked: row.locked === true, waitingRoom: row.waitingRoom === true, chatEnabled: row.chatEnabled !== false,
    reactionsEnabled: row.reactionsEnabled !== false, screenShareAllowed: row.screenShareAllowed !== false };
}

/** null when LiveKit is not configured; callers decide whether that is fatal. */
export function roomService(): RoomServiceClient | null {
  const key = process.env.LIVEKIT_API_KEY?.trim();
  const secret = process.env.LIVEKIT_API_SECRET?.trim();
  const raw = process.env.NEXT_PUBLIC_LIVEKIT_URL?.trim();
  if (!key || !secret || !raw) return null;
  try {
    const url = new URL(raw);
    url.protocol = url.protocol === 'ws:' ? 'http:' : 'https:';
    return new RoomServiceClient(url.origin, key, secret);
  } catch { return null; }
}

async function isHost(actor: Actor, session: { instructorId: string; course: { instructorId: string } }) {
  if (actor.role === 'OWNER') return true;
  if (actor.role === 'ADMIN') return hasPermission(actor.id, 'LIVE_CLASSES');
  return actor.role === 'INSTRUCTOR' && (session.instructorId === actor.id || session.course.instructorId === actor.id);
}

/** Resolves the session and the actor's power over it: host, assistant, or nothing. */
export async function classroomAccess(actor: Actor, id: string) {
  if (!ID.test(id)) throw new ClassroomError(400, 'الجلسة غير صالحة');
  const session = await prisma.liveClass.findUnique({ where: { id }, select: SESSION_SELECT });
  if (!session) throw new ClassroomError(404, 'الجلسة غير موجودة');
  if (await isHost(actor, session)) return { session, power: 'host' as const, seat: null };
  const seat = await prisma.liveClassParticipant.findUnique({
    where: { liveClassId_userId: { liveClassId: id, userId: actor.id } }, select: { role: true, status: true },
  });
  if (seat?.role === 'assistant' && seat.status === 'admitted') return { session, power: 'assistant' as const, seat };
  // The seat read here is returned so callers do not read it a second time (same request, same row).
  return { session, power: null, seat };
}

async function audit(liveClassId: string, actorId: string, action: string, targetUserId?: string | null, detail?: object) {
  await prisma.liveClassAuditLog.create({ data: { liveClassId, actorId, action, targetUserId: targetUserId ?? null, detail: detail ?? undefined } });
}

/** Room metadata can only be written by the server, so every client may trust it. */
export async function publishRoomSettings(id: string, settings: ClassroomSettings, svc = roomService()) {
  if (!svc) return;
  try { await svc.updateRoomMetadata(roomName(id), JSON.stringify({ kq: 1, ...settings })); }
  catch { /* the room may not exist yet; the token route sends settings on join */ }
}

/**
 * LiveKit's own participants (recording egress, ingress, agents, SIP) are never seat-checked or removed:
 * removing the egress participant would cut the class recording. Only real people (STANDARD) are.
 */
export const isSystemParticipant = (kind: unknown) => kind !== undefined && kind !== null && kind !== 0 && kind !== 'STANDARD';

async function connectedIdentities(svc: RoomServiceClient, id: string) {
  try { return await svc.listParticipants(roomName(id)); } catch { return []; }
}

const isGone = (error: unknown) => {
  const e = error as { status?: number; code?: string } | null;
  return e?.status === 404 || e?.code === 'not_found';
};

/** Disconnects one identity. "Not in the room" counts as done; any other LiveKit failure is thrown. */
async function kick(svc: RoomServiceClient, room: string, identity: string) {
  try { await svc.removeParticipant(room, identity); }
  catch (error) { if (!isGone(error)) throw error; }
}

/**
 * Who may be connected to a class room without a seat: only a verified host (the session's instructor,
 * the OWNER, or an ADMIN with LIVE_CLASSES) whose account exists and is not banned. Anyone else without
 * a seat never went through admission (for example a token minted outside this app) and is removed.
 */
async function seatlessAllowed(identity: string, session: { instructorId: string; course: { instructorId: string } }) {
  const user = await prisma.user.findUnique({ where: { id: identity }, select: { id: true, role: true, isBanned: true } });
  if (!user || user.isBanned) return false;
  return isHost(user, session);
}

/**
 * Disconnects anyone in the room who is not allowed there: a removed, denied or still-pending seat, or no
 * seat and not a verified host. Returns the identities removed; a failed removal is left for the next
 * sweep or webhook retry instead of being reported as done.
 */
async function enforceSeats(svc: RoomServiceClient, id: string,
  everyone: { identity: string; kind?: unknown }[], seats?: { userId: string; status: string }[]) {
  const connected = everyone.filter(p => !isSystemParticipant(p.kind));
  if (!connected.length) return [];
  const identities = connected.map(p => p.identity);
  const list: { userId: string; status: string; role?: string }[] = seats ?? await prisma.liveClassParticipant.findMany({
    where: { liveClassId: id, userId: { in: identities } }, select: { userId: true, status: true, role: true },
  });
  const byUser = new Map(list.map(s => [s.userId, s.status]));
  const session = await prisma.liveClass.findUnique({ where: { id }, select: SESSION_SELECT });
  // An admitted seat is not enough: a banned account, or a student no longer enrolled in the course, loses
  // live access too (the ban or the enrollment change may come after the seat was granted).
  const admitted = list.filter(s => s.status === 'admitted').map(s => s.userId);
  const banned = new Set(admitted.length ? (await prisma.user.findMany({ where: { id: { in: admitted }, isBanned: true }, select: { id: true } })).map(u => u.id) : []);
  const students = list.filter(s => s.status === 'admitted' && (s.role ?? 'student') === 'student').map(s => s.userId);
  if (session && students.length) {
    const enrolled = new Set((await prisma.enrollment.findMany({ where: { courseId: session.course.id, userId: { in: students } }, select: { userId: true } })).map(e => e.userId));
    for (const s of students) if (!enrolled.has(s)) banned.add(s);
  }
  const removed: string[] = [];
  for (const identity of new Set(identities)) {
    const status = byUser.get(identity);
    if (status === 'admitted' && !banned.has(identity)) continue;
    if (!status && session && await seatlessAllowed(identity, session)) continue;
    try {
      await kick(svc, roomName(id), identity);
      removed.push(identity);
      if (!status) await audit(id, 'system', 'enforceRemoval', identity, { seat: 'none' }).catch(() => undefined);
    } catch {
      console.error('[live-classroom] removal failed; will retry on the next sweep');
    }
  }
  return removed;
}

const SWEEP_INTERVAL_MS = 10_000;
const lastSweep = new Map<string, number>();

/**
 * Seat enforcement that does not depend on the host's panel being open: it runs (at most every 10 s per
 * class) whenever any participant's client talks to the server, and on every LiveKit join webhook.
 */
export async function sweepClass(id: string, force = false) {
  const now = Date.now();
  if (!force && now - (lastSweep.get(id) ?? 0) < SWEEP_INTERVAL_MS) return [];
  lastSweep.set(id, now);
  if (lastSweep.size > 5000) lastSweep.clear();
  const svc = roomService();
  if (!svc) return [];
  try { return await enforceSeats(svc, id, await connectedIdentities(svc, id)); }
  catch { return []; }
}

/**
 * LiveKit webhook: a participant joined a class room. Removes them at once unless their seat is admitted
 * or they are a verified host. A failed removal THROWS, so the webhook answers 5xx and LiveKit retries.
 */
export async function enforceJoin(room: string | undefined, identity: string | undefined, kind?: unknown) {
  if (!room?.startsWith('live_') || !identity || isSystemParticipant(kind)) return false;
  const id = room.slice(5);
  if (!ID.test(id)) return false;
  const svc = roomService();
  if (!svc) return false;
  const session = await prisma.liveClass.findUnique({ where: { id }, select: SESSION_SELECT });
  let reason: string;
  if (!session) reason = 'no-session';
  else if (!ID.test(identity)) reason = 'bad-identity';
  else {
    const seat = await prisma.liveClassParticipant.findUnique({
      where: { liveClassId_userId: { liveClassId: id, userId: identity } }, select: { status: true, role: true },
    });
    // An admitted seat is not enough once the account is banned or (for a student) no longer enrolled.
    const banned = seat?.status === 'admitted' && !!(await prisma.user.findFirst({ where: { id: identity, isBanned: true }, select: { id: true } }));
    const unenrolled = seat?.status === 'admitted' && !banned && (seat.role ?? 'student') === 'student'
      && !(await prisma.enrollment.findUnique({ where: { userId_courseId: { userId: identity, courseId: session.course.id } }, select: { id: true } }));
    if (seat?.status === 'admitted' && !banned && !unenrolled) return false;
    if (!seat && await seatlessAllowed(identity, session)) return false;
    reason = banned ? 'banned' : unenrolled ? 'unenrolled' : seat?.status ?? 'none';
  }
  await kick(svc, room, identity);
  if (session) await audit(id, 'system', 'enforceRemoval', ID.test(identity) ? identity : null, { seat: reason }).catch(() => undefined);
  return true;
}

/** Pushes the stored settings into the LiveKit room (called once the host's studio is live). */
export async function syncRoomSettings(id: string) {
  const row = await prisma.liveClass.findUnique({ where: { id }, select: { locked: true, waitingRoom: true, chatEnabled: true, reactionsEnabled: true, screenShareAllowed: true } });
  if (row) await publishRoomSettings(id, settingsOf(row));
}

/** Snapshot for the host / assistant panel. */
export async function classroomState(actor: Actor, id: string) {
  const { session, power } = await classroomAccess(actor, id);
  if (!power) throw new ClassroomError(403, 'لا تملك صلاحية إدارة هذه الحصة');
  const [seats, log] = await Promise.all([
    prisma.liveClassParticipant.findMany({
      where: { liveClassId: id }, orderBy: { createdAt: 'asc' }, take: 500,
      select: { userId: true, status: true, role: true, handRaisedAt: true, removedReason: true, firstJoinedAt: true, user: { select: { name: true } } },
    }),
    power === 'host' ? prisma.liveClassAuditLog.findMany({ where: { liveClassId: id }, orderBy: { createdAt: 'desc' }, take: 50,
      select: { id: true, action: true, actorId: true, targetUserId: true, detail: true, createdAt: true } }) : Promise.resolve([]),
  ]);
  const svc = roomService();
  const connected = svc ? await connectedIdentities(svc, id) : [];
  const online = new Set(connected.map(p => p.identity));
  if (svc) {
    const removed = await enforceSeats(svc, id, connected, seats);
    for (const identity of removed) online.delete(identity);
  }
  return {
    power, status: session.status, settings: settingsOf(session), liveKitReady: !!svc,
    participants: seats.map(s => ({
      userId: s.userId, name: s.user.name || 'طالب', status: s.status, role: s.role, online: online.has(s.userId),
      handRaisedAt: s.handRaisedAt?.toISOString() ?? null, removedReason: s.removedReason, firstJoinedAt: s.firstJoinedAt?.toISOString() ?? null,
    })),
    audit: log.map(l => ({ ...l, createdAt: l.createdAt.toISOString() })),
  };
}

type Body = Record<string, unknown>;

function parse(body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ClassroomError(400, 'بيانات الطلب غير صالحة');
  const b = body as Body;
  if (typeof b.action !== 'string' || !ACTIONS.has(b.action)) throw new ClassroomError(400, 'الإجراء غير معروف');
  return b as Body & { action: string };
}

async function requireStudentSeat(id: string, courseId: string, userId: unknown) {
  if (typeof userId !== 'string' || !ID.test(userId)) throw new ClassroomError(400, 'المشارك غير صالح');
  const [user, enrollment, seat] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { id: true, role: true, isBanned: true } }),
    prisma.enrollment.findUnique({ where: { userId_courseId: { userId, courseId } }, select: { id: true } }),
    prisma.liveClassParticipant.findUnique({ where: { liveClassId_userId: { liveClassId: id, userId } }, select: { status: true, role: true } }),
  ]);
  if (!user || user.role !== 'STUDENT' || user.isBanned || !enrollment) throw new ClassroomError(403, 'هذا الإجراء متاح لطلاب الكورس فقط');
  return { userId, seat };
}

function needService() {
  const svc = roomService();
  if (!svc) throw new ClassroomError(503, 'خدمة البث غير مهيأة على الخادم');
  return svc;
}

async function setPublish(svc: RoomServiceClient, id: string, identity: string, sources: readonly TrackSource[]) {
  await svc.updateParticipant(roomName(id), identity, undefined, {
    canPublish: sources.length > 0, canPublishSources: [...sources], canSubscribe: true, canPublishData: true, canUpdateMetadata: false,
  });
}

async function muteAllTracks(svc: RoomServiceClient, id: string, identity: string, participants?: Awaited<ReturnType<RoomServiceClient['listParticipants']>>) {
  const list = participants ?? await connectedIdentities(svc, id);
  const p = list.find(x => x.identity === identity);
  for (const track of p?.tracks ?? []) {
    if (!track.muted) await svc.mutePublishedTrack(roomName(id), identity, track.sid, true).catch(() => undefined);
  }
}

/** Executes one moderation action. Returns a short Arabic confirmation. */
export async function moderate(actor: Actor, id: string, raw: unknown): Promise<string> {
  const body = parse(raw);
  if (!consume(MODERATION_RULE, actor.id).allowed) throw new ClassroomError(429, 'إجراءات كثيرة خلال وقت قصير، انتظر قليلاً');
  const { session, power } = await classroomAccess(actor, id);
  if (!power) throw new ClassroomError(403, 'لا تملك صلاحية إدارة هذه الحصة');
  if (power === 'assistant' && !ASSISTANT_ACTIONS.has(body.action)) throw new ClassroomError(403, 'هذا الإجراء للمدرّب فقط');
  if (['ended', 'cancelled'].includes(session.status)) throw new ClassroomError(409, 'انتهت هذه الحصة');
  const settings = settingsOf(session);
  const key = { liveClassId: id };

  if (body.action === 'settings') {
    const changes: Partial<ClassroomSettings> = {};
    for (const name of SETTINGS) if (typeof body[name] === 'boolean') changes[name] = body[name] as boolean;
    if (!Object.keys(changes).length) throw new ClassroomError(400, 'لم يتم تحديد أي إعداد');
    await prisma.liveClass.update({ where: { id }, data: changes });
    const next = { ...settings, ...changes };
    const svc = roomService();
    await publishRoomSettings(id, next, svc);
    // Chat and reactions are relayed by the server (relayMessage), so their switches need no LiveKit
    // permission change; the data channel stays open for polls, which are independent of both.
    if (svc && changes.screenShareAllowed === false) {
      for (const p of await connectedIdentities(svc, id)) {
        const sources = p.permission?.canPublishSources ?? [];
        if (!sources.includes(TrackSource.SCREEN_SHARE) || !(await prisma.liveClassParticipant.count({ where: { ...key, userId: p.identity } }))) continue;
        await setPublish(svc, id, p.identity, sources.filter(s => s !== TrackSource.SCREEN_SHARE && s !== TrackSource.SCREEN_SHARE_AUDIO)).catch(() => undefined);
      }
    }
    await audit(id, actor.id, 'settings', null, changes);
    return 'تم حفظ إعدادات الحصة';
  }

  if (body.action === 'muteAll') {
    const svc = needService();
    const list = await connectedIdentities(svc, id);
    const students = new Set((await prisma.liveClassParticipant.findMany({ where: key, select: { userId: true } })).map(s => s.userId));
    for (const p of list) if (students.has(p.identity)) await muteAllTracks(svc, id, p.identity, list);
    await audit(id, actor.id, 'muteAll');
    return 'تم كتم جميع الطلاب';
  }

  const { userId, seat } = await requireStudentSeat(id, session.course.id, body.userId);
  if (userId === actor.id) throw new ClassroomError(400, 'لا يمكنك تطبيق هذا الإجراء على نفسك');
  const where = { liveClassId_userId: { liveClassId: id, userId } };

  switch (body.action) {
    case 'admit':
    case 'deny': {
      if (seat?.status !== 'pending') throw new ClassroomError(409, 'لا يوجد طلب دخول معلّق لهذا الطالب');
      await prisma.liveClassParticipant.update({ where, data: { status: body.action === 'admit' ? 'admitted' : 'denied' } });
      await audit(id, actor.id, body.action, userId);
      return body.action === 'admit' ? 'تم قبول الطالب' : 'تم رفض الدخول';
    }
    case 'lowerHand': {
      if (!seat) throw new ClassroomError(404, 'الطالب ليس في الحصة');
      await prisma.liveClassParticipant.update({ where, data: { handRaisedAt: null } });
      await audit(id, actor.id, 'lowerHand', userId);
      return 'تم إنزال اليد';
    }
    case 'mute': {
      const svc = needService();
      await muteAllTracks(svc, id, userId);
      await audit(id, actor.id, 'mute', userId);
      return 'تم كتم الطالب';
    }
    case 'grant':
    case 'revoke': {
      if (seat?.status !== 'admitted') throw new ClassroomError(409, 'الطالب غير مقبول في الحصة');
      const media = body.action === 'revoke' ? null : body.media;
      if (media !== null && (typeof media !== 'string' || !(media in GRANTS))) throw new ClassroomError(400, 'نوع الصلاحية غير صالح');
      if (media === 'screen' && !settings.screenShareAllowed) throw new ClassroomError(409, 'مشاركة الشاشة معطّلة في إعدادات الحصة');
      const svc = needService();
      const online = (await connectedIdentities(svc, id)).some(p => p.identity === userId);
      if (!online) throw new ClassroomError(404, 'الطالب غير متصل بالبث حالياً');
      const sources = media ? GRANTS[media as keyof typeof GRANTS] : [];
      await setPublish(svc, id, userId, sources);
      if (!media) await muteAllTracks(svc, id, userId);
      else await prisma.liveClassParticipant.update({ where, data: { handRaisedAt: null } });
      await audit(id, actor.id, body.action, userId, media ? { media } : undefined);
      return media ? 'تم منح الصلاحية' : 'تم سحب صلاحيات الوسائط';
    }
    case 'remove': {
      const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 300) : '';
      await prisma.liveClassParticipant.upsert({
        where, update: { status: 'removed', role: 'student', handRaisedAt: null, removedReason: reason || null },
        create: { liveClassId: id, userId, status: 'removed', removedReason: reason || null },
      });
      // The seat is already 'removed', so the token route, the join webhook and the sweep all refuse
      // this student even if the immediate disconnect below fails; the failure is still reported.
      const svc = roomService();
      let disconnected = !svc;
      if (svc) { try { await kick(svc, roomName(id), userId); disconnected = true; } catch { disconnected = false; } }
      const detail = { ...(reason ? { reason } : {}), ...(disconnected ? {} : { disconnected: false }) };
      await audit(id, actor.id, 'remove', userId, Object.keys(detail).length ? detail : undefined);
      // Also out of any breakout group (loaded lazily: breakout rooms depend on this module).
      await import('@/lib/live-breakout').then(m => m.evictFromBreakouts(id, userId)).catch(() => undefined);
      return disconnected ? 'تمت إزالة الطالب من الحصة'
        : 'تم منع الطالب من الحصة، وتعذّر فصله فوراً؛ سيُفصل تلقائياً خلال ثوانٍ';
    }
    case 'setAssistant':
    case 'unsetAssistant': {
      if (seat?.status !== 'admitted') throw new ClassroomError(409, 'يجب أن يكون الطالب مقبولاً في الحصة أولاً');
      const assistant = body.action === 'setAssistant';
      await prisma.liveClassParticipant.update({ where, data: { role: assistant ? 'assistant' : 'student' } });
      await audit(id, actor.id, body.action, userId);
      return assistant ? 'تم تعيين الطالب مساعداً' : 'تم إلغاء صلاحية المساعد';
    }
  }
  throw new ClassroomError(400, 'الإجراء غير معروف');
}

/** Student raises or lowers their own hand; stored, ordered and survives reconnects. */
export async function setOwnHand(actor: Actor, id: string, raised: unknown) {
  if (typeof raised !== 'boolean') throw new ClassroomError(400, 'بيانات الطلب غير صالحة');
  if (!ID.test(id)) throw new ClassroomError(400, 'الجلسة غير صالحة');
  if (!consume(HAND_RULE, actor.id).allowed) throw new ClassroomError(429, 'انتظر قليلاً قبل رفع يدك مجدداً');
  const seat = await prisma.liveClassParticipant.findUnique({
    where: { liveClassId_userId: { liveClassId: id, userId: actor.id } }, select: { status: true, liveClass: { select: { status: true } } },
  });
  if (!seat || seat.status !== 'admitted' || seat.liveClass.status !== 'live') throw new ClassroomError(403, 'لست مشاركاً في هذه الحصة');
  await prisma.liveClassParticipant.update({
    where: { liveClassId_userId: { liveClassId: id, userId: actor.id } },
    data: { handRaisedAt: raised ? new Date() : null },
  });
  return raised;
}

/** Student view of their own seat: admission and hand state. */
export async function ownSeat(actor: Actor, id: string) {
  if (!ID.test(id)) throw new ClassroomError(400, 'الجلسة غير صالحة');
  const seat = await prisma.liveClassParticipant.findUnique({
    where: { liveClassId_userId: { liveClassId: id, userId: actor.id } }, select: { status: true, role: true, handRaisedAt: true },
  });
  // Every student page polls this, so seat enforcement keeps running even when the host panel is closed.
  void sweepClass(id);
  return { status: seat?.status ?? null, role: seat?.role ?? null, handRaised: !!seat?.handRaisedAt };
}

/**
 * Admission decision for a student asking for a token. Returns the seat role, or throws:
 * 403 removed/denied, 423 locked, 202 waiting for the host.
 */
export async function admitForToken(userId: string, session: { id: string; locked?: boolean; waitingRoom?: boolean }) {
  const where = { liveClassId_userId: { liveClassId: session.id, userId } };
  const seat = await prisma.liveClassParticipant.findUnique({ where, select: { status: true, role: true, firstJoinedAt: true } });
  if (seat?.status === 'removed') throw new ClassroomError(403, 'أزالك المدرّب من هذه الحصة');
  if (seat?.status === 'denied') throw new ClassroomError(403, 'رفض المدرّب طلب انضمامك لهذه الحصة');
  if (seat?.status === 'admitted') {
    if (!seat.firstJoinedAt) await prisma.liveClassParticipant.update({ where, data: { firstJoinedAt: new Date() } });
    return seat.role;
  }
  // A student already admitted may always rejoin after a dropped connection; only newcomers are stopped.
  if (session.locked) throw new ClassroomError(423, 'أغلق المدرّب الحصة أمام المنضمين الجدد');
  if (session.waitingRoom) {
    await prisma.liveClassParticipant.upsert({ where, update: {}, create: { liveClassId: session.id, userId, status: 'pending' } });
    throw new ClassroomError(202, 'أنت في غرفة الانتظار؛ سيسمح لك المدرّب بالدخول قريباً');
  }
  await prisma.liveClassParticipant.upsert({
    where, update: { status: 'admitted', firstJoinedAt: new Date() },
    create: { liveClassId: session.id, userId, status: 'admitted', firstJoinedAt: new Date() },
  });
  return 'student';
}

/** Ending a session must also close the LiveKit room so nobody lingers in it. */
export async function closeLiveRoom(actorId: string, id: string) {
  const svc = roomService();
  let closed = false;
  if (svc) {
    try { await svc.deleteRoom(roomName(id)); closed = true; }
    catch (error) {
      // A room LiveKit no longer knows is already closed; any other failure is reported so the host can retry.
      const e = error as { status?: number; code?: string };
      closed = e?.status === 404 || e?.code === 'not_found';
    }
  }
  await audit(id, actorId, 'end', null, { roomClosed: closed }).catch(() => undefined);
  return closed;
}

/**
 * Chat and reactions are relayed by the server: it checks the class settings, the sender's seat and a
 * rate limit, then broadcasts with RoomService.sendData. Clients only accept these topics from the
 * server, so disabling chat or reactions cannot be bypassed by publishing on the data channel directly.
 */
export async function relayMessage(actor: Actor, id: string, raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ClassroomError(400, 'بيانات الطلب غير صالحة');
  const body = raw as Body;
  const kind = body.kind;
  if (kind !== 'chat' && kind !== 'reaction') throw new ClassroomError(400, 'نوع الرسالة غير صالح');
  let text = '';
  if (kind === 'chat') {
    text = typeof body.text === 'string' ? body.text.trim().slice(0, 500) : '';
    if (!text) throw new ClassroomError(400, 'الرسالة فارغة');
  } else if (typeof body.emoji !== 'string' || !(REACTION_EMOJIS as readonly string[]).includes(body.emoji)) {
    throw new ClassroomError(400, 'التفاعل غير مسموح');
  }
  const { session, power } = await classroomAccess(actor, id);
  if (session.status !== 'live') throw new ClassroomError(409, 'الحصة ليست مباشرة الآن');
  if (power !== 'host') {
    const seat = await prisma.liveClassParticipant.findUnique({
      where: { liveClassId_userId: { liveClassId: id, userId: actor.id } }, select: { status: true },
    });
    if (seat?.status !== 'admitted') throw new ClassroomError(403, 'لست مشاركاً في هذه الحصة');
    const settings = settingsOf(session);
    if (kind === 'chat' && !settings.chatEnabled && power !== 'assistant') throw new ClassroomError(403, 'أوقف المدرّب الدردشة مؤقتاً');
    if (kind === 'reaction' && !settings.reactionsEnabled) throw new ClassroomError(403, 'أوقف المدرّب التفاعلات مؤقتاً');
  }
  if (!consume(kind === 'chat' ? CHAT_RULE : REACTION_RULE, actor.id).allowed) throw new ClassroomError(429, 'رسائل كثيرة خلال وقت قصير، انتظر قليلاً');
  const svc = needService();
  const sender = await prisma.user.findUnique({ where: { id: actor.id }, select: { name: true } });
  const payload = { type: kind, from: actor.id, name: sender?.name || 'مشارك', role: power ?? 'student',
    ...(kind === 'chat' ? { msg: text } : { emoji: body.emoji as string }), at: Date.now() };
  await svc.sendData(roomName(id), new TextEncoder().encode(JSON.stringify(payload)), DataPacket_Kind.RELIABLE,
    { topic: kind === 'chat' ? CHAT_TOPIC : REACTION_TOPIC });
  return payload;
}
