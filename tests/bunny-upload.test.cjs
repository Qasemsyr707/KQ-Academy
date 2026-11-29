const assert = require('node:assert/strict');
const test = require('node:test');
const tus = require('tus-js-client');
const { loadTs } = require('./load-ts.cjs');

const CHUNK = 16 * 1024 * 1024;
const ENDPOINT = 'https://video.bunnycdn.com/tusupload';
const VIDEO = '11111111-2222-3333-4444-555555555555';
const OTHER_VIDEO = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const CONTEXT = { purpose: 'lesson', courseId: 'course-1' };

function ticket(extra = {}) {
  return { state: 'uploading', videoId: VIDEO, libraryId: '123', signature: 'a'.repeat(64),
    expireTime: Math.floor(Date.now() / 1000) + 86400, resumeToken: 'scoped-ownership-proof', ...extra };
}
function ready(extra = {}) {
  const videoId = extra.videoId ?? VIDEO;
  const libraryId = extra.libraryId ?? '123';
  return { state: 'ready', videoId, libraryId,
    embedUrl: `https://iframe.mediadelivery.net/embed/${libraryId}/${videoId}`, ...extra };
}
function response(status, headers = {}) {
  const lowered = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  return { getStatus: () => status, getHeader: name => lowered[name.toLowerCase()],
    getBody: () => '', getUnderlyingObject: () => null };
}

// Use the installed tus-js-client state machine, not a mock of its resume,
// retry, HEAD fallback, or request-hook behavior. Only transport is scripted.
async function scenario(run, config = {}) {
  const { steps = [], size = CHUNK + 3, apiSteps, storage = new Map(), found = { found: false } } = config;
  const requests = [], apiCalls = [], options = [], aborted = [], progress = [], states = [], writes = [], sideCalls = [];
  const originalFetch = globalThis.fetch;
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const now = Date.now;
  let index = 0;
  const httpStack = {
    getName: () => 'scripted-bunny-test',
    createRequest(method, url) {
      const headers = {};
      let abortSend;
      let wasAborted = false;
      return {
        getMethod: () => method, getURL: () => url,
        setHeader: (name, value) => { headers[name] = value; },
        getHeader: name => headers[name], setProgressHandler() {}, getUnderlyingObject: () => null,
        abort: async () => { wasAborted = true; aborted.push({ method, url }); abortSend?.(Error('request aborted')); },
        async send(body) {
          const request = { method, url, headers, size: body?.length ?? 0 };
          requests.push(request);
          const step = steps[index++];
          assert.ok(step, `Unexpected ${method} ${url}`);
          assert.equal(method, step.method);
          if (step.url) assert.equal(url, step.url);
          await step.inspect?.(request);
          if (step.error) throw step.error;
          if (step.block) return new Promise((resolve, reject) => { abortSend = reject; step.block(); });
          // Browsers: the response IS the XMLHttpRequest, and abort() resets its status to 0.
          if (step.xhrLike) return { ...response(step.status, step.headers), getStatus: () => (wasAborted ? 0 : step.status) };
          return response(step.status, step.headers);
        },
      };
    },
  };
  class Upload extends tus.Upload {
    constructor(file, config) {
      options.push(config);
      super(file, { ...config, httpStack,
        retryDelays: config.retryDelays.map(() => 0),
        urlStorage: {
          findUploadsByFingerprint: () => { throw Error('Legacy tus URL storage must not be read'); },
          addUpload: () => { throw Error('Operation storage manages the scoped URL'); },
          removeUpload: async () => {},
        },
      });
    }
  }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => { storage.set(key, value); writes.push({ key, record: JSON.parse(value) }); },
    removeItem: key => storage.delete(key),
  } });
  globalThis.fetch = async (url, init) => {
    const data = JSON.parse(init.body);
    // V3 side channels (progress reports, server-side recovery lookup, dismiss): recorded apart from the scripted API.
    if (/upload-report$|find-upload$|\/operations\//.test(url)) {
      sideCalls.push({ url, data });
      return { ok: true, status: 200, json: async () => (url.endsWith('find-upload') ? found : { ok: true }) };
    }
    apiCalls.push({ url, ...init, data });
    const step = apiSteps?.[apiCalls.length - 1];
    if (apiSteps) assert.ok(step, `Unexpected API request ${url}`);
    if (step?.path) assert.equal(url, `/api/bunny/${step.path}`);
    await step?.inspect?.(data);
    if (step?.error) throw step.error;
    const value = step?.body ?? (url.endsWith('upload-status') ? ready() : ticket());
    return { ok: !step?.status || step.status < 400, status: step?.status ?? 200, json: async () => value };
  };
  const file = Object.assign(Buffer.alloc(size), { name: 'lecture.mp4', size, type: 'video/mp4', lastModified: 1700000000000 });
  // Node's tus transport consumes a Buffer; expose browser-style sample reads
  // as well so the actual bounded file digest and persistent resume are tested.
  file.slice = (start, end) => {
    const sample = Buffer.prototype.subarray.call(file, start, end);
    sample.arrayBuffer = async () => Uint8Array.from(sample).buffer;
    return sample;
  };
  const module = loadTs('../src/lib/bunny-upload.ts', { 'tus-js-client': { Upload } });
  const createController = (extra = {}) => module.createBunnyUpload(file, 'Lesson title', {
    ...CONTEXT, onProgress: value => progress.push(value), onStateChange: value => states.push(value), ...extra,
  });
  try {
    await run({ ...module, createController, reload: () => loadTs('../src/lib/bunny-upload.ts', { 'tus-js-client': { Upload } }),
      file, requests, apiCalls, options, aborted, progress, states, storage, writes, sideCalls });
    assert.equal(index, steps.length, 'Every scripted TUS request was consumed');
    if (apiSteps) assert.equal(apiCalls.length, apiSteps.length, 'Every scripted API request was consumed');
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = now;
    if (storageDescriptor) Object.defineProperty(globalThis, 'localStorage', storageDescriptor);
    else delete globalThis.localStorage;
  }
}

const create = (url = '/tusupload/one') => ({ method: 'POST', status: 201, headers: { Location: url } });
const patch = (offset, extra = {}) => ({ method: 'PATCH', status: 204, headers: { 'upload-offset': String(offset) }, ...extra });
const head = (offset, size = CHUNK + 3, extra = {}) => ({ method: 'HEAD', status: 200,
  headers: { 'upload-offset': String(offset), 'upload-length': String(size) }, ...extra });

test('successful direct upload uses exact signed headers, 16MiB sequential chunks, and a video/library-bound fingerprint', async () => {
  await scenario(async ({ createController, requests, options, apiCalls, states, progress, storage, file }) => {
    const controller = createController();
    const result = await controller.start();
    assert.deepEqual(result, { videoId: VIDEO, libraryId: '123', embedUrl: ready().embedUrl });
    assert.equal(options[0].chunkSize, CHUNK);
    assert.equal(options[0].parallelUploads, 1);
    assert.deepEqual(options[0].retryDelays, [0, 3000, 5000, 10000, 20000, 60000, 60000]);
    assert.deepEqual(options[0].metadata, { filetype: 'video/mp4', title: 'Lesson title' });
    assert.match(await options[0].fingerprint(file), new RegExp(`^[a-f0-9]{64}:123:${VIDEO}$`));
    for (const request of requests) {
      assert.equal(request.headers.VideoId, VIDEO);
      assert.equal(request.headers.LibraryId, '123');
      assert.equal(request.headers.AuthorizationSignature, 'a'.repeat(64));
      assert.ok(Number(request.headers.AuthorizationExpire) > Math.floor(Date.now() / 1000));
    }
    assert.equal(apiCalls[0].url, '/api/bunny/create-video');
    // The server checks the file's type and size before it creates any Bunny video.
    // V3 adds the file's content digest (for server-side recovery); never the bytes.
    assert.match(apiCalls[0].data.fingerprint, /^[a-f0-9]{64}$/);
    assert.deepEqual({ ...apiCalls[0].data, operationId: 'stable-uuid', fingerprint: 'x' }, { ...CONTEXT, operationId: 'stable-uuid', title: 'Lesson title',
      file: { name: 'lecture.mp4', size: CHUNK + 3, type: 'video/mp4' }, fingerprint: 'x' });
    assert.match(apiCalls[0].data.operationId, /^[a-f0-9-]{36}$/);
    assert.equal(apiCalls[1].url, '/api/bunny/upload-status');
    assert.equal(apiCalls[1].data.operationId, apiCalls[0].data.operationId);
    assert.ok(apiCalls.every(call => call.cache === 'no-store'));
    assert.ok(states.includes('Uploading'));
    // V3: 'Uploaded' (Bunny holds every byte) is its own state between the transfer and Ready.
    assert.ok(states.includes('Uploaded'));
    assert.equal(states.at(-1), 'Ready');
    assert.equal(progress.at(-1), 100);
    assert.ok([...storage.values()].every(raw => JSON.parse(raw).uploadUrl === undefined));
    assert.ok([...storage.values()].every(raw => JSON.parse(raw).uploadFingerprint === undefined));
    controller.complete();
    assert.equal(storage.size, 0);
  }, { steps: [create(), patch(CHUNK), patch(CHUNK + 3)] });
});

test('small upload resolves only after Bunny readiness, never merely after transport completion', async () => {
  let statusChecked = false;
  await scenario(async ({ createController, states }) => {
    const result = await createController().start();
    assert.equal(statusChecked, true);
    assert.equal(result.embedUrl, ready().embedUrl);
    assert.ok(states.indexOf('Uploaded') > -1 && states.indexOf('Uploaded') < states.indexOf('Ready'));
  }, { size: 3, steps: [create(), patch(3)], apiSteps: [
    { path: 'create-video', body: ticket() },
    { path: 'upload-status', body: ready(), inspect: () => { statusChecked = true; } },
  ] });
});

test('network interruption resumes acknowledged bytes with HEAD on the SAME TUS URL and VideoId', async () => {
  await scenario(async ({ createController, requests, apiCalls, states }) => {
    await createController().start();
    assert.equal(apiCalls.filter(call => call.url.endsWith('create-video')).length, 1);
    assert.deepEqual(requests.map(r => r.method), ['POST', 'PATCH', 'PATCH', 'HEAD', 'PATCH']);
    assert.equal(requests.at(-1).headers['Upload-Offset'], String(CHUNK));
    assert.ok(requests.slice(1).every(r => r.url === `${ENDPOINT}/one`));
    assert.ok(requests.every(r => r.headers.VideoId === VIDEO));
    assert.ok(states.includes('Retrying'));
  }, { steps: [create(), patch(CHUNK), patch(0, { error: Error('offline') }), head(CHUNK), patch(CHUNK + 3)] });
});

test('PATCH 404 or 410 discards the old resource, checks Bunny, and restarts from zero exactly once for the same video', async () => {
  for (const status of [404, 410]) {
    await scenario(async ({ createController, requests, apiCalls, progress, writes }) => {
      await createController().start();
      assert.deepEqual(requests.map(r => r.method), ['POST', 'PATCH', 'PATCH', 'POST', 'PATCH', 'PATCH']);
      assert.equal(requests[4].headers['Upload-Offset'], '0');
      assert.equal(requests[4].url, `${ENDPOINT}/two`);
      assert.ok(requests.every(r => r.headers.VideoId === VIDEO));
      assert.equal(apiCalls.filter(call => call.url.endsWith('create-video')).length, 1);
      assert.equal(apiCalls[1].url, '/api/bunny/refresh-upload');
      assert.equal(apiCalls[1].data.videoId, VIDEO);
      assert.equal(apiCalls[1].data.operationId, apiCalls[0].data.operationId);
      assert.ok(progress.includes(0));
      assert.ok(writes.some(({ record }) => record.lostResource && !record.uploadUrl));
    }, { steps: [create(), patch(CHUNK), patch(0, { status }), create('/tusupload/two'), patch(CHUNK), patch(CHUNK + 3)] });
  }
});

test('repeated PATCH 404 is bounded across manual resume, with no third TUS resource and no duplicate video', async () => {
  await scenario(async ({ createController, apiCalls, requests, states, storage }) => {
    const controller = createController();
    await assert.rejects(controller.start(), error => error.status === 404 && error.videoId === VIDEO);
    await assert.rejects(controller.resume(), /المحاولة المحدودة/);
    assert.equal(requests.filter(r => r.method === 'POST').length, 2);
    assert.equal(apiCalls.filter(call => call.url.endsWith('create-video')).length, 1);
    assert.equal(states.at(-1), 'Failed');
    const record = JSON.parse([...storage.values()][0]);
    assert.equal(record.restarts, 1);
    assert.equal(record.lostResource, true);
    assert.equal(record.uploadUrl, undefined);
  }, { steps: [create(), patch(0, { status: 404 }), create('/tusupload/two'), patch(0, { status: 404 })] });
});

test('a missing session whose video is already processing does not resend any bytes', async () => {
  await scenario(async ({ createController, requests, states }) => {
    await createController().start();
    assert.equal(requests.filter(r => r.method === 'POST').length, 1);
    assert.ok(states.includes('Processing'));
  }, { size: 3, steps: [create(), patch(0, { status: 404 })], apiSteps: [
    { path: 'create-video', body: ticket() },
    { path: 'refresh-upload', body: { state: 'processing', videoId: VIDEO, libraryId: '123' } },
    { path: 'upload-status', body: ready() },
  ] });
});

test('HEAD 404 after a network interruption follows controlled recovery instead of tus implicit fallback', async () => {
  await scenario(async ({ createController, apiCalls, requests }) => {
    await createController().start();
    assert.equal(apiCalls[1].url, '/api/bunny/refresh-upload');
    assert.deepEqual(requests.map(r => r.method), ['POST', 'PATCH', 'HEAD', 'POST', 'PATCH']);
  }, { size: 3, steps: [create(), patch(0, { error: Error('network') }), head(0, 3, { status: 404 }), create('/tusupload/two'), patch(3)] });
});

test('HEAD 401/403 cannot silently create another TUS resource', async () => {
  for (const status of [401, 403]) {
    await scenario(async ({ createController, requests, apiCalls }) => {
      await assert.rejects(createController().start(), error => error.status === status && error.method === 'HEAD');
      assert.equal(requests.filter(r => r.method === 'POST').length, 1);
      assert.equal(apiCalls.length, 1);
    }, { steps: [create(), patch(0, { error: Error('network') }), head(0, CHUNK + 3, { status })] });
  }
});

test('HEAD 503 retries the original resource without POST fallback', async () => {
  await scenario(async ({ createController, requests }) => {
    await createController().start();
    assert.deepEqual(requests.map(r => r.method), ['POST', 'PATCH', 'HEAD', 'HEAD', 'PATCH']);
  }, { size: 3, steps: [create(), patch(0, { error: Error('network') }), head(0, 3, { status: 503 }), head(0, 3), patch(3)] });
});

test('temporary 408/409/423/429/5xx resync from the acknowledged offset', async () => {
  for (const status of [408, 409, 423, 429, 500]) {
    await scenario(async ({ createController, requests }) => {
      await createController().start();
      assert.equal(requests.at(-1).headers['Upload-Offset'], String(CHUNK));
      assert.equal(requests.filter(r => r.method === 'POST').length, 1);
    }, { steps: [create(), patch(CHUNK), patch(0, { status }), head(CHUNK), patch(CHUNK + 3)] });
  }
});

test('permanent PATCH errors and endpoint POST 404 fail without credential refresh or duplicate video', async () => {
  for (const status of [400, 401, 403, 413]) {
    await scenario(async ({ createController, apiCalls }) => {
      await assert.rejects(createController().start(), error => error.status === status && error.method === 'PATCH');
      assert.equal(apiCalls.length, 1);
    }, { steps: [create(), patch(0, { status })] });
  }
  await scenario(async ({ createController, apiCalls }) => {
    await assert.rejects(createController().start(), error => error.status === 404 && error.method === 'POST');
    assert.equal(apiCalls.length, 1);
  }, { steps: [{ method: 'POST', status: 404 }] });
});

test('network retry exhaustion keeps the same URL and remains bounded', async () => {
  await scenario(async ({ createController, requests, apiCalls }) => {
    await assert.rejects(createController().start(), error => error.status === 503);
    assert.equal(apiCalls.length, 1);
    assert.equal(requests.filter(r => r.method === 'POST').length, 1);
  }, { steps: [create(), patch(0, { status: 503 }), ...Array.from({ length: 7 }, () => head(0, CHUNK + 3, { status: 503 }))] });
});

test('an expiring signature is renewed safely before the next PATCH without changing the TUS URL or offset', async () => {
  const start = Date.now();
  let now = start;
  const first = ticket();
  await scenario(async ({ createController, requests, apiCalls, writes }) => {
    Date.now = () => now;
    await createController().start();
    assert.deepEqual(requests.map(r => r.method), ['POST', 'PATCH', 'PATCH']);
    assert.equal(requests[2].url, requests[1].url);
    assert.equal(requests[2].headers['Upload-Offset'], String(CHUNK));
    assert.equal(requests[2].headers.AuthorizationSignature, 'b'.repeat(64));
    assert.equal(apiCalls[1].url, '/api/bunny/refresh-upload');
    const renewed = writes.find(({ record }) => record.credentials?.signature === 'b'.repeat(64) && record.uploadUrl);
    assert.equal(renewed.record.sessionExpireTime, first.expireTime, 'Refreshing a signature must not extend the original session lifetime');
  }, { steps: [create(), patch(CHUNK, { inspect: () => { now = start + (86400 - 60) * 1000; } }), patch(CHUNK + 3)], apiSteps: [
    { path: 'create-video', body: first },
    { path: 'refresh-upload', body: ticket({ signature: 'b'.repeat(64), expireTime: first.expireTime + 86400 }) },
    { path: 'upload-status', body: ready() },
  ] });
});

test('original session expiration restarts once from zero after checking Bunny, even with newly signed credentials', async () => {
  const start = Date.now();
  let now = start;
  const first = ticket();
  await scenario(async ({ createController, requests }) => {
    Date.now = () => now;
    await createController().start();
    assert.deepEqual(requests.map(r => r.method), ['POST', 'PATCH', 'POST', 'PATCH', 'PATCH']);
    assert.equal(requests[3].headers['Upload-Offset'], '0');
    assert.ok(requests.every(r => r.headers.VideoId === VIDEO));
  }, { steps: [create(), patch(CHUNK, { inspect: () => { now = start + 86401000; } }), create('/tusupload/two'), patch(CHUNK), patch(CHUNK + 3)], apiSteps: [
    { path: 'create-video', body: first },
    { path: 'refresh-upload', body: ticket({ expireTime: first.expireTime + 86400 }) },
    { path: 'upload-status', body: ready() },
  ] });
});

test('missing, expired, or millisecond authorization values fail before sending any video bytes', async () => {
  for (const expireTime of [undefined, Math.floor(Date.now() / 1000) - 1, Date.now() + 86400000]) {
    await scenario(async ({ createController, requests }) => {
      await assert.rejects(createController().start(), /تفويض/);
      assert.equal(requests.length, 0);
    }, { apiSteps: [{ path: 'create-video', body: ticket({ expireTime }) }] });
  }
});

test('refresh cannot change the VideoId or library for an existing operation', async () => {
  for (const change of [{ videoId: OTHER_VIDEO }, { libraryId: '456' }]) {
    await scenario(async ({ createController, requests }) => {
      await assert.rejects(createController().start(), /هوية الفيديو/);
      assert.equal(requests.length, 2);
    }, { steps: [create(), patch(0, { status: 404 })], apiSteps: [
      { path: 'create-video', body: ticket() }, { path: 'refresh-upload', body: ticket(change) },
    ] });
  }
});

test('untrusted TUS Location cannot send scoped credentials to another host', async () => {
  for (const location of ['https://evil.test/tusupload/one', 'http://video.bunnycdn.com/tusupload/one', '/unrelated/one']) {
    await scenario(async ({ createController, requests }) => {
      await assert.rejects(createController().start(), /عنوان جلسة/);
      assert.equal(requests.length, 1);
    }, { steps: [create(location)] });
  }
});

test('legacy file-only tus resumes are ignored; a stale operation with another video cannot send bytes', async () => {
  const storage = new Map([['tus::legacy-file', JSON.stringify({ uploadUrl: `${ENDPOINT}/other-video` })]]);
  await scenario(async ({ createController, storage, requests, apiCalls, file }) => {
    const controller = createController();
    await assert.rejects(controller.start(), error => error.status === 503);
    const key = [...storage.keys()].find(key => key.startsWith('kq:bunny-upload:v2:'));
    const previous = JSON.parse(storage.get(key));
    previous.credentials.videoId = OTHER_VIDEO;
    previous.uploadFingerprint = `${previous.fileFingerprint}:123:${OTHER_VIDEO}`;
    storage.set(key, JSON.stringify(previous));
    // A fresh module represents reloading the page; its pinned identity must be
    // re-authorized on the server before attempting HEAD against the old URL.
    const reloaded = loadTs('../src/lib/bunny-upload.ts', { 'tus-js-client': { Upload: class extends tus.Upload {
      constructor() { throw Error('No bytes may be sent for an unauthorized stale resume'); }
    } } });
    const next = reloaded.createBunnyUpload(file, 'Lesson title', CONTEXT);
    await assert.rejects(next.start(), error => error.status === 403);
    assert.equal(requests[0].method, 'POST', 'The legacy URL is ignored');
    assert.equal(apiCalls.at(-1).data.videoId, OTHER_VIDEO);
  }, { storage, size: 3, steps: [create(), patch(0, { status: 503 }), ...Array.from({ length: 7 }, () => head(0, 3, { status: 503 }))], apiSteps: [
    { path: 'create-video', body: ticket() }, { path: 'refresh-upload', status: 403 },
  ] });
});

test('unauthorized API responses fail before creating a TUS session', async () => {
  for (const status of [401, 403]) {
    await scenario(async ({ createController, requests }) => {
      await assert.rejects(createController().start(), error => error.status === status);
      assert.equal(requests.length, 0);
    }, { apiSteps: [{ path: 'create-video', status }] });
  }
});

test('persisted URL association for another VideoId is rejected before any HEAD or refresh request', async () => {
  await scenario(async ({ createController, reload, storage, requests, apiCalls, file }) => {
    await assert.rejects(createController().start(), error => error.status === 503);
    const key = [...storage.keys()][0];
    const record = JSON.parse(storage.get(key));
    record.uploadFingerprint = `${record.fileFingerprint}:123:${OTHER_VIDEO}`;
    storage.set(key, JSON.stringify(record));
    await assert.rejects(reload().createBunnyUpload(file, 'Lesson title', CONTEXT).start(), /محاولة الاستكمال القديمة/);
    assert.equal(requests.length, 9);
    assert.equal(apiCalls.length, 1);
  }, { size: 3, steps: [create(), patch(0, { status: 503 }), ...Array.from({ length: 7 }, () => head(0, 3, { status: 503 }))] });
});

test('a page reload resumes only its pinned file/library/video URL after server reauthorization', async () => {
  await scenario(async ({ createController, reload, requests, apiCalls, file }) => {
    await assert.rejects(createController().start(), error => error.status === 503);
    await reload().createBunnyUpload(file, 'Lesson title', CONTEXT).start();
    assert.equal(apiCalls[1].url, '/api/bunny/refresh-upload');
    assert.equal(apiCalls[0].data.operationId, apiCalls[1].data.operationId);
    assert.equal(requests.filter(r => r.method === 'POST').length, 1);
    assert.equal(requests.at(-1).headers['Upload-Offset'], String(CHUNK));
    assert.equal(requests.at(-1).url, `${ENDPOINT}/one`);
  }, { steps: [create(), patch(CHUNK), patch(0, { status: 503 }),
    ...Array.from({ length: 7 }, () => head(0, CHUNK + 3, { status: 503 })), head(CHUNK), patch(CHUNK + 3)] });
});

test('switching accounts isolates persisted operations for the same course and file', async () => {
  await scenario(async ({ createController, apiCalls, storage }) => {
    await assert.rejects(createController({ userId: 'instructor-1' }).start(), /الاتصال/);
    await createController({ userId: 'instructor-2' }).start();
    assert.notEqual(apiCalls[0].data.operationId, apiCalls[1].data.operationId);
    assert.equal(storage.size, 2);
    assert.ok([...storage.keys()].some(key => key.startsWith('kq:bunny-upload:v2:instructor-1:')));
    assert.ok([...storage.keys()].some(key => key.startsWith('kq:bunny-upload:v2:instructor-2:')));
  }, { size: 3, steps: [create(), patch(3)], apiSteps: [
    { path: 'create-video', error: Error('response lost') },
    { path: 'create-video', body: ticket() }, { path: 'upload-status', body: ready() },
  ] });
});

test('a lost create response reuses the persisted operation UUID on manual retry', async () => {
  await scenario(async ({ createController, apiCalls }) => {
    const controller = createController();
    await assert.rejects(controller.start(), /الاتصال/);
    await controller.resume();
    assert.equal(apiCalls[0].data.operationId, apiCalls[1].data.operationId);
    assert.equal(apiCalls.filter(call => call.url.endsWith('create-video')).length, 2);
  }, { size: 3, steps: [create(), patch(3)], apiSteps: [
    { path: 'create-video', error: Error('response lost') },
    { path: 'create-video', body: ticket() }, { path: 'upload-status', body: ready() },
  ] });
});

test('duplicate start calls share one transfer; Ready remains available until application save succeeds', async () => {
  await scenario(async ({ createController, apiCalls, storage }) => {
    const controller = createController();
    const first = controller.start();
    assert.equal(controller.start(), first);
    const result = await first;
    assert.deepEqual(await controller.resume(), result);
    assert.equal(apiCalls.length, 2);
    assert.equal(storage.size, 1, 'Keep operation identity if application save fails');
    controller.complete();
    assert.equal(storage.size, 0);
  }, { size: 3, steps: [create(), patch(3)] });
});

test('pause aborts locally and resumes the SAME video/session through HEAD without deleting either resource', async () => {
  let enteredPatch;
  const waiting = new Promise(resolve => { enteredPatch = resolve; });
  await scenario(async ({ createController, BunnyUploadPaused, requests, states, aborted, apiCalls }) => {
    const controller = createController();
    const pending = controller.start();
    const rejected = assert.rejects(pending, error => error instanceof BunnyUploadPaused);
    await waiting;
    await controller.pause();
    await rejected;
    assert.equal(states.at(-1), 'Paused');
    await controller.resume();
    assert.ok(aborted.length);
    assert.deepEqual(requests.map(r => r.method), ['POST', 'PATCH', 'HEAD', 'PATCH']);
    assert.equal(apiCalls[1].url, '/api/bunny/refresh-upload');
    assert.equal(apiCalls[0].data.operationId, apiCalls[1].data.operationId);
    assert.ok(requests.every(r => r.method !== 'DELETE'));
  }, { size: 3, steps: [create(), patch(0, { block: enteredPatch }), head(0, 3), patch(3)] });
});

test('a video that fails encoding never returns an embeddable URL', async () => {
  await scenario(async ({ createController, states }) => {
    await assert.rejects(createController().start(), /فشلت معالجة/);
    assert.equal(states.at(-1), 'Failed');
    assert.equal(states.includes('Ready'), false);
  }, { size: 3, steps: [create(), patch(3)], apiSteps: [
    { path: 'create-video', body: ticket() },
    { path: 'upload-status', body: { state: 'failed', videoId: VIDEO, libraryId: '123' } },
  ] });
});

test('a recovered create operation already processing does not upload the video again', async () => {
  await scenario(async ({ createController, requests }) => {
    await createController().start();
    assert.equal(requests.length, 0);
  }, { apiSteps: [
    { path: 'create-video', body: { state: 'processing', videoId: VIDEO, libraryId: '123', resumeToken: 'scoped-ownership-proof' } },
    { path: 'upload-status', body: ready() },
  ] });
});

test('processing polling is bounded; a later resume checks readiness without retransferring the video', async () => {
  const timeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) => timeout(callback, delay === 5000 ? 0 : delay, ...args);
  try {
    const processing = { state: 'processing', videoId: VIDEO, libraryId: '123' };
    await scenario(async ({ createController, requests, apiCalls, states }) => {
      const controller = createController();
      await assert.rejects(controller.start(), /قيد المعالجة/);
      assert.equal(states.includes('Ready'), false);
      await controller.resume();
      assert.equal(states.at(-1), 'Ready');
      assert.equal(requests.filter(r => r.method === 'POST').length, 1);
      assert.equal(apiCalls.filter(call => call.url.endsWith('upload-status')).length, 121);
    }, { size: 3, steps: [create(), patch(3)], apiSteps: [
      { path: 'create-video', body: ticket() },
      ...Array.from({ length: 120 }, () => ({ path: 'upload-status', body: processing })),
      { path: 'refresh-upload', body: processing }, { path: 'upload-status', body: ready() },
    ] });
  } finally { globalThis.setTimeout = timeout; }
});

test('progress reports acknowledged bytes and total for the status line', async () => {
  const details = [];
  await scenario(async ({ createController }) => {
    await createController({ onProgress: (value, detail) => { if (detail) details.push(detail); } }).start();
    assert.ok(details.length > 0);
    assert.deepEqual({ sent: details.at(-1).sent, total: details.at(-1).total }, { sent: CHUNK + 3, total: CHUNK + 3 });
    assert.ok(details.every(d => Number.isFinite(d.bytesPerSecond) && d.bytesPerSecond >= 0));
  }, { steps: [create(), patch(CHUNK), patch(CHUNK + 3)] });
});

test('cancel stops locally, forgets the resumable state, never deletes anything; the next upload is a new operation', async () => {
  let enteredPatch;
  const waiting = new Promise(resolve => { enteredPatch = resolve; });
  await scenario(async ({ createController, BunnyUploadPaused, requests, apiCalls, storage, aborted }) => {
    const controller = createController();
    const rejected = assert.rejects(controller.start(), error => error instanceof BunnyUploadPaused);
    await waiting;
    await controller.cancel();
    await rejected;
    assert.ok(aborted.length, 'the running request is aborted locally');
    assert.equal(storage.size, 0, 'no resumable record is kept');
    assert.ok(requests.every(r => r.method !== 'DELETE'));
    assert.ok(apiCalls.every(call => !/delete|cancel/i.test(call.url)));
    // Uploading the same file again starts a NEW operation (it does not resume the cancelled one).
    await createController().start();
    const creates = apiCalls.filter(call => call.url === '/api/bunny/create-video');
    assert.equal(creates.length, 2);
    assert.notEqual(creates[0].data.operationId, creates[1].data.operationId);
  }, { size: 3, steps: [create(), patch(0, { block: enteredPatch }), create('/tusupload/two'), patch(3)],
    apiSteps: [{ path: 'create-video' }, { path: 'create-video' }, { path: 'upload-status' }] });
});

test('a TUS endpoint other than Bunny named by the server is refused before any byte is sent', async () => {
  await scenario(async ({ createController, requests, BunnyUploadError }) => {
    await assert.rejects(createController().start(), error => error instanceof BunnyUploadError);
    assert.equal(requests.length, 0);
  }, { steps: [], apiSteps: [{ path: 'create-video', body: ticket({ tusEndpoint: 'https://evil.test/tusupload' }) }] });
  // Bunny's own endpoint, named explicitly, works as before.
  await scenario(async ({ createController, requests }) => {
    await createController().start();
    assert.equal(requests[0].url, ENDPOINT);
  }, { steps: [create(), patch(CHUNK), patch(CHUNK + 3)], apiSteps: [{ path: 'create-video', body: ticket({ tusEndpoint: ENDPOINT }) }, { path: 'upload-status' }] });
});

test('browser responses lose their status on abort: an expired session (PATCH 404) still restarts once for the same video', async () => {
  // Regression: the status was read after aborting the request, so in browsers 404 looked like a network error
  // and the session never recovered (every retry hit the same dead resource).
  await scenario(async ({ createController, requests, apiCalls }) => {
    await createController().start();
    assert.deepEqual(requests.map(r => r.method), ['POST', 'PATCH', 'PATCH', 'POST', 'PATCH', 'PATCH']);
    assert.equal(requests[4].url, `${ENDPOINT}/two`);
    assert.equal(apiCalls.filter(call => call.url.endsWith('create-video')).length, 1);
    assert.equal(apiCalls[1].url, '/api/bunny/refresh-upload');
  }, { steps: [create(), patch(CHUNK), patch(0, { status: 404, xhrLike: true }), create('/tusupload/two'), patch(CHUNK), patch(CHUNK + 3)] });
  // A refused signature keeps its status in the error the user sees.
  await scenario(async ({ createController }) => {
    await assert.rejects(createController().start(), error => error.status === 401 && error.method === 'PATCH' && /401/.test(error.message));
  }, { steps: [create(), patch(0, { status: 401, xhrLike: true })] });
});

// ---------------- Bunny Upload V3 ----------------
const OPERATION = '0f0f0f0f-1111-4222-8333-444444444444';

test('V3: a browser that lost its record resumes the session the server knows (HEAD on the same URL, no new video)', async () => {
  await scenario(async ({ createController, requests, apiCalls, sideCalls }) => {
    await createController().start();
    assert.equal(sideCalls[0].url, '/api/bunny/find-upload');
    assert.match(sideCalls[0].data.fingerprint, /^[a-f0-9]{64}$/);
    assert.equal(sideCalls[0].data.size, CHUNK + 3);
    assert.equal(apiCalls.filter(c => c.url.endsWith('create-video')).length, 0, 'no second video');
    assert.equal(apiCalls[0].url, '/api/bunny/refresh-upload');
    assert.equal(apiCalls[0].data.operationId, OPERATION);
    assert.deepEqual(requests.map(r => r.method), ['HEAD', 'PATCH']);
    assert.ok(requests.every(r => r.url === `${ENDPOINT}/one`));
  }, {
    found: { found: true, operationId: OPERATION, videoId: VIDEO, libraryId: '123', resumeToken: 'scoped-ownership-proof',
      uploadUrl: `${ENDPOINT}/one`, sessionExpireTime: Math.floor(Date.now() / 1000) + 3600, transferred: false },
    steps: [head(CHUNK), patch(CHUNK + 3)],
    apiSteps: [{ path: 'refresh-upload', body: ticket() }, { path: 'upload-status', body: ready() }],
  });
});

test('V3: a recovered upload that Bunny already received only waits for readiness', async () => {
  await scenario(async ({ createController, requests, apiCalls }) => {
    await createController().start();
    assert.equal(requests.length, 0);
    assert.deepEqual(apiCalls.map(c => c.url), ['/api/bunny/refresh-upload', '/api/bunny/upload-status']);
  }, {
    found: { found: true, operationId: OPERATION, videoId: VIDEO, libraryId: '123', resumeToken: 'scoped-ownership-proof', transferred: true },
    apiSteps: [{ path: 'refresh-upload', body: { state: 'processing', phase: 'processing', videoId: VIDEO, libraryId: '123' } }, { path: 'upload-status', body: ready() }],
  });
});

test('V3: a recovery record on a foreign host never receives credentials', async () => {
  await scenario(async ({ createController, requests }) => {
    await createController().start();
    assert.equal(requests[0].method, 'POST', 'a new session for the SAME video, not the foreign URL');
    assert.equal(requests[0].url, ENDPOINT);
    assert.ok(requests.every(r => !r.url.includes('evil')));
  }, {
    found: { found: true, operationId: OPERATION, videoId: VIDEO, libraryId: '123', resumeToken: 'scoped-ownership-proof',
      uploadUrl: 'https://evil.test/tusupload/one', sessionExpireTime: Math.floor(Date.now() / 1000) + 3600 },
    steps: [create(), patch(CHUNK), patch(CHUNK + 3)],
    apiSteps: [{ path: 'refresh-upload', body: ticket() }, { path: 'upload-status', body: ready() }],
  });
});

test('V3: when tus retries are spent on a dropped connection, the upload waits for the network and resumes the SAME session', async () => {
  const timeout = globalThis.setTimeout;
  // The network wait for the first resume is 3.2-4.8 s; run it at once (other timers keep their delay).
  globalThis.setTimeout = (callback, delay, ...args) => timeout(callback, delay >= 3000 && delay < 5000 ? 0 : delay, ...args);
  try {
    await scenario(async ({ createController, requests, states, apiCalls }) => {
      await createController().start();
      assert.ok(states.includes('Offline'));
      assert.equal(requests.filter(r => r.method === 'POST').length, 1);
      assert.ok(requests.slice(1).every(r => r.url === `${ENDPOINT}/one`));
      assert.equal(apiCalls.filter(c => c.url.endsWith('create-video')).length, 1);
      assert.equal(states.at(-1), 'Ready');
    }, { size: 3, steps: [create(), patch(0, { error: Error('offline') }),
      ...Array.from({ length: 7 }, () => ({ method: 'HEAD', error: Error('offline') })), head(0, 3), patch(3)] });
  } finally { globalThis.setTimeout = timeout; }
});

test('V3: failures carry a diagnostic id with the operation and a stable code', async () => {
  await scenario(async ({ createController }) => {
    await assert.rejects(createController().start(), error => error.code === 'signature_refused'
      && /^KQ-UP-[0-9a-f]{8}-signature_refused$/.test(error.diagnostic));
  }, { steps: [create(), patch(0, { status: 401, xhrLike: true })] });
  await scenario(async ({ createController }) => {
    await assert.rejects(createController().start(), error => error.code === 'processing_failed');
  }, { size: 3, steps: [create(), patch(3)], apiSteps: [{ path: 'create-video', body: ticket() }, { path: 'upload-status', body: { state: 'failed', videoId: VIDEO, libraryId: '123' } }] });
  // The server's precise message is shown for known codes (e.g. an uncertain create).
  await scenario(async ({ createController }) => {
    await assert.rejects(createController().start(), error => error.code === 'create_uncertain' && /لم تُحسم/.test(error.message));
  }, { apiSteps: [{ path: 'create-video', status: 409, body: { error: 'نتيجة إنشاء الفيديو لم تُحسم بعد', code: 'create_uncertain' } }] });
});

test('V3: the lesson link goes with create; progress reports carry the session but never the signature or file bytes', async () => {
  await scenario(async ({ createController, apiCalls, sideCalls }) => {
    await createController({ link: { kind: 'lesson-update', lessonId: 'lesson-1' } }).start();
    assert.deepEqual(apiCalls[0].data.link, { kind: 'lesson-update', lessonId: 'lesson-1' });
    const reports = sideCalls.filter(c => c.url === '/api/bunny/upload-report');
    assert.ok(reports.some(r => r.data.uploadUrl === `${ENDPOINT}/one`));
    assert.ok(reports.some(r => r.data.transferred === true && r.data.offset === CHUNK + 3));
    assert.ok(reports.every(r => !('signature' in r.data) && !JSON.stringify(r.data).includes('a'.repeat(64))));
  }, { steps: [create(), patch(CHUNK), patch(CHUNK + 3)] });
});
