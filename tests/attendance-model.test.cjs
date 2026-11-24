/* eslint-disable @typescript-eslint/no-require-imports */
// Attendance arithmetic (pure): intervals from server-time facts, union without double counting, grace
// policy, disconnect counting, policy statuses, needs-review on estimated time, CSV safety, time zones.
const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTs } = require('./load-ts.cjs');
const m = loadTs('../src/lib/attendance-model.ts');

const T0 = Date.UTC(2026, 10, 23, 9, 0, 0);
const min = n => T0 + n * 60_000;
const sec = n => T0 + n * 1000;
const f = (kind, scope, at, sid = 's1') => ({ kind, scope, at, sid });
const sum = (facts, window = { start: T0, end: min(60) }, grace = 20) => m.summarize(m.buildIntervals(facts), window, grace, min(60));

test('one join/leave: exact time, first join and last leave', () => {
  const s = sum([f('join', 'main', min(5)), f('leave', 'main', min(50))]);
  assert.equal(s.totalSec, 45 * 60);
  assert.equal(s.firstJoinAt, min(5));
  assert.equal(s.lastLeaveAt, min(50));
  assert.equal(s.disconnects, 0);
});

test('several reconnects: gaps beyond the grace are not counted and each is a disconnect + reconnect', () => {
  const s = sum([f('join', 'main', min(0), 'a'), f('leave', 'main', min(10), 'a'), f('join', 'main', min(15), 'b'), f('leave', 'main', min(20), 'b'), f('join', 'main', min(30), 'c'), f('leave', 'main', min(40), 'c')]);
  assert.equal(s.totalSec, 25 * 60);
  assert.deepEqual([s.disconnects, s.reconnects], [2, 2]);
});

test('grace policy: a 10 s network blip is bridged (counted, reported), a 30 s one is not', () => {
  const blip = sum([f('join', 'main', sec(0), 'a'), f('abort', 'main', sec(600), 'a'), f('join', 'main', sec(610), 'b'), f('leave', 'main', sec(1200), 'b')]);
  assert.equal(blip.totalSec, 1200);
  assert.equal(blip.bridgedSec, 10);
  assert.equal(blip.reconnects, 1);
  const long = sum([f('join', 'main', sec(0), 'a'), f('abort', 'main', sec(600), 'a'), f('join', 'main', sec(630), 'b'), f('leave', 'main', sec(1200), 'b')]);
  assert.equal(long.totalSec, 1170);
  assert.equal(long.bridgedSec, 0);
  const zero = sum([f('join', 'main', sec(0), 'a'), f('abort', 'main', sec(600), 'a'), f('join', 'main', sec(610), 'b'), f('leave', 'main', sec(1200), 'b')], undefined, 0);
  assert.equal(zero.totalSec, 1190, 'grace 0 counts only connected time');
});

test('main → group → another group → main: one continuous presence, never counted twice', () => {
  const facts = [
    f('join', 'main', min(0), 'm1'),
    f('join', 'roomA', min(10) + 2000, 'a1'), f('leave', 'main', min(10) + 3000, 'm1'), // overlap: both open for 1 s
    f('leave', 'roomA', min(20), 'a1'), f('join', 'roomB', min(20) + 4000, 'b1'),
    f('leave', 'roomB', min(30), 'b1'), f('join', 'main', min(30) + 5000, 'm2'), f('leave', 'main', min(40), 'm2'),
  ];
  const s = sum(facts);
  assert.equal(s.totalSec, 40 * 60, 'union + bridged moves = wall-clock presence');
  assert.equal(s.disconnects, 0, 'room changes are moves, not disconnects');
  assert.equal(s.breakoutSec, Math.round((min(30) - (min(10) + 2000)) / 1000) - 4);
  assert.ok(s.mainSec + s.breakoutSec >= s.totalSec - s.bridgedSec);
  assert.deepEqual(s.rooms.map(r => r.scope).sort(), ['main', 'roomA', 'roomB']);
});

test('duplicate webhooks change nothing; out-of-order delivery gives the same intervals', () => {
  const facts = [f('join', 'main', min(1)), f('leave', 'main', min(9)), f('join', 'main', min(12), 's2'), f('leave', 'main', min(20), 's2')];
  const base = m.buildIntervals(facts);
  assert.deepEqual(m.buildIntervals([...facts, ...facts]), base);
  assert.deepEqual(m.buildIntervals([...facts].reverse()), base);
  assert.deepEqual(m.buildIntervals([facts[3], facts[0], facts[2], facts[1]]), base);
});

test('second window: the new connection replaces the old one; the old window\'s late "left" cannot end the new one', () => {
  const iv = m.buildIntervals([f('join', 'main', min(0), 'old'), f('join', 'main', min(5), 'new'), f('leave', 'main', min(6), 'old'), f('leave', 'main', min(30), 'new')]);
  assert.deepEqual(iv.map(i => [i.start, i.end, i.endReason]), [[min(0), min(5), 'replaced'], [min(5), min(30), 'leave']]);
  assert.equal(m.summarize(iv, { start: T0, end: min(60) }, 20, min(60)).totalSec, 30 * 60);
});

test('late webhook: a leave stored before its join still closes it; stray leaves are ignored', () => {
  assert.deepEqual(m.buildIntervals([f('leave', 'main', min(10)), f('join', 'main', min(2))]).map(i => [i.start, i.end]), [[min(2), min(10)]]);
  assert.deepEqual(m.buildIntervals([f('leave', 'main', min(10))]), []);
});

test('network drop with lost leave: presence counts up to the last proof; the rest is unknown, never invented', () => {
  const iv = m.buildIntervals([f('join', 'main', min(0)), f('seen', 'main', min(5)), f('seen', 'main', min(10)), f('missing', 'main', min(15))]);
  assert.deepEqual(iv.map(i => [i.start, i.end, i.endReason, i.certainty]), [[min(0), min(10), 'last_proof', 'confirmed'], [min(10), min(15), 'missing', 'unknown']]);
  const s = m.summarize(iv, { start: T0, end: min(60) }, 20, min(60));
  assert.deepEqual([s.totalSec, s.unknownSec, s.lastLeaveAt], [600, 300, min(10)]);
  const lost = m.buildIntervals([f('seen', 'main', min(20)), f('seen', 'main', min(25)), f('missing', 'main', min(30))]);
  assert.deepEqual(lost.map(i => [i.start, i.end, i.certainty]), [[min(20), min(25), 'estimated'], [min(25), min(30), 'unknown']], 'join lost: starts at first proof');
});

test('lost leave and no scheduler: the class end is not proof of presence; unknown time can only lead to review', () => {
  const w = { start: T0, end: min(60) };
  const iv = m.buildIntervals([f('join', 'main', min(0)), f('class_ended', 'main', min(60))]);
  assert.deepEqual(iv.map(i => [i.start, i.end, i.certainty]), [[min(0), min(60), 'unknown']]);
  const s = m.summarize(iv, w, 20, min(60));
  assert.deepEqual([s.totalSec, s.unknownSec, s.lastLeaveAt], [0, 3600, null], 'no attendance and no exit time invented');
  assert.equal(m.classify(s, m.NO_POLICY, w, min(60)).status, 'needs_review');
  assert.equal(m.classify(s, { ...m.NO_POLICY, minPercent: 75 }, w, min(60)).status, 'needs_review');
  // Unknown time that cannot change the result does not force a review.
  const proven = m.summarize(m.buildIntervals([f('join', 'main', min(0)), f('seen', 'main', min(55)), f('room_finished', 'main', min(58))]), w, 20, min(60));
  assert.deepEqual([proven.totalSec, proven.unknownSec], [3300, 180]);
  assert.equal(m.classify(proven, { ...m.NO_POLICY, minPercent: 75 }, w, min(60)).status, 'present');
});

test('abrupt class end closes everything at the end time; nothing after it counts', () => {
  const iv = m.buildIntervals([f('join', 'main', min(0)), f('seen', 'main', min(29)), f('join', 'roomA', min(5), 'x'), f('leave', 'roomA', min(12), 'x'), f('class_ended', 'main', min(30)), f('join', 'main', min(31), 'late')]);
  assert.ok(iv.every(i => i.end <= min(30)), 'nothing after the end');
  const s = m.summarize(iv, { start: T0, end: min(30) }, 20, min(60));
  assert.deepEqual([s.totalSec, s.unknownSec], [29 * 60, 60], 'proven to minute 29; the last minute is unknown');
  assert.equal(s.connected, false);
});

test('while live: open intervals count up to "now" and the student shows as connected; time before start is clipped', () => {
  const s = m.summarize(m.buildIntervals([f('join', 'main', min(-5))]), { start: T0, end: null }, 20, min(12));
  assert.equal(s.totalSec, 12 * 60);
  assert.equal(s.connected, true);
  assert.equal(s.lastLeaveAt, null);
});

test('statuses follow the instructor policy only; no policy decides only attended/absent', () => {
  const w = { start: T0, end: min(60) };
  const s = (join, leave) => m.summarize(m.buildIntervals([f('join', 'main', min(join)), f('leave', 'main', min(leave))]), w, 20, min(60));
  assert.equal(m.classify(s(30, 40), m.NO_POLICY, w, min(60)).status, 'present', 'no thresholds invented');
  assert.equal(m.classify(m.summarize([], w, 20, min(60)), m.NO_POLICY, w, min(60)).status, 'absent');
  const p = { ...m.NO_POLICY, minPercent: 75, absentBelowPercent: 20, lateAfterSec: 600, earlyLeaveSec: 600 };
  assert.deepEqual(m.classify(s(0, 60), p, w, min(60)), { status: 'present', percent: 100 });
  assert.equal(m.classify(s(15, 60), p, w, min(60)).status, 'late');
  assert.equal(m.classify(s(0, 45), p, w, min(60)).status, 'left_early');
  assert.equal(m.classify(s(0, 30), p, w, min(60)).status, 'partial');
  assert.equal(m.classify(s(0, 10), p, w, min(60)).status, 'absent');
});

test('estimated time that decides the outcome → needs_review instead of a guess', () => {
  const w = { start: T0, end: min(60) };
  const iv = m.buildIntervals([f('join', 'main', min(0)), f('leave', 'main', min(40)), f('seen', 'main', min(45)), f('seen', 'main', min(55)), f('missing', 'main', min(58))]);
  const s = m.summarize(iv, w, 20, min(60));
  assert.equal(s.estimatedSec, 600);
  assert.equal(m.classify(s, { ...m.NO_POLICY, minPercent: 75 }, w, min(60)).status, 'needs_review');
  assert.equal(m.classify(s, { ...m.NO_POLICY, minPercent: 50 }, w, min(60)).status, 'present');
});

test('policy validation', () => {
  assert.deepEqual(m.parsePolicy({ minPercent: 75 }), { minPercent: 75, absentBelowPercent: null, lateAfterSec: null, earlyLeaveSec: null, graceSec: 20 });
  for (const bad of [{ minPercent: 0 }, { minPercent: 101 }, { graceSec: 999 }, { lateAfterSec: -1 }, { minPercent: 50, absentBelowPercent: 60 }, { minPercent: 'x' }, null]) assert.equal(m.parsePolicy(bad), null, JSON.stringify(bad));
});

test('CSV: formula injection neutralised, quotes escaped, Arabic kept with a BOM', () => {
  const csv = m.toCsv([['=HYPERLINK("http://x")', '+1', '-2', '@SUM(A1)', '\tx', 'محمد "أحمد"', 3]]);
  assert.ok(csv.startsWith('﻿'));
  assert.equal(csv.trim().replace('﻿', ''), '"\'=HYPERLINK(""http://x"")","\'+1","\'-2","\'@SUM(A1)","\'\tx","محمد ""أحمد""","3"');
});

test('time zones: stored UTC shown per zone; durations are zone-independent; unknown zones fall back to UTC', () => {
  const at = Date.UTC(2026, 10, 23, 22, 30);
  assert.equal(m.formatAt(at, 'UTC'), '2026-11-23 22:30');
  assert.equal(m.formatAt(at, 'Asia/Damascus'), '2026-11-24 01:30');
  assert.equal(m.formatAt(at, 'America/New_York'), '2026-11-23 17:30');
  assert.equal(m.safeZone('Not/AZone'), 'UTC');
  assert.equal(m.formatAt(at, 'Not/AZone'), '2026-11-23 22:30');
  const facts = [f('join', 'main', at), f('leave', 'main', at + 3600_000)];
  assert.equal(m.summarize(m.buildIntervals(facts), { start: at, end: at + 7200_000 }, 20, at).totalSec, 3600);
  assert.equal(m.formatDuration(3725), '1:02:05');
});
