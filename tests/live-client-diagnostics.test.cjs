/* eslint-disable @typescript-eslint/no-require-imports */
// Browser-side live diagnostics: in-app browser detection, support verdicts (no VPN claims), external-open
// links, redacted event log, stage summary, and the sanitised server log endpoint.
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTs } = require('./load-ts.cjs');

const diag = loadTs('../src/lib/live-client-diagnostics.ts');
const { detectBrowser, supportVerdict, externalOpenUrl, DiagnosticsLog, summarizeStage } = diag;

const UA = {
  chromeAndroid: 'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  facebookAndroid: 'Mozilla/5.0 (Linux; Android 13; Pixel 7 Build/TQ3A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/450.0.0.0;]',
  instagramIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 330.0.0.0 (iPhone14,5; iOS 17_5)',
  genericWebView: 'Mozilla/5.0 (Linux; Android 12; M2101K6G; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36',
  safariIos: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
  samsung: 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36',
};
const full = { hasPeerConnection: true, hasGetUserMedia: true, secureContext: true };

test('detects in-app and embedded browsers vs real browsers', () => {
  assert.deepEqual(detectBrowser(UA.chromeAndroid), { os: 'android', inApp: null, webview: false, family: 'Chrome' });
  assert.equal(detectBrowser(UA.facebookAndroid).inApp, 'Facebook');
  assert.equal(detectBrowser(UA.facebookAndroid).webview, true);
  assert.equal(detectBrowser(UA.instagramIos).inApp, 'Instagram');
  assert.equal(detectBrowser(UA.instagramIos).os, 'ios');
  assert.deepEqual(detectBrowser(UA.genericWebView), { os: 'android', inApp: null, webview: true, family: 'Chrome' });
  assert.equal(detectBrowser(UA.safariIos).family, 'Safari');
  assert.equal(detectBrowser(UA.samsung).family, 'Samsung Internet');
});

test('support verdict: blocked only when an API is really missing; in-app browsers are warned, never blamed on VPN', () => {
  assert.equal(supportVerdict(detectBrowser(UA.chromeAndroid), full, 'host').level, 'ok');
  const inApp = supportVerdict(detectBrowser(UA.facebookAndroid), full, 'host');
  assert.equal(inApp.level, 'warn');
  assert.match(inApp.reason, /Facebook/);
  assert.match(inApp.reason, /Chrome/);
  assert.equal(supportVerdict(detectBrowser(UA.instagramIos), full, 'student').reason.includes('Safari'), true);
  assert.equal(supportVerdict(detectBrowser(UA.genericWebView), { ...full, hasGetUserMedia: false }, 'host').level, 'blocked');
  assert.equal(supportVerdict(detectBrowser(UA.genericWebView), { ...full, hasGetUserMedia: false }, 'student').level, 'warn', 'students only watch');
  assert.equal(supportVerdict(detectBrowser(UA.chromeAndroid), { ...full, hasPeerConnection: false }, 'student').level, 'blocked');
  assert.equal(supportVerdict(detectBrowser(UA.chromeAndroid), { ...full, secureContext: false }, 'student').level, 'blocked');
  for (const ua of Object.values(UA)) for (const role of ['host', 'student']) {
    for (const env of [full, { ...full, hasGetUserMedia: false }, { ...full, hasPeerConnection: false }]) {
      assert.doesNotMatch(supportVerdict(detectBrowser(ua), env, role).reason, /VPN|في بي إن/i);
    }
  }
});

test('external open: Android gets a Chrome intent with the same https page; iOS and http get none', () => {
  const href = 'https://academy.example/live/studio/abc123?x=1';
  const url = externalOpenUrl(href, detectBrowser(UA.facebookAndroid));
  assert.equal(url, `intent://academy.example/live/studio/abc123?x=1#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(href)};end`);
  assert.equal(externalOpenUrl(href, detectBrowser(UA.instagramIos)), null);
  assert.equal(externalOpenUrl('http://academy.example/live', detectBrowser(UA.chromeAndroid)), null);
  assert.equal(externalOpenUrl('javascript:alert(1)', detectBrowser(UA.chromeAndroid)), null);
});

test('event log: redacts tokens, caps size, survives malformed storage', () => {
  const log = new DiagnosticsLog(3, () => 42);
  log.add({ type: 'connect-failed', detail: { detail: 'wss://lk/rtc?access_token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9xx.c2lnbmF0dXJl', kind: 'signal', n: 3, skip: undefined } });
  const [e] = log.list();
  assert.equal(e.detail.detail, 'wss://lk/rtc?access_token=[redacted]');
  assert.ok(!('skip' in e.detail));
  for (let i = 0; i < 5; i++) log.add({ type: `e${i}` });
  assert.deepEqual(log.list().map(x => x.type), ['e2', 'e3', 'e4']);
  const copy = new DiagnosticsLog(3);
  copy.restore(log.serialize());
  assert.equal(copy.list().length, 3);
  copy.restore('{not json'); assert.equal(copy.list().length, 3);
  copy.restore(JSON.stringify([{ nope: 1 }, { type: 'ok', at: 1 }]));
  assert.deepEqual(copy.list().map(x => x.type), ['ok']);
});

test('stage summary separates token, WebSocket, ICE/WebRTC, browser-closed and app-closed', () => {
  const ev = (type, detail) => ({ at: 0, type, detail });
  assert.match(summarizeStage([ev('token-failed', { kind: 'token' })]), /إذن الدخول/);
  assert.match(summarizeStage([ev('connect-failed', { kind: 'signal' })]), /WebSocket/);
  assert.match(summarizeStage([ev('connect-failed', { kind: 'webrtc' })]), /ICE\/WebRTC/);
  assert.match(summarizeStage([ev('connected'), ev('disconnected', { reason: 'CLIENT_INITIATED', intentional: null })]), /أغلق المتصفح/);
  assert.match(summarizeStage([ev('connected'), ev('disconnected', { reason: 'CLIENT_INITIATED', intentional: 'leave' })]), /عمداً من التطبيق/);
  assert.match(summarizeStage([ev('connected'), ev('media-error', { name: 'NotAllowedError' })]), /الكاميرا أو الميكروفون/);
  assert.match(summarizeStage([]), /لا توجد محاولة/);
});

// ------------------------------------------------------------------ server endpoint

class RequestUserError extends Error { constructor(status, message = 'denied') { super(message); this.status = status; } }

function route(actor = { id: 'user-1', role: 'STUDENT' }) {
  const rate = loadTs('../src/lib/rate-limit.ts');
  rate.resetRateLimits();
  return loadTs('../src/app/api/live/diagnostics/client/route.ts', {
    '@/lib/rate-limit': rate,
    '@/lib/request-user': { RequestUserError, requireRequestUser: async () => { if (!actor) throw new RequestUserError(401, 'يرجى تسجيل الدخول'); return actor; } },
  });
}

async function post(mod, body) {
  const lines = [];
  const warn = console.warn;
  console.warn = (...a) => lines.push(a.join(' '));
  try {
    const res = await mod.POST(new Request('https://academy.test/api/live/diagnostics/client', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }));
    return { res, lines };
  } finally { console.warn = warn; }
}

test('client report endpoint: requires sign-in, logs one sanitised line, stores nothing sensitive', async () => {
  assert.equal((await post(route(null), {})).res.status, 401);
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyLTEifQxx.c2lnbmF0dXJlLXZhbHVl';
  const { res, lines } = await post(route(), {
    page: '/live/studio/abc', role: 'host', verdict: 'warn', online: true, visibility: 'visible', camera: 'denied', microphone: 'granted',
    browser: { os: 'android', inApp: 'Facebook', webview: true, family: 'Chrome', evil: { nested: 1 } },
    lastFailure: { kind: 'signal', detail: `token=${jwt}` },
    events: [{ at: 1, type: 'connect-failed', detail: { kind: 'signal', detail: `wss://x/rtc?access_token=${jwt}` } }, { at: 2 }],
  });
  assert.equal(res.status, 200);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[live-client-diag\] /);
  assert.ok(!lines[0].includes(jwt), 'JWT redacted again on the server');
  const logged = JSON.parse(lines[0].replace('[live-client-diag] ', ''));
  assert.equal(logged.user, 'user-1');
  assert.equal(logged.role, 'host');
  assert.equal(logged.browser.inApp, 'Facebook');
  assert.equal(logged.browser.evil, null, 'nested objects are flattened away');
  assert.equal(logged.events.length, 1, 'malformed events dropped');
});

test('client report endpoint: rejects oversized / malformed bodies and rate-limits per user', async () => {
  const mod = route();
  assert.equal((await post(mod, 'x'.repeat(30_000))).res.status, 413);
  assert.equal((await post(mod, '{bad')).res.status, 400);
  let limited = 0;
  for (let i = 0; i < 12; i++) if ((await post(mod, { events: [] })).res.status === 429) limited += 1;
  assert.ok(limited > 0);
});
