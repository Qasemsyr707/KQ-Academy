/* eslint-disable @typescript-eslint/no-require-imports */
// LiveKit connection lifecycle: intentional vs unintended CLIENT_INITIATED, controlled reconnects with a fresh
// token, single flight, unmount / room switch without loops, duplicate identity, stale rooms, pause when hidden.
const assert = require('node:assert/strict');
const test = require('node:test');
const lk = require('livekit-client');
const { loadTs } = require('./load-ts.cjs');
const {
  LiveConnectionController, LiveTokenError, classifyConnectError, failureFromDisconnect, backoffDelay, redact, DEFAULT_POLICY,
} = loadTs('../src/lib/live-connection.ts');

const { DisconnectReason: R, ConnectionError } = lk;
const flush = () => new Promise(resolve => setImmediate(resolve));

/** Mimics livekit-client's Room for the parts the controller uses, including disconnect() during connect. */
class FakeRoom {
  constructor() { this.handlers = new Map(); this.state = 'disconnected'; this.connectCalls = []; this.disconnects = 0; this.pending = null; }
  on(e, fn) { if (!this.handlers.has(e)) this.handlers.set(e, new Set()); this.handlers.get(e).add(fn); return this; }
  off(e, fn) { this.handlers.get(e)?.delete(fn); return this; }
  emit(e, ...args) { for (const fn of [...(this.handlers.get(e) ?? [])]) fn(...args); }
  connect(url, token) {
    this.connectCalls.push({ url, token });
    this.state = 'connecting';
    return new Promise((resolve, reject) => { this.pending = { resolve, reject }; });
  }
  async disconnect() {
    this.disconnects += 1;
    if (this.state === 'connecting') {
      // Exactly what Room.disconnect() does while connecting (livekit-client 2.19).
      this.pending.reject(ConnectionError.cancelled('Client initiated disconnect'));
      this.state = 'disconnected';
      this.emit(lk.RoomEvent.Disconnected, R.CLIENT_INITIATED);
    } else if (this.state !== 'disconnected') {
      this.state = 'disconnected';
      this.emit(lk.RoomEvent.Disconnected, R.CLIENT_INITIATED);
    }
  }
  // ---- test controls
  succeed() { this.state = 'connected'; this.pending.resolve(); }
  failConnect(error, reason = lk.DisconnectReason.UNKNOWN_REASON) { this.state = 'disconnected'; this.emit(lk.RoomEvent.Disconnected, reason); this.pending.reject(error); }
  drop(reason) { this.state = 'disconnected'; this.emit(lk.RoomEvent.Disconnected, reason); }
  listenerCount() { let n = 0; for (const s of this.handlers.values()) n += s.size; return n; }
}

function harness({ tokens, hidden = false, online = true, policy } = {}) {
  const rooms = [];
  const timers = [];
  const events = [];
  const connected = [];
  let fetches = 0;
  let tokenImpl = tokens ?? (async () => ({ token: `tok-${fetches}`, serverUrl: 'wss://lk.example' }));
  const env = { hidden, online };
  const c = new LiveConnectionController({
    fetchToken: async (signal) => { fetches += 1; return tokenImpl(signal, fetches); },
    createRoom: () => { const r = new FakeRoom(); rooms.push(r); return r; },
    isHidden: () => env.hidden,
    isOnline: () => env.online,
    onConnected: (room, info) => connected.push(info),
    log: e => events.push(e),
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: t => { t.cleared = true; },
    random: () => 0.5,
    now: () => 1_000,
    policy,
  });
  const snaps = [];
  c.subscribe(s => snaps.push(s));
  return {
    c, rooms, timers, events, connected, snaps, env,
    get fetches() { return fetches; },
    setTokens(fn) { tokenImpl = fn; },
    pendingTimers: () => timers.filter(t => !t.cleared && !t.fired),
    async fire() { const t = timers.find(x => !x.cleared && !x.fired); assert.ok(t, 'a retry timer is pending'); t.fired = true; t.fn(); await flush(); return t; },
    get s() { return c.snapshot; },
  };
}

async function connectedHarness(opts) {
  const h = harness(opts);
  h.c.start();
  await flush();
  h.rooms.at(-1).succeed();
  await flush();
  assert.equal(h.s.status, 'connected');
  return h;
}

test('connects with a freshly fetched token and reports the first connection', async () => {
  const h = await connectedHarness();
  assert.equal(h.fetches, 1);
  assert.equal(h.rooms.length, 1);
  assert.deepEqual(h.rooms[0].connectCalls, [{ url: 'wss://lk.example', token: 'tok-1' }]);
  assert.deepEqual(h.connected, [{ first: true }]);
  assert.equal(h.s.room, h.rooms[0]);
  assert.equal(h.s.failure, null);
});

test('single flight: repeated start / retryNow while connecting never opens a second connection', async () => {
  const h = harness();
  h.c.start(); h.c.start(); h.c.retryNow();
  await flush();
  h.c.start(); h.c.retryNow();
  await flush();
  assert.equal(h.fetches, 1);
  assert.equal(h.rooms.length, 1);
  h.rooms[0].succeed(); await flush();
  h.c.start(); h.c.retryNow();
  await flush();
  assert.equal(h.fetches, 1, 'no reconnect while connected');
  assert.equal(h.rooms.length, 1);
});

test('unmount while connecting: the "Client initiated disconnect" rejection is ignored, nothing retries', async () => {
  const h = harness();
  h.c.start();
  await flush();
  const room = h.rooms[0];
  h.c.stop('unmount');
  await flush();
  assert.equal(room.disconnects, 1);
  assert.equal(h.s.status, 'closed');
  assert.equal(h.s.closedBy, 'unmount');
  assert.equal(h.s.failure, null, 'the aborted attempt is not shown as an error');
  assert.equal(h.pendingTimers().length, 0, 'no reconnect loop after unmount');
  assert.equal(h.fetches, 1);
  assert.ok(h.events.some(e => e.type === 'stale-attempt-ignored' && /Client initiated disconnect/.test(e.detail.error)));
  assert.ok(h.events.some(e => e.type === 'disconnected' && e.detail.reason === 'CLIENT_INITIATED' && e.detail.intentional === 'unmount'));
  assert.equal(room.listenerCount(), 0, 'listeners of a closed room are removed');
});

test('stop during the token request: no Room is created and no retry is scheduled', async () => {
  let release;
  const h = harness({ tokens: () => new Promise(resolve => { release = resolve; }) });
  h.c.start();
  await flush();
  h.c.stop('switch-room');
  release({ token: 't', serverUrl: 'wss://lk.example' });
  await flush();
  assert.equal(h.rooms.length, 0);
  assert.equal(h.s.status, 'closed');
  assert.equal(h.pendingTimers().length, 0);
});

test('an UNREQUESTED CLIENT_INITIATED (pagehide/freeze) is retried with a new token and a new Room', async () => {
  const h = await connectedHarness();
  h.rooms[0].drop(R.CLIENT_INITIATED);
  await flush();
  assert.equal(h.s.status, 'waiting');
  assert.equal(h.s.failure.kind, 'page-lifecycle');
  assert.equal(h.s.room, null);
  const t = await h.fire();
  assert.equal(t.ms, backoffDelay(1, DEFAULT_POLICY, () => 0.5));
  assert.equal(h.fetches, 2, 'a fresh token for the new attempt');
  assert.equal(h.rooms.length, 2);
  assert.equal(h.rooms[1].connectCalls[0].token, 'tok-2');
  h.rooms[1].succeed(); await flush();
  assert.equal(h.s.status, 'connected');
  assert.equal(h.s.retry, 0);
  assert.deepEqual(h.connected, [{ first: true }, { first: false }]);
});

test('an intentional leave is never retried', async () => {
  const h = await connectedHarness();
  h.c.stop('leave');
  await flush();
  assert.equal(h.s.status, 'closed');
  assert.equal(h.s.closedBy, 'leave');
  assert.equal(h.pendingTimers().length, 0);
  assert.equal(h.fetches, 1);
});

test('while the page is hidden, retries pause and resume when it becomes visible again', async () => {
  const h = await connectedHarness();
  h.env.hidden = true; h.c.setHidden(true);
  h.rooms[0].drop(R.CLIENT_INITIATED); // Android froze the backgrounded tab
  await flush();
  assert.equal(h.s.status, 'waiting');
  assert.equal(h.s.paused, 'hidden');
  assert.equal(h.pendingTimers().length, 0, 'no throttled background attempt');
  h.env.hidden = false; h.c.setHidden(false);
  await flush();
  assert.equal(h.fetches, 2);
  assert.equal(h.s.status, 'connecting');
});

test('a pending retry timer is cancelled when the page goes to the background', async () => {
  const h = await connectedHarness();
  h.rooms[0].drop(R.SIGNAL_CLOSE);
  await flush();
  assert.equal(h.pendingTimers().length, 1);
  h.env.hidden = true; h.c.setHidden(true);
  assert.equal(h.pendingTimers().length, 0);
  assert.equal(h.s.paused, 'hidden');
  h.env.hidden = false; h.c.setHidden(false);
  await flush();
  assert.equal(h.fetches, 2);
});

test('offline: waits for the network, then reconnects once', async () => {
  const h = await connectedHarness();
  h.env.online = false; h.c.setOnline(false);
  h.rooms[0].drop(R.SIGNAL_CLOSE);
  await flush();
  assert.equal(h.s.paused, 'offline');
  assert.equal(h.pendingTimers().length, 0);
  h.env.online = true; h.c.setOnline(true); h.c.setOnline(true);
  await flush();
  assert.equal(h.fetches, 2);
  assert.equal(h.rooms.length, 2);
});

test('exponential backoff with a cap, then a manual retry after the budget is used up', async () => {
  const h = harness({ policy: { maxRetries: 4, baseMs: 1000, maxMs: 5000 } });
  h.c.start();
  await flush();
  const delays = [];
  for (let i = 0; i < 5; i++) {
    h.rooms.at(-1).failConnect(ConnectionError.serverUnreachable('could not establish signal connection'));
    await flush();
    if (i < 4) delays.push((await h.fire()).ms);
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 5000]);
  assert.equal(h.s.status, 'failed');
  assert.equal(h.s.failure.kind, 'signal');
  assert.equal(h.pendingTimers().length, 0);
  assert.equal(h.fetches, 5);
  h.c.retryNow();
  await flush();
  assert.equal(h.fetches, 6);
  assert.equal(h.s.retry, 0);
});

test('backoffDelay: grows, is capped and jittered within ±25 %', () => {
  const p = { baseMs: 1000, maxMs: 15_000, maxRetries: 6 };
  assert.equal(backoffDelay(1, p, () => 0.5), 1000);
  assert.equal(backoffDelay(3, p, () => 0.5), 4000);
  assert.equal(backoffDelay(9, p, () => 0.5), 15_000);
  assert.equal(backoffDelay(1, p, () => 0), 750);
  assert.equal(backoffDelay(1, p, () => 1), 1250);
});

test('duplicate identity: shown as such, never auto-retried (no ping-pong between two devices)', async () => {
  const h = await connectedHarness();
  h.rooms[0].drop(R.DUPLICATE_IDENTITY);
  await flush();
  assert.equal(h.s.status, 'failed');
  assert.equal(h.s.failure.kind, 'duplicate');
  assert.equal(h.s.failure.retryable, false);
  assert.equal(h.pendingTimers().length, 0);
  assert.equal(h.fetches, 1);
  h.c.retryNow(); // "use this device"
  await flush();
  assert.equal(h.fetches, 2);
});

test('duplicate identity during the join is terminal too', async () => {
  const h = harness();
  h.c.start(); await flush();
  h.rooms[0].failConnect(ConnectionError.leaveRequest('duplicate', R.DUPLICATE_IDENTITY), R.DUPLICATE_IDENTITY);
  await flush();
  assert.equal(h.s.failure.kind, 'duplicate');
  assert.equal(h.pendingTimers().length, 0);
});

test('removed by host / room deleted are terminal; ending the class turns any disconnect into a clean close', async () => {
  for (const [reason, kind] of [[R.PARTICIPANT_REMOVED, 'removed'], [R.ROOM_DELETED, 'ended'], [R.ROOM_CLOSED, 'ended']]) {
    const h = await connectedHarness();
    h.rooms[0].drop(reason); await flush();
    assert.equal(h.s.status, 'failed'); assert.equal(h.s.failure.kind, kind); assert.equal(h.pendingTimers().length, 0);
  }
  const h = await connectedHarness();
  h.c.markEnding(true);
  h.rooms[0].drop(R.SIGNAL_CLOSE); await flush();
  assert.equal(h.s.status, 'closed');
  assert.equal(h.s.closedBy, 'end-class');
  assert.equal(h.pendingTimers().length, 0);
});

test('token failures: refused (403) is terminal with the server message; 503 and network errors are retried', async () => {
  const denied = harness({ tokens: async () => { throw new LiveTokenError(403, 'هذه الجلسة متاحة للمشتركين فقط'); } });
  denied.c.start(); await flush();
  assert.equal(denied.s.status, 'failed');
  assert.equal(denied.s.failure.kind, 'token-denied');
  assert.equal(denied.s.failure.status, 403);
  assert.equal(denied.s.failure.message, 'هذه الجلسة متاحة للمشتركين فقط');
  assert.equal(denied.rooms.length, 0);

  const down = harness({ tokens: async () => { throw new LiveTokenError(503, ''); } });
  down.c.start(); await flush();
  assert.equal(down.s.status, 'waiting');
  assert.equal(down.s.failure.kind, 'token');

  const network = harness({ tokens: async () => { throw new TypeError('Failed to fetch'); } });
  network.c.start(); await flush();
  assert.equal(network.s.failure.kind, 'token');
  assert.equal(network.s.failure.retryable, true);
});

test('a late event from an old Room never touches the current connection', async () => {
  const h = await connectedHarness();
  const old = h.rooms[0];
  old.drop(R.SIGNAL_CLOSE); await flush();
  await h.fire();
  h.rooms[1].succeed(); await flush();
  old.emit(lk.RoomEvent.Disconnected, R.DUPLICATE_IDENTITY);
  old.emit(lk.RoomEvent.Reconnecting);
  await flush();
  assert.equal(h.s.status, 'connected');
  assert.equal(h.s.room, h.rooms[1]);
  assert.equal(h.s.failure, null);
});

test("the SDK's own resume (Reconnecting → Reconnected) keeps the same Room and fetches no token", async () => {
  const h = await connectedHarness();
  h.rooms[0].emit(lk.RoomEvent.Reconnecting); await flush();
  assert.equal(h.s.status, 'reconnecting');
  h.rooms[0].emit(lk.RoomEvent.SignalReconnecting); await flush();
  h.rooms[0].emit(lk.RoomEvent.Reconnected); await flush();
  assert.equal(h.s.status, 'connected');
  assert.equal(h.rooms.length, 1);
  assert.equal(h.fetches, 1);
});

test('switching rooms (stop + new controller) leaves no loop behind', async () => {
  const main = await connectedHarness();
  main.c.stop('switch-room'); await flush();
  const group = await connectedHarness();
  group.c.stop('switch-room'); await flush();
  const back = await connectedHarness();
  for (const h of [main, group]) {
    assert.equal(h.pendingTimers().length, 0);
    assert.equal(h.fetches, 1);
    assert.equal(h.s.status, 'closed');
  }
  assert.equal(back.s.status, 'connected');
});

test('a connect that resolves after the controller was stopped is closed at once', async () => {
  const h = harness();
  h.c.start(); await flush();
  const room = h.rooms[0];
  h.c.stop('unmount');
  // The SDK may already be past the abort point and still resolve.
  room.state = 'connecting';
  room.pending.resolve(); await flush();
  assert.equal(h.s.status, 'closed');
  assert.equal(h.connected.length, 0, 'onConnected is never called for a closed attempt');
});

test('classifies failures by stage: signal, ICE/WebRTC, unsupported, rejected token at LiveKit', () => {
  assert.equal(classifyConnectError(ConnectionError.serverUnreachable('could not establish signal connection', 0)).kind, 'signal');
  assert.equal(classifyConnectError(ConnectionError.websocket('websocket closed', 1006)).kind, 'signal');
  assert.equal(classifyConnectError(ConnectionError.timeout('connection timed out')).kind, 'signal');
  assert.equal(classifyConnectError(ConnectionError.internal('could not establish pc connection')).kind, 'webrtc');
  const notAllowed = classifyConnectError(ConnectionError.notAllowed('invalid token: token is expired', 401));
  assert.equal(notAllowed.kind, 'signal');
  assert.equal(notAllowed.retryable, true, 'a new token is fetched next time');
  assert.equal(classifyConnectError(new Error("LiveKit doesn't seem to be supported on this browser.")).kind, 'unsupported');
  assert.equal(classifyConnectError(ConnectionError.cancelled('Connection attempt aborted')).kind, 'page-lifecycle');
  assert.equal(failureFromDisconnect(R.CLIENT_INITIATED).kind, 'page-lifecycle');
  assert.equal(failureFromDisconnect(R.MEDIA_FAILURE).kind, 'webrtc');
  assert.equal(failureFromDisconnect(undefined).kind, 'unknown');
});

test('no token or secret ever reaches a failure detail or the event log', async () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEiLCJ2aWRlbyI6e319.c2lnbmF0dXJlLXZhbHVlLWxvbmc';
  assert.equal(redact(`GET /rtc?access_token=${jwt}&auto=1`), 'GET /rtc?access_token=[redacted]&auto=1');
  assert.equal(redact(`bad ${jwt} here`), 'bad [jwt] here');
  assert.ok(!redact('Authorization: Bearer abc.def.ghi').includes('abc.def.ghi'));
  assert.equal(redact('sent Bearer abc.def.ghi'), 'sent Bearer [redacted]');
  assert.match(redact('api_secret=s3cr3t, apiKey: "k1"'), /api_secret=\[redacted\], apiKey: "\[redacted\]/);
  const h = harness();
  h.c.start(); await flush();
  h.rooms[0].failConnect(ConnectionError.serverUnreachable(`could not establish signal connection to wss://lk/rtc?access_token=${jwt}`));
  await flush();
  assert.ok(!JSON.stringify(h.s.failure).includes(jwt));
  assert.ok(!JSON.stringify(h.events).includes(jwt));
  assert.ok(!JSON.stringify(h.events).includes('tok-1'), 'the issued token is never logged');
});

test('mirrors the real livekit-client enums (no drift between the SDK and the classifier)', () => {
  assert.equal(R.CLIENT_INITIATED, 1);
  assert.equal(R[R.CLIENT_INITIATED], 'CLIENT_INITIATED');
  assert.equal(lk.ConnectionErrorReason.Cancelled, 3);
  assert.equal(lk.RoomEvent.Disconnected, 'disconnected');
});

test('SDK contract: livekit-client itself disconnects with CLIENT_INITIATED on pagehide/beforeunload/freeze', () => {
  // The root cause: CLIENT_INITIATED is also produced by the SDK's own page-lifecycle handlers, so it cannot
  // be read as "the person left". If a livekit-client upgrade changes this, this test says so.
  const fs = require('node:fs');
  const src = fs.readFileSync(require.resolve('livekit-client').replace(/livekit-client\.[^\/]+$/, 'livekit-client.esm.mjs'), 'utf8');
  assert.match(src, /addEventListener\('freeze', this\.onPageLeave\)/);
  assert.match(src, /addEventListener\('pagehide', this\.onPageLeave\)/);
  assert.match(src, /this\.onPageLeave = \(\) => __awaiter\(this, void 0, void 0, function\* \(\) \{\s*this\.log\.info\('Page leave detected, disconnecting'\);\s*yield this\.disconnect\(\);/);
  assert.match(src, /ConnectionError\.cancelled\('Client initiated disconnect'\)/);
  assert.match(src, /handleDisconnect\(stopTracks, DisconnectReason\.CLIENT_INITIATED\)/);
});

test('a real livekit-client Room failing to connect is classified (no browser WebRTC here => unsupported)', async () => {
  const room = new lk.Room();
  const error = await room.connect('wss://127.0.0.1:9', 'not-a-token').then(() => null, e => e);
  assert.ok(error);
  assert.equal(classifyConnectError(error).kind, 'unsupported');
  await room.disconnect();
});
