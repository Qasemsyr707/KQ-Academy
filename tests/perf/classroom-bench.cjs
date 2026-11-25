/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * KQ Classroom Pro — local performance measurement (NOT part of the test suite; run by hand).
 *
 *   KQ_SECURITY_TEST_DATABASE_URL=postgresql://…/kq_security_test_x node tests/perf/classroom-bench.cjs out.json [--students=100] [--boardOps=10000]
 *
 * One Node process, a private migrated "kqt_*" schema (dropped at the end), LiveKit replaced by a fake,
 * rate limiting disabled (we measure application work, not the limiter). Measures the server-side work of
 * the requests a classroom page makes: latency percentiles, SQL statements per request, response size,
 * board scaling, concurrent "poll rounds" of 25/50/100 simulated students, and Node memory.
 * It never contacts LiveKit, Bunny, R2 or any AI service. Numbers are for THIS machine only.
 */
const fs = require('node:fs');
const os = require('node:os');
const { performance } = require('node:perf_hooks');
const jwt = require('jsonwebtoken');
const { createIsolatedSchema } = require('../helpers/security-postgres.cjs');
const { loadTs } = require('../load-ts.cjs');

const arg = (name, d) => { const a = process.argv.find(x => x.startsWith(`--${name}=`)); return a ? Number(a.split('=')[1]) : d; };
const OUT = process.argv[2] && !process.argv[2].startsWith('--') ? process.argv[2] : null;
const STUDENTS = arg('students', 100);
const BOARD_LEVELS = [100, 1000, 5000, 10000].filter(n => n <= arg('boardOps', 10000));
const ITER = arg('iter', 60);

const pct = (xs, p) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return +s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)].toFixed(2); };
const stats = xs => ({ n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), p99: pct(xs, 99), max: xs.length ? +Math.max(...xs).toFixed(2) : null });
const mem = () => { const m = process.memoryUsage(); return { rssMB: +(m.rss / 1048576).toFixed(1), heapUsedMB: +(m.heapUsed / 1048576).toFixed(1) }; };

async function main() {
  const isolated = await createIsolatedSchema('perf', { log: [{ emit: 'event', level: 'query' }] });
  const prisma = isolated.prisma;
  let queries = 0;
  prisma.$on('query', () => { queries++; });
  const result = { machine: { cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, totalMemMB: Math.round(os.totalmem() / 1048576), freeMemMBAtStart: Math.round(os.freemem() / 1048576), node: process.version }, startedAt: new Date().toISOString(), schema: isolated.schema };
  try {
    class RoomServiceClient {
      async listParticipants() { return []; } async removeParticipant() {} async sendData() {} async createRoom(o) { return { name: o.name }; }
      async deleteRoom() {} async updateRoomMetadata() {} async updateParticipant() {} async mutePublishedTrack() {}
    }
    Object.assign(process.env, { LIVEKIT_API_KEY: 'perf-key', LIVEKIT_API_SECRET: 'perf-secret-0123456789abcdef0123', NEXT_PUBLIC_LIVEKIT_URL: 'wss://lk.example.invalid', NEXTAUTH_SECRET: 'perf-secret-0123456789abcdef0123456789' });
    const sdk = require('livekit-server-sdk');
    const mocks = {
      '@/lib/db': { prisma }, 'livekit-server-sdk': { ...sdk, RoomServiceClient },
      '@/lib/rate-limit': { consume: () => ({ allowed: true, retryAfter: 0 }), limitRequest: () => null, RATE_LIMIT_MESSAGE: 'x', RATE_RULES: new Proxy({}, { get: () => ({ name: 'x', burst: 1e9, perMinute: 1e9 }) }) },
      '@/lib/auth': { authOptions: {} }, 'next-auth': { getServerSession: async () => null },
    };
    const cache = new Map();
    const L = {
      classroom: loadTs('../src/lib/live-classroom.ts', mocks, cache), activity: loadTs('../src/lib/live-activity.ts', mocks, cache),
      board: loadTs('../src/lib/live-whiteboard.ts', mocks, cache), breakout: loadTs('../src/lib/live-breakout.ts', mocks, cache),
      recording: loadTs('../src/lib/live-recording.ts', mocks, cache), access: loadTs('../src/lib/livekit-access.ts', mocks, cache),
      attendance: loadTs('../src/lib/live-attendance.ts', mocks, cache),
    };

    // ---------- data ----------
    const p = `pf${Date.now().toString(36)}`;
    const teacher = { id: `${p}_t`, role: 'INSTRUCTOR' };
    const students = Array.from({ length: STUDENTS }, (_, i) => ({ id: `${p}_s${i}`, role: 'STUDENT' }));
    await prisma.user.createMany({ data: [teacher, ...students].map(u => ({ id: u.id, email: `${u.id}@example.invalid`, name: `Synthetic ${u.id.slice(-4)}`, password: 'x', role: u.role })) });
    const courseId = `${p}_c`; const liveId = `${p}_l`;
    await prisma.course.create({ data: { id: courseId, title: 'perf', category: 'test', instructorId: teacher.id, status: 'PUBLISHED' } });
    await prisma.enrollment.createMany({ data: students.map(s => ({ userId: s.id, courseId })) });
    await prisma.liveClass.create({ data: { id: liveId, title: 'perf', instructorId: teacher.id, courseId, scheduledAt: new Date(), status: 'live', startedAt: new Date(Date.now() - 3600_000) } });
    await prisma.liveClassParticipant.createMany({ data: students.map(s => ({ liveClassId: liveId, userId: s.id, status: 'admitted', firstJoinedAt: new Date() })) });
    const s0 = students[0];

    /** Runs fn `n` times sequentially; latency (ms), SQL statements per call, JSON bytes. */
    async function measure(label, fn, n = ITER) {
      const lat = []; const q = []; let bytes = 0; let errors = 0;
      for (let i = 0; i < n; i++) {
        const before = queries; const t0 = performance.now();
        try { const r = await fn(i); bytes = Buffer.byteLength(JSON.stringify(r ?? null)); } catch (e) { errors++; if (errors === 1) console.error(label, e?.message); }
        lat.push(performance.now() - t0); q.push(queries - before);
      }
      return { label, ...stats(lat), sqlPerCall: pct(q, 50), sqlMax: Math.max(...q), responseBytes: bytes, errors };
    }

    // ---------- 1. the requests one student's page repeats (steady state) ----------
    const board0 = await L.board.readBoard(teacher, liveId);
    let pageId = board0.pages[0].id;
    let onPage = 0;
    let opN = 0;
    const pen = () => { onPage++; opN++; return { clientOpId: `o${opN}`, pageId, type: 'add', data: { id: `e${opN}`, kind: 'pen', color: '#2b2f36', width: 3, points: Array.from({ length: 40 }, (_, k) => (k * 7 + opN) % 900) } }; };
    for (let i = 0; i < 50; i++) await L.board.submitOp(teacher, liveId, pen());
    // A realistic class moment: 5 polls (the newest open, everyone voted), an open 5-question quiz with
    // every student mid-attempt, open breakout groups.
    for (let k = 0; k < 5; k++) {
      const { pollId } = await L.activity.pollAction(teacher, liveId, { action: 'create', question: `perf ${k}?`, kind: 'single', options: ['a', 'b', 'c'], showResults: 'live' });
      for (const [i, s] of students.entries()) await L.activity.pollAction(s, liveId, { action: 'vote', pollId, choices: [i % 3], clientVoteId: `v${k}x${i}vote` });
      if (k < 4) await L.activity.pollAction(teacher, liveId, { action: 'close', pollId });
    }
    const { quizId } = await L.activity.quizAction(teacher, liveId, { action: 'create', title: 'perf quiz', durationSec: 600, questions: Array.from({ length: 5 }, (_, i) => ({ text: `q${i}`, options: ['a', 'b', 'c', 'd'], correct: i % 4 })) });
    await L.activity.quizAction(teacher, liveId, { action: 'open', quizId });
    const quizQuestions = await prisma.liveQuizQuestion.findMany({ where: { quizId }, orderBy: { position: 'asc' } });
    for (const s of students) {
      await L.activity.quizAction(s, liveId, { action: 'start', quizId });
      await L.activity.quizAction(s, liveId, { action: 'answer', quizId, questionId: quizQuestions[0].id, choice: 0 });
    }
    await L.breakout.breakoutAction(teacher, liveId, { action: 'create', count: 4, durationSec: 900 });
    await L.breakout.breakoutAction(teacher, liveId, { action: 'open' });
    result.scenario = { students: STUDENTS, polls: 5, votesPerPoll: STUDENTS, quizQuestions: 5, quizAttempts: STUDENTS, breakoutGroups: 4, boardOpsAtPollTest: 50 };
    const bearer = u => jwt.sign({ id: u.id }, process.env.NEXTAUTH_SECRET, { algorithm: 'HS256' });
    const seqNow = async () => (await prisma.liveBoard.findFirst({ where: { liveClassId: liveId, breakoutRoomId: null } })).seq;
    const seq = await seqNow();
    result.studentPolls = [
      await measure('GET /activity (student, 4 s poll)', () => L.activity.readActivity(s0, liveId)),
      await measure('GET /board?after=<latest> (student, 5 s poll, nothing new)', () => L.board.readBoard(s0, liveId, seq)),
      await measure('GET /breakout/me (student, 4 s poll)', () => L.breakout.myBreakout(s0, liveId)),
      await measure('GET /recording (student, 6 s poll)', () => L.recording.recordingState(s0, liveId)),
      await measure('GET /hand (student, 8 s poll)', () => L.classroom.ownSeat(s0, liveId)),
    ];
    result.otherRequests = [
      await measure('GET /board (full state, first load, 50 ops)', () => L.board.readBoard(s0, liveId)),
      await measure('GET /classroom (host panel, 4 s poll, 100 seats)', () => L.classroom.classroomState(teacher, liveId)),
      await measure('GET /api/live/token (token, fake LiveKit)', () => L.access.serveLiveKitToken(new Request('https://academy.test/api/live/token', { headers: { authorization: `Bearer ${bearer(s0)}` } }), { liveClassId: liveId }).then(r => r.json()), 30),
      await measure('POST /board op (student cannot draw → host op)', () => L.board.submitOp(teacher, liveId, pen()), 60),
      await measure('POST /quizzes answer (student, open quiz)', i => L.activity.quizAction(students[i % students.length], liveId, { action: 'answer', quizId, questionId: quizQuestions[1 + (i % 4)].id, choice: i % 4 }), 60),
    ];

    // ---------- 2. attendance reports ----------
    await prisma.liveAttendanceSession.createMany({ data: students.map((s, i) => ({ liveClassId: liveId, userId: s.id, totalSec: 1800 + i, mainSec: 1800 + i, firstJoinAt: new Date(Date.now() - 3500_000) })) });
    for (let c = 1; c <= 9; c++) {
      const id = `${liveId}_${c}`;
      await prisma.liveClass.create({ data: { id, title: `perf ${c}`, instructorId: teacher.id, courseId, scheduledAt: new Date(Date.now() - c * 86400_000), status: 'ended', startedAt: new Date(Date.now() - c * 86400_000), endedAt: new Date(Date.now() - c * 86400_000 + 3600_000) } });
      await prisma.liveAttendanceSession.createMany({ data: students.map(s => ({ liveClassId: id, userId: s.id, totalSec: 3000, mainSec: 3000, finalStatus: 'present', finalPercent: 83 })) });
    }
    result.attendance = [
      await measure(`GET /attendance (class report, ${STUDENTS} students)`, () => L.attendance.classAttendance(teacher, liveId), 15),
      await measure(`GET /courses/:id/attendance (10 classes × ${STUDENTS} students)`, () => L.attendance.courseAttendance(teacher, courseId), 5),
    ];

    // ---------- 3. concurrent poll rounds (25 / 50 / 100 simulated students) ----------
    result.concurrency = [];
    const latestSeq = await seqNow();
    for (const n of [25, 50, 100].filter(x => x <= STUDENTS)) {
      const lat = []; let errors = 0; const q0 = queries; const t0 = performance.now(); const rounds = 3;
      for (let r = 0; r < rounds; r++) {
        await Promise.all(students.slice(0, n).map(async s => {
          for (const call of [() => L.activity.readActivity(s, liveId), () => L.board.readBoard(s, liveId, latestSeq), () => L.breakout.myBreakout(s, liveId), () => L.recording.recordingState(s, liveId), () => L.classroom.ownSeat(s, liveId)]) {
            const c0 = performance.now();
            try { await call(); } catch { errors++; }
            lat.push(performance.now() - c0);
          }
        }));
      }
      const secs = (performance.now() - t0) / 1000;
      result.concurrency.push({ students: n, rounds, requests: lat.length, throughputPerSec: +(lat.length / secs).toFixed(1), ...stats(lat), errors, sqlPerRequest: +((queries - q0) / lat.length).toFixed(1), mem: mem() });
    }

    // ---------- 4. whiteboard scaling ----------
    result.board = [];
    for (const level of BOARD_LEVELS) {
      while ((await seqNow()) < level) {
        // A page holds at most 5 000 elements (server limit): a long lesson continues on new pages.
        if (onPage >= 4000) { const d = await L.board.controlBoard(teacher, liveId, { action: 'addPage' }); pageId = d.pages[d.pages.length - 1].id; onPage = 0; }
        await L.board.submitOp(teacher, liveId, pen());
      }
      if (global.gc) global.gc();
      const before = mem();
      const full = await measure(`board full state @${level} ops`, () => L.board.readBoard(s0, liveId), 5);
      const opLat = await measure(`board submit op @${level} ops`, () => L.board.submitOp(teacher, liveId, pen()), 20);
      const snaps = await prisma.liveBoardSnapshot.count({ where: { board: { liveClassId: liveId } } });
      result.board.push({ ops: level, fullLoad: full, submit: opLat, snapshots: snaps, memBefore: before, memAfter: mem() });
    }

    // ---------- 5. EXPLAIN ANALYZE of the hottest statements (local test DB only) ----------
    const explain = async (label, sql, ...params) => {
      const rows = await prisma.$queryRawUnsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${sql}`, ...params);
      return { label, plan: rows.map(r => r['QUERY PLAN']).join('\n') };
    };
    const boardId = (await prisma.liveBoard.findFirst({ where: { liveClassId: liveId, breakoutRoomId: null } })).id;
    result.explain = [
      await explain('board ops after seq', 'SELECT * FROM "LiveBoardOp" WHERE "boardId" = $1 AND seq > $2 ORDER BY seq', boardId, 9000),
      await explain('latest snapshot', 'SELECT * FROM "LiveBoardSnapshot" WHERE "boardId" = $1 ORDER BY "upToSeq" DESC LIMIT 1', boardId),
      await explain('attendance sessions of a class', 'SELECT * FROM "LiveAttendanceSession" WHERE "liveClassId" = $1', liveId),
      await explain('seat lookup', 'SELECT * FROM "LiveClassParticipant" WHERE "liveClassId" = $1 AND "userId" = $2', liveId, s0.id),
    ];
    result.finalMem = mem();
    result.finishedAt = new Date().toISOString();
  } finally {
    await isolated.drop();
  }
  const text = JSON.stringify(result, null, 2);
  if (OUT) fs.writeFileSync(OUT, text); else console.log(text);
}

main().catch(e => { console.error(e); process.exit(1); });
