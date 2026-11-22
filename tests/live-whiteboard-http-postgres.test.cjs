/* eslint-disable @typescript-eslint/no-require-imports */
// Real HTTP + PostgreSQL: KQ Classroom Pro whiteboard (src/lib/live-whiteboard.ts) through the real routes
// and session cookies. Covers sequencing, idempotent retries, concurrency, late join / reconnect, drawing
// permission (grant, revoke mid-use, assistant limits, lock), forged requests, PDF upload / access, export,
// snapshots and retention after the class ends. LiveKit is not configured on the test server: the board
// must work from PostgreSQL alone (notifications are best effort).
// Creates synthetic users, one course and one live class, and removes only those rows afterwards.
const assert = require('node:assert/strict');
const test = require('node:test');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const bcrypt = require('bcryptjs');
const { PDFDocument } = require('pdf-lib');
const { testDatabaseUrl, createTestPrisma } = require('./helpers/security-postgres.cjs');

const origin = process.env.KQ_HTTP_TEST_ORIGIN || process.env.KQ_CERTIFICATE_HTTP_TEST_ORIGIN;
const skip = (!origin || !testDatabaseUrl()) && 'Requires explicit loopback HTTP server and isolated PostgreSQL database';

test('HTTP/PostgreSQL: the whiteboard is server-sequenced, durable and permission-checked', { skip, timeout: 300000 }, async t => {
  const url = new URL(origin);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  assert.equal(url.protocol, 'http:');
  const prisma = createTestPrisma();
  const p = `board_${randomUUID().slice(0, 8)}`;
  const password = randomBytes(24).toString('base64url');
  const roles = { teacher: 'INSTRUCTOR', s1: 'STUDENT', s2: 'STUDENT', s3: 'STUDENT', late: 'STUDENT', noSeat: 'STUDENT', outsider: 'STUDENT' };
  const ids = Object.fromEntries(Object.keys(roles).map(key => [key, `${p}_${key}`]));
  const courseId = `${p}_course`;
  const liveId = `${p}_live`;
  const otherLive = `${p}_other`;
  t.after(async () => {
    try {
      await prisma.liveClass.deleteMany({ where: { id: { in: [liveId, otherLive] } } });
      await prisma.enrollment.deleteMany({ where: { courseId } });
      await prisma.course.deleteMany({ where: { id: courseId } });
      await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    } finally { await prisma.$disconnect(); }
  });
  const hashed = await bcrypt.hash(password, 4);
  await prisma.user.createMany({ data: Object.entries(roles).map(([key, role]) => ({ id: ids[key], email: `${ids[key]}@example.invalid`, name: `Synthetic ${key}`, password: hashed, role })) });
  await prisma.course.create({ data: { id: courseId, title: `كورس ${p}`, category: 'test', instructorId: ids.teacher, status: 'PUBLISHED' } });
  await prisma.enrollment.createMany({ data: ['s1', 's2', 's3', 'late', 'noSeat'].map(k => ({ userId: ids[k], courseId })) });
  for (const id of [liveId, otherLive]) {
    await prisma.liveClass.create({ data: { id, title: 'حصة سبورة', instructorId: ids.teacher, courseId, scheduledAt: new Date(), status: 'live', startedAt: new Date() } });
  }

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
  const anonymous = new Client();
  const board = `/api/live/${liveId}/board`;
  const status = async (promise, expected, label) => { const r = await promise; assert.equal(r.status, expected, `${label}: ${await r.clone().text()}`); return r; };
  const read = async (who, after) => (await status(c[who].request(`${board}${after === undefined ? '' : `?after=${after}`}`), 200, `${who} read`)).json();
  const control = (who, body) => c[who].json('POST', `${board}/control`, body);
  const pen = (id, extra = {}) => ({ id, kind: 'pen', color: '#1c1e21', width: 4, points: [10, 10, 40, 60, 80, 90], ...extra });
  let pageId;
  let n = 0;
  const add = (who, element, clientOpId = `op${++n}`, page = pageId) => c[who].json('POST', board, { clientOpId, pageId: page, type: 'add', data: element });
  const opCount = async () => prisma.liveBoardOp.count({ where: { board: { liveClassId: liveId } } });

  // Seats: the token route admits enrolled students (then fails with 503 only because LiveKit is absent).
  for (const who of ['s1', 's2', 's3', 'late']) await status(c[who].request(`/api/live/token?id=${liveId}`), 503, `${who} seat`);

  await t.test('only the host and admitted, enrolled students can open the board', async () => {
    await status(anonymous.request(board), 401, 'anonymous');
    await status(c.outsider.request(board), 403, 'not enrolled');
    await status(c.noSeat.request(board), 403, 'enrolled but never admitted');
    const host = await read('teacher');
    assert.equal(host.power, 'host');
    assert.equal(host.canDraw, true);
    assert.equal(host.pages.length, 1);
    assert.equal(host.seq, 0);
    pageId = host.activePageId;
    const student = await read('s1');
    assert.equal(student.power, 'student');
    assert.equal(student.canDraw, false, 'students watch by default');
    assert.deepEqual(student.grants, [], 'students do not see the grant list');
  });

  await t.test('a student without permission cannot draw, and nothing is stored', async () => {
    await status(add('s1', pen('s1a')), 403, 'no permission');
    await status(c.s1.json('POST', `${board}/control`, { action: 'grant', userId: ids.s1 }), 403, 'self-grant');
    assert.equal(await opCount(), 0);
  });

  await t.test('each operation is numbered by the server, stored once, and a retry returns the same number', async () => {
    const first = await (await status(add('teacher', pen('t1'), 'retry-1'), 201, 'first')).json();
    assert.equal(first.seq, 1);
    assert.equal(first.op.data.owner, ids.teacher);
    const again = await (await status(add('teacher', pen('t1'), 'retry-1'), 200, 'retry')).json();
    assert.deepEqual({ seq: again.seq, duplicate: again.duplicate }, { seq: 1, duplicate: true });
    assert.equal(await opCount(), 1);
    // A forged owner in the payload is ignored: ownership comes from the session.
    const forged = await (await status(add('teacher', pen('t2', { owner: ids.s1, ownerRole: 'student', z: -1 })), 201, 'forged owner')).json();
    assert.equal(forged.op.data.owner, ids.teacher);
    assert.equal(forged.op.data.ownerRole, 'host');
    assert.equal(forged.op.data.z, 2);
  });

  await t.test('parallel operations get one gap-free sequence', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => add('teacher', pen(`par${i}`))));
    const seqs = [];
    for (const r of results) { assert.equal(r.status, 201, await r.clone().text()); seqs.push((await r.json()).seq); }
    assert.deepEqual(seqs.sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 3));
    const stored = await prisma.liveBoardOp.findMany({ where: { board: { liveClassId: liveId } }, orderBy: { seq: 'asc' }, select: { seq: true } });
    assert.deepEqual(stored.map(s => s.seq), Array.from({ length: 22 }, (_, i) => i + 1));
  });

  await t.test('a late joiner or a refreshed page gets the full state; a reconnect gets exactly what it missed', async () => {
    const full = await read('late');
    assert.equal(full.seq, 22);
    assert.equal(Object.keys(full.state[pageId]).length, 22);
    const missed = await read('late', 15);
    assert.deepEqual(missed.ops.map(o => o.seq), [16, 17, 18, 19, 20, 21, 22]);
    assert.equal(missed.state, undefined);
    assert.deepEqual((await read('late', 22)).ops, []);
    // A nonsense cursor never leaks more than the full state and never errors.
    assert.ok((await read('late', 999999)).state);
  });

  await t.test('grant: the student draws, edits only their own work; revoke stops the very next stroke', async () => {
    await status(control('teacher', { action: 'grant', userId: ids.s1 }), 200, 'grant');
    assert.equal((await read('s1')).canDraw, true);
    await status(add('s1', pen('s1a')), 201, 's1 draws');
    await status(c.s1.json('POST', board, { clientOpId: 'mv1', pageId, type: 'update', elementId: 's1a', data: { points: [1, 1, 2, 2] } }), 201, 'move own');
    await status(c.s1.json('POST', board, { clientOpId: 'del-t1', pageId, type: 'delete', elementId: 't1' }), 403, "delete host's");
    await status(c.s1.json('POST', board, { clientOpId: 'clr', pageId, type: 'clearPage' }), 403, 'clear page');
    await status(control('teacher', { action: 'revoke', userId: ids.s1 }), 200, 'revoke');
    await status(add('s1', pen('s1b')), 403, 'after revoke');
    assert.equal((await read('s1')).canDraw, false);
  });

  await t.test('assistant: draws and manages grants, but never overrides the host', async () => {
    await status(c.teacher.json('POST', `/api/live/${liveId}/classroom`, { action: 'setAssistant', userId: ids.s3 }), 200, 'assistant');
    const view = await read('s3');
    assert.equal(view.power, 'assistant');
    assert.equal(view.canDraw, true);
    await status(add('s3', pen('as1')), 201, 'assistant draws');
    await status(control('s3', { action: 'grant', userId: ids.s2 }), 200, 'assistant grants s2');
    await status(add('s2', pen('s2a')), 201, 's2 draws');
    await status(c.s3.json('POST', board, { clientOpId: 'as-del-s2', pageId, type: 'delete', elementId: 's2a' }), 201, "assistant removes a student's drawing");
    await status(c.s3.json('POST', board, { clientOpId: 'as-del-t', pageId, type: 'delete', elementId: 't2' }), 403, "assistant cannot touch the host's");
    await status(control('s3', { action: 'revoke', userId: ids.s1 }), 403, "host's revoke of s1 stands");
    for (const action of [{ action: 'lock' }, { action: 'stage', value: 'board' }, { action: 'addPage' }, { action: 'allowExport', value: true }]) {
      await status(control('s3', action), 403, `assistant ${action.action}`);
    }
    await status(c.s3.json('POST', board, { clientOpId: 'as-clear', pageId, type: 'clearPage' }), 403, 'assistant clear page');
  });

  await t.test('lock: only the host edits while the board is locked', async () => {
    await status(control('teacher', { action: 'lock' }), 200, 'lock');
    await status(add('s3', pen('as2')), 403, 'assistant locked');
    await status(add('s2', pen('s2b')), 403, 'student locked');
    await status(add('teacher', pen('t3')), 201, 'host still draws');
    await status(control('teacher', { action: 'unlock' }), 200, 'unlock');
    await status(add('s2', pen('s2b')), 201, 'student after unlock');
  });

  await t.test('forged or malformed requests are refused without side effects', async () => {
    const before = await opCount();
    const bad = [
      { clientOpId: 'x1', pageId, type: 'add', data: { id: 'x', kind: 'script', color: '#000000', width: 2, points: [0, 0] } },
      { clientOpId: 'x2', pageId, type: 'add', data: pen('x2', { color: 'red;x:url(1)' }) },
      { clientOpId: 'x3', pageId, type: 'add', data: pen('x3', { points: new Array(4100).fill(1) }) },
      { clientOpId: 'x4', pageId, type: 'update', elementId: 't1', data: { owner: ids.s1 } },
      { clientOpId: 'x5', pageId, type: 'delete' },
      { clientOpId: '../../x', pageId, type: 'add', data: pen('x6') },
      { clientOpId: 'x7', pageId, type: 'teleport' },
    ];
    for (const body of bad) await status(c.teacher.json('POST', board, body), 400, JSON.stringify(body).slice(0, 60));
    // A page of another class's board is not this board's page.
    const otherPage = (await (await c.teacher.request(`/api/live/${otherLive}/board`)).json()).activePageId;
    await status(add('teacher', pen('x8'), 'x8', otherPage), 404, 'foreign page');
    await status(add('teacher', pen('t1')), 409, 'reused element id');
    await status(c.teacher.request(board, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' }), 403, 'non-JSON cookie write (CSRF guard)');
    await status(c.teacher.request(board, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' }), 400, 'broken JSON');
    await status(anonymous.json('POST', board, { clientOpId: 'a', pageId, type: 'add', data: pen('anon') }), 401, 'anonymous write');
    await status(c.outsider.json('POST', board, { clientOpId: 'a', pageId, type: 'add', data: pen('out') }), 403, 'outsider write');
    await status(c.s1.json('POST', `${board}/control`, { action: 'stage', value: 'board' }), 403, 'student control');
    await status(control('teacher', { action: 'grant', userId: ids.outsider }), 404, 'grant to someone not in the class');
    await status(control('teacher', { action: 'page', pageId: otherPage }), 404, 'switch to foreign page');
    assert.equal(await opCount(), before);
  });

  await t.test("the host can remove one student's drawings, and it is audited", async () => {
    await status(control('teacher', { action: 'grant', userId: ids.s1 }), 200, 're-grant');
    await status(add('s1', pen('s1c')), 201, 's1 draws again');
    await status(c.teacher.json('POST', board, { clientOpId: 'clear-s1', pageId, type: 'clearUser', data: { userId: ids.s1 } }), 201, 'clear s1');
    const state = (await read('teacher')).state[pageId];
    assert.equal(Object.values(state).filter(e => e.owner === ids.s1).length, 0);
    assert.ok(state.t1 && state.s2b, 'others keep their drawings');
    const audit = await prisma.liveClassAuditLog.findMany({ where: { liveClassId: liveId, action: { startsWith: 'board.' } }, select: { action: true, actorId: true, targetUserId: true } });
    assert.ok(audit.some(a => a.action === 'board.clearUser' && a.actorId === ids.teacher && a.targetUserId === ids.s1));
    assert.ok(audit.some(a => a.action === 'board.grant' && a.actorId === ids.s3 && a.targetUserId === ids.s2), 'assistant grant audited');
    assert.ok(audit.some(a => a.action === 'board.lock'));
  });

  await t.test('stage, theme and pages are host controls and reach every viewer', async () => {
    await status(control('teacher', { action: 'stage', value: 'board' }), 200, 'stage');
    await status(control('teacher', { action: 'theme', value: 'dark' }), 200, 'theme');
    await status(control('teacher', { action: 'stage', value: 'cinema' }), 400, 'bad stage');
    const added = await (await status(control('teacher', { action: 'addPage' }), 200, 'add page')).json();
    assert.equal(added.pages.length, 2);
    const student = await read('s2');
    assert.deepEqual({ stage: student.stage, theme: student.theme, page: student.activePageId }, { stage: 'board', theme: 'dark', page: added.activePageId });
    await status(control('teacher', { action: 'page', pageId }), 200, 'back to page 1');
  });

  await t.test('PDF: host uploads to private storage, pages are added, only class members can read it', async () => {
    const pdf = await PDFDocument.create();
    pdf.addPage([595, 842]); pdf.addPage([842, 595]);
    const bytes = Buffer.from(await pdf.save());
    const upload = (who, data, name = 'lesson.pdf', type = 'application/pdf') => {
      const form = new FormData();
      form.append('file', new Blob([data], { type }), name);
      return c[who].request(`${board}/files`, { method: 'POST', body: form });
    };
    await status(upload('s1', bytes), 403, 'student upload');
    await status(upload('s3', bytes), 403, 'assistant upload');
    // Multipart is accepted only with a matching Origin (a cross-site form could otherwise post it).
    const cookie = [...c.teacher.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const form = () => { const f = new FormData(); f.append('file', new Blob([bytes], { type: 'application/pdf' }), 'x.pdf'); return f; };
    await status(fetch(new URL(`${board}/files`, origin), { method: 'POST', body: form(), headers: { cookie } }), 403, 'upload without Origin');
    await status(fetch(new URL(`${board}/files`, origin), { method: 'POST', body: form(), headers: { cookie, origin: 'https://evil.example' } }), 403, 'upload from another site');
    await status(upload('teacher', Buffer.from('<html>not a pdf</html>')), 415, 'fake PDF by name');
    await status(upload('teacher', Buffer.from('%PDF-1.7 broken')), 415, 'corrupt PDF');
    await status(upload('teacher', Buffer.alloc(21 * 1024 * 1024, 1)), 413, 'too large');
    const result = await (await status(upload('teacher', bytes), 201, 'upload')).json();
    assert.equal(result.pages, 2);
    const meta = await read('s2');
    const pdfPages = meta.pages.filter(x => x.kind === 'pdf');
    assert.deepEqual(pdfPages.map(x => [x.pdfPage, x.width, x.height]), [[1, 1600, 2264], [2, 1600, 1131]], 'page aspect kept for each PDF page');
    assert.equal(meta.activePageId, result.firstPageId);
    // Drawing on a PDF page is stored against that page.
    await status(add('teacher', pen('on-pdf'), 'on-pdf', result.firstPageId), 201, 'annotate PDF');
    const file = `${board}/files/${result.fileId}`;
    const got = await status(c.s2.request(file), 200, 'class member reads');
    assert.equal(got.headers.get('content-type'), 'application/pdf');
    assert.match(got.headers.get('cache-control'), /no-store/);
    assert.equal(createHash('sha256').update(Buffer.from(await got.arrayBuffer())).digest('hex'), createHash('sha256').update(bytes).digest('hex'));
    await status(c.outsider.request(file), 403, 'outsider');
    await status(c.noSeat.request(file), 403, 'enrolled, not admitted');
    await status(anonymous.request(file), 401, 'anonymous');
    await status(c.teacher.request(`/api/live/${otherLive}/board/files/${result.fileId}`), 404, 'file through another class');
    await status(c.s2.request(`${board}/files/${randomUUID()}`), 404, 'unknown file');
    await status(c.s2.request(`${board}/files/..%2F..%2Fetc`), 404, 'path traversal');
    await status(control('teacher', { action: 'page', pageId }), 200, 'back to page 1');
  });

  await t.test('export: host always; students only once the host allows it; each export is audited', async () => {
    await status(c.s1.request(`${board}/export`), 403, 'student default');
    const data = await (await status(c.teacher.request(`${board}/export`), 200, 'host export')).json();
    assert.ok(data.pages.length >= 4 && data.state[pageId].t1);
    await status(control('teacher', { action: 'allowExport', value: true }), 200, 'allow');
    await status(c.s1.request(`${board}/export`), 200, 'student allowed');
    await status(c.outsider.request(`${board}/export`), 403, 'outsider');
    assert.ok(await prisma.liveClassAuditLog.count({ where: { liveClassId: liveId, action: 'board.export' } }) >= 2);
  });

  await t.test('snapshots are written and verified every 100 operations; no operation is deleted', async () => {
    const start = (await read('teacher')).seq;
    for (let i = start; i < 100; i++) await status(add('teacher', pen(`bulk${i}`)), 201, `bulk ${i}`);
    let snap = null;
    for (let i = 0; i < 40 && !snap; i++) {
      snap = await prisma.liveBoardSnapshot.findFirst({ where: { board: { liveClassId: liveId }, upToSeq: 100 } });
      if (!snap) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(snap, 'snapshot at 100');
    const canonical = v => Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v ?? null);
    assert.equal(createHash('sha256').update(canonical(snap.state)).digest('hex'), snap.sha256, 'stored snapshot verifies');
    assert.equal(await opCount(), 100, 'all operations kept');
    // State loaded from the snapshot plus later operations equals a full replay.
    await status(add('teacher', pen('after-snap')), 201, 'after snapshot');
    const full = (await read('late')).state;
    assert.ok(full[pageId]['after-snap'] && full[pageId].bulk99 && full[pageId].t1);
    assert.equal(full[pageId].s1a, undefined, 'cleared drawings stay cleared');
  });

  await t.test('after the class ends the board is kept and readable, but no longer editable by students', async () => {
    await status(c.teacher.json('PATCH', `/api/live/${liveId}`, { action: 'end' }), 200, 'end class');
    await status(add('s1', pen('after-end')), 403, 'student after end');
    await status(add('teacher', pen('after-end-t')), 403, 'host after end');
    const kept = await read('s2');
    assert.ok(kept.state[pageId].t1, 'content retained');
    assert.equal(kept.canDraw, false);
  });
});
