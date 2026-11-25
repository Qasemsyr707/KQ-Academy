/* eslint-disable @typescript-eslint/no-require-imports */
// Classroom connection notice: reconnecting vs reconnected vs weak own network vs disconnected.
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTs } = require('./load-ts.cjs');
const { connectionNotice, POOR_AFTER_MS, RECONNECTED_FOR_MS } = loadTs('../src/components/live/connection-notice.ts');

const base = { state: 'connected', quality: 'good', poorSince: null, reconnectedAt: null, now: 100_000 };

test('reconnecting is shown while LiveKit retries (media or signal)', () => {
  assert.equal(connectionNotice({ ...base, state: 'reconnecting' }), 'reconnecting');
  assert.equal(connectionNotice({ ...base, state: 'signalReconnecting', quality: 'lost', poorSince: 0 }), 'reconnecting');
});

test('disconnected / connecting show no banner (the page handles rejoining)', () => {
  assert.equal(connectionNotice({ ...base, state: 'disconnected' }), null);
  assert.equal(connectionNotice({ ...base, state: 'connecting' }), null);
});

test('reconnected is shown briefly while state is re-fetched, then disappears', () => {
  assert.equal(connectionNotice({ ...base, reconnectedAt: base.now - 1000 }), 'reconnected');
  assert.equal(connectionNotice({ ...base, reconnectedAt: base.now - RECONNECTED_FOR_MS }), null);
});

test('weak own network: only after it lasts, never confused with a server outage', () => {
  assert.equal(connectionNotice({ ...base, quality: 'poor', poorSince: base.now - 1000 }), null, 'short dips ignored');
  assert.equal(connectionNotice({ ...base, quality: 'poor', poorSince: base.now - POOR_AFTER_MS }), 'poor');
  assert.equal(connectionNotice({ ...base, quality: 'lost', poorSince: base.now - 9000 }), 'poor');
  assert.equal(connectionNotice({ ...base, quality: 'excellent', poorSince: null }), null);
});
