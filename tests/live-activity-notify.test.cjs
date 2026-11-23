/* eslint-disable @typescript-eslint/no-require-imports */
// KQ Classroom Pro interactive learning: the LiveKit notification carries no data (clients refetch from
// the server), uses its own topic, and a LiveKit failure never fails the action.
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTs } = require('./load-ts.cjs');

function load({ livekit = true, sendError = null } = {}) {
  const sent = [];
  const roomService = () => (livekit ? { sendData: async (room, data, kind, options) => { if (sendError) throw sendError; sent.push({ room, body: JSON.parse(new TextDecoder().decode(data)), kind, options }); } } : null);
  const lib = loadTs('../src/lib/live-activity.ts', {
    'livekit-server-sdk': { DataPacket_Kind: { RELIABLE: 0 } },
    '@/lib/db': { prisma: {} },
    '@/lib/live-classroom': { ClassroomError: class extends Error {}, roomName: id => `live_${id}`, roomService },
    '@/lib/live-whiteboard': { boardAccess: async () => ({}) },
    '@/lib/rate-limit': { consume: () => ({ allowed: true }) },
  });
  return { lib, sent };
}

test('activity notifications say only what changed, on their own topic, to the class room', async () => {
  const { lib, sent } = load();
  for (const kind of ['poll', 'quiz', 'qa']) assert.equal(await lib.notifyActivity('c1', kind), true);
  assert.deepEqual(sent.map(s => [s.room, s.body, s.kind, s.options.topic]), [
    ['live_c1', { t: 'poll' }, 0, 'kq-activity'], ['live_c1', { t: 'quiz' }, 0, 'kq-activity'], ['live_c1', { t: 'qa' }, 0, 'kq-activity'],
  ]);
  assert.notEqual(lib.ACTIVITY_TOPIC, 'kq-chat');
  assert.notEqual(lib.ACTIVITY_TOPIC, 'kq-reaction');
});

test('without LiveKit, or when LiveKit fails, the action still succeeds (clients poll the server)', async () => {
  assert.equal(await load({ livekit: false }).lib.notifyActivity('c1', 'poll'), false);
  assert.equal(await load({ sendError: new Error('down') }).lib.notifyActivity('c1', 'poll'), false);
});
