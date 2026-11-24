/* eslint-disable @typescript-eslint/no-require-imports */
// KQ Classroom Pro recordings: engine (src/lib/live-recording.ts), processing pipeline
// (src/lib/recording-pipeline.ts) and replay (src/lib/recording-replay.ts) against the isolated PostgreSQL
// test database, with LiveKit Egress replaced by a scripted fake and S3 / Bunny replaced by local HTTP
// simulators on 127.0.0.1. No real LiveKit, storage or Bunny account is used.
const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { testDatabaseUrl, createIsolatedSchema } = require('./helpers/security-postgres.cjs');
const { loadTs } = require('./load-ts.cjs');

const skip = !testDatabaseUrl() && 'Requires the isolated PostgreSQL test database';
const sdk = require('livekit-server-sdk');
const { EgressStatus } = sdk;

function listen(handler) {
  return new Promise(resolve => { const server = http.createServer(handler); server.listen(0, '127.0.0.1', () => resolve(server)); });
}
const ns = date => BigInt(date.getTime()) * 1_000_000n;

test('recording engine, pipeline and replay', { skip, timeout: 240000 }, async t => {
  // A private schema: platform-wide jobs here (reconciliation, workers) never touch other test files' rows.
  const isolated = await createIsolatedSchema('rec');
  const prisma = isolated.prisma;
  const p = `rec_${randomUUID().slice(0, 8)}`;
  const ids = { teacher: `${p}_t`, other: `${p}_o`, s1: `${p}_s1`, outsider: `${p}_x` };
  const courseId = `${p}_c`;
  const otherCourse = `${p}_c2`;
  const liveId = `${p}_l`;

  // ---- S3 simulator: checks that every request is SigV4-signed by our signer, stores objects in memory.
  const objects = new Map();
  let s3Down = false;
  let lib;
  const s3 = await listen((req, res) => {
    const key = decodeURIComponent(new URL(req.url, 'http://x').pathname.split('/').slice(2).join('/'));
    const config = lib.storage.storageConfig();
    const expected = lib.storage.signRequest(config, req.method, key, new Date(req.headers['x-amz-date'].replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z')));
    if (req.headers.authorization !== expected.headers.authorization) { res.writeHead(403).end(); return; }
    if (s3Down) { res.writeHead(500).end(); return; }
    const body = objects.get(key);
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204).end(); return; }
    if (!body) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-length': body.length, 'content-type': 'video/mp4' });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
  // ---- Bunny simulator.
  const bunny = { created: [], uploads: [], state: 4, failPut: 0 };
  const bun = await listen((req, res) => {
    const parts = new URL(req.url, 'http://x').pathname.split('/').filter(Boolean);
    if (req.headers.accesskey !== 'bunny-test-key' || parts[1] !== '12345') { res.writeHead(401).end(); return; }
    if (req.method === 'POST' && parts.length === 3) {
      const guid = randomUUID(); bunny.created.push(guid);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ guid })); return;
    }
    if (req.method === 'PUT') {
      let size = 0; req.on('data', c => { size += c.length; });
      req.on('end', () => {
        if (bunny.failPut > 0) { bunny.failPut--; res.writeHead(500).end(); return; }
        bunny.uploads.push({ guid: parts[3], size }); res.writeHead(200).end('{}');
      });
      return;
    }
    if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ guid: parts[3], videoLibraryId: 12345, status: bunny.state })); return; }
    res.writeHead(404).end();
  });

  // ---- LiveKit Egress fake (scripted).
  const egress = { calls: [], list: [], startError: null, stopError: null, next: 1 };
  class EgressClient {
    async startRoomCompositeEgress(room, output, opts) {
      egress.calls.push(['start', room, output, opts]);
      if (egress.startError) throw egress.startError;
      return { egressId: `EG_${egress.next++}`, roomName: room, status: EgressStatus.EGRESS_STARTING, fileResults: [] };
    }
    async stopEgress(id) { egress.calls.push(['stop', id]); if (egress.stopError) throw egress.stopError; return { egressId: id, status: EgressStatus.EGRESS_ENDING, fileResults: [] }; }
    async listEgress(q) { egress.calls.push(['list', q]); return egress.list; }
  }

  Object.assign(process.env, {
    LIVEKIT_API_KEY: 'lk-key', LIVEKIT_API_SECRET: 'lk-secret-0123456789', NEXT_PUBLIC_LIVEKIT_URL: 'wss://lk.example.invalid',
    RECORDING_S3_ENDPOINT: `http://127.0.0.1:${s3.address().port}`, RECORDING_S3_REGION: 'auto', RECORDING_S3_BUCKET: 'kq-recordings-test',
    RECORDING_S3_ACCESS_KEY: 'AKIDTEST', RECORDING_S3_SECRET_KEY: 's3-secret-test',
    BUNNY_API_BASE_URL: `http://127.0.0.1:${bun.address().port}`, BUNNY_LIBRARY_ID: '12345', BUNNY_API_KEY: 'bunny-test-key', BUNNY_STREAM_TOKEN_AUTH_KEY: 'bunny-token-key',
    NEXTAUTH_SECRET: 'engine-test-secret-0123456789abcdef', NEXTAUTH_URL: 'https://kq.example.invalid', RECORDING_SOURCE_RETENTION_DAYS: '30', RECORDING_MAX_CONCURRENT: '50',
  });
  const cache = new Map();
  const mocks = {
    '@/lib/db': { prisma }, 'livekit-server-sdk': { ...sdk, EgressClient, RoomServiceClient: class { async listParticipants() { return []; } async removeParticipant() {} async sendData() {} async deleteRoom() {} } },
    '@/lib/rate-limit': { consume: () => ({ allowed: true, retryAfter: 0 }) },
    '@/lib/auth': { authOptions: {} }, 'next-auth': { getServerSession: async () => null },
  };
  lib = {
    rec: loadTs('../src/lib/live-recording.ts', mocks, cache),
    pipe: loadTs('../src/lib/recording-pipeline.ts', mocks, cache),
    replay: loadTs('../src/lib/recording-replay.ts', mocks, cache),
    storage: loadTs('../src/lib/recording-storage.ts', mocks, cache),
  };

  t.after(async () => {
    s3.close(); bun.close();
    try {
      await prisma.liveClass.deleteMany({ where: { id: { startsWith: p } } });
      await prisma.enrollment.deleteMany({ where: { courseId } });
      await prisma.course.deleteMany({ where: { id: { in: [courseId, otherCourse] } } });
      await prisma.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    } finally { await isolated.drop(); }
  });
  await prisma.user.createMany({ data: [
    { id: ids.teacher, email: `${ids.teacher}@example.invalid`, name: 'T', role: 'INSTRUCTOR', password: 'not-used' },
    { id: ids.other, email: `${ids.other}@example.invalid`, name: 'O', role: 'INSTRUCTOR', password: 'not-used' },
    { id: ids.s1, email: `${ids.s1}@example.invalid`, name: 'S1', role: 'STUDENT', password: 'not-used' },
    { id: ids.outsider, email: `${ids.outsider}@example.invalid`, name: 'X', role: 'STUDENT', password: 'not-used' },
  ] });
  await prisma.course.create({ data: { id: courseId, title: 'كورس التسجيل', category: 'test', instructorId: ids.teacher, status: 'PUBLISHED', price: 20 } });
  await prisma.course.create({ data: { id: otherCourse, title: 'كورس آخر', category: 'test', instructorId: ids.other, status: 'PUBLISHED' } });
  await prisma.enrollment.create({ data: { userId: ids.s1, courseId, progress: 40 } });
  const newClass = async (suffix, status = 'live') => {
    const id = `${liveId}${suffix}`;
    await prisma.liveClass.create({ data: { id, title: `حصة ${suffix}`, instructorId: ids.teacher, courseId, scheduledAt: new Date(), status, startedAt: new Date() } });
    return id;
  };
  const teacher = { id: ids.teacher, role: 'INSTRUCTOR' };
  const key = () => randomUUID().replace(/-/g, '');
  const row = id => prisma.liveRecording.findUnique({ where: { id } });
  const complete = (rec, size, extra = {}) => ({ egressId: rec.egressId, roomName: `live_${rec.liveClassId}`, status: EgressStatus.EGRESS_COMPLETE,
    startedAt: ns(new Date(Date.now() - 60_000)), endedAt: ns(new Date()), fileResults: [{ filename: rec.objectKey, size: BigInt(size), duration: 60_000_000_000n }], ...extra });

  await t.test('only the host starts; students, other instructors and non-live classes are refused', async () => {
    const c = await newClass('a');
    await assert.rejects(lib.rec.startRecording({ id: ids.s1, role: 'STUDENT' }, c, { requestKey: key() }), e => e.status === 403);
    await assert.rejects(lib.rec.startRecording({ id: ids.other, role: 'INSTRUCTOR' }, c, { requestKey: key() }), e => e.status === 403);
    const upcoming = await newClass('b', 'upcoming');
    await assert.rejects(lib.rec.startRecording(teacher, upcoming, { requestKey: key() }), e => e.status === 409);
    const saved = process.env.RECORDING_S3_BUCKET; delete process.env.RECORDING_S3_BUCKET;
    await assert.rejects(lib.rec.startRecording(teacher, c, { requestKey: key() }), e => e.status === 503 && /RECORDING_S3/.test(e.message));
    process.env.RECORDING_S3_BUCKET = saved;
    assert.equal(egress.calls.length, 0);
  });

  let main;
  await t.test('start is a request, not a recording; idempotent; one active recording per class; template token scoped', async () => {
    const c = await newClass('main');
    const k = key();
    const started = await lib.rec.startRecording(teacher, c, { requestKey: k });
    assert.equal(started.status, 'STARTING', 'not RECORDING until LiveKit confirms');
    const [, room, output, opts] = egress.calls.find(x => x[0] === 'start');
    assert.equal(room, `live_${c}`);
    assert.match(output.filepath, new RegExp(`^recordings/${c}/[A-Za-z0-9]+/part-1\\.mp4$`));
    assert.equal(output.output.case, 's3');
    assert.equal(output.output.value.bucket, 'kq-recordings-test');
    assert.equal(opts.encodingOptions, sdk.EncodingOptionsPreset.H264_720P_30);
    const template = new URL(opts.customBaseUrl);
    assert.equal(template.pathname, `/live/record/${c}`);
    const rt = template.searchParams.get('rt');
    assert.equal(await lib.rec.verifyTemplateToken(rt, c), started.id, 'token valid for this class while recording');
    assert.equal(await lib.rec.verifyTemplateToken(rt, `${liveId}a`), null, 'not for another class');
    assert.equal(await lib.rec.verifyTemplateToken(`${rt.slice(0, -2)}xx`, c), null, 'tampered');
    assert.equal(await lib.rec.verifyTemplateToken(rt, c, Date.now() + 10 * 3600_000), null, 'expired');
    const again = await lib.rec.startRecording(teacher, c, { requestKey: k });
    assert.equal(again.id, started.id);
    assert.equal(egress.calls.filter(x => x[0] === 'start').length, 1, 'a retried start does not start a second egress');
    await assert.rejects(lib.rec.startRecording(teacher, c, { requestKey: key() }), e => e.status === 409);
    const parallel = await Promise.allSettled([1, 2, 3].map(() => lib.rec.startRecording(teacher, `${liveId}a`, { requestKey: key() })));
    assert.equal(parallel.filter(r => r.status === 'fulfilled').length, 1, 'concurrent starts: exactly one wins');
    main = await row(started.id);
    // Platform-wide concurrency cap (cost): refused with 429, nothing started.
    process.env.RECORDING_MAX_CONCURRENT = '1';
    const startsBefore = egress.calls.filter(x => x[0] === 'start').length;
    await assert.rejects(lib.rec.startRecording(teacher, await newClass('cap'), { requestKey: key() }), e => e.status === 429);
    assert.equal(egress.calls.filter(x => x[0] === 'start').length, startsBefore);
    process.env.RECORDING_MAX_CONCURRENT = '50';
    await assert.rejects(lib.rec.recordingState({ id: ids.outsider, role: 'STUDENT' }, c), e => e.status === 403, 'outsider learns nothing');
    // Student view: only the indicator.
    const s = await lib.rec.recordingState({ id: ids.s1, role: 'STUDENT' }, c);
    assert.equal(s.recordings, undefined);
  });

  await t.test('webhooks: confirmed start, duplicates applied once, out-of-order never moves back', async () => {
    const active = { egressId: main.egressId, roomName: `live_${main.liveClassId}`, status: EgressStatus.EGRESS_ACTIVE, startedAt: ns(new Date()), fileResults: [] };
    await lib.rec.applyEgressInfo(active, 'webhook', 'lk:evt-1');
    await lib.rec.applyEgressInfo(active, 'webhook', 'lk:evt-1');
    assert.equal((await row(main.id)).status, 'RECORDING');
    assert.equal(await prisma.liveRecordingEvent.count({ where: { recordingId: main.id, eventKey: 'lk:evt-1' } }), 1);
    const state = await lib.rec.recordingState(teacher, main.liveClassId);
    assert.ok(state.recording?.since, 'REC with real start time');
    await lib.rec.markRecording(main.liveClassId, 'poll', 'poll1', 'سؤال الاستطلاع');
    // ended arrives, then a late "active": stays PROCESSING.
    objects.set(main.objectKey, Buffer.alloc(4096, 7));
    await lib.rec.applyEgressInfo(complete(main, 4096), 'webhook', 'lk:evt-3');
    await lib.rec.applyEgressInfo(active, 'webhook', 'lk:evt-2');
    const r = await row(main.id);
    assert.deepEqual([r.status, r.processingStatus, Number(r.fileSize), r.durationMs], ['PROCESSING', 'queued', 4096, 60000]);
  });

  await t.test('an empty or unmeasured file is never treated as a recording', async () => {
    const c = await newClass('empty');
    const rec = await row((await lib.rec.startRecording(teacher, c, { requestKey: key() })).id);
    await lib.rec.applyEgressInfo(complete(rec, 0), 'webhook', 'lk:empty');
    const r = await row(rec.id);
    assert.deepEqual([r.status, r.errorCode, r.processingStatus], ['FAILED', 'incomplete_file', 'none']);
    const aborted = await row((await lib.rec.startRecording(teacher, c, { requestKey: key() })).id);
    await lib.rec.applyEgressInfo({ egressId: aborted.egressId, roomName: `live_${c}`, status: EgressStatus.EGRESS_FAILED, error: 'boom https://x.example/?token=abc', fileResults: [] }, 'webhook', 'lk:f');
    assert.equal((await row(aborted.id)).errorCode, 'egress_failed');
    const ev = await prisma.liveRecordingEvent.findFirst({ where: { recordingId: aborted.id, type: 'egress_error' } });
    assert.ok(!JSON.stringify(ev.detail).includes('token=abc'), 'URLs/tokens are not stored');
  });

  await t.test('Egress start failures: rejected → FAILED (class unaffected); lost reply → reconciled by file path', async () => {
    const c = await newClass('fail');
    egress.startError = Object.assign(new Error('invalid request'), { status: 400 });
    await assert.rejects(lib.rec.startRecording(teacher, c, { requestKey: key() }), e => e.status === 502);
    assert.equal((await prisma.liveClass.findUnique({ where: { id: c } })).status, 'live');
    egress.startError = new Error('socket hang up');
    const pending = await lib.rec.startRecording(teacher, c, { requestKey: key() });
    assert.deepEqual([pending.status, pending.errorCode], ['STARTING', 'start_unconfirmed']);
    egress.startError = null;
    const rec = await row(pending.id);
    egress.list = [{ egressId: 'EG_LOST', roomName: `live_${c}`, status: EgressStatus.EGRESS_ACTIVE, startedAt: ns(new Date()), request: { case: 'roomComposite', value: { fileOutputs: [{ filepath: rec.objectKey }] } }, fileResults: [] }];
    await lib.rec.reconcileOne(rec.id);
    const fixed = await row(rec.id);
    assert.deepEqual([fixed.egressId, fixed.status, fixed.errorCode], ['EG_LOST', 'RECORDING', null]);
    egress.list = [];
  });

  await t.test('stop is idempotent; ending the class stops recording; limit reached continues in a new part', async () => {
    const c = await newClass('stop');
    const rec = await row((await lib.rec.startRecording(teacher, c, { requestKey: key() })).id);
    await lib.rec.applyEgressInfo({ egressId: rec.egressId, roomName: `live_${c}`, status: EgressStatus.EGRESS_ACTIVE, startedAt: ns(new Date()), fileResults: [] }, 'webhook');
    const before = egress.calls.filter(x => x[0] === 'stop').length;
    await lib.rec.stopRecording(teacher, c, { recordingId: rec.id });
    await lib.rec.stopRecording(teacher, c, { recordingId: rec.id });
    assert.equal(egress.calls.filter(x => x[0] === 'stop').length - before, 1, 'one stop sent to LiveKit');
    assert.equal((await row(rec.id)).status, 'STOPPING');
    await assert.rejects(lib.rec.stopRecording({ id: ids.s1, role: 'STUDENT' }, c, { recordingId: rec.id }), e => e.status === 403);
    // Class end with a running recording.
    const c2 = await newClass('end');
    const r2 = await row((await lib.rec.startRecording(teacher, c2, { requestKey: key() })).id);
    assert.equal(await lib.rec.stopActiveRecordings(c2, ids.teacher), 1);
    assert.equal((await row(r2.id)).status, 'STOPPING');
    assert.ok(egress.calls.some(x => x[0] === 'stop' && x[1] === r2.egressId));
    // Limit reached on a live class: part 1 goes to processing and part 2 starts.
    const c3 = await newClass('long');
    const r3 = await row((await lib.rec.startRecording(teacher, c3, { requestKey: key() })).id);
    await lib.rec.applyEgressInfo(complete(r3, 2048, { status: EgressStatus.EGRESS_LIMIT_REACHED }), 'webhook', 'lk:limit');
    const parts = await prisma.liveRecording.findMany({ where: { liveClassId: c3 }, orderBy: { part: 'asc' } });
    assert.deepEqual(parts.map(x => [x.part, x.status]), [[1, 'PROCESSING'], [2, 'STARTING']]);
    assert.match(parts[1].objectKey, /part-2\.mp4$/);
  });

  await t.test('pipeline: waits for the file, streams it to one Bunny video, survives failures, never duplicates', async () => {
    const c = await newClass('pipe');
    const rec = await row((await lib.rec.startRecording(teacher, c, { requestKey: key() })).id);
    await lib.rec.applyEgressInfo(complete(rec, 300_000), 'webhook', 'lk:pipe');
    // Not in storage yet.
    assert.equal(await lib.pipe.processRecording(rec.id), 'retry');
    let r = await row(rec.id);
    assert.deepEqual([r.processingStatus, r.errorCode, r.retryCount], ['queued', 'storage_missing', 1]);
    assert.ok(r.nextAttemptAt > new Date());
    // Truncated object.
    objects.set(rec.objectKey, Buffer.alloc(1000, 1));
    assert.equal(await lib.pipe.processRecording(rec.id), 'retry');
    assert.equal((await row(rec.id)).errorCode, 'storage_incomplete');
    objects.set(rec.objectKey, Buffer.alloc(300_000, 2));
    // Bunny upload fails once: the created video id is kept.
    bunny.failPut = 1;
    assert.equal(await lib.pipe.processRecording(rec.id), 'retry');
    r = await row(rec.id);
    assert.ok(r.bunnyVideoId, 'Bunny video id stored before the upload');
    assert.equal(bunny.created.length, 1);
    await prisma.liveRecording.update({ where: { id: rec.id }, data: { nextAttemptAt: new Date(), lockedUntil: null } });
    // Two workers at once: the lease lets only one process it.
    const runs = await Promise.all([lib.pipe.runRecordingJobs(5), lib.pipe.runRecordingJobs(5)]);
    assert.equal(runs.filter(x => x.processed[rec.id]).length, 1);
    // (Other queued recordings may be processed by the same runs; only this recording's video matters.)
    assert.equal((await row(rec.id)).bunnyVideoId, r.bunnyVideoId, 'retry re-used the same Bunny video');
    assert.equal(bunny.created.filter(g => g === r.bunnyVideoId).length, 1);
    assert.deepEqual(bunny.uploads.filter(u => u.guid === r.bunnyVideoId), [{ guid: r.bunnyVideoId, size: 300_000 }], 'whole file streamed, once');
    // Bunny still encoding, then ready.
    bunny.state = 2;
    await prisma.liveRecording.update({ where: { id: rec.id }, data: { nextAttemptAt: new Date() } });
    assert.equal(await lib.pipe.processRecording(rec.id), 'waiting');
    bunny.state = 4;
    assert.equal(await lib.pipe.processRecording(rec.id), 'ready');
    r = await row(rec.id);
    assert.deepEqual([r.status, r.processingStatus], ['READY', 'ready']);
    assert.ok(objects.has(rec.objectKey), 'source kept until retention passes');
    assert.equal(await lib.pipe.cleanupSources(), 0);
    await prisma.liveRecording.update({ where: { id: rec.id }, data: { endedAt: new Date(Date.now() - 31 * 86_400_000) } });
    bunny.state = 2;
    assert.equal(await lib.pipe.cleanupSources(), 0, 'not deleted while Bunny is not ready');
    bunny.state = 4;
    assert.equal(await lib.pipe.cleanupSources(), 1);
    assert.ok(!objects.has(rec.objectKey));
    main = await row(main.id);
  });

  await t.test('processing gives up after repeated failures (file kept); the host can retry', async () => {
    const c = await newClass('giveup');
    const rec = await row((await lib.rec.startRecording(teacher, c, { requestKey: key() })).id);
    await lib.rec.applyEgressInfo(complete(rec, 500), 'webhook', 'lk:giveup');
    s3Down = true;
    for (let i = 0; i < 9; i++) {
      await prisma.liveRecording.update({ where: { id: rec.id }, data: { nextAttemptAt: new Date() } });
      await lib.pipe.processRecording(rec.id);
    }
    s3Down = false;
    let r = await row(rec.id);
    assert.deepEqual([r.status, r.processingStatus], ['FAILED', 'failed']);
    assert.match(r.errorCode, /^processing_storage_error$/);
    await assert.rejects(lib.rec.retryProcessing({ id: ids.s1, role: 'STUDENT' }, c, { recordingId: rec.id }), e => e.status === 403);
    await lib.rec.retryProcessing(teacher, c, { recordingId: rec.id });
    r = await row(rec.id);
    assert.deepEqual([r.status, r.processingStatus, r.retryCount], ['PROCESSING', 'queued', 0]);
  });

  await t.test('replay: enrolled only, signed short-lived URL, resume, markers without private data', async () => {
    // Finish the main recording through the pipeline as well.
    for (let i = 0; i < 3; i++) { await prisma.liveRecording.update({ where: { id: main.id }, data: { nextAttemptAt: new Date(), lockedUntil: null } }); await lib.pipe.processRecording(main.id); }
    assert.equal((await row(main.id)).status, 'READY');
    const student = { id: ids.s1, role: 'STUDENT' };
    const list = await lib.replay.courseRecordings(student, courseId);
    assert.ok(list.recordings.some(x => x.id === main.id && x.state === 'ready'));
    assert.ok(list.recordings.every(x => x.status === undefined && x.errorCode === undefined), 'no internal fields for students');
    await assert.rejects(lib.replay.courseRecordings({ id: ids.outsider, role: 'STUDENT' }, courseId), e => e.status === 403);
    await assert.rejects(lib.replay.courseRecordings(null, courseId), e => e.status === 401);
    await assert.rejects(lib.replay.recordingPlayback({ id: ids.other, role: 'INSTRUCTOR' }, main.id), e => e.status === 403, "another course's instructor");
    const a = await lib.replay.recordingPlayback(student, main.id);
    const url = new URL(a.url);
    assert.equal(url.hostname, 'iframe.mediadelivery.net');
    assert.ok(url.searchParams.get('token'));
    const expires = Number(url.searchParams.get('expires'));
    assert.ok(expires > Date.now() / 1000 + 3500 && expires <= Date.now() / 1000 + 3601, 'link expires in one hour');
    assert.deepEqual(a.markers.map(m => [m.kind, m.label]), [['poll', 'سؤال الاستطلاع']]);
    // Progress: clamped to the real duration; resumed; completion near the end; lesson progress untouched.
    await assert.rejects(lib.replay.saveReplayProgress(student, main.id, { positionSec: -1 }), e => e.status === 400);
    assert.deepEqual(await lib.replay.saveReplayProgress(student, main.id, { positionSec: 25, durationSec: 99999 }), { positionSec: 25, completed: false });
    assert.equal((await lib.replay.recordingPlayback(student, main.id)).startAt, 25);
    assert.deepEqual(await lib.replay.saveReplayProgress(student, main.id, { positionSec: 99999 }), { positionSec: 60, completed: true });
    assert.equal((await lib.replay.recordingPlayback(student, main.id)).startAt, 0);
    assert.equal((await prisma.enrollment.findUnique({ where: { userId_courseId: { userId: ids.s1, courseId } } })).progress, 40);
    // Hidden by the host: gone for students, still there for the host.
    await lib.rec.setVisibility(teacher, main.liveClassId, { recordingId: main.id, visibility: 'hidden' });
    await assert.rejects(lib.replay.recordingPlayback(student, main.id), e => e.status === 404);
    assert.ok((await lib.replay.courseRecordings(teacher, courseId)).recordings.some(x => x.id === main.id));
    // Not ready yet: no player.
    const processing = (await prisma.liveRecording.findFirst({ where: { courseId, status: 'PROCESSING' } }));
    if (processing) await assert.rejects(lib.replay.recordingPlayback(student, processing.id), e => e.status === 409);
  });

  await t.test('reconcile stops a recording past the configured maximum (cost guard)', async () => {
    const c = await newClass('max');
    const rec = await row((await lib.rec.startRecording(teacher, c, { requestKey: key() })).id);
    await lib.rec.applyEgressInfo({ egressId: rec.egressId, roomName: `live_${c}`, status: EgressStatus.EGRESS_ACTIVE, startedAt: ns(new Date(Date.now() - 5 * 3600_000)), fileResults: [] }, 'webhook');
    egress.list = [];
    await lib.rec.reconcileOne(rec.id);
    assert.equal((await row(rec.id)).status, 'STOPPING');
    assert.ok(await prisma.liveRecordingEvent.findFirst({ where: { recordingId: rec.id, type: 'max_duration' } }));
  });
});
