/* eslint-disable @typescript-eslint/no-require-imports */
// KQ Classroom Pro breakout rooms against the isolated PostgreSQL test database, with LiveKit's RoomService
// replaced by a recording fake (no real LiveKit). Covers: creation and roles, auto/manual distribution and
// capacity, partial open failure, server-chosen tokens, moves (incl. concurrent), stale-token enforcement,
// timers (server clock), recall/close idempotency, class end, late joiners (25+ concurrent), removal, chat
// privacy, help, announcements, group whiteboards and that the class recording is untouched.
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { testDatabaseUrl, createTestPrisma } = require('./helpers/security-postgres.cjs');
const { loadTs } = require('./load-ts.cjs');

const skip = !testDatabaseUrl() && 'Requires the isolated PostgreSQL test database';
const sdk = require('livekit-server-sdk');
const CROWD = 25;

test('breakout rooms engine', { skip, timeout: 300000 }, async t => {
  const prisma = createTestPrisma();
  const p = `bo_${randomUUID().slice(0, 8)}`;
  const roles = { teacher: 'INSTRUCTOR', aide: 'STUDENT', other: 'INSTRUCTOR', outsider: 'STUDENT', s1: 'STUDENT', s2: 'STUDENT', s3: 'STUDENT', s4: 'STUDENT', s5: 'STUDENT', s6: 'STUDENT' };
  for (let i = 0; i < CROWD; i++) roles[`c${i}`] = 'STUDENT';
  const ids = Object.fromEntries(Object.keys(roles).map(k => [k, `${p}_${k}`]));
  const courseId = `${p}_course`;
  const liveId = `${p}_live`;

  const lk = { calls: [], failCreate: new Set(), connected: new Map() };
  class RoomServiceClient {
    async createRoom(o) { lk.calls.push(['create', o.name]); if (lk.failCreate.has(o.name)) throw new Error('quota'); return { name: o.name }; }
    async deleteRoom(n) { lk.calls.push(['delete', n]); }
    async removeParticipant(room, identity) { lk.calls.push(['remove', room, identity]); }
    async listParticipants(room) { return (lk.connected.get(room) ?? []).map(identity => ({ identity })); }
    async sendData(room, data, kind, opts) { lk.calls.push(['send', room, opts?.topic]); }
    async updateRoomMetadata() {}
  }
  const setLiveKit = on => {
    if (on) Object.assign(process.env, { LIVEKIT_API_KEY: 'lk-key', LIVEKIT_API_SECRET: 'lk-secret-0123456789abcdef', NEXT_PUBLIC_LIVEKIT_URL: 'wss://lk.example.invalid' });
    else { delete process.env.LIVEKIT_API_KEY; delete process.env.LIVEKIT_API_SECRET; delete process.env.NEXT_PUBLIC_LIVEKIT_URL; }
  };
  process.env.NEXTAUTH_SECRET = 'breakout-test-secret-0123456789abcdef';
  const cache = new Map();
  const mocks = {
    '@/lib/db': { prisma }, 'livekit-server-sdk': { ...sdk, RoomServiceClient },
    '@/lib/rate-limit': { consume: () => ({ allowed: true, retryAfter: 0 }) },
    '@/lib/auth': { authOptions: {} }, 'next-auth': { getServerSession: async () => null },
  };
  const bo = loadTs('../src/lib/live-breakout.ts', mocks, cache);
  const board = loadTs('../src/lib/live-whiteboard.ts', mocks, cache);
  const access = loadTs('../src/lib/livekit-access.ts', mocks, cache);

  t.after(async () => {
    try {
      await prisma.liveClass.deleteMany({ where: { id: liveId } });
      await prisma.enrollment.deleteMany({ where: { courseId } });
      await prisma.course.deleteMany({ where: { id: courseId } });
      await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    } finally { await prisma.$disconnect(); }
  });
  await prisma.user.createMany({ data: Object.entries(roles).map(([k, role]) => ({ id: ids[k], email: `${ids[k]}@example.invalid`, name: `Synthetic ${k}`, password: 'not-used', role })) });
  await prisma.course.create({ data: { id: courseId, title: 'كورس المجموعات', category: 'test', instructorId: ids.teacher, status: 'PUBLISHED' } });
  const students = Object.keys(roles).filter(k => roles[k] === 'STUDENT' && k !== 'outsider');
  await prisma.enrollment.createMany({ data: students.map(k => ({ userId: ids[k], courseId })) });
  await prisma.liveClass.create({ data: { id: liveId, title: 'حصة المجموعات', instructorId: ids.teacher, courseId, scheduledAt: new Date(), status: 'live', startedAt: new Date() } });
  // Admitted seats: s1..s6 (and the assistant). The crowd joins later.
  await prisma.liveClassParticipant.createMany({ data: ['s1', 's2', 's3', 's4', 's5', 's6'].map((k, i) => ({ liveClassId: liveId, userId: ids[k], status: 'admitted', firstJoinedAt: new Date(Date.now() + i) })) });
  await prisma.liveClassParticipant.create({ data: { liveClassId: liveId, userId: ids.aide, status: 'admitted', role: 'assistant' } });

  const A = k => ({ id: ids[k], role: roles[k] });
  const host = A('teacher');
  const act = (who, body) => bo.breakoutAction(typeof who === 'string' ? A(who) : who, liveId, body);
  const key = () => randomUUID().replace(/-/g, '');
  const assignmentOf = async k => prisma.breakoutAssignment.findFirst({ where: { userId: ids[k], session: { liveClassId: liveId, status: { not: 'CLOSED' } } } });
  const tokenFor = async (k, visit = null) => {
    const bearer = jwt.sign({ id: ids[k] }, process.env.NEXTAUTH_SECRET, { algorithm: 'HS256' });
    const r = await access.serveBreakoutToken(new Request('https://academy.test/x', { headers: { authorization: `Bearer ${bearer}` } }), liveId, visit);
    const body = await r.json();
    return { status: r.status, body, grant: body.token ? jwt.decode(body.token).video : null };
  };
  const rooms = async () => prisma.breakoutRoom.findMany({ where: { liveClassId: liveId, session: { status: { not: 'CLOSED' } } }, orderBy: { position: 'asc' } });

  // A class recording in progress: nothing in this test may touch it.
  const recording = await prisma.liveRecording.create({ data: { liveClassId: liveId, courseId, instructorId: ids.teacher, requestKey: `${p}rec`, objectKey: `recordings/${liveId}/${p}r/part-1.mp4`, status: 'RECORDING', egressId: `${p}EG`, startedAt: new Date() } });

  await t.test('pure distribution: even split, capacity respected, existing members kept', () => {
    const plan = bo.distribute(['a', 'b', 'c', 'd', 'e'], [{ id: 'x', capacity: null, count: 0 }, { id: 'y', capacity: 2, count: 1 }]);
    assert.deepEqual(plan.filter(([, r]) => r === 'y').length, 1);
    assert.equal(plan.length, 5);
    assert.deepEqual(bo.distribute(['a', 'b'], [{ id: 'x', capacity: 1, count: 1 }]), [], 'full rooms take nobody');
  });

  let draft;
  await t.test('only the host creates; limits enforced; one activity at a time; preview distributes evenly', async () => {
    for (const who of ['s1', 'aide', 'other', 'outsider']) await assert.rejects(act(who, { action: 'create', count: 2, durationSec: 600 }), e => e.status === 403, who);
    await assert.rejects(act('teacher', { action: 'create', count: 21, durationSec: 600 }), e => e.status === 400);
    await assert.rejects(act('teacher', { action: 'create', count: 2, durationSec: 10 }), e => e.status === 400);
    await assert.rejects(act('teacher', { action: 'create', count: 2, durationSec: 600, capacity: 999 }), e => e.status === 400);
    draft = await act('teacher', { action: 'create', count: 3, durationSec: 600, names: ['الأولى', 'الثانية'], capacity: 3, assistantCanManage: false });
    await assert.rejects(act('teacher', { action: 'create', count: 2, durationSec: 600 }), e => e.status === 409);
    const r = await rooms();
    assert.deepEqual(r.map(x => [x.name, x.status]), [['الأولى', 'DRAFT'], ['الثانية', 'DRAFT'], ['المجموعة 3', 'DRAFT']]);
    assert.ok(r.every(x => x.livekitRoom === `bo_${x.id}` && !x.livekitRoom.startsWith('live_')));
    const counts = await Promise.all(r.map(x => prisma.breakoutAssignment.count({ where: { roomId: x.id } })));
    assert.deepEqual(counts, [2, 2, 2], '6 students over 3 rooms');
    assert.equal(await prisma.breakoutAssignment.count({ where: { userId: ids.aide } }), 0, 'the assistant stays with the host');
    const s1 = await tokenFor('s1');
    assert.equal(s1.status, 409, 'nothing is open yet: students stay in the class');
  });

  await t.test('opening needs LiveKit; a partial failure keeps that group in the class and can be retried', async () => {
    setLiveKit(false);
    await assert.rejects(act('teacher', { action: 'open' }), e => e.status === 503);
    assert.equal((await prisma.breakoutSession.findUnique({ where: { id: draft.sessionId } })).status, 'DRAFT', 'a saved row is not an open room');
    setLiveKit(true);
    const r = await rooms();
    lk.failCreate.add(r[1].livekitRoom);
    const opened = await act('teacher', { action: 'open' });
    assert.deepEqual([opened.opened, opened.failed], [2, 1]);
    const after = await rooms();
    assert.deepEqual(after.map(x => x.status), ['OPEN', 'FAILED', 'OPEN']);
    const s = await prisma.breakoutSession.findUnique({ where: { id: draft.sessionId } });
    assert.equal(s.status, 'ACTIVE');
    assert.ok(Math.abs(s.endsAt - s.startedAt - 600_000) < 1000, 'timer set on the server clock');
    const member = await prisma.breakoutAssignment.findFirst({ where: { roomId: r[1].id } });
    const k = Object.keys(ids).find(x => ids[x] === member.userId);
    assert.equal((await tokenFor(k)).status, 409, 'member of the failed room stays in the class');
    assert.equal((await act('teacher', { action: 'open' })).alreadyOpen, true, 'open is idempotent');
    lk.failCreate.clear();
    await act('teacher', { action: 'retryRoom', roomId: r[1].id });
    assert.equal((await prisma.breakoutRoom.findUnique({ where: { id: r[1].id } })).status, 'OPEN');
    assert.equal((await tokenFor(k)).grant.room, r[1].livekitRoom);
  });

  await t.test('tokens: the server picks the room; students cannot choose; staff visit explicitly', async () => {
    const a = await assignmentOf('s1');
    const tok = await tokenFor('s1', (await rooms()).find(x => x.id !== a.roomId).id);
    assert.equal(tok.status, 200);
    assert.equal(tok.grant.room, `bo_${a.roomId}`, 'a "visit" parameter from a student is ignored');
    assert.deepEqual(tok.grant.canPublishSources.sort(), ['camera', 'microphone'].sort(), 'no screen sharing unless allowed');
    assert.equal((await tokenFor('teacher')).status, 409, 'staff need an explicit room to visit');
    const visit = await tokenFor('teacher', a.roomId);
    assert.equal(visit.grant.room, `bo_${a.roomId}`);
    assert.equal((await tokenFor('aide', a.roomId)).status, 403, 'assistant without management rights cannot visit');
    assert.equal((await tokenFor('outsider')).status, 403);
  });

  await t.test('moves: logged, old connection ended, concurrent moves leave exactly one assignment', async () => {
    const r = await rooms();
    const from = (await assignmentOf('s1')).roomId;
    const to = r.find(x => x.id !== from).id;
    lk.calls.length = 0;
    await act('teacher', { action: 'assign', userId: ids.s1, roomId: to });
    assert.equal((await assignmentOf('s1')).roomId, to);
    assert.ok(lk.calls.some(c => c[0] === 'remove' && c[1] === `bo_${from}` && c[2] === ids.s1), 'kicked from the old group');
    assert.equal((await tokenFor('s1')).grant.room, `bo_${to}`);
    assert.ok(await prisma.breakoutEvent.findFirst({ where: { type: 'move', userId: ids.s1, fromRoomId: from, toRoomId: to } }));
    // Two managers move the same student at once.
    await prisma.breakoutSession.update({ where: { id: draft.sessionId }, data: { assistantCanManage: true } });
    const results = await Promise.allSettled([act('teacher', { action: 'assign', userId: ids.s2, roomId: r[0].id }), act('aide', { action: 'assign', userId: ids.s2, roomId: r[2].id })]);
    assert.ok(results.every(x => x.status === 'fulfilled'));
    assert.equal(await prisma.breakoutAssignment.count({ where: { userId: ids.s2 } }), 1, 'never in two groups');
    await assert.rejects(act('s3', { action: 'assign', userId: ids.s4, roomId: r[0].id }), e => e.status === 403, 'a student cannot move others');
    await assert.rejects(act('teacher', { action: 'assign', userId: ids.outsider, roomId: r[0].id }), e => e.status === 404, 'only admitted students');
    // Capacity.
    const fill = r[0];
    while ((await prisma.breakoutAssignment.count({ where: { roomId: fill.id } })) < 3) {
      const m = await prisma.breakoutAssignment.findFirst({ where: { sessionId: draft.sessionId, roomId: { not: fill.id } } });
      await act('teacher', { action: 'assign', userId: m.userId, roomId: fill.id });
    }
    const extra = await prisma.breakoutAssignment.findFirst({ where: { sessionId: draft.sessionId, roomId: { not: fill.id } } });
    await assert.rejects(act('teacher', { action: 'assign', userId: extra.userId, roomId: fill.id }), e => e.status === 409);
  });

  await t.test('LiveKit join enforcement: stale tokens, other groups and outsiders are removed', async () => {
    const a = await assignmentOf('s1');
    const other = (await rooms()).find(x => x.id !== a.roomId);
    lk.calls.length = 0;
    assert.equal(await bo.enforceBreakoutJoin(`bo_${other.id}`, ids.s1), true, 'old/other room → removed');
    assert.equal(await bo.enforceBreakoutJoin(`bo_${a.roomId}`, ids.s1), false);
    assert.equal(await bo.enforceBreakoutJoin(`bo_${a.roomId}`, ids.outsider), true);
    assert.equal(await bo.enforceBreakoutJoin(`bo_${a.roomId}`, ids.teacher), false);
    assert.equal(await bo.enforceBreakoutJoin(`bo_${a.roomId}`, ids.aide), false, 'assistant with management rights');
    assert.equal(await bo.enforceBreakoutJoin('bo_doesnotexist', ids.s1), true);
    assert.equal(await bo.enforceBreakoutJoin(`live_${liveId}`, ids.s1), false, 'class rooms are not handled here');
    assert.equal(lk.calls.filter(c => c[0] === 'remove').length, 3);
  });

  await t.test('chat is private to the group; help is not duplicated; announcements reach every open group', async () => {
    const mine = await assignmentOf('s1');
    const otherMember = await prisma.breakoutAssignment.findFirst({ where: { sessionId: draft.sessionId, roomId: { not: mine.roomId } } });
    const otherKey = Object.keys(ids).find(k => ids[k] === otherMember.userId);
    const clientId = key();
    await act('s1', { action: 'chat', text: 'مرحباً بالمجموعة', clientId, from: ids.teacher });
    assert.equal((await act('s1', { action: 'chat', text: 'مرحباً بالمجموعة', clientId })).duplicate, true);
    const msgs = await bo.roomMessages(A('s1'), liveId, mine.roomId);
    assert.deepEqual(msgs.messages.map(m => [m.text, m.mine]), [['مرحباً بالمجموعة', true]]);
    assert.equal((await prisma.breakoutMessage.findFirst({ where: { clientId } })).userId, ids.s1, 'sender from the session');
    await assert.rejects(bo.roomMessages(A(otherKey), liveId, mine.roomId), e => e.status === 403);
    await assert.rejects(bo.roomMessages(A('outsider'), liveId, mine.roomId), e => e.status === 403);
    assert.equal((await bo.roomMessages(host, liveId, mine.roomId)).messages.length, 1);
    const h1 = await act('s1', { action: 'help' });
    const h2 = await act('s1', { action: 'help' });
    assert.deepEqual([h2.helpId, h2.duplicate], [h1.helpId, true]);
    assert.equal((await bo.breakoutDashboard(host, liveId)).help.length, 1);
    await assert.rejects(act('s1', { action: 'resolveHelp', helpId: h1.helpId }), e => e.status === 403);
    await act('teacher', { action: 'resolveHelp', helpId: h1.helpId });
    assert.equal((await bo.breakoutDashboard(host, liveId)).help.length, 0);
    lk.calls.length = 0;
    await act('teacher', { action: 'announce', text: 'بقي خمس دقائق', clientId: key() });
    const sent = lk.calls.filter(c => c[0] === 'send').map(c => c[1]);
    const open = (await rooms()).filter(x => x.status === 'OPEN').map(x => x.livekitRoom);
    assert.deepEqual(sent.sort(), [`live_${liveId}`, ...open].sort(), 'class room + every open group');
    assert.equal((await bo.myBreakout(A('s1'), liveId)).announcements[0].text, 'بقي خمس دقائق');
    assert.equal((await bo.roomMessages(A(otherKey), liveId, otherMember.roomId)).messages.some(m => m.kind === 'announcement'), true);
    const view = await bo.myBreakout(A('s1'), liveId);
    assert.ok(view.room.members.every(m => typeof m.name === 'string') && !JSON.stringify(view).includes(otherMember.userId), 'nothing about other groups');
  });

  await t.test('group whiteboards: separate data, members only, host can share pages both ways', async () => {
    const mine = await assignmentOf('s1');
    const other = await prisma.breakoutAssignment.findFirst({ where: { sessionId: draft.sessionId, roomId: { not: mine.roomId } } });
    const otherKey = Object.keys(ids).find(k => ids[k] === other.userId);
    const read = await board.readBoard(A('s1'), liveId, undefined, mine.roomId);
    assert.deepEqual([read.scope, read.canDraw, read.canExport], ['group', true, false]);
    const pen = id => ({ id, kind: 'pen', color: '#1c1e21', width: 4, points: [1, 1, 50, 50] });
    lk.calls.length = 0;
    await board.submitOp(A('s1'), liveId, { clientOpId: key(), pageId: read.activePageId, type: 'add', data: pen('g1') }, mine.roomId);
    assert.ok(lk.calls.some(c => c[0] === 'send' && c[1] === `bo_${mine.roomId}` && c[2] === 'kq-board'), 'notified in the group room only');
    assert.ok(!lk.calls.some(c => c[0] === 'send' && c[1] === `live_${liveId}`));
    await assert.rejects(board.readBoard(A(otherKey), liveId, undefined, mine.roomId), e => e.status === 403, 'other group cannot read');
    await assert.rejects(board.submitOp(A(otherKey), liveId, { clientOpId: key(), pageId: read.activePageId, type: 'add', data: pen('g2') }, mine.roomId), e => e.status === 403);
    await assert.rejects(board.readBoard(A('outsider'), liveId, undefined, mine.roomId), e => e.status === 403);
    const main = await board.readBoard(A('s1'), liveId);
    assert.equal(main.canDraw, false, 'the class board keeps its own permission rule');
    assert.equal(Object.keys(main.state[main.activePageId] ?? {}).length, 0, 'group drawings are not on the class board');
    const hostView = await board.readBoard(host, liveId, undefined, mine.roomId);
    assert.ok(hostView.state[read.activePageId].g1, 'the host reads group boards');
    // Host shows the group's work to the class.
    const shown = await board.controlBoard(host, liveId, { action: 'showGroup', roomId: mine.roomId });
    assert.equal(shown.copied, 1);
    const mainAfter = await board.readBoard(host, liveId);
    assert.equal(Object.values(mainAfter.state[shown.pageId]).length, 1);
    // Host pushes the class page to every open group.
    const pushed = await board.controlBoard(host, liveId, { action: 'pushToGroups' });
    assert.equal(pushed.pushed, (await rooms()).filter(x => x.status === 'OPEN').length);
    await assert.rejects(board.controlBoard(A('s1'), liveId, { action: 'pushToGroups' }), e => e.status === 403);
    // Moved out of the group: the very next stroke is refused. (Capacity lifted so the move itself is valid.)
    await prisma.breakoutRoom.updateMany({ where: { sessionId: draft.sessionId }, data: { capacity: null } });
    await act('teacher', { action: 'assign', userId: ids.s1, roomId: other.roomId });
    await assert.rejects(board.submitOp(A('s1'), liveId, { clientOpId: key(), pageId: read.activePageId, type: 'add', data: pen('g3') }, mine.roomId), e => e.status === 403);
  });

  await t.test('late joiners (25 at once) are placed without double assignment; return and rejoin follow the policy', async () => {
    await prisma.breakoutRoom.updateMany({ where: { sessionId: draft.sessionId }, data: { capacity: 15 } });
    const crowd = Array.from({ length: CROWD }, (_, i) => `c${i}`);
    await prisma.liveClassParticipant.createMany({ data: crowd.map(k => ({ liveClassId: liveId, userId: ids[k], status: 'admitted' })) });
    const views = await Promise.all(crowd.map(k => bo.myBreakout(A(k), liveId)));
    assert.ok(views.every(v => v.mode === 'room'));
    assert.equal(await prisma.breakoutAssignment.count({ where: { userId: { in: crowd.map(k => ids[k]) } } }), CROWD);
    const per = await prisma.breakoutAssignment.groupBy({ by: ['roomId'], where: { sessionId: draft.sessionId }, _count: true });
    assert.ok(per.every(x => x._count <= 15), 'capacity respected under concurrency');
    await prisma.breakoutSession.update({ where: { id: draft.sessionId }, data: { allowReturn: false } });
    await assert.rejects(act('c0', { action: 'return' }), e => e.status === 403);
    await prisma.breakoutSession.update({ where: { id: draft.sessionId }, data: { allowReturn: true } });
    assert.equal((await act('c0', { action: 'return' })).mode, 'main');
    const back = await bo.myBreakout(A('c0'), liveId);
    assert.deepEqual([back.mode, back.canRejoin], ['main', true]);
    assert.equal((await tokenFor('c0')).status, 409, 'returned student gets no group token');
    await act('c0', { action: 'rejoin' });
    assert.equal((await bo.myBreakout(A('c0'), liveId)).mode, 'room');
  });

  await t.test('a student removed from the class loses the group at once', async () => {
    const a = await assignmentOf('s3');
    lk.calls.length = 0;
    await prisma.liveClassParticipant.update({ where: { liveClassId_userId: { liveClassId: liveId, userId: ids.s3 } }, data: { status: 'removed' } });
    assert.equal(await bo.evictFromBreakouts(liveId, ids.s3), 1);
    assert.ok(lk.calls.some(c => c[0] === 'remove' && c[1] === `bo_${a.roomId}` && c[2] === ids.s3));
    assert.equal((await tokenFor('s3')).status, 403);
    assert.equal(await bo.enforceBreakoutJoin(`bo_${a.roomId}`, ids.s3), true, 'old token cannot get back in');
    await assert.rejects(bo.myBreakout(A('s3'), liveId), e => e.status === 403);
  });

  await t.test('timer on the server clock: extend, shorten (bounded), expire, grace, close; idempotent', async () => {
    const before = (await prisma.breakoutSession.findUnique({ where: { id: draft.sessionId } })).endsAt;
    const ext = await act('teacher', { action: 'timer', deltaSec: 300 });
    assert.equal(new Date(ext.endsAt) - before, 300_000);
    const short = await act('teacher', { action: 'timer', deltaSec: -3 * 3600 });
    assert.ok(new Date(short.endsAt) - Date.now() <= 31_000, 'never less than ~30 s from now');
    await assert.rejects(act('s1', { action: 'timer', deltaSec: 60 }), e => e.status === 403);
    await prisma.breakoutSession.update({ where: { id: draft.sessionId }, data: { endsAt: new Date(Date.now() - 1000) } });
    await bo.settleBreakouts(liveId);
    let s = await prisma.breakoutSession.findUnique({ where: { id: draft.sessionId } });
    assert.deepEqual([s.status, s.closeReason], ['CLOSING', 'timer']);
    assert.ok(s.closingAt > new Date(), 'a short grace to return');
    assert.equal((await tokenFor('c1')).status, 409, 'no new group connections while closing');
    await prisma.breakoutSession.update({ where: { id: draft.sessionId }, data: { closingAt: new Date(Date.now() - 1000) } });
    lk.calls.length = 0;
    await bo.settleBreakouts(liveId);
    await bo.settleBreakouts(liveId);
    s = await prisma.breakoutSession.findUnique({ where: { id: draft.sessionId } });
    assert.equal(s.status, 'CLOSED');
    assert.equal(lk.calls.filter(c => c[0] === 'delete').length, 3, 'each group room deleted once');
    assert.ok(!lk.calls.some(c => c[0] === 'delete' && c[1] === `live_${liveId}`), 'the class room is never touched');
    assert.equal((await act('teacher', { action: 'close' })).closed, true, 'closing again is harmless');
    assert.equal((await bo.myBreakout(A('s1'), liveId)).mode, 'main');
    assert.equal(await bo.enforceBreakoutJoin(`bo_${(await prisma.breakoutRoom.findFirst({ where: { sessionId: draft.sessionId } })).id}`, ids.s1), true, 'closed room cannot be reopened with an old token');
  });

  await t.test('recall with grace, and the class ending closes everything; the class recording is untouched', async () => {
    const s2 = await act('teacher', { action: 'create', count: 2, durationSec: 900 });
    await act('teacher', { action: 'open' });
    await act('teacher', { action: 'close', reason: 'recall' });
    let s = await prisma.breakoutSession.findUnique({ where: { id: s2.sessionId } });
    assert.deepEqual([s.status, s.closeReason], ['CLOSING', 'recall']);
    await act('teacher', { action: 'close', reason: 'recall' });
    assert.equal(await prisma.breakoutEvent.count({ where: { sessionId: s2.sessionId, type: 'closing' } }), 1, 'a repeated recall adds nothing');
    assert.equal(await bo.closeAllBreakouts(liveId, ids.teacher), 1);
    s = await prisma.breakoutSession.findUnique({ where: { id: s2.sessionId } });
    assert.deepEqual([s.status, s.closeReason], ['CLOSED', 'class_ended']);
    const rec = await prisma.liveRecording.findUnique({ where: { id: recording.id } });
    assert.deepEqual([rec.status, rec.egressId, rec.stopRequestedAt], ['RECORDING', recording.egressId, null]);
  });
});
