/* eslint-disable @typescript-eslint/no-require-imports */
// LiveKit webhook: signature required, join enforcement, retry-safe failures.
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTs } = require('./load-ts.cjs');

function harness({ verify = true, enforceError = null, egressError = null } = {}) {
  const joins = [];
  const egress = [];
  const groups = [];
  class WebhookReceiver {
    constructor(key, secret) { this.ok = key === 'k' && secret === 's'; }
    async receive(body, auth) {
      if (!verify || !this.ok || auth !== 'signed') throw new Error('invalid');
      return JSON.parse(body);
    }
  }
  const route = loadTs('../src/app/api/livekit/webhook/route.ts', {
    'livekit-server-sdk': { WebhookReceiver },
    '@/lib/live-breakout': { enforceBreakoutJoin: async (room, identity) => { groups.push([room, identity]); return true; } },
    '@/lib/live-recording': { applyEgressInfo: async (info, source, key) => { if (egressError) throw egressError; egress.push([info.egressId, source, key]); return 'r1'; } },
    '@/lib/live-classroom': { enforceJoin: async (room, identity) => { if (enforceError) throw enforceError; joins.push([room, identity]); return true; } },
  });
  const post = (event, auth = 'signed') => route.POST(new Request('https://academy.test/api/livekit/webhook', {
    method: 'POST', headers: auth ? { authorization: auth } : {}, body: JSON.stringify(event) }));
  return { post, joins, egress, groups };
}

test.beforeEach(() => { process.env.LIVEKIT_API_KEY = 'k'; process.env.LIVEKIT_API_SECRET = 's'; });

test('only correctly signed webhooks are processed; participant_joined triggers seat enforcement', async () => {
  const h = harness();
  const joined = { event: 'participant_joined', room: { name: 'live_c1' }, participant: { identity: 's2' } };
  assert.equal((await h.post(joined)).status, 200);
  assert.deepEqual(h.joins, [['live_c1', 's2']]);
  assert.equal((await h.post({ event: 'room_finished', room: { name: 'live_c1' } })).status, 200);
  assert.equal(h.joins.length, 1, 'other events are acknowledged without action');
  assert.equal((await h.post(joined, 'forged')).status, 401);
  assert.equal((await h.post(joined, null)).status, 401);
  assert.equal(h.joins.length, 1);
});

test('missing keys fail closed and a processing failure asks LiveKit to retry', async () => {
  const h = harness({ enforceError: new Error('db down') });
  const orig = console.error; console.error = () => {};
  try { assert.equal((await h.post({ event: 'participant_joined', room: { name: 'live_c1' }, participant: { identity: 's2' } })).status, 503); }
  finally { console.error = orig; }
  delete process.env.LIVEKIT_API_SECRET;
  assert.equal((await harness().post({ event: 'participant_joined' })).status, 503);
});

test('signed egress events update the recording once per event id; unsigned ones never do; failures retry', async () => {
  const h = harness();
  const info = { egressId: 'EG_1', status: 3, roomName: 'live_c1' };
  for (const name of ['egress_started', 'egress_updated', 'egress_ended']) {
    assert.equal((await h.post({ event: name, id: `EV_${name}`, egressInfo: info })).status, 200);
  }
  assert.deepEqual(h.egress, [['EG_1', 'webhook', 'lk:EV_egress_started'], ['EG_1', 'webhook', 'lk:EV_egress_updated'], ['EG_1', 'webhook', 'lk:EV_egress_ended']]);
  assert.equal((await h.post({ event: 'egress_ended', id: 'EV_x', egressInfo: info }, 'forged')).status, 401);
  assert.equal(h.egress.length, 3);
  const down = harness({ egressError: new Error('db down') });
  const orig = console.error; console.error = () => {};
  try { assert.equal((await down.post({ event: 'egress_ended', id: 'EV_y', egressInfo: info })).status, 503, 'LiveKit redelivers'); }
  finally { console.error = orig; }
});

test('recording worker endpoint: disabled without a secret, refuses wrong or missing bearer tokens', async () => {
  const runs = [];
  const route = loadTs('../src/app/api/internal/recordings/run/route.ts', { '@/lib/recording-pipeline': { runRecordingJobs: async () => { runs.push(1); return { processed: {} }; } } });
  const call = auth => route.POST(new Request('https://academy.test/api/internal/recordings/run', { method: 'POST', headers: auth ? { authorization: auth } : {} }));
  delete process.env.RECORDING_WORKER_SECRET;
  assert.equal((await call('Bearer x')).status, 503);
  process.env.RECORDING_WORKER_SECRET = 'w'.repeat(40);
  assert.equal((await call(null)).status, 401);
  assert.equal((await call(`Bearer ${'w'.repeat(39)}x`)).status, 401);
  assert.equal((await call(`Bearer ${'w'.repeat(40)}`)).status, 200);
  process.env.RECORDING_WORKER_SECRET = 'short';
  assert.equal((await call('Bearer short')).status, 401, 'a weak secret is never accepted');
  assert.equal(runs.length, 1);
  delete process.env.RECORDING_WORKER_SECRET;
});

test('breakout rooms ("bo_") use the breakout admission rule and are never treated as a class', async () => {
  const h = harness();
  assert.equal((await h.post({ event: 'participant_joined', room: { name: 'bo_room1' }, participant: { identity: 's2' } })).status, 200);
  assert.deepEqual(h.groups, [['bo_room1', 's2']]);
  assert.deepEqual(h.joins, [], 'the class rule is not applied to a group room');
  await h.post({ event: 'participant_joined', room: { name: 'live_c1' }, participant: { identity: 's2' } });
  assert.deepEqual(h.joins, [['live_c1', 's2']]);
  assert.equal(h.groups.length, 1);
});
