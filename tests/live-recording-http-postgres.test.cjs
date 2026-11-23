/* eslint-disable @typescript-eslint/no-require-imports */
// Real HTTP + PostgreSQL: KQ Classroom Pro recording and replay routes through real session cookies.
// The test server has no LiveKit, storage or Bunny configuration, so recording must refuse with a clear
// setup message (never a fake success), and replay must enforce enrollment before anything else.
// Creates synthetic users, a course, a live class and recording rows, and removes only those afterwards.
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID, randomBytes } = require('node:crypto');
const bcrypt = require('bcryptjs');
const { testDatabaseUrl, createTestPrisma } = require('./helpers/security-postgres.cjs');

const origin = process.env.KQ_HTTP_TEST_ORIGIN || process.env.KQ_CERTIFICATE_HTTP_TEST_ORIGIN;
const skip = (!origin || !testDatabaseUrl()) && 'Requires explicit loopback HTTP server and isolated PostgreSQL database';

test('HTTP/PostgreSQL: recording control and protected replay', { skip, timeout: 240000 }, async t => {
  const url = new URL(origin);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  const prisma = createTestPrisma();
  const p = `rech_${randomUUID().slice(0, 8)}`;
  const password = randomBytes(24).toString('base64url');
  const roles = { teacher: 'INSTRUCTOR', other: 'INSTRUCTOR', s1: 'STUDENT', outsider: 'STUDENT' };
  const ids = Object.fromEntries(Object.keys(roles).map(k => [k, `${p}_${k}`]));
  const courseId = `${p}_course`;
  const liveId = `${p}_live`;
  t.after(async () => {
    try {
      await prisma.liveClass.deleteMany({ where: { id: liveId } });
      await prisma.enrollment.deleteMany({ where: { courseId } });
      await prisma.course.deleteMany({ where: { id: courseId } });
      await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    } finally { await prisma.$disconnect(); }
  });
  const hashed = await bcrypt.hash(password, 4);
  await prisma.user.createMany({ data: Object.entries(roles).map(([k, role]) => ({ id: ids[k], email: `${ids[k]}@example.invalid`, name: `Synthetic ${k}`, password: hashed, role })) });
  await prisma.course.create({ data: { id: courseId, title: `كورس ${p}`, category: 'test', instructorId: ids.teacher, status: 'PUBLISHED', price: 25 } });
  await prisma.enrollment.create({ data: { userId: ids.s1, courseId, progress: 10 } });
  await prisma.liveClass.create({ data: { id: liveId, title: 'حصة مسجلة', instructorId: ids.teacher, courseId, scheduledAt: new Date(), status: 'live', startedAt: new Date() } });
  const rec = (suffix, data) => prisma.liveRecording.create({ data: { id: `${p}${suffix}`, liveClassId: liveId, courseId, instructorId: ids.teacher, requestKey: `${p}${suffix}key`,
    objectKey: `recordings/${liveId}/${p}${suffix}/part-1.mp4`, ...data } });
  const ready = await rec('r1', { status: 'READY', processingStatus: 'ready', bunnyVideoId: randomUUID(), durationMs: 600_000, startedAt: new Date(), endedAt: new Date() });
  await rec('r2', { status: 'READY', processingStatus: 'ready', bunnyVideoId: randomUUID(), durationMs: 60_000, visibility: 'hidden' });
  const processing = await rec('r3', { status: 'PROCESSING', processingStatus: 'uploading', durationMs: 60_000 });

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
  const status = async (promise, expected, label) => { const r = await promise; assert.equal(r.status, expected, `${label}: ${await r.clone().text()}`); return r; };
  const base = `/api/live/${liveId}/recording`;
  const key = () => randomUUID().replace(/-/g, '');

  await t.test('only the host may start; without LiveKit/storage the server says so instead of pretending', async () => {
    await status(c.s1.json('POST', base, { action: 'start', requestKey: key() }), 403, 'student');
    await status(c.other.json('POST', base, { action: 'start', requestKey: key() }), 403, 'other instructor');
    await status(anon.json('POST', base, { action: 'start', requestKey: key() }), 401, 'anonymous');
    const r = await status(c.teacher.json('POST', base, { action: 'start', requestKey: key() }), 503, 'not configured');
    assert.match((await r.json()).error, /RECORDING_S3/);
    await status(c.teacher.json('POST', base, { action: 'start', requestKey: 'x' }), 400, 'bad key');
    assert.equal(await prisma.liveRecording.count({ where: { liveClassId: liveId, status: { in: ['PENDING', 'STARTING', 'RECORDING'] } } }), 0);
    const host = await (await status(c.teacher.request(base), 200, 'host state')).json();
    assert.equal(host.configured, false);
    assert.equal(host.recordings.length, 3);
    const student = await (await status(c.s1.request(base), 200, 'student state')).json();
    assert.equal(student.recordings, undefined, 'students only learn whether recording is on');
    assert.equal(student.recording, null);
    await status(c.outsider.request(base), 403, 'outsider');
    await status(c.s1.json('POST', base, { action: 'visibility', recordingId: ready.id, visibility: 'hidden' }), 403, 'student hides');
    await status(c.s1.json('POST', base, { action: 'retry', recordingId: processing.id }), 403, 'student retries');
  });

  await t.test('the recording template feed needs the template token', async () => {
    await status(anon.request(`${base}/feed`), 401, 'no token');
    await status(anon.request(`${base}/feed?rt=abc.def`), 401, 'forged');
    await status(c.teacher.request(`${base}/feed`), 401, 'a user session is not a template token');
    await status(anon.request(`${base}/feed/files/${randomUUID()}?rt=abc.def`), 401, 'file without token');
    const page = await status(anon.request(`/live/record/${liveId}`), 200, 'template page');
    assert.match(await page.text(), /noindex/);
  });

  await t.test('replay: enrolled students and the course host only; hidden and unfinished recordings handled', async () => {
    const list = `/api/courses/${courseId}/recordings`;
    await status(anon.request(list), 401, 'anonymous');
    await status(c.outsider.request(list), 403, 'not enrolled');
    await status(c.other.request(list), 403, 'instructor of another course');
    const mine = await (await status(c.s1.request(list), 200, 'enrolled')).json();
    assert.deepEqual(mine.recordings.map(r => [r.id, r.state]).sort(), [[ready.id, 'ready'], [processing.id, 'processing']].sort());
    assert.ok(mine.recordings.every(r => r.errorCode === undefined && r.visibility === undefined));
    const host = await (await status(c.teacher.request(list), 200, 'host')).json();
    assert.equal(host.recordings.length, 3);
    for (const who of ['outsider', 'other']) await status(c[who].request(`/api/recordings/${ready.id}/playback`), 403, `${who} playback`);
    await status(anon.request(`/api/recordings/${ready.id}/playback`), 401, 'anonymous playback');
    await status(c.s1.request(`/api/recordings/${p}r2/playback`), 404, 'hidden recording');
    await status(c.s1.request(`/api/recordings/${processing.id}/playback`), 409, 'still processing');
    // The test server has no Bunny library configured: playback must fail closed, never return an unsigned URL.
    const play = await status(c.s1.request(`/api/recordings/${ready.id}/playback`), 503, 'no Bunny configuration');
    assert.match(play.headers.get('cache-control'), /no-store/);
  });

  await t.test('replay progress: own position only, bounded by the real duration, resumed in the list', async () => {
    const path = `/api/recordings/${ready.id}/progress`;
    await status(anon.json('POST', path, { positionSec: 10 }), 401, 'anonymous');
    await status(c.outsider.json('POST', path, { positionSec: 10 }), 403, 'outsider');
    await status(c.s1.json('POST', path, { positionSec: 'x' }), 400, 'bad');
    const saved = await (await status(c.s1.json('POST', path, { positionSec: 123.6, durationSec: 999999, userId: ids.outsider }), 200, 'save')).json();
    assert.deepEqual(saved, { positionSec: 124, completed: false });
    assert.equal(await prisma.liveRecordingProgress.count({ where: { userId: ids.outsider } }), 0, 'never for another user');
    const list = await (await c.s1.request(`/api/courses/${courseId}/recordings`)).json();
    assert.equal(list.recordings.find(r => r.id === ready.id).progress.positionSec, 124);
    assert.equal((await prisma.enrollment.findUnique({ where: { userId_courseId: { userId: ids.s1, courseId } } })).progress, 10, 'lesson progress untouched');
  });

  await t.test('ending the class still works and reports the recordings it stopped', async () => {
    const r = await (await status(c.teacher.json('PATCH', `/api/live/${liveId}`, { action: 'end' }), 200, 'end')).json();
    assert.equal(r.recordingsStopped, 0);
  });
});
