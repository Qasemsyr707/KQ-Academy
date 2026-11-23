/* eslint-disable @typescript-eslint/no-require-imports */
// Real HTTP + PostgreSQL: KQ Classroom Pro interactive learning (src/lib/live-activity.ts) — live polls,
// live quizzes and Q&A through the real routes and session cookies: roles, concurrent votes, timers (server
// clock), closing, reconnect restore, grade tampering, answer-key protection, late join, duplicates,
// independence from chat/reaction switches, course-quiz import (read-only) and compatibility with the board.
// Creates synthetic users, one course and one live class, and removes only those rows afterwards.
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID, randomBytes } = require('node:crypto');
const bcrypt = require('bcryptjs');
const { testDatabaseUrl, createTestPrisma } = require('./helpers/security-postgres.cjs');

const origin = process.env.KQ_HTTP_TEST_ORIGIN || process.env.KQ_CERTIFICATE_HTTP_TEST_ORIGIN;
const skip = (!origin || !testDatabaseUrl()) && 'Requires explicit loopback HTTP server and isolated PostgreSQL database';
const CROWD = 25;

test('HTTP/PostgreSQL: polls, live quizzes and Q&A are server-authoritative', { skip, timeout: 400000 }, async t => {
  const url = new URL(origin);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  assert.equal(url.protocol, 'http:');
  const prisma = createTestPrisma();
  const p = `act_${randomUUID().slice(0, 8)}`;
  const password = randomBytes(24).toString('base64url');
  const roles = { teacher: 'INSTRUCTOR', s1: 'STUDENT', s2: 'STUDENT', s3: 'STUDENT', aide: 'STUDENT', late: 'STUDENT', outsider: 'STUDENT' };
  for (let i = 0; i < CROWD; i++) roles[`c${i}`] = 'STUDENT';
  const ids = Object.fromEntries(Object.keys(roles).map(key => [key, `${p}_${key}`]));
  const courseId = `${p}_course`;
  const liveId = `${p}_live`;
  const chapterId = `${p}_ch`;
  const courseQuizId = `${p}_cq`;
  t.after(async () => {
    try {
      await prisma.liveClass.deleteMany({ where: { id: liveId } });
      await prisma.quizAttempt.deleteMany({ where: { quizId: courseQuizId } });
      await prisma.question.deleteMany({ where: { quizId: courseQuizId } });
      await prisma.quiz.deleteMany({ where: { id: courseQuizId } });
      await prisma.chapter.deleteMany({ where: { id: chapterId } });
      await prisma.enrollment.deleteMany({ where: { courseId } });
      await prisma.course.deleteMany({ where: { id: courseId } });
      await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    } finally { await prisma.$disconnect(); }
  });
  const hashed = await bcrypt.hash(password, 4);
  await prisma.user.createMany({ data: Object.entries(roles).map(([key, role]) => ({ id: ids[key], email: `${ids[key]}@example.invalid`, name: `Synthetic ${key}`, password: hashed, role })) });
  await prisma.course.create({ data: { id: courseId, title: `كورس ${p}`, category: 'test', instructorId: ids.teacher, status: 'PUBLISHED' } });
  await prisma.enrollment.createMany({ data: Object.keys(roles).filter(k => !['teacher', 'outsider'].includes(k)).map(k => ({ userId: ids[k], courseId })) });
  await prisma.liveClass.create({ data: { id: liveId, title: 'حصة تفاعلية', instructorId: ids.teacher, courseId, scheduledAt: new Date(), status: 'live', startedAt: new Date() } });
  await prisma.chapter.create({ data: { id: chapterId, courseId, title: 'الوحدة', order: 0 } });
  await prisma.quiz.create({ data: { id: courseQuizId, chapterId, title: 'اختبار الوحدة', type: 'AUTOMATIC', questions: { create: [
    { text: 'ما ناتج 2+2؟', options: JSON.stringify(['3', '4']), correctAnswer: 1, points: 2 },
    { text: 'لغة برمجة؟', options: JSON.stringify(['Python', 'Word', 'Paint']), correctAnswer: 0, points: 1 },
  ] } } });

  let requestNumber = 0;
  class Client {
    constructor() { this.cookies = new Map(); }
    async request(path, options = {}) {
      const headers = new Headers(options.headers);
      headers.set('x-real-ip', `198.51.100.${1 + (++requestNumber % 250)}`);
      headers.set('origin', url.origin);
      if (this.cookies.size) headers.set('cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
      const response = await fetch(new URL(path, origin), { ...options, headers, redirect: 'manual' });
      for (const value of response.headers.getSetCookie()) {
        const pair = value.split(';')[0]; const index = pair.indexOf('=');
        const key = pair.slice(0, index); const entry = pair.slice(index + 1);
        if (!entry || /max-age=0/i.test(value)) this.cookies.delete(key); else this.cookies.set(key, entry);
      }
      return response;
    }
    json(method, path, body) {
      return this.request(path, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    }
    async login(key) {
      const csrfToken = (await (await this.request('/api/auth/csrf')).json()).csrfToken;
      const response = await this.request('/api/auth/callback/credentials', { method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrfToken, email: `${ids[key]}@example.invalid`, password, json: 'true', callbackUrl: origin }) });
      assert.ok([200, 302].includes(response.status), `login ${key}`);
      return this;
    }
  }
  const c = {};
  for (const key of Object.keys(roles)) c[key] = await new Client().login(key);
  const base = `/api/live/${liveId}`;
  const status = async (promise, expected, label) => { const r = await promise; assert.equal(r.status, expected, `${label}: ${await r.clone().text()}`); return r; };
  const ok = async (promise, label) => (await status(promise, 200, label)).json();
  const view = who => ok(c[who].request(`${base}/activity`), `${who} activity`);
  const poll = (who, body) => c[who].json('POST', `${base}/polls`, body);
  const quiz = (who, body) => c[who].json('POST', `${base}/quizzes`, body);
  const qa = (who, body) => c[who].json('POST', `${base}/questions`, body);
  const cid = () => randomUUID().replace(/-/g, '');

  // Seats for everyone who takes part (the token route admits enrolled students; LiveKit is absent: 503).
  for (const key of Object.keys(roles).filter(k => !['teacher', 'outsider'].includes(k))) await status(c[key].request(`/api/live/token?id=${liveId}`), 503, `${key} seat`);
  await status(c.teacher.json('POST', `${base}/classroom`, { action: 'setAssistant', userId: ids.aide }), 200, 'assistant');

  await t.test('roles: only the host creates; assistants follow; outsiders see nothing', async () => {
    await status(c.outsider.request(`${base}/activity`), 403, 'outsider');
    const body = { action: 'create', question: 'هل الشرح واضح؟', kind: 'truefalse' };
    await status(poll('s1', body), 403, 'student creates');
    await status(poll('aide', body), 403, 'assistant creates');
    await status(quiz('aide', { action: 'create', title: 'x', durationSec: 60, questions: [{ text: 'q', options: ['a', 'b'], correct: 0 }] }), 403, 'assistant quiz');
    assert.equal((await view('aide')).power, 'assistant');
  });

  await t.test('chat and reactions switched off do not affect polls, quizzes or Q&A', async () => {
    await status(c.teacher.json('POST', `${base}/classroom`, { action: 'settings', chatEnabled: false, reactionsEnabled: false }), 200, 'chat+reactions off');
    const { pollId } = await ok(poll('teacher', { action: 'create', question: 'هل وصل الصوت؟', kind: 'truefalse', showResults: 'live' }), 'create');
    await ok(poll('s3', { action: 'vote', pollId, choices: [0], clientVoteId: cid() }), 'vote with chat off');
    await ok(qa('s3', { action: 'ask', text: 'سؤال والدردشة مغلقة', clientId: cid() }), 'ask with chat off');
    await ok(poll('teacher', { action: 'close', pollId }), 'close');
    await status(c.teacher.json('POST', `${base}/classroom`, { action: 'settings', chatEnabled: true, reactionsEnabled: true }), 200, 'restore');
  });

  let mainPoll;
  await t.test('concurrent votes: one per student, all counted, never on behalf of another', async () => {
    ({ pollId: mainPoll } = await ok(poll('teacher', { action: 'create', question: 'أفضل لغة للمبتدئين؟', kind: 'single', options: ['Python', 'JavaScript', 'C'], showResults: 'after' }), 'create'));
    const voters = Array.from({ length: CROWD }, (_, i) => `c${i}`);
    const results = await Promise.all(voters.map((who, i) => poll(who, { action: 'vote', pollId: mainPoll, choices: [i % 3], clientVoteId: cid() })));
    for (const r of results) assert.equal(r.status, 200, await r.clone().text());
    // Same student, many parallel attempts with different ids: exactly one vote is stored.
    const burst = await Promise.all([0, 1, 2, 0].map(choice => poll('s1', { action: 'vote', pollId: mainPoll, choices: [choice], clientVoteId: cid() })));
    assert.equal(burst.filter(r => r.status === 200).length, 1);
    assert.ok(burst.filter(r => r.status === 409).length === 3);
    // A body naming another user is ignored: the vote belongs to the session's user.
    await ok(poll('s2', { action: 'vote', pollId: mainPoll, choices: [2], clientVoteId: cid(), userId: ids.s3 }), 's2 vote');
    assert.equal(await prisma.livePollVote.count({ where: { pollId: mainPoll } }), CROWD + 2);
    assert.equal(await prisma.livePollVote.count({ where: { pollId: mainPoll, userId: ids.s3 } }), 0);
    // Malformed votes.
    for (const choices of [[], [7], [0, 1], ['x']]) await status(poll('s3', { action: 'vote', pollId: mainPoll, choices, clientVoteId: cid() }), 400, JSON.stringify(choices));
    await status(poll('s3', { action: 'vote', pollId: mainPoll, choices: [0], clientVoteId: 'x' }), 400, 'bad client id');
    await status(poll('aide', { action: 'vote', pollId: mainPoll, choices: [0], clientVoteId: cid() }), 403, 'assistant votes');
  });

  await t.test('a retried vote is a duplicate; changing needs allowChange; results follow the visibility rule', async () => {
    const mine = await prisma.livePollVote.findUnique({ where: { pollId_userId: { pollId: mainPoll, userId: ids.s2 } } });
    const again = await ok(poll('s2', { action: 'vote', pollId: mainPoll, choices: [2], clientVoteId: mine.clientVoteId }), 'retry');
    assert.equal(again.duplicate, true);
    await status(poll('s2', { action: 'vote', pollId: mainPoll, choices: [0], clientVoteId: cid() }), 409, 'change not allowed');
    const student = (await view('s2')).polls.find(x => x.id === mainPoll);
    assert.deepEqual(student.myChoices, [2]);
    assert.equal(student.results, null, 'hidden until closed');
    const host = (await view('teacher')).polls.find(x => x.id === mainPoll);
    assert.equal(host.results.voters, CROWD + 2);
    assert.equal(host.results.totals.reduce((a, b) => a + b, 0), CROWD + 2);
    const raw = JSON.stringify(await view('s2'));
    assert.ok(!raw.includes(ids.c0) && !raw.includes(ids.s1), 'no other student identity in a student view');
    const { pollId } = await ok(poll('teacher', { action: 'create', question: 'متعدد', kind: 'multiple', options: ['أ', 'ب', 'ج'], allowChange: true, showResults: 'never' }), 'multi');
    await ok(poll('s1', { action: 'vote', pollId, choices: [0, 2, 2], clientVoteId: cid() }), 'multi vote');
    const changed = await ok(poll('s1', { action: 'vote', pollId, choices: [1], clientVoteId: cid() }), 'change');
    assert.deepEqual(changed.choices, [1]);
    await ok(poll('teacher', { action: 'close', pollId }), 'close');
    assert.equal((await view('s1')).polls.find(x => x.id === pollId).results, null, 'never: students never see results');
    await ok(poll('teacher', { action: 'close', pollId: mainPoll }), 'close main');
    const closed = (await view('s2')).polls.find(x => x.id === mainPoll);
    assert.equal(closed.results.voters, CROWD + 2, 'after: visible once closed');
  });

  await t.test('no vote after closing; the timer is enforced with the server clock', async () => {
    await status(poll('s3', { action: 'vote', pollId: mainPoll, choices: [0], clientVoteId: cid() }), 409, 'after close');
    await status(poll('s3', { action: 'close', pollId: mainPoll }), 403, 'student closes');
    const { pollId } = await ok(poll('teacher', { action: 'create', question: 'مؤقت', kind: 'truefalse', durationSec: 30 }), 'timed');
    await ok(poll('s1', { action: 'vote', pollId, choices: [1], clientVoteId: cid() }), 'in time');
    // The timer runs out (moved on the server; no client clock is involved).
    await prisma.livePoll.update({ where: { id: pollId }, data: { closesAt: new Date(Date.now() - 1000) } });
    await status(poll('s2', { action: 'vote', pollId, choices: [0], clientVoteId: cid() }), 409, 'expired');
    assert.equal((await view('s2')).polls.find(x => x.id === pollId).status, 'closed');
    assert.equal((await prisma.livePoll.findUnique({ where: { id: pollId } })).status, 'closed', 'closure persisted');
    await status(poll('teacher', { action: 'create', question: 'x', kind: 'truefalse', durationSec: 2 }), 400, 'timer too short');
  });

  await t.test('after a reconnect (new session) the student gets their vote and open activities back', async () => {
    const { pollId } = await ok(poll('teacher', { action: 'create', question: 'استعادة', kind: 'single', options: ['نعم', 'لا'] }), 'create');
    await ok(poll('s3', { action: 'vote', pollId, choices: [1], clientVoteId: cid() }), 'vote');
    const fresh = await new Client().login('s3');
    const restored = await ok(fresh.request(`${base}/activity`), 'restore');
    const item = restored.polls.find(x => x.id === pollId);
    assert.deepEqual({ status: item.status, mine: item.myChoices }, { status: 'open', mine: [1] });
    await ok(poll('teacher', { action: 'close', pollId }), 'close');
  });

  let qA;
  await t.test('live quiz: correct answers never reach students early; grading ignores anything the browser sends', async () => {
    const questions = [
      { text: 'عاصمة سوريا؟', options: ['حلب', 'دمشق', 'حمص'], correct: 1, points: 2 },
      { text: 'الأرض كروية', kind: 'truefalse', correct: 0, points: 3 },
    ];
    await status(quiz('teacher', { action: 'create', title: 'x', durationSec: 5, questions }), 400, 'duration too short');
    await status(quiz('teacher', { action: 'create', title: 'x', durationSec: 60, questions: [{ text: 'q', options: ['a', 'b'], correct: 5 }] }), 400, 'bad key');
    ({ quizId: qA } = await ok(quiz('teacher', { action: 'create', title: 'اختبار سريع', durationSec: 300, showResults: 'score', questions }), 'create'));
    assert.equal((await view('s1')).quizzes.find(q => q.id === qA), undefined, 'drafts are invisible to students');
    await status(quiz('s1', { action: 'open', quizId: qA }), 403, 'student opens');
    await ok(quiz('teacher', { action: 'open', quizId: qA }), 'open');
    await status(quiz('teacher', { action: 'open', quizId: qA }), 409, 'open twice');
    const student = await view('s1');
    assert.ok(!JSON.stringify(student.quizzes).includes('"correct"'), 'no answer key for students while open');
    const ids2 = student.quizzes.find(q => q.id === qA).questions.map(q => q.id);
    await status(quiz('s1', { action: 'answer', quizId: qA, questionId: ids2[0], choice: 1 }), 409, 'answer before start');
    const started = await ok(quiz('s1', { action: 'start', quizId: qA }), 'start');
    assert.ok(new Date(started.deadline) > new Date());
    assert.equal((await ok(quiz('s1', { action: 'start', quizId: qA }), 'start again')).resumed, true, 'start is idempotent');
    await ok(quiz('s1', { action: 'answer', quizId: qA, questionId: ids2[0], choice: 0 }), 'first answer');
    await ok(quiz('s1', { action: 'answer', quizId: qA, questionId: ids2[0], choice: 1 }), 'changed before submit');
    await ok(quiz('s1', { action: 'answer', quizId: qA, questionId: ids2[1], choice: 1 }), 'wrong answer');
    for (const body of [{ questionId: 'nope', choice: 0 }, { questionId: ids2[0], choice: 9 }, { questionId: ids2[0], choice: -1 }]) {
      await status(quiz('s1', { action: 'answer', quizId: qA, ...body }), 400, JSON.stringify(body));
    }
    // Forged grading in the body is ignored.
    const result = await ok(quiz('s1', { action: 'submit', quizId: qA, score: 100, total: 5, answers: { [ids2[1]]: 0 }, correct: true }), 'submit');
    assert.deepEqual({ score: result.score, total: result.total }, { score: 2, total: 5 });
    const retry = await ok(quiz('s1', { action: 'submit', quizId: qA }), 'submit retry');
    assert.deepEqual({ dup: retry.duplicate, score: retry.score }, { dup: true, score: 2 });
    await status(quiz('s1', { action: 'start', quizId: qA }), 409, 'no second attempt');
    await status(quiz('s1', { action: 'answer', quizId: qA, questionId: ids2[0], choice: 0 }), 409, 'no edit after submit');
    const after = (await view('s1')).quizzes.find(q => q.id === qA);
    assert.equal(after.attempts[0].score, 2);
    assert.ok(!JSON.stringify(after).includes('"correct"'), 'score mode never reveals the key');
    await status(quiz('aide', { action: 'start', quizId: qA }), 403, 'assistant takes quiz');
    const progress = (await view('aide')).quizzes.find(q => q.id === qA).progress;
    assert.deepEqual(progress.map(x => [x.userId, x.submitted, x.score]), [[ids.s1, true, 2]], 'assistant sees progress');
    assert.equal(progress[0].answered, 2);
  });

  await t.test('time limits: late joiner gets only the remaining window; overdue attempts auto-submit with saved answers', async () => {
    await ok(quiz('s2', { action: 'start', quizId: qA }), 's2 start');
    const qs = (await view('s2')).quizzes.find(q => q.id === qA).questions;
    await ok(quiz('s2', { action: 'answer', quizId: qA, questionId: qs[1].id, choice: 0 }), 's2 answers');
    // s2's time is up on the server clock.
    await prisma.liveQuizAttempt.updateMany({ where: { quizId: qA, userId: ids.s2 }, data: { deadline: new Date(Date.now() - 10_000) } });
    await status(quiz('s2', { action: 'answer', quizId: qA, questionId: qs[0].id, choice: 1 }), 409, 'after deadline');
    const auto = (await view('s2')).quizzes.find(q => q.id === qA).attempts[0];
    assert.deepEqual({ submitted: auto.submitted, score: auto.score }, { submitted: true, score: 3 });
    assert.equal((await prisma.liveQuizAttempt.findFirst({ where: { quizId: qA, userId: ids.s2 } })).autoSubmitted, true);
    // Late joiner: the quiz window ends in 20 s, so the attempt deadline is the window, not a fresh 300 s.
    const endsAt = new Date(Date.now() + 20_000);
    await prisma.liveQuiz.update({ where: { id: qA }, data: { endsAt } });
    const late = await ok(quiz('late', { action: 'start', quizId: qA }), 'late start');
    assert.ok(new Date(late.deadline).getTime() <= endsAt.getTime());
    await ok(quiz('teacher', { action: 'close', quizId: qA }), 'close');
    const lateView = (await view('late')).quizzes.find(q => q.id === qA);
    assert.equal(lateView.attempts[0].submitted, true, 'closing finalises open attempts');
    await status(quiz('s3', { action: 'start', quizId: qA }), 409, 'start after close');
  });

  await t.test('full results: the key is revealed only after closing, and attempts limits hold', async () => {
    const { quizId } = await ok(quiz('teacher', { action: 'create', title: 'مراجعة', durationSec: 120, showResults: 'full', maxAttempts: 2,
      questions: [{ text: 'س1', options: ['أ', 'ب'], correct: 1, points: 1 }] }), 'create');
    await ok(quiz('teacher', { action: 'open', quizId }), 'open');
    const q = (await view('s3')).quizzes.find(x => x.id === quizId).questions[0];
    await ok(quiz('s3', { action: 'start', quizId }), 'start 1');
    await ok(quiz('s3', { action: 'answer', quizId, questionId: q.id, choice: 0 }), 'answer');
    await ok(quiz('s3', { action: 'submit', quizId }), 'submit 1');
    assert.ok(!JSON.stringify((await view('s3')).quizzes.find(x => x.id === quizId)).includes('"correct"'), 'submitted but quiz open: still hidden');
    await ok(quiz('s3', { action: 'start', quizId }), 'start 2');
    await ok(quiz('s3', { action: 'submit', quizId }), 'submit 2');
    await status(quiz('s3', { action: 'start', quizId }), 409, 'third attempt');
    await ok(quiz('teacher', { action: 'close', quizId }), 'close');
    assert.equal((await view('s3')).quizzes.find(x => x.id === quizId).questions[0].correct, 1, 'revealed after close');
  });

  await t.test('import copies a course quiz without touching it', async () => {
    const { sources } = await ok(c.teacher.request(`${base}/quizzes`), 'sources');
    assert.deepEqual(sources.map(s => [s.id, s.questions]), [[courseQuizId, 2]]);
    await status(c.s1.request(`${base}/quizzes`), 403, 'student sources');
    const { quizId } = await ok(quiz('teacher', { action: 'import', sourceQuizId: courseQuizId, durationSec: 120 }), 'import');
    const copied = await prisma.liveQuizQuestion.findMany({ where: { quizId }, orderBy: { position: 'asc' } });
    assert.deepEqual(copied.map(x => [x.text, x.correct, x.points]), [['ما ناتج 2+2؟', 1, 2], ['لغة برمجة؟', 0, 1]]);
    assert.equal((await prisma.liveQuiz.findUnique({ where: { id: quizId } })).sourceQuizId, courseQuizId);
    assert.equal(await prisma.question.count({ where: { quizId: courseQuizId } }), 2);
    assert.equal(await prisma.quizAttempt.count({ where: { quizId: courseQuizId } }), 0, 'no course attempt is ever created');
    await status(quiz('teacher', { action: 'import', sourceQuizId: 'someone-else-quiz', durationSec: 120 }), 404, 'foreign quiz');
  });

  await t.test('Q&A: ask once per client id, vote once, staff moderate within their powers', async () => {
    const key = cid();
    const first = await ok(qa('s1', { action: 'ask', text: 'متى الامتحان؟', clientId: key }), 'ask');
    const again = await ok(qa('s1', { action: 'ask', text: 'متى الامتحان؟', clientId: key }), 'retry');
    assert.deepEqual([again.duplicate, again.questionId], [true, first.questionId]);
    const questionId = first.questionId;
    await status(qa('s1', { action: 'vote', questionId }), 409, 'own question');
    await ok(qa('s2', { action: 'vote', questionId }), 'vote');
    await ok(qa('s2', { action: 'vote', questionId }), 'vote twice');
    await Promise.all(Array.from({ length: 8 }, (_, i) => qa(`c${i}`, { action: 'vote', questionId })));
    assert.equal(await prisma.liveQuestionVote.count({ where: { questionId } }), 9);
    await ok(qa('c0', { action: 'unvote', questionId }), 'unvote');
    assert.equal((await view('s3')).questions.find(x => x.id === questionId).votes, 8);
    for (const action of ['pin', 'answered', 'hide']) await status(qa('s2', { action, questionId, reason: 'duplicate' }), 403, `student ${action}`);
    await ok(qa('aide', { action: 'pin', questionId }), 'assistant pins');
    const other = (await ok(qa('s2', { action: 'ask', text: 'سؤال آخر', clientId: cid() }), 'ask 2')).questionId;
    await ok(qa('teacher', { action: 'pin', questionId: other }), 'pin another');
    const pinned = (await view('s3')).questions.filter(x => x.pinned).map(x => x.id);
    assert.deepEqual(pinned, [other], 'one pinned question at a time');
    await ok(qa('aide', { action: 'answered', questionId }), 'answered');
    await status(qa('teacher', { action: 'hide', questionId: other, reason: 'spam' }), 400, 'bad reason');
    await ok(qa('teacher', { action: 'hide', questionId: other, reason: 'inappropriate' }), 'host hides');
    assert.equal((await view('s3')).questions.find(x => x.id === other), undefined, 'hidden from other students');
    const author = (await view('s2')).questions.find(x => x.id === other);
    assert.deepEqual([author.hidden, author.pinned], [true, false], 'author still sees it, marked hidden');
    await status(qa('aide', { action: 'unhide', questionId: other }), 403, "assistant can't reverse host");
    await status(qa('s3', { action: 'vote', questionId: other }), 409, 'vote on hidden');
    await ok(qa('teacher', { action: 'unhide', questionId: other }), 'host unhides');
    await status(qa('c10', { action: 'ask', text: '   ', clientId: cid() }), 400, 'empty');
    await status(qa('c11', { action: 'ask', text: 'x'.repeat(501), clientId: cid() }), 400, 'too long');
    // Asking is rate-limited per student (burst 3).
    const flood = await Promise.all(Array.from({ length: 5 }, (_, i) => qa('c12', { action: 'ask', text: `سؤال ${i}`, clientId: cid() })));
    assert.deepEqual(flood.map(r => r.status).sort(), [200, 200, 200, 429, 429]);
    await status(qa('outsider', { action: 'ask', text: 'hi', clientId: cid() }), 403, 'outsider');
    const audit = await prisma.liveClassAuditLog.findMany({ where: { liveClassId: liveId, action: { startsWith: 'qa.' } }, select: { action: true, actorId: true } });
    assert.ok(audit.some(a => a.action === 'qa.hide' && a.actorId === ids.teacher));
    assert.ok(audit.some(a => a.action === 'qa.pin' && a.actorId === ids.aide));
  });

  await t.test('works next to the whiteboard; after the class ends everything is kept read-only', async () => {
    await ok(c.s1.request(`${base}/board`), 'board still served');
    const { pollId } = await ok(poll('teacher', { action: 'create', question: 'آخر سؤال', kind: 'truefalse' }), 'create');
    await status(c.teacher.json('PATCH', base, { action: 'end' }), 200, 'end');
    await status(poll('s1', { action: 'vote', pollId, choices: [0], clientVoteId: cid() }), 409, 'vote after end');
    await status(qa('s1', { action: 'ask', text: 'بعد النهاية', clientId: cid() }), 409, 'ask after end');
    await status(poll('teacher', { action: 'create', question: 'x', kind: 'truefalse' }), 409, 'create after end');
    const kept = await view('s1');
    assert.ok(kept.polls.length >= 5 && kept.questions.length >= 2 && kept.quizzes.length >= 2, 'history kept');
  });
});
