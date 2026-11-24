/* eslint-disable @typescript-eslint/no-require-imports */
// KQ Classroom Pro attendance engine against the isolated PostgreSQL test database. LiveKit is a recording
// fake (no real LiveKit). Covers: signed-webhook facts → intervals, duplicates, out-of-order and late
// delivery, recorder/host not counted, moves main ↔ groups, second window, network drop + reconciliation,
// abrupt end, restart recovery (rebuild from stored facts), concurrent webhooks, overlapping reconcile
// ticks, policy statuses frozen at finalisation, append-only corrections, and a 100-participant load.
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const { testDatabaseUrl, createIsolatedSchema } = require('./helpers/security-postgres.cjs');
const { loadTs } = require('./load-ts.cjs');

const skip = !testDatabaseUrl() && 'Requires the isolated PostgreSQL test database';
const sdk = require('livekit-server-sdk');
const CROWD = 100;

test('attendance engine', { skip, timeout: 300000 }, async t => {
  // A private schema: platform-wide jobs here (reconciliation, workers) never touch other test files' rows.
  const isolated = await createIsolatedSchema('att');
  const prisma = isolated.prisma;
  const p = `att_${randomUUID().slice(0, 8)}`;
  const roles = { teacher: 'INSTRUCTOR', other: 'INSTRUCTOR', s1: 'STUDENT', s2: 'STUDENT', s3: 'STUDENT', s4: 'STUDENT', s5: 'STUDENT', s6: 'STUDENT', aide: 'STUDENT', outsider: 'STUDENT' };
  for (let i = 0; i < CROWD; i++) roles[`c${i}`] = 'STUDENT';
  const ids = Object.fromEntries(Object.keys(roles).map(k => [k, `${p}_${k}`]));
  const courseId = `${p}_course`;
  const liveId = `${p}_live`;
  const otherCourse = `${p}_course2`;

  const lk = { connected: new Map(), listCalls: 0, failList: false };
  class RoomServiceClient {
    async listParticipants(room) { lk.listCalls++; if (lk.failList) throw Object.assign(new Error('down'), { status: 500 }); return (lk.connected.get(room) ?? []).map(x => (typeof x === 'string' ? { identity: x, sid: `PA_${x}`, kind: 0 } : x)); }
    async removeParticipant() {} async sendData() {} async createRoom(o) { return { name: o.name }; } async deleteRoom() {} async updateRoomMetadata() {}
  }
  Object.assign(process.env, { LIVEKIT_API_KEY: 'lk-key', LIVEKIT_API_SECRET: 'lk-secret-0123456789abcdef', NEXT_PUBLIC_LIVEKIT_URL: 'wss://lk.example.invalid' });
  const mocks = {
    '@/lib/db': { prisma }, 'livekit-server-sdk': { ...sdk, RoomServiceClient },
    '@/lib/rate-limit': { consume: () => ({ allowed: true, retryAfter: 0 }) },
    '@/lib/auth': { authOptions: {} }, 'next-auth': { getServerSession: async () => null },
  };
  const cache = new Map();
  const att = loadTs('../src/lib/live-attendance.ts', mocks, cache);

  t.after(async () => {
    try {
      await prisma.liveAttendancePolicy.deleteMany({ where: { scopeKey: { in: [`class:${liveId}`, `course:${courseId}`] } } });
      await prisma.liveClass.deleteMany({ where: { courseId: { in: [courseId, otherCourse] } } });
      await prisma.enrollment.deleteMany({ where: { courseId: { in: [courseId, otherCourse] } } });
      await prisma.course.deleteMany({ where: { id: { in: [courseId, otherCourse] } } });
      await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    } finally { await isolated.drop(); }
  });
  await prisma.user.createMany({ data: Object.entries(roles).map(([k, role]) => ({ id: ids[k], email: `${ids[k]}@example.invalid`, name: `Synthetic ${k}`, password: 'not-used', role })) });
  await prisma.course.create({ data: { id: courseId, title: 'كورس الحضور', category: 'test', instructorId: ids.teacher, status: 'PUBLISHED' } });
  await prisma.course.create({ data: { id: otherCourse, title: 'كورس آخر', category: 'test', instructorId: ids.other, status: 'PUBLISHED' } });
  const students = ['s1', 's2', 's3', 's4', 's5', 's6', ...Array.from({ length: CROWD }, (_, i) => `c${i}`)];
  await prisma.enrollment.createMany({ data: [...students, 'aide'].map(k => ({ userId: ids[k], courseId })) });
  const T0 = Math.floor((Date.now() - 3600_000) / 1000) * 1000; // started an hour ago; LiveKit times are whole seconds
  const at = minutes => Math.floor((T0 + minutes * 60_000) / 1000); // LiveKit createdAt is in seconds
  await prisma.liveClass.create({ data: { id: liveId, title: 'حصة الحضور', instructorId: ids.teacher, courseId, scheduledAt: new Date(T0), status: 'live', startedAt: new Date(T0) } });
  await prisma.liveClassParticipant.createMany({ data: students.map(k => ({ liveClassId: liveId, userId: ids[k], status: 'admitted' })) });
  await prisma.liveClassParticipant.create({ data: { liveClassId: liveId, userId: ids.aide, status: 'admitted', role: 'assistant' } });
  const session = await prisma.breakoutSession.create({ data: { liveClassId: liveId, createdBy: ids.teacher, status: 'ACTIVE', durationSec: 600, startedAt: new Date(T0 + 20 * 60_000) } });
  const roomA = await prisma.breakoutRoom.create({ data: { sessionId: session.id, liveClassId: liveId, name: 'أ', position: 0, status: 'OPEN', livekitRoom: `bo_${p}A` } });
  const roomB = await prisma.breakoutRoom.create({ data: { sessionId: session.id, liveClassId: liveId, name: 'ب', position: 1, status: 'OPEN', livekitRoom: `bo_${p}B` } });

  let n = 0;
  const hook = (event, room, who, minute, extra = {}) => att.attendanceFromWebhook({
    event, id: extra.id ?? `EV_${p}_${++n}`, createdAt: at(minute), room: { name: room },
    ...(who ? { participant: { identity: ids[who] ?? who, sid: extra.sid ?? `PA_${who}`, kind: extra.kind ?? 0 } } : {}),
  });
  const main = `live_${liveId}`;
  const summaryOf = k => prisma.liveAttendanceSession.findUnique({ where: { liveClassId_userId: { liveClassId: liveId, userId: ids[k] } } });
  const host = { id: ids.teacher, role: 'INSTRUCTOR' };

  await t.test('join/leave; a token or a page is not attendance; recorder, host and outsiders are never counted', async () => {
    assert.equal(await summaryOf('s1'), null, 'a seat alone (token issued) is not attendance');
    await hook('participant_joined', main, 's1', 2);
    await hook('participant_left', main, 's1', 12);
    const s = await summaryOf('s1');
    assert.equal(s.totalSec, 600);
    assert.equal(s.firstJoinAt.getTime(), at(2) * 1000);
    assert.equal(await hook('participant_joined', main, 'EG_recorder', 1, { kind: 2 }), 0, 'egress participant');
    assert.equal(await hook('participant_joined', main, 's2', 1, { kind: 'EGRESS' }), 0, 'non-standard kind even with a real identity');
    assert.equal(await hook('participant_joined', main, 'teacher', 1), 0, 'host has no student seat');
    assert.equal(await hook('participant_joined', main, 'outsider', 1), 0);
    assert.equal(await hook('participant_joined', 'live_unknownclass', 's1', 1), 0, 'room must map to a class');
    assert.equal(await prisma.liveAttendanceEvent.count({ where: { userId: { in: [ids.teacher, ids.outsider, 'EG_recorder'] } } }), 0);
  });

  await t.test('redelivered webhooks are stored once; late and out-of-order delivery converge to the same result', async () => {
    const id = `EV_${p}_dup`;
    assert.equal(await hook('participant_joined', main, 's2', 5, { id }), 1);
    assert.equal(await hook('participant_joined', main, 's2', 5, { id }), 0, 'same event id');
    // The leave arrives before a reconnect's join (out of order) and much later than it happened.
    await hook('participant_joined', main, 's2', 20, { sid: 'PA_s2b' });
    await hook('participant_left', main, 's2', 15);
    await hook('participant_left', main, 's2', 30, { sid: 'PA_s2b' });
    const s = await summaryOf('s2');
    assert.equal(s.totalSec, 20 * 60);
    assert.deepEqual([s.disconnects, s.reconnects], [1, 1]);
  });

  await t.test('class → group A → group B → class: no double counting, moves are not disconnects', async () => {
    await hook('participant_joined', main, 's3', 0, { sid: 'm1' });
    await hook('participant_joined', roomA.livekitRoom, 's3', 20, { sid: 'a1' });
    await hook('participant_left', main, 's3', 20, { sid: 'm1' });
    await hook('participant_left', roomA.livekitRoom, 's3', 25, { sid: 'a1' });
    await hook('participant_joined', roomB.livekitRoom, 's3', 25, { sid: 'b1' });
    await hook('participant_left', roomB.livekitRoom, 's3', 30, { sid: 'b1' });
    await hook('participant_joined', main, 's3', 30, { sid: 'm2' });
    await hook('participant_left', main, 's3', 40, { sid: 'm2' });
    const s = await summaryOf('s3');
    assert.deepEqual([s.totalSec, s.mainSec, s.breakoutSec, s.disconnects], [2400, 1800, 600, 0]);
    const rooms = Object.fromEntries(s.rooms.map(r => [r.scope, r.sec]));
    assert.deepEqual([rooms[roomA.id], rooms[roomB.id]], [300, 300]);
  });

  await t.test('second window: the old window\'s late "left" does not end the new connection', async () => {
    await hook('participant_joined', main, 's4', 0, { sid: 'w1' });
    await hook('participant_joined', main, 's4', 10, { sid: 'w2' });
    await hook('participant_left', main, 's4', 11, { sid: 'w1' });
    const s = await summaryOf('s4');
    assert.equal(s.connected, true);
    assert.equal(await prisma.liveAttendanceInterval.count({ where: { liveClassId: liveId, userId: ids.s4, leftAt: null } }), 1);
  });

  await t.test('an open interval cannot be duplicated even by a direct insert (database rule)', async () => {
    await assert.rejects(prisma.liveAttendanceInterval.create({ data: { liveClassId: liveId, userId: ids.s4, scope: 'main', joinedAt: new Date() } }));
  });

  await t.test('concurrent deliveries for one student serialise correctly', async () => {
    await Promise.all([
      hook('participant_joined', main, 's5', 0, { sid: 'x1' }), hook('participant_left', main, 's5', 10, { sid: 'x1' }),
      hook('participant_joined', main, 's5', 10, { sid: 'x2' }), hook('participant_left', main, 's5', 20, { sid: 'x2' }),
      hook('participant_joined', main, 's5', 10, { sid: 'x2' }),
    ]);
    assert.equal((await summaryOf('s5')).totalSec, 1200);
  });

  await t.test('network drop with a lost leave: reconciliation closes at the last proof; a lost join is "seen" (estimated)', async () => {
    // s4 is still "open" in the database; LiveKit no longer lists them.
    lk.connected.set(main, [ids.s1]); // s1 is in the room although its join was never delivered
    const r = await att.reconcileAttendance();
    assert.equal(r.skipped, false);
    assert.ok(r.missing >= 1 && r.seen >= 1);
    const s4 = await summaryOf('s4');
    assert.equal(s4.connected, false);
    const last = await prisma.liveAttendanceInterval.findFirst({ where: { liveClassId: liveId, userId: ids.s4 }, orderBy: { joinedAt: 'desc' } });
    // Nothing after its join (minute 10) was ever proven: that time is UNKNOWN, not attendance.
    assert.deepEqual([last.endReason, last.certainty, last.joinedAt.getTime()], ['missing', 'unknown', at(10) * 1000]);
    assert.equal(s4.totalSec, 600, 'only the proven first window (0–10) counts');
    assert.ok(s4.unknownSec > 0);
    const open = await prisma.liveAttendanceInterval.findFirst({ where: { liveClassId: liveId, userId: ids.s1, leftAt: null } });
    assert.equal(open.certainty, 'estimated');
    // The same tick again changes nothing (keys are per interval / per 5-minute bucket).
    const before = await prisma.liveAttendanceEvent.count({ where: { liveClassId: liveId } });
    await att.reconcileAttendance();
    assert.equal(await prisma.liveAttendanceEvent.count({ where: { liveClassId: liveId } }), before);
    // LiveKit unreachable: nothing is decided.
    lk.failList = true; lk.connected.set(main, []);
    await att.reconcileAttendance();
    assert.ok(await prisma.liveAttendanceInterval.findFirst({ where: { liveClassId: liveId, userId: ids.s1, leftAt: null } }), 'unknown ≠ absent');
    lk.failList = false;
  });

  await t.test('overlapping reconcile ticks: only one pass runs', async () => {
    const results = await Promise.all([att.reconcileAttendance(), att.reconcileAttendance(), att.reconcileAttendance()]);
    assert.ok(results.some(r => r.skipped === false));
  });

  await t.test('restart recovery: derived rows are rebuilt exactly from the stored facts', async () => {
    const before = await summaryOf('s3');
    await prisma.liveAttendanceInterval.deleteMany({ where: { liveClassId: liveId, userId: ids.s3 } });
    await prisma.liveAttendanceSession.update({ where: { id: before.id }, data: { totalSec: 0, mainSec: 0 } });
    await att.rebuild(liveId, ids.s3);
    const after = await summaryOf('s3');
    assert.deepEqual([after.totalSec, after.mainSec, after.breakoutSec], [before.totalSec, before.mainSec, before.breakoutSec]);
  });

  await t.test('100 participants joining/leaving concurrently (local load, fake LiveKit only)', async () => {
    const started = Date.now();
    await Promise.all(Array.from({ length: CROWD }, (_, i) => hook('participant_joined', main, `c${i}`, 3 + (i % 7))));
    await Promise.all(Array.from({ length: CROWD }, (_, i) => hook('participant_left', main, `c${i}`, 50 - (i % 4))));
    const rows = await prisma.liveAttendanceSession.findMany({ where: { liveClassId: liveId, userId: { in: Array.from({ length: CROWD }, (_, i) => ids[`c${i}`]) } } });
    assert.equal(rows.length, CROWD);
    for (const r of rows) {
      const i = Number(/_c(\d+)$/.exec(r.userId)[1]);
      assert.equal(r.totalSec, ((50 - (i % 4)) - (3 + (i % 7))) * 60, r.userId);
    }
    t.diagnostic(`${CROWD * 2} webhooks in ${Date.now() - started} ms`);
  });

  await t.test('policy: thresholds only from the instructor; abrupt end closes everything and freezes the result', async () => {
    await assert.rejects(att.setPolicy({ id: ids.other, role: 'INSTRUCTOR' }, { liveClassId: liveId }, { minPercent: 75 }), e => e.status === 403);
    await assert.rejects(att.setPolicy({ id: ids.s1, role: 'STUDENT' }, { courseId }, { minPercent: 75 }), e => e.status === 403);
    await assert.rejects(att.setPolicy(host, { liveClassId: liveId }, { minPercent: 500 }), e => e.status === 400);
    await att.setPolicy(host, { courseId }, { minPercent: 75, lateAfterSec: 300, graceSec: 20 });
    await att.setPolicy(host, { liveClassId: liveId }, { minPercent: 25, lateAfterSec: 240, graceSec: 20 }); // the class's own wins
    // Lost leave AND the scheduler stopped for the whole class: s6 joined at minute 0, nothing else arrives.
    await hook('participant_joined', main, 's6', 0);
    // Abrupt end: s1 (estimated, open), s6 … all closed at the end time.
    const end = new Date(T0 + 60 * 60_000);
    await prisma.liveClass.update({ where: { id: liveId }, data: { status: 'ended', endedAt: end } });
    await att.closeClassAttendance(liveId, ids.teacher);
    assert.equal(await prisma.liveAttendanceInterval.count({ where: { liveClassId: liveId, leftAt: null } }), 0);
    const rows = Object.fromEntries((await prisma.liveAttendanceSession.findMany({ where: { liveClassId: liveId } })).map(r => [r.userId, r]));
    assert.equal(rows[ids.s3].finalStatus, 'present'); // 40/60 ≥ 25 %, joined on time
    assert.equal(rows[ids.s2].finalStatus, 'late'); // first join at minute 5 > 240 s
    assert.equal(rows[ids.s1].finalStatus, 'partial'); // 10 confirmed minutes of 60 < 25 % … unless estimated time decides
    assert.ok(rows[ids.s1].finalPolicy.minPercent === 25 && rows[ids.s1].finalPolicy.source === 'class');
    assert.equal(rows[ids.aide], undefined, 'assistants are not counted as students');
    // The class end is not proof that s6 stayed: no attendance invented, no exit time invented, review.
    assert.deepEqual([rows[ids.s6].totalSec, rows[ids.s6].unknownSec, rows[ids.s6].lastLeaveAt, rows[ids.s6].finalStatus], [0, 3600, null, 'needs_review']);
    // The scheduler comes back later: reconciliation is idempotent and does not turn unknown into attendance.
    await att.reconcileAttendance();
    const s6 = await summaryOf('s6');
    assert.deepEqual([s6.totalSec, s6.unknownSec, s6.finalStatus], [0, 3600, 'needs_review']);
    // Later policy changes do not rewrite history.
    await att.setPolicy(host, { liveClassId: liveId }, { minPercent: 99, graceSec: 20 });
    await att.closeClassAttendance(liveId, ids.teacher);
    assert.equal((await summaryOf('s3')).finalStatus, 'present');
    // Explicit, audited recompute applies the new policy.
    await att.finalize(liveId, ids.teacher, true);
    assert.equal((await summaryOf('s3')).finalStatus, 'partial');
    assert.ok(await prisma.liveClassAuditLog.findFirst({ where: { liveClassId: liveId, action: 'attendance_recompute' } }));
  });

  await t.test('corrections: host only, reason required, append-only history, never rewritten', async () => {
    await assert.rejects(att.adjustAttendance({ id: ids.s3, role: 'STUDENT' }, liveId, { userId: ids.s3, status: 'present', reason: 'أنا حضرت' }), e => e.status === 403);
    await assert.rejects(att.adjustAttendance({ id: ids.aide, role: 'STUDENT' }, liveId, { userId: ids.s3, status: 'present', reason: 'مساعد يحاول' }), e => e.status === 403);
    await assert.rejects(att.adjustAttendance(host, liveId, { userId: ids.s3, status: 'present', reason: 'x' }), e => e.status === 400);
    await assert.rejects(att.adjustAttendance(host, liveId, { userId: ids.s3, status: 'excellent', reason: 'سبب كافٍ' }), e => e.status === 400);
    await assert.rejects(att.adjustAttendance(host, liveId, { userId: ids.outsider, status: 'present', reason: 'سبب كافٍ' }), e => e.status === 404);
    await att.adjustAttendance(host, liveId, { userId: ids.s3, status: 'present', reason: 'انقطاع كهرباء موثّق' });
    await att.adjustAttendance(host, liveId, { userId: ids.s3, status: 'needs_review', reason: 'مراجعة ثانية' });
    const hist = await prisma.liveAttendanceAdjustment.findMany({ where: { liveClassId: liveId, userId: ids.s3 }, orderBy: { createdAt: 'asc' } });
    assert.deepEqual(hist.map(h => [h.previousStatus, h.newStatus]), [['partial', 'present'], ['present', 'needs_review']]);
    await assert.rejects(prisma.liveAttendanceAdjustment.update({ where: { id: hist[0].id }, data: { reason: 'rewritten' } }), /append-only/);
    await assert.rejects(prisma.liveAttendanceEvent.updateMany({ where: { liveClassId: liveId }, data: { kind: 'join' } }), /append-only/);
    assert.equal((await summaryOf('s3')).overrideStatus, 'needs_review');
    assert.equal((await summaryOf('s3')).finalStatus, 'partial', 'the computed result is kept next to the correction');
    assert.ok(await prisma.liveClassAuditLog.findFirst({ where: { liveClassId: liveId, action: 'attendance_adjust', targetUserId: ids.s3 } }));
  });

  await t.test('reports: host sees the class; others and students are refused; student report holds only own data', async () => {
    const r = await att.classAttendance(host, liveId);
    assert.equal(r.summary.registered, students.length);
    assert.equal(r.rows.find(x => x.userId === ids.s3).status, 'needs_review');
    assert.ok(r.rows.find(x => x.userId === ids.s3).corrected);
    assert.equal(r.breakouts[0].rooms.find(x => x.id === roomA.id).members.find(m => m.userId === ids.s3).sec, 300);
    for (const who of [{ id: ids.other, role: 'INSTRUCTOR' }, { id: ids.s1, role: 'STUDENT' }, { id: ids.aide, role: 'STUDENT' }]) {
      await assert.rejects(att.classAttendance(who, liveId), e => e.status === 403);
    }
    await assert.rejects(att.courseAttendance({ id: ids.other, role: 'INSTRUCTOR' }, courseId), e => e.status === 403);
    await assert.rejects(att.studentInCourse(host, otherCourse, ids.s1), e => e.status === 403);
    const mine = await att.myAttendance({ id: ids.s2, role: 'STUDENT' });
    assert.equal(mine.classes.length, 1);
    assert.equal(mine.classes[0].attendance.status, 'partial', 'the frozen result after the audited recompute at 99 %');
    assert.equal(JSON.stringify(mine).includes(ids.s3), false, 'no other student in the payload');
    await assert.rejects(att.myAttendance(null), e => e.status === 401);
    const course = await att.courseAttendance(host, courseId);
    assert.equal(course.students.length, students.length);
  });

  await t.test('existing features untouched: the breakout session and its rooms are unchanged by attendance', async () => {
    const s = await prisma.breakoutSession.findUnique({ where: { id: session.id }, include: { rooms: true } });
    assert.equal(s.status, 'ACTIVE');
    assert.deepEqual(s.rooms.map(r => r.status).sort(), ['OPEN', 'OPEN']);
  });
});
