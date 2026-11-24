/* eslint-disable @typescript-eslint/no-require-imports */
// Real HTTP + PostgreSQL: attendance reports, corrections, policy and exports through real session cookies.
// Roles, other courses and forged requests must be refused on the server; CSV must be formula-safe.
// Creates synthetic rows and removes only those.
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID, randomBytes } = require('node:crypto');
const bcrypt = require('bcryptjs');
const { testDatabaseUrl, createTestPrisma } = require('./helpers/security-postgres.cjs');

const origin = process.env.KQ_HTTP_TEST_ORIGIN || process.env.KQ_CERTIFICATE_HTTP_TEST_ORIGIN;
const skip = (!origin || !testDatabaseUrl()) && 'Requires explicit loopback HTTP server and isolated PostgreSQL database';

test('HTTP/PostgreSQL: attendance routes', { skip, timeout: 240000 }, async t => {
  const url = new URL(origin);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  const prisma = createTestPrisma();
  const p = `ath_${randomUUID().slice(0, 8)}`;
  const password = randomBytes(24).toString('base64url');
  const roles = { teacher: 'INSTRUCTOR', other: 'INSTRUCTOR', s1: 'STUDENT', s2: 'STUDENT', outsider: 'STUDENT' };
  const ids = Object.fromEntries(Object.keys(roles).map(k => [k, `${p}_${k}`]));
  const courseId = `${p}_course`; const otherCourse = `${p}_course2`;
  const liveId = `${p}_live`; const otherLive = `${p}_live2`;
  t.after(async () => {
    try {
      await prisma.liveClass.deleteMany({ where: { id: { in: [liveId, otherLive] } } });
      await prisma.enrollment.deleteMany({ where: { courseId: { in: [courseId, otherCourse] } } });
      await prisma.course.deleteMany({ where: { id: { in: [courseId, otherCourse] } } });
      await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    } finally { await prisma.$disconnect(); }
  });
  const hashed = await bcrypt.hash(password, 4);
  const names = { s1: '=HYPERLINK("http://evil.example")', s2: 'سارة أحمد' };
  await prisma.user.createMany({ data: Object.entries(roles).map(([k, role]) => ({ id: ids[k], email: `${ids[k]}@example.invalid`, name: names[k] ?? `Synthetic ${k}`, password: hashed, role })) });
  await prisma.course.create({ data: { id: courseId, title: `كورس ${p}`, category: 'test', instructorId: ids.teacher, status: 'PUBLISHED' } });
  await prisma.course.create({ data: { id: otherCourse, title: `آخر ${p}`, category: 'test', instructorId: ids.other, status: 'PUBLISHED' } });
  await prisma.enrollment.createMany({ data: [{ userId: ids.s1, courseId }, { userId: ids.s2, courseId }, { userId: ids.outsider, courseId: otherCourse }] });
  const start = new Date(Date.now() - 3600_000); const end = new Date();
  await prisma.liveClass.create({ data: { id: liveId, title: 'حصة', instructorId: ids.teacher, courseId, scheduledAt: start, status: 'ended', startedAt: start, endedAt: end } });
  await prisma.liveClass.create({ data: { id: otherLive, title: 'حصة أخرى', instructorId: ids.other, courseId: otherCourse, scheduledAt: start, status: 'ended', startedAt: start, endedAt: end } });
  // Stored facts (as signed webhooks would have produced); derived rows are computed by the engine.
  await prisma.liveClassParticipant.createMany({ data: [{ liveClassId: liveId, userId: ids.s1 }, { liveClassId: liveId, userId: ids.s2 }] });
  await prisma.liveAttendanceSession.create({ data: { liveClassId: liveId, userId: ids.s1, firstJoinAt: start, lastLeaveAt: new Date(start.getTime() + 1800_000), totalSec: 1800, mainSec: 1800, finalStatus: 'present', finalPercent: 50, finalizedAt: end } });
  await prisma.liveAttendanceSession.create({ data: { liveClassId: liveId, userId: ids.s2, finalStatus: 'absent', finalPercent: 0, finalizedAt: end } });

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
  const status = async (promise, expected, label) => { const r = await promise; const ok = Array.isArray(expected) ? expected.includes(r.status) : r.status === expected; assert.ok(ok, `${label}: ${r.status} ${await r.clone().text()}`); return r; };
  const base = `/api/live/${liveId}/attendance`;
  const exp = (q) => `/api/attendance/export?${new URLSearchParams(q)}`;

  await t.test('anonymous, students, other instructors and outsiders are refused', async () => {
    for (const path of [base, '/api/me/attendance', `/api/courses/${courseId}/attendance`, exp({ type: 'class', id: liveId })]) await status(anon.request(path), 401, `anon ${path}`);
    for (const who of ['s1', 'other', 'outsider']) {
      await status(c[who].request(base), 403, `${who} class report`);
      await status(c[who].request(`${base}/students/${ids.s2}`), 403, `${who} details`);
      await status(c[who].request(`/api/courses/${courseId}/attendance`), 403, `${who} course report`);
      await status(c[who].request(exp({ type: 'class', id: liveId })), 403, `${who} export`);
      await status(c[who].request(`/api/courses/${courseId}/attendance/students/${ids.s2}`), 403, `${who} student report`);
    }
    await status(c.teacher.request(base.replace(liveId, otherLive)), 403, 'teacher, another course');
    await status(c.teacher.request(exp({ type: 'course', id: otherCourse })), 403, 'teacher export of another course');
    await status(c.teacher.request(`/api/courses/${courseId}/attendance/students/${ids.outsider}`), 404, 'not enrolled here');
  });

  await t.test('students cannot change attendance or policy; forged requests are refused', async () => {
    await status(c.s1.json('POST', base, { action: 'adjust', userId: ids.s1, status: 'present', reason: 'أنا حضرت فعلاً' }), 403, 's1 adjusts self');
    await status(c.s1.json('POST', base, { action: 'policy', policy: { minPercent: 1 } }), 403, 's1 policy');
    await status(c.s1.json('POST', `/api/courses/${courseId}/attendance`, { action: 'policy', policy: { minPercent: 1 } }), 403, 's1 course policy');
    await status(c.teacher.request(base, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }), [403, 415], 'non-JSON write');
    await status(c.teacher.json('POST', base, { action: 'explode' }), 400, 'unknown action');
    assert.equal(await prisma.liveAttendanceAdjustment.count({ where: { liveClassId: liveId } }), 0);
  });

  await t.test('host report, correction with reason, policy and the student\'s own page', async () => {
    const r = await (await status(c.teacher.request(base), 200, 'report')).json();
    assert.equal(r.summary.registered, 2);
    assert.deepEqual(r.rows.map(x => x.status).sort(), ['absent', 'present']);
    await status(c.teacher.json('POST', base, { action: 'adjust', userId: ids.s2, status: 'present', reason: 'x' }), 400, 'reason required');
    await status(c.teacher.json('POST', base, { action: 'adjust', userId: ids.s2, status: 'present', reason: 'حضر من جهاز المدرسة' }), 200, 'adjust');
    const d = await (await status(c.teacher.request(`${base}/students/${ids.s2}`), 200, 'details')).json();
    assert.equal(d.adjustments.length, 1);
    await status(c.teacher.json('POST', `/api/courses/${courseId}/attendance`, { action: 'policy', policy: { minPercent: 75 } }), 200, 'course policy');
    await status(c.teacher.json('POST', base, { action: 'policy', policy: { minPercent: 500 } }), 400, 'invalid policy');
    const mine = await (await status(c.s2.request('/api/me/attendance'), 200, 'me')).json();
    assert.equal(mine.classes.length, 1);
    assert.equal(mine.classes[0].attendance.status, 'present');
    assert.equal(JSON.stringify(mine).includes(ids.s1), false, 'no other student');
    const course = await (await status(c.teacher.request(`/api/courses/${courseId}/attendance`), 200, 'course')).json();
    assert.equal(course.students.length, 2);
    assert.equal(course.policy.minPercent, 75);
  });

  await t.test('exports: CSV is formula-safe with Arabic names; PDF renders; only for permitted reports', async () => {
    const r = await status(c.teacher.request(exp({ type: 'class', id: liveId, format: 'csv', tz: 'Asia/Damascus' })), 200, 'csv');
    assert.match(r.headers.get('content-type'), /text\/csv/);
    assert.match(r.headers.get('content-disposition'), /attachment/);
    const csv = await r.text();
    assert.ok(csv.includes('"\'=HYPERLINK(""http://evil.example"")"'), 'formula neutralised');
    assert.ok(csv.includes('سارة أحمد'));
    assert.equal(/\n"=/.test(csv), false);
    for (const type of ['activity', 'groups']) await status(c.teacher.request(exp({ type, id: liveId })), 200, type);
    await status(c.teacher.request(exp({ type: 'course', id: courseId })), 200, 'course csv');
    await status(c.teacher.request(exp({ type: 'student', id: courseId, userId: ids.s2 })), 200, 'student csv');
    await status(c.teacher.request(exp({ type: 'nope', id: liveId })), 400, 'bad type');
    const pdf = await status(c.teacher.request(exp({ type: 'class', id: liveId, format: 'pdf' })), 200, 'pdf');
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  });

  await t.test('navigation: "حضوري ومشاركتي" link and page; recordings entry only for those allowed', async () => {
    const login = await anon.request('/dashboard/attendance');
    assert.ok([302, 307].includes(login.status) && /\/login/.test(login.headers.get('location') ?? ''), 'anonymous → login');
    await status(c.s2.request('/dashboard/attendance'), 200, 'student page');
    const dash = await (await status(c.s2.request('/dashboard'), 200, 'dashboard')).text();
    assert.ok(dash.includes('href="/dashboard/attendance"') && dash.includes('حضوري ومشاركتي'), 'dashboard links to the attendance page');
    // Recordings entry: hidden while there is no visible recording, shown to enrolled students when there is.
    await prisma.course.update({ where: { id: courseId }, data: { status: 'PUBLISHED' } });
    const before = await (await status(c.s2.request(`/courses/${courseId}`), 200, 'course page')).text();
    assert.equal(before.includes(`/courses/${courseId}/recordings`), false, 'no recordings yet');
    await prisma.liveRecording.create({ data: { liveClassId: liveId, courseId, instructorId: ids.teacher, requestKey: `${p}rk`, objectKey: `recordings/${liveId}/${p}/part-1.mp4`, status: 'READY', visibility: 'course' } });
    const after = await (await status(c.s2.request(`/courses/${courseId}`), 200, 'course page')).text();
    assert.ok(after.includes(`/courses/${courseId}/recordings`), 'enrolled student sees the entry');
    const stranger = await (await status(c.outsider.request(`/courses/${courseId}`), 200, 'outsider course page')).text();
    assert.equal(stranger.includes(`/courses/${courseId}/recordings`), false, 'not enrolled: no entry');
    await status(c.outsider.request(`/api/courses/${courseId}/recordings`), 403, 'and the list itself is refused');
    await prisma.liveRecording.updateMany({ where: { courseId }, data: { visibility: 'hidden' } });
    const hidden = await (await status(c.s2.request(`/courses/${courseId}`), 200, 'course page')).text();
    assert.equal(hidden.includes(`/courses/${courseId}/recordings`), false, 'hidden recordings: no entry for students');
  });

  await t.test('the reconciliation endpoint refuses callers without the worker secret', async () => {
    await status(anon.request('/api/internal/attendance/run', { method: 'POST' }), [401, 503], 'no bearer');
    await status(anon.request('/api/internal/attendance/run', { method: 'POST', headers: { authorization: 'Bearer wrong' } }), [401, 503], 'wrong bearer');
  });
});
