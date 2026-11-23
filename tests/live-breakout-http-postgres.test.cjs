/* eslint-disable @typescript-eslint/no-require-imports */
// Real HTTP + PostgreSQL: KQ Classroom Pro breakout routes through real session cookies. The test server
// has no LiveKit, so groups can be prepared but never opened (503, nothing pretends to be open), and every
// route must enforce roles and reject forged requests. Creates synthetic rows and removes only those.
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID, randomBytes } = require('node:crypto');
const bcrypt = require('bcryptjs');
const { testDatabaseUrl, createTestPrisma } = require('./helpers/security-postgres.cjs');

const origin = process.env.KQ_HTTP_TEST_ORIGIN || process.env.KQ_CERTIFICATE_HTTP_TEST_ORIGIN;
const skip = (!origin || !testDatabaseUrl()) && 'Requires explicit loopback HTTP server and isolated PostgreSQL database';

test('HTTP/PostgreSQL: breakout rooms routes', { skip, timeout: 240000 }, async t => {
  const url = new URL(origin);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  const prisma = createTestPrisma();
  const p = `boh_${randomUUID().slice(0, 8)}`;
  const password = randomBytes(24).toString('base64url');
  const roles = { teacher: 'INSTRUCTOR', other: 'INSTRUCTOR', s1: 'STUDENT', s2: 'STUDENT', s3: 'STUDENT', s4: 'STUDENT', outsider: 'STUDENT' };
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
  await prisma.course.create({ data: { id: courseId, title: `كورس ${p}`, category: 'test', instructorId: ids.teacher, status: 'PUBLISHED' } });
  await prisma.enrollment.createMany({ data: ['s1', 's2', 's3', 's4'].map(k => ({ userId: ids[k], courseId })) });
  await prisma.liveClass.create({ data: { id: liveId, title: 'حصة', instructorId: ids.teacher, courseId, scheduledAt: new Date(), status: 'live', startedAt: new Date() } });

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
  const base = `/api/live/${liveId}/breakout`;
  for (const k of ['s1', 's2', 's3', 's4']) await status(c[k].request(`/api/live/token?id=${liveId}`), 503, `${k} seat`);

  await t.test('roles and forged requests', async () => {
    await status(anon.request(base), 401, 'anonymous');
    for (const who of ['s1', 'outsider', 'other']) await status(c[who].request(base), 403, `${who} dashboard`);
    for (const who of ['s1', 'outsider', 'other']) await status(c[who].json('POST', base, { action: 'create', count: 2, durationSec: 600 }), 403, `${who} create`);
    await status(c.teacher.request(base, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }), 403, 'non-JSON write');
    await status(c.teacher.json('POST', base, { action: 'create', count: 'many', durationSec: 600 }), 400, 'bad count');
    await status(c.teacher.json('POST', base, { action: 'explode' }), 400, 'unknown action');
    await status(c.outsider.request(`${base}/me`), 403, 'outsider me');
  });

  let sessionRooms;
  await t.test('prepare groups; opening without LiveKit is refused and nothing pretends to be open', async () => {
    await status(c.teacher.json('POST', base, { action: 'create', count: 2, durationSec: 600, names: ['أ', 'ب'] }), 200, 'create');
    const dash = await (await status(c.teacher.request(base), 200, 'dashboard')).json();
    assert.equal(dash.session.status, 'DRAFT');
    assert.equal(dash.livekit, false);
    assert.deepEqual(dash.rooms.map(r => r.members.length), [2, 2]);
    sessionRooms = dash.rooms;
    const r = await status(c.teacher.json('POST', base, { action: 'open' }), 503, 'open');
    assert.match((await r.json()).error, /البث/);
    assert.equal((await (await c.teacher.request(base)).json()).session.status, 'DRAFT');
    const me = await (await status(c.s1.request(`${base}/me`), 200, 'me')).json();
    assert.deepEqual([me.mode, me.room], ['main', null]);
    await status(c.s1.request(`${base}/token`), 409, 'no group yet');
    await status(c.s1.json('POST', base, { action: 'chat', text: 'x', clientId: 'abcdefgh' }), 409, 'no group: no chat');
  });

  await t.test('students cannot move anyone or read another group; staff APIs stay staff-only', async () => {
    await status(c.s1.json('POST', base, { action: 'assign', userId: ids.s2, roomId: sessionRooms[0].id }), 403, 'student assign');
    await status(c.s1.json('POST', base, { action: 'timer', deltaSec: 60 }), 403, 'student timer');
    await status(c.s1.json('POST', base, { action: 'announce', text: 'x', clientId: 'abcdefgh' }), 403, 'student announce');
    await status(c.s1.json('POST', base, { action: 'close' }), 403, 'student close');
    const mine = sessionRooms.find(r => r.members.some(m => m.userId === ids.s1));
    const other = sessionRooms.find(r => r !== mine);
    await status(c.s1.request(`${base}/rooms/${other.id}/messages`), 403, 'other group chat');
    await status(c.s1.request(`${base}/rooms/${other.id}/board`), 403, 'other group board');
    await status(c.outsider.request(`${base}/rooms/${mine.id}/board`), 403, 'outsider board');
    await status(c.s1.request(`${base}/rooms/${mine.id}/board`), 403, 'own group board while not open');
    await status(c.teacher.request(`${base}/rooms/${mine.id}/board`), 200, 'host reads group board');
    await status(c.teacher.request(`${base}/token?visit=${mine.id}`), 409, 'visit needs an open room');
    await status(c.teacher.json('POST', base, { action: 'assign', userId: ids.outsider, roomId: mine.id }), 404, 'not in class');
    await status(c.teacher.json('POST', base, { action: 'assign', userId: ids.s1, roomId: 'forged-room' }), 404, 'forged room');
    await status(c.teacher.json('POST', base, { action: 'assign', userId: ids.s1, roomId: other.id }), 200, 'host moves');
    assert.equal(await prisma.breakoutAssignment.count({ where: { userId: ids.s1 } }), 1);
    await status(c.teacher.json('POST', base, { action: 'redistribute' }), 200, 'redistribute');
    assert.ok(await prisma.breakoutEvent.findFirst({ where: { type: 'redistribute' } }), 'history kept');
  });

  await t.test('ending the class closes the activity', async () => {
    const r = await (await status(c.teacher.json('PATCH', `/api/live/${liveId}`, { action: 'end' }), 200, 'end')).json();
    assert.equal(r.breakoutsClosed, 1);
    const s = await prisma.breakoutSession.findFirst({ where: { liveClassId: liveId } });
    assert.deepEqual([s.status, s.closeReason], ['CLOSED', 'class_ended']);
  });
});
