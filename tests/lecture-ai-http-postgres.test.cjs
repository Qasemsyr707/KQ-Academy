/* eslint-disable @typescript-eslint/no-require-imports */
// Real HTTP + PostgreSQL: AI teaching assistant routes through real session cookies. The test server has
// NO AI provider configured, so nothing can be sent to a paid service; content is seeded as rows.
// Checks roles, enrollment on every request, drafts and answer keys never reaching students, course
// isolation, exports, and the worker endpoint's secret. Creates synthetic rows and removes only those.
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID, randomBytes } = require('node:crypto');
const bcrypt = require('bcryptjs');
const { testDatabaseUrl, createTestPrisma } = require('./helpers/security-postgres.cjs');

const origin = process.env.KQ_HTTP_TEST_ORIGIN || process.env.KQ_CERTIFICATE_HTTP_TEST_ORIGIN;
const skip = (!origin || !testDatabaseUrl()) && 'Requires explicit loopback HTTP server and isolated PostgreSQL database';

test('HTTP/PostgreSQL: AI teaching assistant routes', { skip, timeout: 240000 }, async t => {
  const url = new URL(origin);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  const prisma = createTestPrisma();
  const p = `aih_${randomUUID().slice(0, 8)}`;
  const password = randomBytes(24).toString('base64url');
  const roles = { teacher: 'INSTRUCTOR', other: 'INSTRUCTOR', s1: 'STUDENT', outsider: 'STUDENT' };
  const ids = Object.fromEntries(Object.keys(roles).map(k => [k, `${p}_${k}`]));
  const course = `${p}_c`; const live = `${p}_l`;
  t.after(async () => {
    try {
      await prisma.liveClass.deleteMany({ where: { id: live } });
      await prisma.aIUsageRecord.deleteMany({ where: { courseId: course } });
      await prisma.enrollment.deleteMany({ where: { courseId: course } });
      await prisma.course.deleteMany({ where: { id: course } });
      await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    } finally { await prisma.$disconnect(); }
  });
  const hashed = await bcrypt.hash(password, 4);
  await prisma.user.createMany({ data: Object.entries(roles).map(([k, role]) => ({ id: ids[k], email: `${ids[k]}@example.invalid`, name: `Synthetic ${k}`, password: hashed, role })) });
  await prisma.course.create({ data: { id: course, title: 'كورس الذكاء', category: 'test', instructorId: ids.teacher, status: 'PUBLISHED', price: 100 } });
  await prisma.enrollment.create({ data: { userId: ids.s1, courseId: course } });
  await prisma.liveClass.create({ data: { id: live, title: 'حصة', instructorId: ids.teacher, courseId: course, scheduledAt: new Date(), status: 'ended', startedAt: new Date(), endedAt: new Date() } });
  const recording = await prisma.liveRecording.create({ data: { liveClassId: live, courseId: course, instructorId: ids.teacher, requestKey: `${p}r`, objectKey: `recordings/${live}/${p}/part-1.mp4`, status: 'READY', durationMs: 120_000, visibility: 'course' } });
  // Seeded "analysis" output (as the worker would have stored it).
  const tr = await prisma.lectureTranscript.create({ data: { liveClassId: live, courseId: course, version: 1, origin: 'ai', experimental: true, sources: [], sourceHash: 'h', durationMs: 120_000, createdBy: ids.teacher, publishedAt: new Date() } });
  await prisma.transcriptSegment.createMany({ data: [{ transcriptId: tr.id, position: 0, startMs: 0, endMs: 5000, text: 'المكوّن في React دالة' }, { transcriptId: tr.id, position: 1, startMs: 60000, endMs: 65000, text: '=cmd|calc نص عادي' }] });
  await prisma.lectureKnowledgeChunk.create({ data: { liveClassId: live, courseId: course, transcriptId: tr.id, sourceType: 'transcript', segFrom: 0, segTo: 1, startMs: 0, endMs: 65000, text: 'المكوّن في React دالة', norm: 'مكون في react داله' } });
  const published = await prisma.lectureAIQuestion.create({ data: { liveClassId: live, courseId: course, transcriptVersion: 1, kind: 'mcq', text: 'ما المكوّن؟', options: ['دالة', 'جدول'], answer: 0, explanation: 'SECRET-EXPLANATION', difficulty: 'easy', refs: [0], startMs: 0, status: 'APPROVED', publishedAt: new Date() } });
  const draft = await prisma.lectureAIQuestion.create({ data: { liveClassId: live, courseId: course, transcriptVersion: 1, kind: 'mcq', text: 'سؤال مسودة', options: ['أ', 'ب'], answer: 1, explanation: 'DRAFT-KEY', difficulty: 'easy', refs: [0], startMs: 0 } });
  await prisma.lectureSummary.create({ data: { liveClassId: live, courseId: course, transcriptVersion: 1, content: { title: 'DRAFT-SUMMARY', description: '', mainIdeas: [], keyPoints: [], terms: [], examples: [], review: [], selfCheck: [] } } });

  let n = 0;
  class Client {
    constructor() { this.cookies = new Map(); }
    async request(path, options = {}) {
      const headers = new Headers(options.headers);
      headers.set('x-real-ip', `198.51.100.${1 + (++n % 250)}`);
      headers.set('origin', url.origin);
      if (this.cookies.size) headers.set('cookie', [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '));
      const response = await fetch(new URL(path, origin), { ...options, headers, redirect: 'manual' });
      for (const value of response.headers.getSetCookie()) {
        const pair = value.split(';')[0]; const i = pair.indexOf('=');
        const k = pair.slice(0, i); const v = pair.slice(i + 1);
        if (!v || /max-age=0/i.test(value)) this.cookies.delete(k); else this.cookies.set(k, v);
      }
      return response;
    }
    json(method, path, body) { return this.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); }
    async login(key) {
      const csrfToken = (await (await this.request('/api/auth/csrf')).json()).csrfToken;
      const r = await this.request('/api/auth/callback/credentials', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrfToken, email: `${ids[key]}@example.invalid`, password, json: 'true', callbackUrl: origin }) });
      assert.ok([200, 302].includes(r.status));
      return this;
    }
  }
  const c = {};
  for (const k of Object.keys(roles)) c[k] = await new Client().login(k);
  const anon = new Client();
  const status = async (promise, expected, label) => { const r = await promise; const okay = Array.isArray(expected) ? expected.includes(r.status) : r.status === expected; assert.ok(okay, `${label}: ${r.status} ${await r.clone().text()}`); return r; };
  const studio = `/api/live/${live}/ai`; const center = `/api/courses/${course}/ai`;

  await t.test('roles: students and other instructors never reach the studio or start paid work', async () => {
    await status(anon.request(studio), 401, 'anon studio');
    for (const who of ['s1', 'other', 'outsider']) {
      await status(c[who].request(studio), 403, `${who} studio`);
      await status(c[who].json('POST', studio, { action: 'start', confirm: true, acknowledgeStudentVoices: true }), 403, `${who} start`);
    }
    await status(c.teacher.request(studio, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }), [403, 415], 'non-JSON write');
    // No provider on this server: even the instructor cannot start a paid operation.
    const r = await status(c.teacher.json('POST', studio, { action: 'start', confirm: true, acknowledgeStudentVoices: true }), 503, 'no provider');
    assert.match((await r.json()).error, /مزود/);
    assert.equal(await prisma.lectureAIJob.count({ where: { liveClassId: live } }), 0);
    const s = await (await status(c.teacher.request(studio), 200, 'teacher studio')).json();
    assert.ok(s.questions.some(q => q.explanation === 'DRAFT-KEY'), 'the instructor sees drafts and keys');
  });

  await t.test('students: enrolled only; no drafts, no answer keys; practice reveals the key only after answering', async () => {
    await status(anon.request(center), 401, 'anon center');
    await status(c.outsider.request(center), 403, 'not enrolled');
    await status(c.outsider.request(`${center}/search?q=${encodeURIComponent('المكون')}`), 403, 'not enrolled search');
    await status(c.outsider.json('POST', `${center}/ask`, { question: 'ما المكون؟' }), 403, 'not enrolled ask');
    const body = await (await status(c.s1.request(center), 200, 'center')).text();
    for (const secret of ['SECRET-EXPLANATION', 'DRAFT-KEY', 'DRAFT-SUMMARY', 'سؤال مسودة', '"answer"']) assert.equal(body.includes(secret), false, secret);
    await status(c.s1.json('POST', `${center}/practice`, { questionId: draft.id, answer: 1 }), 404, 'draft question');
    const r = await (await status(c.s1.json('POST', `${center}/practice`, { questionId: published.id, answer: 0 }), 200, 'practice')).json();
    assert.deepEqual([r.correct, r.explanation, r.seek.recordingId], [true, 'SECRET-EXPLANATION', recording.id]);
    const found = await (await status(c.s1.request(`${center}/search?q=${encodeURIComponent('المكون')}`), 200, 'search')).json();
    assert.equal(found.results.length, 1);
  });

  await t.test('Ask your lecture without a configured provider: evidence found → 503 (nothing sent); no evidence → honest answer', async () => {
    await status(c.s1.json('POST', `${center}/ask`, { question: 'ما هو المكون في React؟' }), 503, 'no provider');
    const r = await (await status(c.s1.json('POST', `${center}/ask`, { question: 'ما عاصمة أستراليا؟' }), 200, 'no evidence')).json();
    assert.deepEqual([r.grounded, r.citations.length], [false, 0]);
    const usage = await prisma.aIUsageRecord.findMany({ where: { courseId: course } });
    assert.ok(usage.every(u => u.provider === 'none' && u.costUsd === null || u.provider === 'none'), 'no provider was called');
    const list = await (await status(c.s1.request(`${center}/conversations`), 200, 'own conversations')).json();
    assert.equal(list.conversations.length, 1);
    await status(c.teacher.request(`${center}/conversations?id=${list.conversations[0].id}`), 404, 'private even from the instructor');
  });

  await t.test('transcript: published only, exports are attachments; hiding the recording hides everything', async () => {
    const tx = `${center}/lectures/${live}/transcript`;
    const page = await (await status(c.s1.request(tx), 200, 'transcript')).json();
    assert.equal(page.segments.length, 2);
    const srt = await status(c.s1.request(`${tx}?format=srt`), 200, 'srt');
    assert.match(srt.headers.get('content-disposition'), /attachment/);
    assert.match(await srt.text(), /00:00:00,000 --> 00:00:05,000/);
    await status(c.outsider.request(tx), 403, 'outsider transcript');
    await prisma.liveRecording.update({ where: { id: recording.id }, data: { visibility: 'hidden' } });
    await status(c.s1.request(tx), 404, 'hidden recording');
    assert.equal((await (await status(c.s1.request(`${center}/search?q=${encodeURIComponent('المكون')}`), 200, 'search')).json()).results.length, 0);
    await prisma.liveRecording.update({ where: { id: recording.id }, data: { visibility: 'course' } });
    await prisma.lectureTranscript.update({ where: { id: tr.id }, data: { publishedAt: null } });
    await status(c.s1.request(tx), 404, 'unpublished transcript');
  });

  await t.test('the AI worker endpoint needs its own secret', async () => {
    await status(anon.request('/api/internal/ai/run', { method: 'POST' }), [401, 503], 'no bearer');
    await status(anon.request('/api/internal/ai/run', { method: 'POST', headers: { authorization: 'Bearer wrong' } }), [401, 503], 'wrong bearer');
  });
});
