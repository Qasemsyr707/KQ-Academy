const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, rm } = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const test = require('node:test');
const { loadTs } = require('./load-ts.cjs');
const { fakeBunnyOperations } = require('./helpers/fake-bunny-operations.cjs');

const VIDEO = '11111111-2222-3333-4444-555555555555';
const OTHER = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const LIBRARY = '1234';
const KEY = 'test-only-bunny-key';
const NOW = 1793491200;
const USER = { id: 'instructor-1', role: 'INSTRUCTOR' };
// Every create request now names its file (type and size are checked before Bunny is called).
const VIDEO_FILE = { name: 'lesson.mp4', size: 50 * 1024 * 1024, type: 'video/mp4' };
const SCOPE = { operationId: '11111111-1111-4111-8111-111111111111', courseId: 'course-a', purpose: 'lesson', file: VIDEO_FILE };

async function harness(t, { user = USER, owner = USER.id, responder = async () => { throw Error('Unexpected Bunny request'); }, operations = fakeBunnyOperations() } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'kq-bunny-test-'));
  const old = Object.fromEntries(['BUNNY_LIBRARY_ID', 'BUNNY_API_KEY', 'BUNNY_UPLOAD_STATE_DIR'].map(key => [key, process.env[key]]));
  process.env.BUNNY_LIBRARY_ID = LIBRARY;
  process.env.BUNNY_API_KEY = KEY;
  process.env.BUNNY_UPLOAD_STATE_DIR = directory;
  t.after(async () => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });
  t.mock.method(Date, 'now', () => NOW * 1000);
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (...args) => { calls.push(args); return responder(...args); });
  const mocks = {
    'next-auth': { getServerSession: async () => user ? { user } : null },
    '@/lib/auth': { authOptions: {} },
    '@/lib/db': { prisma: { user: { findUnique: async ({ where }) => where.id === 'admin' ? { id: 'admin', role: 'ADMIN', adminPermissions: ['DASHBOARD','USERS','USER_BANNING','COURSES','COURSE_PUBLISHING','PAYMENTS','WALLETS','CERTIFICATES','LIVE_CLASSES','MODERATION','SETTINGS','ADMINISTRATORS'] } : user }, course: { findUnique: async () => owner === null ? null : { instructorId: owner } }, bunnyUploadOperation: operations } },
  };
  const helpers = loadTs('../src/lib/bunny-upload-server.ts', mocks);
  return { helpers, calls, operations, directory, mocks,
    reloadCreate: () => loadTs('../src/app/api/bunny/create-video/route.ts', mocks).POST,
    create: loadTs('../src/app/api/bunny/create-video/route.ts', mocks).POST,
    refresh: loadTs('../src/app/api/bunny/refresh-upload/route.ts', mocks).POST,
    status: loadTs('../src/app/api/bunny/upload-status/route.ts', mocks).POST,
    proof: (overrides = {}, userId = USER.id, now = NOW) => helpers.createResumeToken(userId, LIBRARY, VIDEO, { ...SCOPE, ...overrides }, KEY, now),
  };
}

const request = body => new Request('https://academy.test/api/bunny/upload', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
const pending = (video = {}) => Response.json({ guid: VIDEO, videoLibraryId: Number(LIBRARY), status: 0, ...video });
const payload = (proof, extra = {}) => ({ ...SCOPE, videoId: VIDEO, resumeToken: proof, ...extra });

test('signature has exact video/library and a 24 hour Unix-seconds lifetime; no API secret is exposed', async t => {
  const { helpers, proof } = await harness(t);
  const credentials = helpers.signBunnyUpload(LIBRARY, KEY, VIDEO, proof(), SCOPE.operationId, NOW);
  assert.equal(credentials.expireTime, NOW + 86400);
  assert.equal(credentials.signature, createHash('sha256').update(`${LIBRARY}${KEY}${NOW + 86400}${VIDEO}`).digest('hex'));
  assert.equal(credentials.videoId, VIDEO);
  assert.equal(credentials.operationId, SCOPE.operationId);
  assert.equal(JSON.stringify(credentials).includes(KEY), false);
});

test('proof binds user, video, library, course, purpose and operation, and rejects expiry and tampering', async t => {
  const { helpers, proof } = await harness(t);
  const token = proof();
  const verify = (scope = SCOPE, user = USER.id, lib = LIBRARY, video = VIDEO, key = KEY, now = NOW) => helpers.verifyResumeToken(token, user, lib, video, scope, key, now);
  assert.equal(verify(), true);
  for (const scope of [{ ...SCOPE, courseId: 'other' }, { ...SCOPE, purpose: 'preview' }, { ...SCOPE, operationId: OTHER }]) assert.equal(verify(scope), false);
  assert.equal(verify(SCOPE, 'other'), false);
  assert.equal(verify(SCOPE, USER.id, '999'), false);
  assert.equal(verify(SCOPE, USER.id, LIBRARY, OTHER), false);
  assert.equal(verify(SCOPE, USER.id, LIBRARY, VIDEO, 'wrong-key'), false);
  assert.equal(verify(SCOPE, USER.id, LIBRARY, VIDEO, KEY, NOW + 7 * 86400), false);
  for (const invalid of [undefined, '', 'malformed', token + '.extra', token.slice(0, -1) + '!', 'a'.repeat(5000)]) assert.equal(helpers.verifyResumeToken(invalid, USER.id, LIBRARY, VIDEO, SCOPE, KEY, NOW), false);
});

test('create is private and idempotent across repeated requests: only one upstream video POST', async t => {
  const { create, reloadCreate, calls, helpers } = await harness(t, { responder: async () => pending() });
  const first = await create(request({ ...SCOPE, title: ' Lesson ' }));
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'private, no-store');
  const data = await first.json();
  assert.equal(data.expireTime, NOW + 86400);
  assert.equal(helpers.verifyResumeToken(data.resumeToken, USER.id, LIBRARY, VIDEO, SCOPE, KEY, NOW), true);
  const second = await reloadCreate()(request({ ...SCOPE, title: 'Lesson' }));
  assert.equal(second.status, 200);
  assert.equal((await second.json()).videoId, data.videoId);
  assert.deepEqual(calls.map(([, config]) => config.method || 'GET'), ['POST', 'GET']);
  assert.deepEqual(JSON.parse(calls[0][1].body), { title: 'Lesson' });
  assert.equal(calls[0][1].cache, 'no-store');
});

test('anonymous, student, missing ID and an unauthorized instructor cannot create, refresh or inspect', async t => {
  for (const options of [{ user: null }, { user: { id: 'student', role: 'STUDENT' } }, { user: { role: 'INSTRUCTOR' } }, { owner: 'another-instructor' }]) {
    await t.test(JSON.stringify(options), async child => {
      const { create, refresh, status, calls, proof } = await harness(child, options);
      const expected = options.owner ? 403 : 401;
      assert.equal((await create(request({ ...SCOPE, title: 'Lesson' }))).status, expected);
      assert.equal((await refresh(request(payload(proof())))).status, expected);
      assert.equal((await status(request(payload(proof())))).status, expected);
      assert.equal(calls.length, 0);
    });
  }
});

test('current ownership is checked even with a valid proof, while administrators can manage courses', async t => {
  for (const role of ['ADMIN', 'OWNER']) {
    await t.test(role, async child => {
      const { create } = await harness(child, { user: { id: 'admin', role }, owner: 'other', responder: async () => pending() });
      assert.equal((await create(request({ ...SCOPE, title: 'Lesson' }))).status, 200);
    });
  }
});

test('malformed JSON, scope, course and title fail before Bunny', async t => {
  const { create, calls } = await harness(t);
  const invalid = [null, {}, { ...SCOPE, title: ' ' }, { ...SCOPE, title: [] }, { ...SCOPE, title: 'a'.repeat(1001) },
    { ...SCOPE, title: 'Lesson', operationId: '../../victim' }, { ...SCOPE, title: 'Lesson', courseId: undefined },
    { ...SCOPE, title: 'Lesson', courseId: '' }, { ...SCOPE, title: 'Lesson', purpose: 'other' },
    { ...SCOPE, title: 'Lesson', purpose: ['lesson'] }];
  for (const body of invalid) assert.equal((await create(request(body))).status, 400);
  assert.equal((await create(new Request('https://academy.test/api/bunny', { method: 'POST', body: '{' }))).status, 400);
  assert.equal(calls.length, 0);
});

test('optional unlinked shorts are scoped, but linked shorts must pass course ownership', async t => {
  const { create, calls } = await harness(t, { owner: 'other', responder: async () => pending() });
  assert.equal((await create(request({ operationId: SCOPE.operationId, purpose: 'short', title: 'Short', file: VIDEO_FILE }))).status, 200);
  assert.equal((await create(request({ ...SCOPE, purpose: 'short', title: 'Short' }))).status, 403);
  assert.equal(calls.length, 1);
});

test('refresh signs the SAME pending video, preserves proof expiry and contacts Bunny with GET only', async t => {
  const { refresh, calls, proof } = await harness(t, { responder: async () => pending() });
  const token = proof({}, USER.id, NOW - 2 * 86400);
  const response = await refresh(request(payload(token)));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.videoId, VIDEO);
  assert.equal(data.resumeToken, token);
  assert.equal(data.expireTime, NOW + 86400);
  assert.equal(data.state, 'uploading');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], `https://video.bunnycdn.com/library/${LIBRARY}/videos/${VIDEO}`);
  assert.equal(calls[0][1].cache, 'no-store');
});

test('refresh rejects arbitrary, expired and cross-course proofs before contacting Bunny', async t => {
  const { refresh, calls, proof } = await harness(t);
  for (const token of [undefined, 'invalid', proof({}, 'other'), proof({ courseId: 'other' }), proof({ purpose: 'preview' }), proof({ operationId: OTHER }), proof({}, USER.id, NOW - 7 * 86400)]) {
    assert.equal((await refresh(request(payload(token)))).status, 403);
  }
  assert.equal(calls.length, 0);
});

test('processing, ready and failed refreshes return state WITHOUT issuing upload credentials or creating videos', async t => {
  for (const [status, state] of [[1, 'processing'], [2, 'processing'], [3, 'processing'], [4, 'ready'], [5, 'failed'], [6, 'failed'], [7, 'processing'], [8, 'processing']]) {
    await t.test(`Bunny status ${status}`, async child => {
      const { refresh, proof, calls } = await harness(child, { responder: async () => pending({ status }) });
      const response = await refresh(request(payload(proof())));
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.equal(data.state, state);
      assert.equal(data.signature, undefined);
      assert.equal(Boolean(data.embedUrl), state === 'ready');
      assert.equal(calls.length, 1);
    });
  }
});

test('status never returns an embed until finished and rejects deleted or mismatched videos', async t => {
  for (const video of [{ status: 0 }, { status: 3 }, { status: 4 }, { guid: OTHER }, { videoLibraryId: 999 }]) {
    await t.test(JSON.stringify(video), async child => {
      const { status, proof } = await harness(child, { responder: async () => pending(video) });
      const response = await status(request(payload(proof())));
      if (video.guid || video.videoLibraryId) assert.equal(response.status, 502);
      else {
        assert.equal(response.status, 200);
        assert.equal(Boolean((await response.json()).embedUrl), video.status === 4);
      }
    });
  }
  await t.test('deleted video', async child => {
    const { refresh, proof, calls } = await harness(child, { responder: async () => new Response('', { status: 404 }) });
    assert.equal((await refresh(request(payload(proof())))).status, 404);
    assert.equal(calls.length, 1);
  });
});

test('uncertain provider create outcome cannot cause a second POST even across fresh handler instances', async t => {
  const { create, reloadCreate, calls } = await harness(t, { responder: async () => { throw Error('connection lost after POST'); } });
  assert.equal((await create(request({ ...SCOPE, title: 'Lesson' }))).status, 500);
  assert.equal((await reloadCreate()(request({ ...SCOPE, title: 'Lesson' }))).status, 409);
  assert.equal(calls.length, 1);
});

test('an existing operation cannot be repurposed to another title/course', async t => {
  const { create, calls } = await harness(t, { responder: async () => pending() });
  assert.equal((await create(request({ ...SCOPE, title: 'Lesson' }))).status, 200);
  assert.equal((await create(request({ ...SCOPE, title: 'Different' }))).status, 409);
  assert.equal((await create(request({ ...SCOPE, courseId: 'another', title: 'Lesson' }))).status, 409);
  assert.equal(calls.length, 1);
});

test('concurrent identical operations have one exclusive upstream POST and retain the same ID', async t => {
  let release;
  let started;
  const signal = new Promise(resolve => { started = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const { create, calls } = await harness(t, { responder: async (_url, options) => {
    if (options.method === 'POST') { started(); await held; }
    return pending();
  } });
  const first = create(request({ ...SCOPE, title: 'Lesson' }));
  await signal;
  const competing = await create(request({ ...SCOPE, title: 'Lesson' }));
  assert.equal(competing.status, 409);
  release();
  assert.equal((await first).status, 200);
  assert.equal((await create(request({ ...SCOPE, title: 'Lesson' }))).status, 200);
  assert.equal(calls.filter(([, config]) => config.method === 'POST').length, 1);
});

test('server save guard validates Bunny readiness, library and URL before permitting an embed write', async t => {
  const { helpers, calls } = await harness(t, { responder: async () => pending({ status: 4 }) });
  await helpers.assertBunnyVideoReady(`https://iframe.mediadelivery.net/embed/${LIBRARY}/${VIDEO}`);
  await helpers.assertBunnyVideoReady('https://external.test/video.mp4');
  assert.equal(calls.length, 1);
  for (const url of [`https://iframe.mediadelivery.net/embed/999/${VIDEO}`, 'https://iframe.mediadelivery.net/embed/1234/bad',
    `http://iframe.mediadelivery.net/embed/${LIBRARY}/${VIDEO}`, `https://iframe.mediadelivery.net./embed/${LIBRARY}/${VIDEO}`,
    `https://user:password@iframe.mediadelivery.net/embed/${LIBRARY}/${VIDEO}`, `https://iframe.mediadelivery.net:444/embed/${LIBRARY}/${VIDEO}`]) {
    await assert.rejects(helpers.assertBunnyVideoReady(url), error => error.status === 400);
  }
});

test('server save guard refuses an uploaded but processing video', async t => {
  const { helpers } = await harness(t, { responder: async () => pending({ status: 3 }) });
  await assert.rejects(helpers.assertBunnyVideoReady(`https://iframe.mediadelivery.net/embed/${LIBRARY}/${VIDEO}`), error => error.status === 409);
});

test('V3: the database claim exists before any upstream video creation; a failed claim never reaches Bunny', async t => {
  const events = [];
  const operations = fakeBunnyOperations();
  const create = operations.create.bind(operations);
  let failClaim = true;
  operations.create = async args => { events.push('claim'); if (failClaim) throw Object.assign(Error('database unavailable'), { code: 'P1001' }); return create(args); };
  const { create: route, calls } = await harness(t, { operations, responder: async (_url, init) => { events.push(init.method ?? 'GET'); return pending(); } });
  assert.equal((await route(request({ ...SCOPE, title: 'Lesson' }))).status, 500);
  assert.deepEqual(events, ['claim']);
  assert.equal(calls.length, 0);
  failClaim = false;
  assert.equal((await route(request({ ...SCOPE, title: 'Lesson' }))).status, 200);
  assert.deepEqual(events, ['claim', 'claim', 'POST']);
  assert.equal(operations.rows[0].videoId, VIDEO);
  assert.equal(operations.rows[0].status, 'CREATED');
});

test('V3: a redeploy that lost BUNNY_UPLOAD_STATE_DIR keeps the same video for the same operation', async t => {
  const operations = fakeBunnyOperations();
  const first = await harness(t, { operations, responder: async () => pending() });
  const a = await (await first.create(request({ ...SCOPE, title: 'Lesson' }))).json();
  // New container: empty state directory, fresh modules; the database survived.
  await rm(first.directory, { recursive: true, force: true });
  const second = await harness(t, { operations, responder: async () => pending() });
  const b = await (await second.create(request({ ...SCOPE, title: 'Lesson' }))).json();
  assert.equal(b.videoId, a.videoId);
  assert.equal(second.calls.filter(([, init]) => init.method === 'POST').length, 0);
  assert.equal(operations.rows.length, 1);
});

test('V3: a V2 file record is imported read-only (same video, no create, files kept)', async t => {
  const { create, calls, directory, operations } = await harness(t, { responder: async () => pending() });
  const legacy = path.join(directory, createHash('sha256').update(USER.id).digest('hex'), SCOPE.operationId);
  const { mkdir, writeFile, readFile } = require('node:fs/promises');
  await mkdir(legacy, { recursive: true });
  await writeFile(path.join(legacy, 'operation.json'), JSON.stringify({ userId: USER.id, libraryId: LIBRARY, operationId: SCOPE.operationId, courseId: 'course-a', purpose: 'lesson', title: 'Lesson' }));
  await writeFile(path.join(legacy, 'video.json'), JSON.stringify({ videoId: VIDEO }));
  const body = await (await create(request({ ...SCOPE, title: 'Lesson' }))).json();
  assert.equal(body.videoId, VIDEO);
  assert.equal(calls.filter(([, init]) => init.method === 'POST').length, 0);
  assert.equal(operations.rows[0].videoId, VIDEO);
  assert.equal(JSON.parse(await readFile(path.join(legacy, 'video.json'), 'utf8')).videoId, VIDEO, 'V2 files are never deleted');
});

// ---- Lost create response: reconciliation policy (never re-create after an uncertain outcome) ----
const at = seconds => new Date((NOW + seconds) * 1000);
const item = (guid, title = 'Lesson', seconds = 0) => ({ guid, title, videoLibraryId: Number(LIBRARY), status: 0, dateUploaded: at(seconds).toISOString().replace('Z', '') });
const listing = items => Response.json({ totalItems: items.length, currentPage: 1, itemsPerPage: 100, items });
/** Bunny double: POST outcome scripted; the search answers from `state.items` (or a scripted response). */
function lostCreate(t, extra = {}) {
  const state = { posts: 0, lists: 0, items: [], post: 'lost', list: null, ...extra };
  const responder = async (url, init) => {
    if (init.method === 'POST') {
      state.posts++;
      const outcome = typeof state.post === 'function' ? state.post(state.posts) : state.post;
      if (outcome === 'lost') throw Error('connection lost after POST');
      if (typeof outcome === 'number') return new Response('{}', { status: outcome });
      return pending();
    }
    if (/\/videos\?/.test(String(url))) { state.lists++; return state.list ? state.list(state, String(url)) : listing(state.items); }
    return pending();
  };
  return { state, responder };
}
const clock = (t, seconds) => t.mock.method(Date, 'now', () => (NOW + seconds) * 1000);

test('V3 recovery: a lost create is adopted once Bunny shows it; never created twice', async t => {
  const { state, responder } = lostCreate(t);
  const { create, operations } = await harness(t, { responder });
  assert.equal((await create(request({ ...SCOPE, title: 'Lesson' }))).status, 500);
  const early = await create(request({ ...SCOPE, title: 'Lesson' }));
  assert.equal((await early.json()).code, 'create_uncertain', 'inside the grace delay: no search, no create');
  assert.equal(state.lists, 0);
  clock(t, 120);
  state.items = [item(VIDEO)];
  const settled = await create(request({ ...SCOPE, title: 'Lesson' }));
  assert.equal(settled.status, 200);
  assert.equal((await settled.json()).videoId, VIDEO);
  assert.equal(state.posts, 1);
  assert.equal(operations.rows[0].lastErrorCode, 'create_reconciled');
});

test('V3 recovery: created at Bunny but not yet visible in search -> still uncertain, no second create; adopted when it appears', async t => {
  const { state, responder } = lostCreate(t);
  const { create, operations } = await harness(t, { responder });
  await create(request({ ...SCOPE, title: 'Lesson' }));
  clock(t, 120);
  const notYet = await create(request({ ...SCOPE, title: 'Lesson' }));
  assert.equal(notYet.status, 409);
  assert.equal((await notYet.json()).code, 'create_uncertain');
  assert.equal(operations.rows[0].status, 'CREATING');
  // Searches are spaced by the grace delay: an immediate retry does not search again.
  assert.equal((await (await create(request({ ...SCOPE, title: 'Lesson' }))).json()).code, 'create_uncertain');
  assert.equal(state.lists, 1);
  clock(t, 240);
  state.items = [item(VIDEO, 'Lesson', 1)];
  assert.equal((await (await create(request({ ...SCOPE, title: 'Lesson' }))).json()).videoId, VIDEO);
  assert.equal(state.posts, 1, 'never re-created');
});

test('V3 recovery: nothing found for the whole window -> NEEDS_ATTENTION (no automatic re-create); a late appearance is still adopted', async t => {
  const { state, responder } = lostCreate(t);
  const { create, operations } = await harness(t, { responder });
  await create(request({ ...SCOPE, title: 'Lesson' }));
  for (const s of [120, 240, 400, 600, 800]) { clock(t, s); await create(request({ ...SCOPE, title: 'Lesson' })); }
  assert.equal(operations.rows[0].status, 'CREATING');
  clock(t, 16 * 60);
  const attention = await create(request({ ...SCOPE, title: 'Lesson' }));
  assert.equal(attention.status, 409);
  assert.equal((await attention.json()).code, 'needs_attention');
  assert.equal(operations.rows[0].status, 'NEEDS_ATTENTION');
  assert.equal(operations.rows[0].lastErrorCode, 'create_not_found');
  assert.equal(state.posts, 1, 'no second video was created');
  // The video shows up 40 minutes later: the next search adopts it.
  clock(t, 56 * 60);
  state.items = [item(VIDEO, 'Lesson', 2)];
  const late = await create(request({ ...SCOPE, title: 'Lesson' }));
  assert.equal(late.status, 200);
  assert.equal((await late.json()).videoId, VIDEO);
  assert.equal(operations.rows[0].status, 'CREATED');
  assert.equal(state.posts, 1);
});

test('V3 recovery: a partial or malformed search answer is never read as "not found"', async t => {
  for (const [label, list] of [
    ['short page', () => Response.json({ totalItems: 150, items: [item(OTHER, 'Lesson')] })],
    ['missing total', () => Response.json({ items: [] })],
    ['malformed item', () => Response.json({ totalItems: 1, items: [{ guid: 'not-a-guid', title: 'Lesson' }] })],
    ['unreadable', () => new Response('not json', { status: 200 })],
    ['error status', () => new Response('{}', { status: 500 })],
  ]) {
    await t.test(label, async child => {
      const { state, responder } = lostCreate(child, { list });
      const { create, operations } = await harness(child, { responder });
      await create(request({ ...SCOPE, title: 'Lesson' }));
      clock(child, 16 * 60); // even past the window: an incomplete answer decides nothing
      const res = await create(request({ ...SCOPE, title: 'Lesson' }));
      assert.ok([502, 503].includes(res.status), String(res.status));
      assert.equal(operations.rows[0].status, 'CREATING');
      assert.equal(state.posts, 1);
    });
  }
});

test('V3 recovery: a listing spread over several pages is read to the end', async t => {
  const filler = Array.from({ length: 100 }, (_, i) => item(`aaaaaaaa-bbbb-4ccc-8ddd-${String(i).padStart(12, '0')}`, 'Lesson', -3600));
  const { state, responder } = lostCreate(t, { list: (s, url) => {
    const page = Number(new URL(url).searchParams.get('page'));
    return Response.json({ totalItems: 101, items: page === 1 ? filler : [item(VIDEO, 'Lesson', 1)] });
  } });
  const { create } = await harness(t, { responder });
  await create(request({ ...SCOPE, title: 'Lesson' }));
  clock(t, 120);
  assert.equal((await (await create(request({ ...SCOPE, title: 'Lesson' }))).json()).videoId, VIDEO, 'old same-title videos are ignored');
  assert.equal(state.lists, 2);
});

test('V3 recovery: two possible videos -> NEEDS_ATTENTION, never a guess', async t => {
  const { state, responder } = lostCreate(t);
  const { create, operations } = await harness(t, { responder });
  await create(request({ ...SCOPE, title: 'Lesson' }));
  clock(t, 120);
  state.items = [item(VIDEO), item(OTHER)];
  const res = await create(request({ ...SCOPE, title: 'Lesson' }));
  assert.equal((await res.json()).code, 'needs_attention');
  assert.equal(operations.rows[0].status, 'NEEDS_ATTENTION');
  assert.equal(operations.rows[0].lastErrorCode, 'create_ambiguous');
  assert.equal(operations.rows[0].videoId, null);
  assert.equal(state.posts, 1);
});

test('V3 recovery: a video already owned by another operation is never adopted', async t => {
  const { state, responder } = lostCreate(t);
  const { create, operations } = await harness(t, { responder });
  await operations.create({ data: { operationId: '99999999-9999-4999-8999-999999999999', userId: 'someone-else', libraryId: LIBRARY, purpose: 'lesson', title: 'Lesson', status: 'CREATED', videoId: OTHER } });
  await create(request({ ...SCOPE, title: 'Lesson' }));
  clock(t, 120);
  state.items = [item(OTHER)];
  assert.equal((await (await create(request({ ...SCOPE, title: 'Lesson' }))).json()).code, 'create_uncertain');
  assert.equal(operations.rows.find(r => r.operationId === SCOPE.operationId).videoId, null);
});

test('V3 recovery: two concurrent recovery requests -> one search, one decision', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { state, responder } = lostCreate(t, { list: async s => { await gate; return listing(s.items); } });
  const { create } = await harness(t, { responder });
  await create(request({ ...SCOPE, title: 'Lesson' }));
  clock(t, 120);
  state.items = [item(VIDEO)];
  const first = create(request({ ...SCOPE, title: 'Lesson' }));
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setTimeout(resolve, 20));
  const second = await create(request({ ...SCOPE, title: 'Lesson' }));
  // Refused without a second search (the claim also restarted the grace delay).
  assert.ok(['create_in_progress', 'create_uncertain'].includes((await second.json()).code));
  release();
  assert.equal((await (await first).json()).videoId, VIDEO);
  assert.equal(state.lists, 1);
  assert.equal(state.posts, 1);
});

test('V3 recovery: a server restart during the search -> the search is taken again after the grace delay', async t => {
  const operations = fakeBunnyOperations();
  // Instance 1: the search hangs forever (the process "dies" mid-reconciliation).
  const hang = lostCreate(t, { list: () => new Promise(() => {}) });
  const one = await harness(t, { operations, responder: hang.responder });
  await one.create(request({ ...SCOPE, title: 'Lesson' }));
  clock(t, 120);
  void one.create(request({ ...SCOPE, title: 'Lesson' }));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(operations.rows[0].lastErrorCode, 'reconciling');
  // Instance 2 (fresh modules, same database), too soon: refused without a second search.
  const live = lostCreate(t);
  live.state.items = [item(VIDEO)];
  const two = await harness(t, { operations, responder: live.responder });
  assert.equal((await (await two.create(request({ ...SCOPE, title: 'Lesson' }))).json()).code, 'create_uncertain');
  assert.equal(live.state.lists, 0);
  clock(t, 240);
  assert.equal((await (await two.create(request({ ...SCOPE, title: 'Lesson' }))).json()).videoId, VIDEO);
  assert.equal(hang.state.posts + live.state.posts, 1);
});

test('V3 recovery: an uncertain 5xx is never retried as a create; a definitive refusal (4xx) is retried, bounded', async t => {
  const fiveHundred = lostCreate(t, { post: 503 });
  const a = await harness(t, { responder: fiveHundred.responder });
  assert.equal((await a.create(request({ ...SCOPE, title: 'Lesson' }))).status, 502);
  clock(t, 120);
  assert.equal((await (await a.create(request({ ...SCOPE, title: 'Lesson' }))).json()).code, 'create_uncertain');
  assert.equal(fiveHundred.state.posts, 1);

  clock(t, 0);
  const refused = lostCreate(t, { post: n => (n < 3 ? 400 : 'ok') });
  const b = await harness(t, { responder: refused.responder });
  const first = await b.create(request({ ...SCOPE, title: 'Lesson' }));
  assert.equal((await first.json()).code, 'create_rejected');
  assert.equal((await b.create(request({ ...SCOPE, title: 'Lesson' }))).status, 502);
  const third = await b.create(request({ ...SCOPE, title: 'Lesson' }));
  assert.equal(third.status, 200, 'retried without waiting: nothing existed');
  assert.equal(refused.state.posts, 3);
  assert.equal(b.operations.rows[0].createAttempts, 3);

  const always = lostCreate(t, { post: 401 });
  const c = await harness(t, { responder: always.responder });
  for (let i = 0; i < 3; i++) await c.create(request({ ...SCOPE, title: 'Lesson' }));
  const exhausted = await c.create(request({ ...SCOPE, title: 'Lesson' }));
  assert.equal((await exhausted.json()).code, 'needs_attention');
  assert.equal(c.operations.rows[0].status, 'NEEDS_ATTENTION');
  assert.equal(always.state.posts, 3);
});

test('V3: refresh/status keep the operation in step with Bunny (uploaded vs processing vs ready) and report stores the session', async t => {
  let status = 0;
  const { create, refresh, status: statusRoute, operations, mocks, proof } = await harness(t, { responder: async () => pending({ status }) });
  await create(request({ ...SCOPE, title: 'Lesson' }));
  const report = loadTs('../src/app/api/bunny/upload-report/route.ts', mocks).POST;
  process.env.BUNNY_API_BASE_URL = '';
  const ok = await report(request(payload(proof(), { uploadUrl: 'https://video.bunnycdn.com/tusupload/abc123', sessionExpireTime: NOW + 86400, offset: 1024 })));
  assert.equal(ok.status, 200);
  assert.equal(operations.rows[0].status, 'UPLOADING');
  assert.equal(operations.rows[0].tusUploadUrl, 'https://video.bunnycdn.com/tusupload/abc123');
  assert.equal(operations.rows[0].uploadedBytes, 1024n);
  // A foreign host is never stored as the session.
  await report(request(payload(proof(), { uploadUrl: 'https://evil.test/tusupload/abc', sessionExpireTime: NOW + 86400, offset: 2048 })));
  assert.equal(operations.rows[0].tusUploadUrl, 'https://video.bunnycdn.com/tusupload/abc123');
  status = 1;
  const uploaded = await (await statusRoute(request(payload(proof())))).json();
  assert.equal(uploaded.phase, 'uploaded');
  assert.equal(uploaded.state, 'processing', 'V2 meaning of state is unchanged');
  assert.equal(operations.rows[0].status, 'UPLOADED');
  assert.equal(operations.rows[0].tusUploadUrl, null);
  status = 3;
  await refresh(request(payload(proof())));
  assert.equal(operations.rows[0].status, 'PROCESSING');
  status = 4;
  await statusRoute(request(payload(proof())));
  assert.equal(operations.rows[0].status, 'READY');
  status = 3;
  await statusRoute(request(payload(proof())));
  assert.equal(operations.rows[0].status, 'READY', 'never moves backwards');
  delete process.env.BUNNY_API_BASE_URL;
});

test('V3: errors carry a stable diagnostic code and never the Bunny key', async t => {
  const { create, refresh } = await harness(t, { responder: async () => pending() });
  const bad = await refresh(request(payload('forged.proof')));
  const body = await bad.json();
  assert.equal(bad.status, 403);
  assert.equal(body.code, 'resume_token_invalid');
  const big = await create(request({ ...SCOPE, title: 'Lesson', file: { ...VIDEO_FILE, size: 40 * 1024 ** 3 } }));
  assert.equal((await big.json()).code, 'file_too_large');
  assert.ok(!JSON.stringify(body).includes(KEY));
});
