/* eslint-disable @typescript-eslint/no-require-imports -- Node test runner. */
/**
 * Bunny Upload V3 end to end, locally: the REAL browser upload controller (real tus-js-client over HTTP),
 * the REAL API routes and server modules, a private PostgreSQL schema built by the real migrations, and
 * the local Bunny simulator (tests/helpers/bunny-simulator.cjs). No request leaves 127.0.0.1, no real
 * video and no real Bunny key are used.
 *
 * Covers: full upload, connection failure + resume, reopened page, browser record lost, application
 * restart with the V2 state directory gone (redeploy), TUS session expiry, duplicate/concurrent requests,
 * lost create response (reconciliation), delayed processing with background linking, failed lesson save
 * + repeated link attempts, other user / other course, webhook and worker access, no key leak, and that
 * existing lesson video links are never changed.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const test = require('node:test');
const tus = require('tus-js-client');
const { testDatabaseUrl, createIsolatedSchema } = require('./helpers/security-postgres.cjs');
const { startBunnySimulator } = require('./helpers/bunny-simulator.cjs');
const { loadTs } = require('./load-ts.cjs');

const skip = !testDatabaseUrl() && 'Requires the isolated PostgreSQL test database';
const API_KEY = 'simulated-v3-key-not-a-secret-0123456789';
const CHUNK = 16 * 1024 * 1024;

test('Bunny Upload V3 end to end (simulator + PostgreSQL)', { skip, timeout: 600000 }, async t => {
  const isolated = await createIsolatedSchema('bunnyv3');
  const prisma = isolated.prisma;
  const sim = await startBunnySimulator({ libraryId: '424242', apiKey: API_KEY, processingPolls: 1 });
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kq-bunny-v3-'));
  const saved = {};
  for (const key of ['BUNNY_API_BASE_URL', 'BUNNY_LIBRARY_ID', 'BUNNY_API_KEY', 'BUNNY_UPLOAD_STATE_DIR', 'BUNNY_WORKER_SECRET', 'BUNNY_WEBHOOK_TOKEN', 'BUNNY_MAX_UPLOAD_BYTES']) saved[key] = process.env[key];
  Object.assign(process.env, { BUNNY_API_BASE_URL: sim.origin, BUNNY_LIBRARY_ID: sim.libraryId, BUNNY_API_KEY: API_KEY, BUNNY_UPLOAD_STATE_DIR: stateDir,
    BUNNY_WORKER_SECRET: 'w'.repeat(40), BUNNY_WEBHOOK_TOKEN: 'hook-token-0123456789' });
  delete process.env.BUNNY_MAX_UPLOAD_BYTES;
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  t.after(async () => {
    globalThis.fetch = realFetch;
    Date.now = realNow;
    delete globalThis.localStorage;
    delete globalThis.location;
    await sim.close();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(stateDir, { recursive: true, force: true });
    await isolated.drop();
  });

  // ----- data: two instructors, two courses; existing lessons whose links must never change -----
  const T1 = { id: 'v3_t1', role: 'INSTRUCTOR' };
  const T2 = { id: 'v3_t2', role: 'INSTRUCTOR' };
  await prisma.user.createMany({ data: [T1, T2].map(u => ({ id: u.id, email: `${u.id}@example.invalid`, name: u.id, password: 'x', role: u.role })) });
  await prisma.course.create({ data: { id: 'v3_c1', title: 'C1', category: 'test', instructorId: T1.id, status: 'PUBLISHED' } });
  await prisma.course.create({ data: { id: 'v3_c2', title: 'C2', category: 'test', instructorId: T2.id, status: 'PUBLISHED' } });
  await prisma.chapter.create({ data: { id: 'v3_ch1', title: 'Ch1', courseId: 'v3_c1' } });
  await prisma.chapter.create({ data: { id: 'v3_ch2', title: 'Ch2', courseId: 'v3_c2' } });
  const EXISTING_BUNNY = `https://iframe.mediadelivery.net/embed/424242/${randomUUID()}`;
  const EXISTING = [
    { id: 'v3_l_old_bunny', title: 'old bunny', videoUrl: EXISTING_BUNNY, chapterId: 'v3_ch1', order: 0 },
    { id: 'v3_l_youtube', title: 'youtube', videoUrl: 'https://www.youtube.com/watch?v=abc', chapterId: 'v3_ch1', order: 1 },
    { id: 'v3_l_replace', title: 'to replace', videoUrl: `https://iframe.mediadelivery.net/embed/424242/${randomUUID()}`, chapterId: 'v3_ch1', order: 2 },
  ];
  await prisma.lesson.createMany({ data: EXISTING });

  // ----- the application: real modules; a "restart" is a fresh module cache -----
  const session = { user: T1 };
  const mocks = {
    '@/lib/db': { prisma },
    '@/lib/auth': { authOptions: {} },
    'next-auth': { getServerSession: async () => (session.user ? { user: session.user } : null) },
    '@/lib/rbac': { requireRoleApi: async () => (session.user ? { authorized: true, session: { user: session.user } } : { authorized: false, errorResponse: Response.json({}, { status: 403 }) }) },
    '@/lib/owned-document': { assertOwnedDocumentReference: async () => {} },
    '@/lib/notifications': { notifySafely: async () => {}, notify: async () => 0 },
  };
  let app;
  const boot = () => {
    const cache = new Map();
    const R = p => loadTs(`../src/app/api/${p}/route.ts`, mocks, cache);
    app = {
      followup: loadTs('../src/lib/bunny-upload-followup.ts', mocks, cache),
      routes: {
        'bunny/create-video': R('bunny/create-video').POST, 'bunny/refresh-upload': R('bunny/refresh-upload').POST,
        'bunny/upload-status': R('bunny/upload-status').POST, 'bunny/upload-report': R('bunny/upload-report').POST,
        'bunny/find-upload': R('bunny/find-upload').POST, 'bunny/operations': R('bunny/operations').GET,
        'bunny/operations/:id': R('bunny/operations/[operationId]').POST, 'bunny/webhook': R('bunny/webhook').POST,
        'internal/bunny/run': R('internal/bunny/run').POST, lessons: R('lessons').POST,
      },
    };
  };
  boot();
  const bodies = [];      // every JSON body the app returned (key-leak scan)
  const reports = [];
  const pendingReports = new Set();
  const dispatch = async (url, init = {}) => {
    const u = new URL(url, 'http://127.0.0.1:3000');
    const name = u.pathname.replace(/^\/api\//, '');
    const op = name.match(/^bunny\/operations\/([^/]+)$/);
    const handler = op ? app.routes['bunny/operations/:id'] : app.routes[name];
    assert.ok(handler, `no route ${name}`);
    const req = new Request(u, { method: init.method ?? 'GET', headers: init.headers, body: init.body });
    const res = await handler(req, op ? { params: Promise.resolve({ operationId: op[1] }) } : undefined);
    const text = await res.clone().text();
    bodies.push(text);
    if (name === 'bunny/upload-report') reports.push(JSON.parse(init.body));
    return res;
  };
  globalThis.fetch = async (url, init) => {
    if (typeof url === 'string' && url.startsWith('/api/')) {
      const p = dispatch(url, init);
      if (url.endsWith('upload-report')) { pendingReports.add(p); p.finally(() => pendingReports.delete(p)); }
      return p;
    }
    return realFetch(url, init);
  };
  const flushReports = async () => { while (pendingReports.size) await Promise.allSettled([...pendingReports]); };
  const api = async (name, body, user = session.user) => {
    const before = session.user; session.user = user;
    try {
      const res = await dispatch(`/api/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    } finally { session.user = before; }
  };

  // ----- the browser: real controller + real tus-js-client (retry delays zeroed), loopback page, storage -----
  globalThis.location = { hostname: '127.0.0.1' };
  let storage = new Map();
  globalThis.localStorage = { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) };
  class FastUpload extends tus.Upload { constructor(file, options) { super(file, { ...options, retryDelays: options.retryDelays.map(() => 0) }); } }
  const browser = () => loadTs('../src/lib/bunny-upload.ts', { 'tus-js-client': { Upload: FastUpload } }); // new page = new module state
  const makeFile = (size, name = 'lecture.mp4') => {
    const file = Object.assign(randomBytes(size), { name, size, type: 'video/mp4', lastModified: 1700000000000 });
    file.slice = (start, end) => { const s = Buffer.prototype.subarray.call(file, start, end); s.arrayBuffer = async () => Uint8Array.from(s).buffer; return s; };
    file.sha = createHash('sha256').update(file).digest('hex');
    return file;
  };
  const controllerFor = (page, file, title, options) => {
    const states = [];
    const c = page.createBunnyUpload(file, title, { purpose: 'lesson', courseId: 'v3_c1', userId: session.user.id, onStateChange: s => states.push(s), ...options });
    c.states = states;
    return c;
  };
  const opRow = videoId => prisma.bunnyUploadOperation.findUnique({ where: { videoId } });
  const lessonIdFor = (userId, saveId) => `c${createHash('sha256').update(JSON.stringify([userId, saveId])).digest('hex').slice(0, 24)}`;
  // Waits until the upload just started has its OWN TUS session past minOffset bytes.
  const transferStarted = async (known, minOffset) => {
    for (let i = 0; i < 800; i++) {
      const fresh = [...sim.resources.values()].slice(known);
      if (fresh.length && fresh.at(-1).offset > minOffset) return fresh.at(-1);
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error('transfer did not start');
  };
  const embed = videoId => `https://iframe.mediadelivery.net/embed/424242/${videoId}`;

  await t.test('full upload of a new lesson: one video, bytes intact, Uploaded before Ready, lesson saved, operation LINKED', async () => {
    const file = makeFile(CHUNK * 2 + 5);
    const saveId = randomUUID();
    const c = controllerFor(browser(), file, 'Lesson one', { link: { kind: 'lesson-create', chapterId: 'v3_ch1', saveId } });
    const result = await c.start();
    await flushReports();
    assert.equal(sim.stats.creates, 1);
    const [resource] = sim.resourcesFor(result.videoId);
    assert.equal(resource.digest, file.sha, 'Bunny received exactly the file bytes');
    assert.ok(c.states.indexOf('Uploaded') > -1 && c.states.indexOf('Uploaded') < c.states.indexOf('Ready'));
    const row = await opRow(result.videoId);
    assert.equal(row.status, 'READY');
    assert.equal(row.fileFingerprint.length, 64);
    assert.equal(Number(row.fileSize), file.length);
    assert.deepEqual(row.linkIntent, { kind: 'lesson-create', chapterId: 'v3_ch1', saveId, title: 'Lesson one' });
    // The editor saves the lesson (normal path); the uploads list then shows it as linked, not "ready to link".
    const saved = await api('lessons', { title: 'Lesson one', videoUrl: result.embedUrl, videoSource: 'file', chapterId: 'v3_ch1', isLive: false, operationId: saveId });
    assert.equal(saved.status, 201);
    assert.equal(saved.body.lesson.id, lessonIdFor(T1.id, saveId));
    c.complete();
    const list = await (await dispatch('/api/bunny/operations?courseId=v3_c1')).json();
    const view = list.operations.find(o => o.operationId === row.operationId);
    assert.equal(view.status, 'LINKED');
    assert.equal(view.linkedLessonId, saved.body.lesson.id);
    assert.ok(!('videoId' in view) && !('tusUploadUrl' in view) && !('resumeToken' in view));
  });

  await t.test('a failing connection mid-transfer resumes from the acknowledged offset on the same session', async () => {
    const file = makeFile(CHUNK * 2 + 9);
    sim.control.failNextPatches = 2;
    const c = controllerFor(browser(), file, 'Flaky network');
    const result = await c.start();
    assert.ok(c.states.includes('Retrying'));
    const resources = sim.resourcesFor(result.videoId);
    assert.equal(resources.length, 1, 'no second TUS session');
    assert.equal(resources[0].digest, file.sha);
    assert.equal(sim.stats.creates, 2);
    c.complete();
  });

  await t.test('pause, reopened page (same browser storage) resumes the same TUS session with HEAD', async () => {
    const file = makeFile(CHUNK * 3 + 1);
    sim.control.throttleBytesPerSecond = 40 * 1024 * 1024;
    const known = sim.resources.size;
    const c = controllerFor(browser(), file, 'Reopened page');
    const run = c.start();
    const rejected = assert.rejects(run, e => e.name === 'BunnyUploadPaused');
    await transferStarted(known, CHUNK);
    await c.pause();
    await rejected;
    sim.control.throttleBytesPerSecond = 0;
    await flushReports();
    const creates = sim.stats.creates;
    const heads = sim.stats.heads;
    const reopened = controllerFor(browser(), file, 'Reopened page');
    const result = await reopened.start();
    assert.equal(sim.stats.creates, creates, 'no new video');
    assert.ok(sim.stats.heads > heads, 'resumed with HEAD');
    const resources = sim.resourcesFor(result.videoId);
    assert.equal(resources.length, 1);
    assert.equal(resources[0].digest, file.sha);
    reopened.complete();
  });

  await t.test('browser record lost AND app restarted with an empty V2 state dir (redeploy): the server finds the upload, no new video', async () => {
    const file = makeFile(CHUNK * 3 + 7);
    sim.control.throttleBytesPerSecond = 40 * 1024 * 1024;
    const known = sim.resources.size;
    const c = controllerFor(browser(), file, 'Lost record');
    const rejected = assert.rejects(c.start(), e => e.name === 'BunnyUploadPaused');
    const tusSession = await transferStarted(known, CHUNK);
    await c.pause();
    await rejected;
    sim.control.throttleBytesPerSecond = 0;
    await flushReports();
    const videoId = tusSession.videoId;
    const row = await opRow(videoId);
    assert.equal(row.status, 'UPLOADING');
    assert.ok(row.tusUploadUrl.startsWith(`${sim.origin}/tusupload/`), 'session URL stored on the server');
    // Redeploy: new container, V2 state directory empty, fresh modules; browser storage cleared too.
    fs.rmSync(stateDir, { recursive: true, force: true }); fs.mkdirSync(stateDir);
    storage = new Map();
    boot();
    const creates = sim.stats.creates;
    const again = controllerFor(browser(), file, 'Lost record');
    const result = await again.start();
    assert.equal(result.videoId, videoId);
    assert.equal(sim.stats.creates, creates, 'no second Bunny video');
    const resources = sim.resourcesFor(videoId);
    assert.equal(resources.length, 1, 'the SAME TUS session was resumed');
    assert.equal(resources[0].digest, file.sha);
    again.complete();
  });

  await t.test('expired TUS session: restarts once from zero for the SAME video', async () => {
    const file = makeFile(CHUNK + 11);
    sim.control.throttleBytesPerSecond = 20 * 1024 * 1024;
    const known = sim.resources.size;
    const c = controllerFor(browser(), file, 'Expired session');
    const rejected = assert.rejects(c.start(), e => e.name === 'BunnyUploadPaused');
    const tusSession = await transferStarted(known, 1024 * 1024);
    await c.pause();
    await rejected;
    sim.control.throttleBytesPerSecond = 0;
    const videoId = tusSession.videoId;
    for (const r of sim.resourcesFor(videoId)) r.expire = 0;
    const creates = sim.stats.creates;
    const result = await c.resume();
    assert.equal(result.videoId, videoId);
    assert.equal(sim.stats.creates, creates);
    const resources = sim.resourcesFor(videoId);
    assert.equal(resources.length, 2);
    assert.equal(resources[1].digest, file.sha);
    c.complete();
  });

  const fileInfo = { name: 'x.mp4', size: 1000, type: 'video/mp4' };
  await t.test('duplicate concurrent create requests for one operation: a single Bunny video', async () => {
    const operationId = randomUUID();
    const creates = sim.stats.creates;
    const body = { operationId, courseId: 'v3_c1', purpose: 'lesson', title: 'Twice', file: fileInfo };
    const results = await Promise.all(Array.from({ length: 6 }, () => api('bunny/create-video', body)));
    assert.equal(sim.stats.creates, creates + 1);
    const ok = results.filter(r => r.status === 200);
    assert.ok(ok.length >= 1);
    assert.ok(results.every(r => r.status === 200 || (r.status === 409 && ['create_in_progress', 'create_uncertain'].includes(r.body.code))));
    assert.equal(new Set(ok.map(r => r.body.videoId)).size, 1);
    const after = await api('bunny/create-video', body);
    assert.equal(after.body.videoId, ok[0].body.videoId);
    assert.equal(sim.stats.creates, creates + 1);
  });

  await t.test('lost create response: refused at first, then settled from Bunny (adopted), never created twice', async () => {
    const operationId = randomUUID();
    const body = { operationId, courseId: 'v3_c1', purpose: 'lesson', title: 'Lost response ' + operationId.slice(0, 6), file: fileInfo };
    sim.control.dropNextCreates = 1;
    const creates = sim.stats.creates;
    const first = await api('bunny/create-video', body);
    assert.equal(first.status, 500);
    assert.equal(sim.stats.creates, creates + 1, 'Bunny DID create it');
    const early = await api('bunny/create-video', body);
    assert.equal(early.status, 409);
    assert.equal(early.body.code, 'create_uncertain');
    Date.now = () => realNow() + 120_000;
    try {
      const settled = await api('bunny/create-video', body);
      assert.equal(settled.status, 200);
      assert.equal(sim.stats.creates, creates + 1);
      assert.equal(sim.videos.get(settled.body.videoId).title, body.title);
      // Bunny refused (nothing created): after the grace period, exactly one more create.
      const other = { ...body, operationId: randomUUID(), title: 'Refused ' + randomUUID().slice(0, 6) };
      sim.control.failNextCreates = 1;
      Date.now = realNow;
      assert.equal((await api('bunny/create-video', other)).status, 502);
      Date.now = () => realNow() + 120_000;
      assert.equal((await api('bunny/create-video', other)).status, 200);
      assert.equal(sim.stats.creates, creates + 2);
    } finally { Date.now = realNow; }
  });

  await t.test('delayed processing: the instructor leaves; the worker follows Bunny and links the lesson; no early change', async () => {
    const file = makeFile(CHUNK + 3);
    sim.control.processingPolls = 100000;
    sim.control.uploadedPolls = 1;
    const c = controllerFor(browser(), file, 'Replaced video', { link: { kind: 'lesson-update', lessonId: 'v3_l_replace' } });
    const run = c.start();
    run.catch(() => {});
    for (let i = 0; i < 400 && !c.states.includes('Processing'); i++) await new Promise(r => setTimeout(r, 25));
    assert.ok(c.states.includes('Uploaded'));
    const operationId = c.operationId;
    // "Continue in the background": the server will link it, the page stops polling.
    const auto = await api(`bunny/operations/${operationId}`, { action: 'auto-link' });
    assert.equal(auto.status, 200);
    await c.pause();
    const before = await prisma.lesson.findUnique({ where: { id: 'v3_l_replace' } });
    assert.equal(before.videoUrl, EXISTING[2].videoUrl, 'the old video stays until the new one is READY');
    // Worker: wrong/no secret refused; ticks while Bunny is still processing change nothing.
    const worker = app.routes['internal/bunny/run'];
    assert.equal((await worker(new Request('http://x/api/internal/bunny/run', { method: 'POST', headers: { authorization: 'Bearer wrong' } }))).status, 401);
    const tick = async () => (await worker(new Request('http://x/api/internal/bunny/run', { method: 'POST', headers: { authorization: `Bearer ${'w'.repeat(40)}` } }))).json();
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      for (let i = 0; i < 3; i++) { offset += 11 * 60_000; await tick(); }
      assert.equal((await prisma.lesson.findUnique({ where: { id: 'v3_l_replace' } })).videoUrl, EXISTING[2].videoUrl);
      sim.control.processingPolls = 0;
      for (let i = 0; i < 4; i++) { offset += 11 * 60_000; await tick(); }
    } finally { Date.now = realNow; }
    const videoId = (await prisma.bunnyUploadOperation.findFirst({ where: { operationId } })).videoId;
    const row = await opRow(videoId);
    assert.equal(row.status, 'LINKED');
    assert.equal(row.linkedLessonId, 'v3_l_replace');
    assert.equal((await prisma.lesson.findUnique({ where: { id: 'v3_l_replace' } })).videoUrl, embed(videoId));
    assert.equal(sim.resourcesFor(videoId).length, 1);
    sim.control.uploadedPolls = 0;
  });

  await t.test('lesson save failed after Ready: "link now" (repeated, concurrent) creates ONE lesson; a late page save returns it', async () => {
    sim.control.processingPolls = 1;
    const file = makeFile(1024 * 1024);
    const saveId = randomUUID();
    const c = controllerFor(browser(), file, 'Saved later', { link: { kind: 'lesson-create', chapterId: 'v3_ch1', saveId } });
    const result = await c.start();
    // (the page's POST /api/lessons "failed": never sent here)
    const lessonsBefore = await prisma.lesson.count();
    const links = await Promise.all(Array.from({ length: 4 }, () => api(`bunny/operations/${c.operationId}`, { action: 'link' })));
    assert.ok(links.every(l => l.status === 200 && l.body.operation.status === 'LINKED'), JSON.stringify(links.map(l => l.body)));
    assert.equal(await prisma.lesson.count(), lessonsBefore + 1);
    const lesson = await prisma.lesson.findUnique({ where: { id: lessonIdFor(T1.id, saveId) } });
    assert.equal(lesson.videoUrl, result.embedUrl);
    assert.equal(lesson.title, 'Saved later');
    const late = await api('lessons', { title: 'Saved later', videoUrl: result.embedUrl, videoSource: 'file', chapterId: 'v3_ch1', isLive: false, operationId: saveId });
    assert.equal(late.status, 201);
    assert.equal(late.body.lesson.id, lesson.id);
    assert.equal(await prisma.lesson.count(), lessonsBefore + 1, 'no duplicate lesson');
    assert.equal(sim.resourcesFor(result.videoId).length, 1, 'never uploaded again');
    c.complete();
  });

  await t.test('another instructor / another course: no find, no resume, no action, no link into foreign lessons', async () => {
    const victim = await prisma.bunnyUploadOperation.findFirst({ where: { userId: T1.id, fileFingerprint: { not: null } } });
    const proof = reports.find(r => r.videoId === victim.videoId)?.resumeToken;
    assert.ok(proof);
    const find = await api('bunny/find-upload', { purpose: 'lesson', courseId: 'v3_c2', fingerprint: victim.fileFingerprint, size: Number(victim.fileSize) }, T2);
    assert.deepEqual(find.body, { found: false });
    assert.equal((await api('bunny/find-upload', { purpose: 'lesson', courseId: 'v3_c1', fingerprint: victim.fileFingerprint, size: Number(victim.fileSize) }, T2)).status, 403);
    const scope = { operationId: victim.operationId, courseId: 'v3_c1', purpose: 'lesson', videoId: victim.videoId, resumeToken: proof };
    assert.equal((await api('bunny/refresh-upload', scope, T2)).status, 403);
    assert.equal((await api('bunny/upload-report', { ...scope, courseId: 'v3_c2' }, T2)).status, 403);
    assert.equal((await api(`bunny/operations/${victim.operationId}`, { action: 'link' }, T2)).status, 404);
    assert.equal((await api(`bunny/operations/${victim.operationId}`, { action: 'dismiss' }, T2)).status, 404);
    const list = await (async () => { session.user = T2; try { return await (await dispatch('/api/bunny/operations')).json(); } finally { session.user = T1; } })();
    assert.deepEqual(list.operations, []);
    // T2 links its own upload to a lesson of T1's course: refused before Bunny is called.
    const creates = sim.stats.creates;
    const foreign = await api('bunny/create-video', { operationId: randomUUID(), courseId: 'v3_c2', purpose: 'lesson', title: 'x', file: fileInfo, link: { kind: 'lesson-update', lessonId: 'v3_l_youtube' } }, T2);
    assert.equal(foreign.status, 400);
    assert.equal(foreign.body.code, 'invalid_link');
    assert.equal((await api('bunny/create-video', { operationId: randomUUID(), courseId: 'v3_c1', purpose: 'lesson', title: 'x', file: fileInfo }, T2)).status, 403);
    // The same operation id under another user is another operation: never T1's video.
    const reuse = await api('bunny/create-video', { operationId: victim.operationId, courseId: 'v3_c2', purpose: 'lesson', title: 'x', file: fileInfo }, T2);
    assert.equal(reuse.status, 200);
    assert.notEqual(reuse.body.videoId, victim.videoId);
    assert.equal(sim.stats.creates, creates + 1);
    // A banned owner's operation can no longer be linked.
    await prisma.user.update({ where: { id: T2.id }, data: { isBanned: true } });
    assert.equal((await api(`bunny/operations/${victim.operationId}`, { action: 'check' }, T2)).status, 401);
    await prisma.user.update({ where: { id: T2.id }, data: { isBanned: false } });
  });

  await t.test('webhook is a hint only: token required, unknown videos (e.g. class recordings) ignored, state re-read from Bunny', async () => {
    const hook = app.routes['bunny/webhook'];
    const send = (token, payload) => hook(new Request(`http://x/api/bunny/webhook${token ? `?token=${token}` : ''}`, { method: 'POST', body: JSON.stringify(payload) }));
    const operationId = randomUUID();
    const created = await api('bunny/create-video', { operationId, courseId: 'v3_c1', purpose: 'lesson', title: 'Hook', file: fileInfo });
    const videoId = created.body.videoId;
    await prisma.bunnyUploadOperation.update({ where: { videoId }, data: { status: 'PROCESSING', updatedAt: new Date(Date.now() - 60_000) } });
    sim.videos.get(videoId).status = 4;
    assert.equal((await send('wrong', { VideoLibraryId: 424242, VideoGuid: videoId, Status: 3 })).status, 401);
    assert.equal((await opRow(videoId)).status, 'PROCESSING');
    // A forged "Status: 5" cannot fail the upload: the state comes from Bunny's API (ready).
    assert.equal((await send('hook-token-0123456789', { VideoLibraryId: 424242, VideoGuid: videoId, Status: 5 })).status, 200);
    assert.equal((await opRow(videoId)).status, 'READY');
    const unknown = await send('hook-token-0123456789', { VideoLibraryId: 424242, VideoGuid: EXISTING_BUNNY.split('/').pop(), Status: 4 });
    assert.equal(unknown.status, 200);
    assert.equal(await prisma.bunnyUploadOperation.count({ where: { videoId: EXISTING_BUNNY.split('/').pop() } }), 0);
  });

  await t.test('dismiss hides an operation and never deletes at Bunny; nothing leaks the key; existing links unchanged', async () => {
    const row = await prisma.bunnyUploadOperation.findFirst({ where: { userId: T1.id, status: 'READY' } });
    const dismissed = await api(`bunny/operations/${row.operationId}`, { action: 'dismiss' });
    assert.equal(dismissed.body.operation.status, 'CANCELLED');
    assert.equal(sim.stats.deletes, 0, 'no Bunny video was ever deleted');
    const rows = await prisma.bunnyUploadOperation.findMany();
    const everything = JSON.stringify(rows, (_k, v) => (typeof v === 'bigint' ? String(v) : v)) + bodies.join('\n') + JSON.stringify(reports) + [...storage.values()].join('\n');
    assert.ok(!everything.includes(API_KEY), 'the Bunny API key never leaves the server');
    for (const lesson of EXISTING.slice(0, 2)) assert.equal((await prisma.lesson.findUnique({ where: { id: lesson.id } })).videoUrl, lesson.videoUrl);
  });
});
