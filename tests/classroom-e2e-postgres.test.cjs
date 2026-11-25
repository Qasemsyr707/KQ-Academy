/* eslint-disable @typescript-eslint/no-require-imports */
// End-to-end integration of the nine Classroom Pro systems on a private PostgreSQL schema.
// One class, one instructor, students: waiting room → admit → token → join (signed-webhook path) → board →
// poll → quiz → breakout group and return → class end → attendance → recording visible (processing
// simulated) → AI material visible after simulated analysis + instructor approval.
// External services are fakes (LiveKit RoomService, audio extractor, AI providers). This proves the systems
// fit together; it does NOT prove real media, egress, Bunny or Gemini work.
const assert = require('node:assert/strict');
const test = require('node:test');
const jwt = require('jsonwebtoken');
const { testDatabaseUrl, createIsolatedSchema } = require('./helpers/security-postgres.cjs');
const { loadTs } = require('./load-ts.cjs');

const skip = !testDatabaseUrl() && 'Requires the isolated PostgreSQL test database';

test('classroom end-to-end (simulated media)', { skip, timeout: 300000 }, async t => {
  const isolated = await createIsolatedSchema('e2e');
  const prisma = isolated.prisma;
  t.after(() => isolated.drop());
  const lk = { kicked: [], sent: [], connected: new Map() };
  class RoomServiceClient {
    async removeParticipant(room, identity) { lk.kicked.push([room, identity]); }
    async listParticipants(room) { return (lk.connected.get(room) ?? []).map(identity => ({ identity, kind: 0 })); }
    async sendData(room, data, kind, opts) { lk.sent.push([room, opts?.topic]); }
    async createRoom(o) { return { name: o.name }; } async deleteRoom() {} async updateRoomMetadata() {} async updateParticipant() {} async mutePublishedTrack() {}
  }
  Object.assign(process.env, { LIVEKIT_API_KEY: 'e2e-key', LIVEKIT_API_SECRET: 'e2e-secret-0123456789abcdef0123', NEXT_PUBLIC_LIVEKIT_URL: 'wss://lk.example.invalid', NEXTAUTH_SECRET: 'e2e-nextauth-secret-0123456789abcdef' });
  const sdk = require('livekit-server-sdk');
  const mocks = {
    '@/lib/db': { prisma }, 'livekit-server-sdk': { ...sdk, RoomServiceClient },
    '@/lib/rate-limit': { consume: () => ({ allowed: true, retryAfter: 0 }), RATE_LIMIT_MESSAGE: 'x', limitRequest: () => null },
    '@/lib/auth': { authOptions: {} }, 'next-auth': { getServerSession: async () => null },
  };
  const cache = new Map();
  const L = n => loadTs(`../src/lib/${n}.ts`, mocks, cache);
  const sessions = L('live-sessions'); const classroom = L('live-classroom'); const access = L('livekit-access');
  const board = L('live-whiteboard'); const activity = L('live-activity'); const breakout = L('live-breakout');
  const attendance = L('live-attendance'); const replay = L('recording-replay');
  const providers = L('ai/providers'); const audio = L('ai/lecture-audio'); const ai = L('ai/lecture-ai');

  const teacher = { id: 'e2e_t', role: 'INSTRUCTOR' };
  const s1 = { id: 'e2e_s1', role: 'STUDENT' }; const s2 = { id: 'e2e_s2', role: 'STUDENT' }; const outsider = { id: 'e2e_x', role: 'STUDENT' };
  await prisma.user.createMany({ data: [teacher, s1, s2, outsider].map(u => ({ id: u.id, email: `${u.id}@example.invalid`, name: u.id, password: 'x', role: u.role })) });
  await prisma.course.create({ data: { id: 'e2e_c', title: 'E2E', category: 'test', instructorId: teacher.id, status: 'PUBLISHED' } });
  await prisma.enrollment.createMany({ data: [s1, s2].map(s => ({ userId: s.id, courseId: 'e2e_c' })) });
  const liveId = 'e2e_l';
  await prisma.liveClass.create({ data: { id: liveId, title: 'حصة شاملة', instructorId: teacher.id, courseId: 'e2e_c', scheduledAt: new Date(), status: 'upcoming', waitingRoom: true } });
  const token = async u => {
    const r = await access.serveLiveKitToken(new Request('https://academy.test/api/live/token', { headers: { authorization: `Bearer ${jwt.sign({ id: u.id }, process.env.NEXTAUTH_SECRET)}` } }), { liveClassId: liveId });
    return { status: r.status, body: await r.json() };
  };
  let at = Math.floor(Date.now() / 1000) - 3600;
  let n = 0;
  const hook = (event, room, who) => attendance.attendanceFromWebhook({ event, id: `E2E_${++n}`, createdAt: (at += 60), room: { name: room }, participant: { identity: who.id, sid: `PA_${who.id}_${room}`, kind: 0 } });

  await t.test('start, waiting room, admission, token; outsiders and unadmitted never get in', async () => {
    await sessions.transitionLiveSession(teacher, liveId, 'start');
    await prisma.liveClass.update({ where: { id: liveId }, data: { startedAt: new Date(at * 1000) } });
    const waiting = await token(s1);
    assert.equal(waiting.status, 202, 'waiting room');
    assert.equal((await token(outsider)).status, 403, 'not enrolled');
    assert.equal(await classroom.enforceJoin(`live_${liveId}`, s1.id), true, 'a pending seat is removed even with a token');
    await classroom.moderate(teacher, liveId, { action: 'admit', userId: s1.id });
    const ok = await token(s1);
    assert.equal(ok.status, 200);
    assert.equal(jwt.decode(ok.body.token).video.room, `live_${liveId}`);
    assert.equal(jwt.decode(ok.body.token).exp - jwt.decode(ok.body.token).nbf <= 300, true, 'short-lived token');
    assert.equal(await classroom.enforceJoin(`live_${liveId}`, s1.id), false, 'admitted: stays');
    await hook('participant_joined', `live_${liveId}`, s1);
  });

  await t.test('board, poll and quiz work together for the admitted student only', async () => {
    const b = await board.readBoard(s1, liveId);
    await board.submitOp(teacher, liveId, { clientOpId: 'e2e1', pageId: b.pages[0].id, type: 'add', data: { id: 'el1', kind: 'pen', color: '#000000', width: 2, points: [0, 0, 10, 10] } });
    assert.equal((await board.readBoard(s1, liveId, b.seq)).ops.length, 1);
    await assert.rejects(board.readBoard(s2, liveId), e => e.status === 403, 'enrolled but never admitted');
    const { pollId } = await activity.pollAction(teacher, liveId, { action: 'create', question: 'واضح؟', kind: 'truefalse', showResults: 'live' });
    await activity.pollAction(s1, liveId, { action: 'vote', pollId, choices: [0], clientVoteId: 'e2evote01' });
    const { quizId } = await activity.quizAction(teacher, liveId, { action: 'create', title: 'سريع', durationSec: 120, showResults: 'score', questions: [{ text: 'س', options: ['أ', 'ب'], correct: 1 }] });
    await activity.quizAction(teacher, liveId, { action: 'open', quizId });
    const q = await prisma.liveQuizQuestion.findFirst({ where: { quizId } });
    await activity.quizAction(s1, liveId, { action: 'start', quizId });
    await activity.quizAction(s1, liveId, { action: 'answer', quizId, questionId: q.id, choice: 1 });
    const done = await activity.quizAction(s1, liveId, { action: 'submit', quizId });
    assert.equal(done.score, 1);
    const view = await activity.readActivity(s1, liveId);
    assert.deepEqual(view.polls[0].results.totals, [1, 0]);
  });

  await t.test('breakout: moved by the server, own group only, back to class; attendance follows the rooms', async () => {
    await breakout.breakoutAction(teacher, liveId, { action: 'create', count: 1, durationSec: 600 });
    await breakout.breakoutAction(teacher, liveId, { action: 'open' });
    const me = await breakout.myBreakout(s1, liveId);
    assert.equal(me.mode, 'room');
    const room = await prisma.breakoutRoom.findFirst({ where: { liveClassId: liveId } });
    await hook('participant_left', `live_${liveId}`, s1);
    await hook('participant_joined', room.livekitRoom, s1);
    assert.equal(await breakout.enforceBreakoutJoin(room.livekitRoom, outsider.id), true, 'outsider kicked from the group room');
    await breakout.breakoutAction(s1, liveId, { action: 'return' });
    assert.equal((await breakout.myBreakout(s1, liveId)).mode, 'main');
    await hook('participant_left', room.livekitRoom, s1);
    await hook('participant_joined', `live_${liveId}`, s1);
  });

  await t.test('class end closes groups, attendance is final and correct, nothing left open', async () => {
    await hook('participant_left', `live_${liveId}`, s1);
    await sessions.transitionLiveSession(teacher, liveId, 'end', new Date((at + 60) * 1000));
    await breakout.closeAllBreakouts(liveId, teacher.id);
    await attendance.closeClassAttendance(liveId, teacher.id);
    const rows = Object.fromEntries((await prisma.liveAttendanceSession.findMany({ where: { liveClassId: liveId } })).map(r => [r.userId, r]));
    assert.ok(rows[s1.id].totalSec > 0 && rows[s1.id].breakoutSec > 0, 'main and group time counted');
    assert.equal(rows[s1.id].unknownSec, 0, 'every leave was proven');
    assert.equal(rows[s2.id].finalStatus, 'absent', 'enrolled, never joined');
    assert.equal(rows[outsider.id], undefined, 'not enrolled: not in the class register');
    assert.equal(await prisma.liveAttendanceInterval.count({ where: { liveClassId: liveId, leftAt: null } }), 0);
    assert.equal((await prisma.breakoutSession.findFirst({ where: { liveClassId: liveId } })).status, 'CLOSED');
  });

  let recordingId;
  await t.test('recording becomes visible to enrolled students once processing is (simulated) READY', async () => {
    const rec = await prisma.liveRecording.create({ data: { liveClassId: liveId, courseId: 'e2e_c', instructorId: teacher.id, requestKey: 'e2erec', objectKey: `recordings/${liveId}/e2erec/part-1.mp4`, status: 'PROCESSING', durationMs: 120_000, visibility: 'course' } });
    recordingId = rec.id;
    const list = await replay.courseRecordings(s1, 'e2e_c');
    assert.equal(list.recordings[0].state, 'processing');
    await prisma.liveRecording.update({ where: { id: rec.id }, data: { status: 'READY', bunnyVideoId: 'vid-e2e', processingStatus: 'ready' } });
    assert.equal((await replay.courseRecordings(s1, 'e2e_c')).recordings[0].state, 'ready');
    await assert.rejects(replay.courseRecordings(outsider, 'e2e_c'), e => e.status === 403);
  });

  await t.test('AI material appears only after simulated analysis AND instructor approval', async () => {
    providers.setProvidersForTest({ transcription: providers.mockTranscription(), generation: providers.mockGeneration() });
    audio.setAudioExtractorForTest({ async *chunks(source) { yield { bytes: new TextEncoder().encode('1|5|في هذه الحصة شرحنا المكوّن في React\n20|30|ثم استخدمنا الخطاف useState'), mime: 'audio/mpeg', durationMs: source.durationMs, offsetMs: 0 }; } });
    try {
      await ai.startAnalysis(teacher, liveId, { confirm: true, acknowledgeStudentVoices: true });
      for (let i = 0; i < 6; i++) { const r = await ai.runAIJobs(10); if (!Object.keys(r.processed).length) break; }
      assert.equal((await ai.learningCenter(s1, 'e2e_c')).ready, false, 'nothing published automatically');
      const summary = await prisma.lectureSummary.findFirst({ where: { liveClassId: liveId } });
      await ai.studioAction(teacher, liveId, { action: 'review', kind: 'summary', id: summary.id, decision: 'approve' });
      await ai.studioAction(teacher, liveId, { action: 'publish', kind: 'summary', id: summary.id });
      await ai.studioAction(teacher, liveId, { action: 'publishTranscript', version: 1 });
      const center = await ai.learningCenter(s1, 'e2e_c');
      assert.equal(center.ready, true);
      assert.equal(center.lectures[0].chapters.length, 0, 'chapters not approved: not shown');
      const hit = await ai.searchLectures(s1, 'e2e_c', 'useState');
      assert.equal(hit.results[0].seek.recordingId, recordingId, 'search result points into the real recording');
      await assert.rejects(ai.learningCenter(outsider, 'e2e_c'), e => e.status === 403);
    } finally { providers.setProvidersForTest(null); audio.setAudioExtractorForTest(undefined); }
  });
});
