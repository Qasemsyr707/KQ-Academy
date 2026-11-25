/* eslint-disable @typescript-eslint/no-require-imports */
// Phase 9 regression tests: every performance change must keep exact behaviour and security.
// Private PostgreSQL schema, fake LiveKit (records notices), no external service.
const assert = require('node:assert/strict');
const test = require('node:test');
const { testDatabaseUrl, createIsolatedSchema } = require('./helpers/security-postgres.cjs');
const { loadTs } = require('./load-ts.cjs');

const skip = !testDatabaseUrl() && 'Requires the isolated PostgreSQL test database';
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('classroom performance changes keep behaviour', { skip, timeout: 240000 }, async t => {
  let queries = 0;
  const isolated = await createIsolatedSchema('perf9', { log: [{ emit: 'event', level: 'query' }] });
  const prisma = isolated.prisma;
  prisma.$on('query', () => { queries++; });
  t.after(() => isolated.drop());
  const sent = [];
  class RoomServiceClient {
    async sendData(room, data, kind, opts) { sent.push({ room, topic: opts?.topic, t: JSON.parse(new TextDecoder().decode(data)).t }); }
    async listParticipants() { return []; } async removeParticipant() {} async createRoom(o) { return { name: o.name }; } async deleteRoom() {} async updateRoomMetadata() {}
  }
  Object.assign(process.env, { LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 'perf9-secret-0123456789abcdef', NEXT_PUBLIC_LIVEKIT_URL: 'wss://lk.example.invalid' });
  const sdk = require('livekit-server-sdk');
  const mocks = {
    '@/lib/db': { prisma }, 'livekit-server-sdk': { ...sdk, RoomServiceClient },
    '@/lib/rate-limit': { consume: () => ({ allowed: true, retryAfter: 0 }), RATE_LIMIT_MESSAGE: 'x' },
    '@/lib/auth': { authOptions: {} }, 'next-auth': { getServerSession: async () => null },
  };
  const cache = new Map();
  const activity = loadTs('../src/lib/live-activity.ts', mocks, cache);
  const breakout = loadTs('../src/lib/live-breakout.ts', mocks, cache);
  const board = loadTs('../src/lib/live-whiteboard.ts', mocks, cache);
  const attendance = loadTs('../src/lib/live-attendance.ts', mocks, cache);

  const p = 'pf9';
  const teacher = { id: `${p}_t`, role: 'INSTRUCTOR' };
  const S = Array.from({ length: 30 }, (_, i) => ({ id: `${p}_s${i}`, role: 'STUDENT' }));
  const outsider = { id: `${p}_out`, role: 'STUDENT' };
  await prisma.user.createMany({ data: [teacher, ...S, outsider].map(u => ({ id: u.id, email: `${u.id}@example.invalid`, name: u.id, password: 'x', role: u.role })) });
  const courseId = `${p}_c`; const liveId = `${p}_l`;
  await prisma.course.create({ data: { id: courseId, title: 'c', category: 'test', instructorId: teacher.id, status: 'PUBLISHED' } });
  await prisma.enrollment.createMany({ data: S.map(s => ({ userId: s.id, courseId })) });
  await prisma.liveClass.create({ data: { id: liveId, title: 'l', instructorId: teacher.id, courseId, scheduledAt: new Date(), status: 'live', startedAt: new Date() } });
  await prisma.liveClassParticipant.createMany({ data: S.map(s => ({ liveClassId: liveId, userId: s.id, status: 'admitted' })) });

  await t.test('many students opening a new class board at the same moment all succeed (no unique-key race)', async () => {
    // Several fresh classes: before the fix, concurrent first loads failed with P2002 (40 of 360 locally).
    for (let k = 0; k < 5; k++) {
      const id = `${liveId}_fresh${k}`;
      await prisma.liveClass.create({ data: { id, title: 'f', instructorId: teacher.id, courseId, scheduledAt: new Date(), status: 'live', startedAt: new Date() } });
      await prisma.liveClassParticipant.createMany({ data: S.map(s => ({ liveClassId: id, userId: s.id, status: 'admitted' })) });
      const results = await Promise.allSettled(S.map(s => board.readBoard(s, id)));
      assert.deepEqual(results.filter(r => r.status === 'rejected').map(r => r.reason?.code ?? r.reason?.message), [], id);
      assert.equal(await prisma.liveBoard.count({ where: { liveClassId: id } }), 1);
      assert.equal(await prisma.liveBoardPage.count({ where: { board: { liveClassId: id } } }), 1, 'exactly one first page');
    }
    await Promise.all(S.map(s => board.readBoard(s, liveId)));
  });

  await t.test('poll totals counted by PostgreSQL equal an exact count; hidden results are never sent', async () => {
    const { pollId } = await activity.pollAction(teacher, liveId, { action: 'create', question: 'q', kind: 'multiple', options: ['a', 'b', 'c'], showResults: 'live' });
    for (const [i, s] of S.entries()) await activity.pollAction(s, liveId, { action: 'vote', pollId, choices: i % 4 === 0 ? [0, 2] : [i % 3], clientVoteId: `vote${i}xxxx` });
    const votes = await prisma.livePollVote.findMany({ where: { pollId } });
    const exact = [0, 1, 2].map(o => votes.filter(v => v.choices.includes(o)).length);
    const view = (await activity.readActivity(S[0], liveId)).polls.find(x => x.id === pollId);
    assert.deepEqual(view.results, { totals: exact, voters: S.length });
    assert.deepEqual(view.myChoices, [0, 2]);
    const { pollId: hidden } = await activity.pollAction(teacher, liveId, { action: 'create', question: 'h', kind: 'single', options: ['x', 'y'], showResults: 'never' });
    await activity.pollAction(S[1], liveId, { action: 'vote', pollId: hidden, choices: [1], clientVoteId: 'hiddenvote1' });
    assert.equal((await activity.readActivity(S[2], liveId)).polls.find(x => x.id === hidden).results, null, 'student: no totals');
    assert.deepEqual((await activity.readActivity(teacher, liveId)).polls.find(x => x.id === hidden).results, { totals: [0, 1], voters: 1 }, 'host sees totals');
  });

  await t.test('a poll past its closing time shows closed at once and refuses votes, even between housekeeping runs', async () => {
    const { pollId } = await activity.pollAction(teacher, liveId, { action: 'create', question: 't', kind: 'single', options: ['a', 'b'], showResults: 'after' });
    await activity.readActivity(S[3], liveId); // a read just ran housekeeping (the next one is throttled)
    await prisma.livePoll.update({ where: { id: pollId }, data: { closesAt: new Date(Date.now() - 10) } });
    const v = (await activity.readActivity(S[3], liveId)).polls.find(x => x.id === pollId);
    assert.equal(v.status, 'closed');
    await assert.rejects(activity.pollAction(S[4], liveId, { action: 'vote', pollId, choices: [0], clientVoteId: 'latevote01' }), e => e.status === 409);
  });

  await t.test('quiz: late answers refused by the server clock; answers revealed only after the quiz is really closed', async () => {
    const { quizId } = await activity.quizAction(teacher, liveId, { action: 'create', title: 'q', durationSec: 60, showResults: 'full', questions: [{ text: 'q1', options: ['a', 'b'], correct: 1 }] });
    await activity.quizAction(teacher, liveId, { action: 'open', quizId });
    const q = await prisma.liveQuizQuestion.findFirst({ where: { quizId } });
    await activity.quizAction(S[5], liveId, { action: 'start', quizId });
    // Deadline passed (beyond the grace) and the quiz end passed, housekeeping not yet run:
    await prisma.liveQuizAttempt.updateMany({ where: { quizId }, data: { deadline: new Date(Date.now() - 60_000) } });
    await prisma.liveQuiz.update({ where: { id: quizId }, data: { endsAt: new Date(Date.now() - 60_000) } });
    await assert.rejects(activity.quizAction(S[5], liveId, { action: 'answer', quizId, questionId: q.id, choice: 1 }), e => e.status === 409);
    await sleep(1600); // past the 1.5 s housekeeping interval
    const view = (await activity.readActivity(S[5], liveId)).quizzes.find(x => x.id === quizId);
    assert.equal(view.status, 'closed');
    const attempt = await prisma.liveQuizAttempt.findFirst({ where: { quizId, userId: S[5].id } });
    assert.ok(attempt.submittedAt && attempt.autoSubmitted, 'overdue attempt auto-submitted');
  });

  await t.test('vote notices are coalesced (leading + trailing), creation notices stay immediate', async () => {
    const { pollId } = await activity.pollAction(teacher, liveId, { action: 'create', question: 'n', kind: 'single', options: ['a', 'b'], showResults: 'live' });
    await sleep(1100);
    sent.length = 0;
    for (const [i, s] of S.slice(0, 20).entries()) await activity.pollAction(s, liveId, { action: 'vote', pollId, choices: [i % 2], clientVoteId: `coal${i}xxxx` });
    const during = sent.filter(x => x.t === 'poll' && x.room === `live_${liveId}`).length;
    await sleep(1200);
    const after = sent.filter(x => x.t === 'poll' && x.room === `live_${liveId}`).length;
    assert.ok(during <= 2, `20 votes → ${during} immediate notices`);
    assert.ok(during >= 1, 'the first vote is notified at once');
    assert.ok(after - during >= 1, 'the trailing notice after the burst is delivered');
    sent.length = 0;
    await activity.pollAction(teacher, liveId, { action: 'create', question: 'n2', kind: 'single', options: ['a', 'b'] });
    assert.equal(sent.filter(x => x.t === 'poll').length, 1, 'new poll notified at once');
  });

  await t.test('breakout: access still denied to outsiders; heartbeat written at most every 8 s; chat notices stay in the group', async () => {
    await assert.rejects(breakout.myBreakout(outsider, liveId), e => e.status === 403);
    await assert.rejects(board.readBoard(outsider, liveId), e => e.status === 403);
    await assert.rejects(activity.readActivity(outsider, liveId), e => e.status === 403);
    await prisma.liveClassParticipant.update({ where: { liveClassId_userId: { liveClassId: liveId, userId: S[29].id } }, data: { status: 'removed' } });
    await assert.rejects(breakout.myBreakout(S[29], liveId), e => e.status === 403, 'removed seat');
    await assert.rejects(board.readBoard(S[29], liveId), e => e.status === 403, 'removed seat (board)');
    await breakout.breakoutAction(teacher, liveId, { action: 'create', count: 2, durationSec: 600 });
    await breakout.breakoutAction(teacher, liveId, { action: 'open' });
    const me = await breakout.myBreakout(S[0], liveId);
    assert.equal(me.mode, 'room');
    const a1 = await prisma.breakoutAssignment.findFirst({ where: { userId: S[0].id } });
    await breakout.myBreakout(S[0], liveId);
    const a2 = await prisma.breakoutAssignment.findFirst({ where: { userId: S[0].id } });
    assert.equal(a2.lastSeenAt.getTime(), a1.lastSeenAt.getTime(), 'not rewritten within 8 s');
    await prisma.breakoutAssignment.update({ where: { id: a1.id }, data: { lastSeenAt: new Date(Date.now() - 9000) } });
    await breakout.myBreakout(S[0], liveId);
    assert.ok((await prisma.breakoutAssignment.findFirst({ where: { userId: S[0].id } })).lastSeenAt > new Date(Date.now() - 2000), 'refreshed when stale');
    sent.length = 0;
    await breakout.breakoutAction(S[0], liveId, { action: 'chat', text: 'مرحبا', clientId: 'chatmsg001' });
    const chat = sent.filter(x => x.t === 'chat');
    assert.ok(chat.length >= 1 && chat.every(x => x.room.startsWith('bo_')), 'chat notice only to the group room');
  });

  await t.test('breakout timer still closes within the settle interval', async () => {
    await prisma.breakoutSession.updateMany({ where: { liveClassId: liveId, status: 'ACTIVE' }, data: { endsAt: new Date(Date.now() - 1000) } });
    await sleep(1100);
    await breakout.myBreakout(S[1], liveId);
    assert.equal((await prisma.breakoutSession.findFirst({ where: { liveClassId: liveId }, orderBy: { createdAt: 'desc' } })).status, 'CLOSING');
  });

  await t.test('course attendance report: same results as the per-class report, constant query count', async () => {
    const classes = [];
    for (let c = 0; c < 6; c++) {
      const id = `${liveId}_${c}`; classes.push(id);
      await prisma.liveClass.create({ data: { id, title: `c${c}`, instructorId: teacher.id, courseId, scheduledAt: new Date(Date.now() - c * 86400_000), status: 'ended', startedAt: new Date(Date.now() - c * 86400_000 - 3600_000), endedAt: new Date(Date.now() - c * 86400_000) } });
      await prisma.liveAttendanceSession.createMany({ data: S.slice(0, 10 + c).map((s, i) => ({ liveClassId: id, userId: s.id, totalSec: 600 * (i % 6), mainSec: 600 * (i % 6) })) });
    }
    await prisma.liveClassParticipant.create({ data: { liveClassId: classes[0], userId: S[0].id, role: 'assistant', status: 'admitted' } });
    await attendance.setPolicy(teacher, { courseId }, { minPercent: 50 });
    await attendance.setPolicy(teacher, { liveClassId: classes[1] }, { minPercent: 20 });
    const q0 = queries;
    const report = await attendance.courseAttendance(teacher, courseId);
    const used = queries - q0;
    for (const c of report.classes.filter(x => classes.includes(x.id))) {
      const single = await attendance.classAttendance(teacher, c.id);
      assert.deepEqual([c.registered, c.present, c.absent], [single.summary.registered, single.summary.present, single.summary.absent], c.id);
    }
    assert.ok(!report.students.some(s => s.userId === S[0].id && s.classes === report.classes.length), 'assistant excluded in the class where they assist');
    await prisma.liveClass.create({ data: { id: `${liveId}_x`, title: 'x', instructorId: teacher.id, courseId, scheduledAt: new Date(), status: 'ended', startedAt: new Date(Date.now() - 3600_000), endedAt: new Date() } });
    const q1 = queries;
    await attendance.courseAttendance(teacher, courseId);
    assert.equal(queries - q1, used, 'one more class does not add queries');
    assert.ok(used <= 12, `course report uses ${used} queries`);
  });
});
