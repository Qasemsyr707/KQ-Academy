/* eslint-disable @typescript-eslint/no-require-imports */
// Revoked access must end LIVE access too: ban or enrollment removal while connected (class room and
// breakout groups), LiveKit outage during the removal (durable retry, never reported as done), old tokens,
// concurrent joins, two connections, late webhooks, repeated revocations, the safety sweep, system
// participants, unaffected students, and that no educational history is deleted. Private schema, fake LiveKit.
const assert = require('node:assert/strict');
const test = require('node:test');
const jwt = require('jsonwebtoken');
const { testDatabaseUrl, createIsolatedSchema } = require('./helpers/security-postgres.cjs');
const { loadTs } = require('./load-ts.cjs');

const skip = !testDatabaseUrl() && 'Requires the isolated PostgreSQL test database';

test('live access revocation (ban / enrollment removal)', { skip, timeout: 300000 }, async t => {
  const isolated = await createIsolatedSchema('revoke');
  const prisma = isolated.prisma;
  t.after(() => isolated.drop());
  // Fake LiveKit: who is connected where (identity → kind), removals, and an outage switch.
  const lk = { rooms: new Map(), removed: [], down: false };
  const inRoom = (room, identity, kind = 0) => { const m = lk.rooms.get(room) ?? new Map(); m.set(identity, kind); lk.rooms.set(room, m); };
  class RoomServiceClient {
    async removeParticipant(room, identity) {
      if (lk.down) throw Object.assign(new Error('unavailable'), { status: 503 });
      const m = lk.rooms.get(room);
      if (!m?.has(identity)) throw Object.assign(new Error('not found'), { status: 404 });
      m.delete(identity); lk.removed.push([room, identity]);
    }
    async listParticipants(room) { if (lk.down) throw new Error('unavailable'); return [...(lk.rooms.get(room) ?? new Map())].map(([identity, kind]) => ({ identity, kind })); }
    async sendData() {} async createRoom(o) { return { name: o.name }; } async deleteRoom() {} async updateRoomMetadata() {} async updateParticipant() {} async mutePublishedTrack() {}
  }
  Object.assign(process.env, { LIVEKIT_API_KEY: 'rv-key', LIVEKIT_API_SECRET: 'rv-secret-0123456789abcdef0123', NEXT_PUBLIC_LIVEKIT_URL: 'wss://lk.example.invalid', NEXTAUTH_SECRET: 'rv-nextauth-secret-0123456789abcdef' });
  const sdk = require('livekit-server-sdk');
  const mocks = {
    '@/lib/db': { prisma }, 'livekit-server-sdk': { ...sdk, RoomServiceClient },
    '@/lib/rate-limit': { consume: () => ({ allowed: true, retryAfter: 0 }), RATE_LIMIT_MESSAGE: 'x', limitRequest: () => null },
    '@/lib/auth': { authOptions: {} }, 'next-auth': { getServerSession: async () => null },
  };
  const cache = new Map();
  const L = n => loadTs(`../src/lib/${n}.ts`, mocks, cache);
  const revoke = L('live-access-revocation'); const classroom = L('live-classroom'); const breakout = L('live-breakout');
  const access = L('livekit-access'); const board = L('live-whiteboard'); const activity = L('live-activity');
  const replay = L('recording-replay'); const ai = L('ai/lecture-ai');

  const T = { id: 'rv_t', role: 'INSTRUCTOR' };
  const S = ['a', 'b', 'c', 'd'].map(k => ({ id: `rv_${k}`, role: 'STUDENT' }));
  const [sa, sb, sc, sd] = S;
  await prisma.user.createMany({ data: [T, ...S].map(u => ({ id: u.id, email: `${u.id}@example.invalid`, name: u.id, password: 'x', role: u.role })) });
  await prisma.course.create({ data: { id: 'rv_c', title: 'c', category: 'test', instructorId: T.id, status: 'PUBLISHED' } });
  await prisma.enrollment.createMany({ data: S.map(s => ({ userId: s.id, courseId: 'rv_c' })) });
  const liveId = 'rv_l'; const main = `live_${liveId}`;
  await prisma.liveClass.create({ data: { id: liveId, title: 'l', instructorId: T.id, courseId: 'rv_c', scheduledAt: new Date(), status: 'live', startedAt: new Date() } });
  await prisma.liveClassParticipant.createMany({ data: S.map(s => ({ liveClassId: liveId, userId: s.id, status: 'admitted' })) });
  await breakout.breakoutAction(T, liveId, { action: 'create', count: 2, durationSec: 900 });
  await breakout.breakoutAction(T, liveId, { action: 'open' });
  const roomOf = async u => { const a = await prisma.breakoutAssignment.findFirst({ where: { userId: u.id } }); return a ? (await prisma.breakoutRoom.findUnique({ where: { id: a.roomId } })).livekitRoom : null; };
  const token = async u => (await access.serveLiveKitToken(new Request('https://academy.test/x', { headers: { authorization: `Bearer ${jwt.sign({ id: u.id }, process.env.NEXTAUTH_SECRET)}` } }), { liveClassId: liveId })).status;
  const ban = async u => prisma.user.update({ where: { id: u.id }, data: { isBanned: true } });
  // Everyone connected: the class room (the instructor + recorder too) and each student's group.
  inRoom(main, T.id); inRoom(main, 'EG_recorder', 2);
  for (const s of S) { inRoom(main, s.id); inRoom(await roomOf(s), s.id); }
  const quiz = await activity.quizAction(T, liveId, { action: 'create', title: 'q', durationSec: 300, questions: [{ text: 'x', options: ['a', 'b'], correct: 0 }] });
  await activity.quizAction(T, liveId, { action: 'open', quizId: quiz.quizId });
  await activity.quizAction(sb, liveId, { action: 'start', quizId: quiz.quizId });

  await t.test('ban while talking in a group: removed from class AND group at once; old token refused on rejoin; new token refused', async () => {
    const group = await roomOf(sa);
    await ban(sa);
    const r = await revoke.revokeLiveAccess(sa.id, 'banned');
    assert.deepEqual([r.removed, r.pending], [r.rooms, 0]);
    assert.ok(lk.removed.some(x => x[0] === main && x[1] === sa.id) && lk.removed.some(x => x[0] === group && x[1] === sa.id), 'both rooms');
    assert.equal(lk.rooms.get(group).has(sa.id), false, 'no longer receiving the group media');
    // The client reconnects with its still-valid token → join webhooks refuse it in both rooms.
    inRoom(main, sa.id); inRoom(group, sa.id);
    assert.equal(await classroom.enforceJoin(main, sa.id, 0), true);
    assert.equal(await breakout.enforceBreakoutJoin(group, sa.id, 0), true);
    assert.equal(await token(sa), 401, 'no new token for a banned account');
    assert.equal(lk.rooms.get(main).has(sb.id) && lk.rooms.get(main).has(T.id) && lk.rooms.get(main).has('EG_recorder'), true, 'others untouched');
  });

  await t.test('LiveKit down during the removal: kept pending (not reported done), retried until LiveKit confirms', async () => {
    await ban(sc);
    lk.down = true;
    const r = await revoke.revokeLiveAccess(sc.id, 'banned');
    assert.equal(r.removed, 0);
    assert.equal(r.pending, r.rooms);
    const rows = await prisma.liveAccessRevocation.findMany({ where: { userId: sc.id } });
    assert.ok(rows.length >= 2 && rows.every(x => x.status === 'pending' && x.attempts === 1 && x.lastError));
    // A second revocation while still pending reuses the same rows.
    await revoke.revokeLiveAccess(sc.id, 'banned');
    assert.equal(await prisma.liveAccessRevocation.count({ where: { userId: sc.id } }), rows.length);
    // Not due yet → untouched; due + LiveKit back → done.
    lk.down = false;
    assert.equal((await revoke.processRevocations()).due, 0, 'back-off respected');
    await prisma.liveAccessRevocation.updateMany({ where: { userId: sc.id }, data: { nextAttemptAt: new Date() } });
    const p = await revoke.processRevocations();
    assert.equal(p.done, rows.length);
    assert.equal(await prisma.liveAccessRevocation.count({ where: { userId: sc.id, status: 'pending' } }), 0);
    assert.equal(lk.rooms.get(main).has(sc.id), false);
  });

  await t.test('enrollment removed while in a group: out of class and group; no token; no content; history kept', async () => {
    const group = await roomOf(sb);
    const attemptsBefore = await prisma.liveQuizAttempt.count({ where: { userId: sb.id } });
    await prisma.liveAttendanceSession.create({ data: { liveClassId: liveId, userId: sb.id, totalSec: 600 } });
    await prisma.enrollment.delete({ where: { userId_courseId: { userId: sb.id, courseId: 'rv_c' } } });
    const r = await revoke.revokeLiveAccess(sb.id, 'unenrolled', { courseId: 'rv_c' });
    assert.ok(r.removed >= 2 && r.pending === 0);
    assert.equal(lk.rooms.get(group).has(sb.id), false);
    assert.equal(await prisma.breakoutAssignment.count({ where: { userId: sb.id } }), 0, 'left the group');
    inRoom(main, sb.id);
    assert.equal(await classroom.enforceJoin(main, sb.id, 0), true, 'old token: refused on rejoin');
    assert.equal(await token(sb), 403, 'no new token');
    await assert.rejects(board.readBoard(sb, liveId), e => e.status === 403, 'board');
    await assert.rejects(activity.readActivity(sb, liveId), e => e.status === 403, 'quizzes/polls');
    await assert.rejects(replay.courseRecordings(sb, 'rv_c'), e => e.status === 403, 'recordings');
    await assert.rejects(ai.learningCenter(sb, 'rv_c'), e => e.status === 403, 'AI assistant');
    assert.equal(await prisma.liveQuizAttempt.count({ where: { userId: sb.id } }), attemptsBefore, 'answers kept');
    assert.equal(await prisma.liveAttendanceSession.count({ where: { userId: sb.id } }), 1, 'attendance history kept');
    assert.equal(await prisma.liveClassParticipant.count({ where: { userId: sb.id } }), 1, 'seat row kept (re-enrolling restores access)');
  });

  await t.test('join racing the ban, two connections, late webhook, already-banned user: always ends outside', async () => {
    await prisma.user.update({ where: { id: sd.id }, data: { isBanned: true } });
    inRoom(main, sd.id);
    const [joinKicked] = await Promise.all([classroom.enforceJoin(main, sd.id, 0), revoke.revokeLiveAccess(sd.id, 'banned')]);
    assert.equal(lk.rooms.get(main).has(sd.id), false, `removed (join kicked: ${joinKicked})`);
    // A second device connects (same identity, LiveKit keeps one) and a late join webhook arrives.
    inRoom(main, sd.id);
    assert.equal(await classroom.enforceJoin(main, sd.id, 0), true);
    // Revoking an already-banned, already-removed user is harmless (not in room = done).
    const again = await revoke.revokeLiveAccess(sd.id, 'banned');
    assert.equal(again.pending, 0);
  });

  await t.test('safety sweep: access revoked directly in the database is still enforced in class and group rooms', async () => {
    // A student re-enrolled + unbanned for this check, then banned without calling revokeLiveAccess.
    const e = { id: 'rv_e', role: 'STUDENT' };
    await prisma.user.create({ data: { id: e.id, email: 'rv_e@example.invalid', name: 'e', password: 'x', role: 'STUDENT' } });
    await prisma.enrollment.create({ data: { userId: e.id, courseId: 'rv_c' } });
    await prisma.liveClassParticipant.create({ data: { liveClassId: liveId, userId: e.id, status: 'admitted' } });
    await breakout.breakoutAction(T, liveId, { action: 'assign', userId: e.id, roomId: (await prisma.breakoutRoom.findFirst({ where: { liveClassId: liveId } })).id });
    const group = await roomOf(e);
    inRoom(main, e.id); inRoom(group, e.id); inRoom(group, 'EG_x', 'EGRESS');
    await prisma.user.update({ where: { id: e.id }, data: { isBanned: true } });
    const s = await revoke.sweepRevokedAccess();
    assert.ok(s.removed >= 2);
    assert.equal(lk.rooms.get(main).has(e.id) || lk.rooms.get(group).has(e.id), false);
    assert.equal(lk.rooms.get(group).has('EG_x') && lk.rooms.get(main).has('EG_recorder'), true, 'system participants never removed');
    assert.equal(lk.rooms.get(main).has(T.id), true, 'instructor stays');
  });

  await t.test('board after the class ends: enrolled students who attended may read (no drawing); revoked users may not', async () => {
    const other = { id: 'rv_f', role: 'STUDENT' };
    await prisma.user.create({ data: { id: other.id, email: 'rv_f@example.invalid', name: 'f', password: 'x', role: 'STUDENT' } });
    await prisma.enrollment.create({ data: { userId: other.id, courseId: 'rv_c' } });
    await prisma.liveClassParticipant.create({ data: { liveClassId: liveId, userId: other.id, status: 'admitted' } });
    await prisma.liveClass.update({ where: { id: liveId }, data: { status: 'ended', endedAt: new Date() } });
    const b = await board.readBoard(other, liveId);
    assert.equal(b.canDraw, false);
    await assert.rejects(board.submitOp(other, liveId, { clientOpId: 'late1', pageId: b.pages[0].id, type: 'add', data: { id: 'late', kind: 'pen', color: '#000000', width: 2, points: [0, 0, 1, 1] } }), e => e.status === 403);
    await assert.rejects(board.readBoard(sb, liveId), e => e.status === 403, 'unenrolled');
    const never = { id: 'rv_g', role: 'STUDENT' };
    await prisma.user.create({ data: { id: never.id, email: 'rv_g@example.invalid', name: 'g', password: 'x', role: 'STUDENT' } });
    await prisma.enrollment.create({ data: { userId: never.id, courseId: 'rv_c' } });
    await assert.rejects(board.readBoard(never, liveId), e => e.status === 403, 'enrolled but never admitted to this class');
    assert.equal((await board.readBoard(T, liveId)).power, 'host');
  });
});
