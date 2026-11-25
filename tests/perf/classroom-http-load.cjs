/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * Local HTTP load test (NOT part of the suite; run by hand against a LOCAL `next start` on loopback only).
 *
 *   KQ_SECURITY_TEST_DATABASE_URL=… KQ_HTTP_TEST_ORIGIN=http://127.0.0.1:3331 node tests/perf/classroom-http-load.cjs out.json --levels=25,50,100 --rounds=5
 *
 * Creates synthetic users/class rows (removed at the end), signs every virtual student in through the real
 * login route, then runs "poll rounds": each student requests what its classroom page polls (activity,
 * board, breakout, recording, hand) — all students in parallel. Real sessions, real rate limiting, real JSON.
 * LiveKit is not configured on the test server, so media and tokens are out of scope here.
 * This says nothing about LiveKit Cloud's capacity for 100 real participants.
 */
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const { randomBytes } = require('node:crypto');
const bcrypt = require('bcryptjs');
const { createTestPrisma } = require('../helpers/security-postgres.cjs');

const origin = process.env.KQ_HTTP_TEST_ORIGIN;
const OUT = process.argv[2];
const arg = (n, d) => { const a = process.argv.find(x => x.startsWith(`--${n}=`)); return a ? a.split('=')[1] : d; };
const LEVELS = arg('levels', '25,50,100').split(',').map(Number);
const ROUNDS = Number(arg('rounds', 5));
const pct = (xs, p) => { const s = [...xs].sort((a, b) => a - b); return s.length ? +s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)].toFixed(1) : null; };

async function main() {
  const url = new URL(origin);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('loopback only');
  const prisma = createTestPrisma();
  const p = `ld${Date.now().toString(36)}`;
  const max = Math.max(...LEVELS);
  const password = randomBytes(18).toString('base64url');
  const hash = await bcrypt.hash(password, 4);
  const teacher = `${p}_t`;
  const students = Array.from({ length: max }, (_, i) => `${p}_s${i}`);
  const courseId = `${p}_c`; const liveId = `${p}_l`;
  const result = { origin, levels: LEVELS, rounds: ROUNDS, startedAt: new Date().toISOString(), runs: [] };
  try {
    await prisma.user.createMany({ data: [teacher, ...students].map((id, i) => ({ id, email: `${id}@example.invalid`, name: `Synthetic ${i}`, password: hash, role: i ? 'STUDENT' : 'INSTRUCTOR' })) });
    await prisma.course.create({ data: { id: courseId, title: 'load', category: 'test', instructorId: teacher, status: 'PUBLISHED' } });
    await prisma.enrollment.createMany({ data: students.map(userId => ({ userId, courseId })) });
    await prisma.liveClass.create({ data: { id: liveId, title: 'load', instructorId: teacher, courseId, scheduledAt: new Date(), status: 'live', startedAt: new Date() } });
    await prisma.liveClassParticipant.createMany({ data: students.map(userId => ({ liveClassId: liveId, userId, status: 'admitted' })) });
    const poll = await prisma.livePoll.create({ data: { liveClassId: liveId, createdBy: teacher, question: 'load?', kind: 'single', options: ['a', 'b', 'c'], showResults: 'live' } });
    await prisma.livePollVote.createMany({ data: students.map((userId, i) => ({ pollId: poll.id, userId, choices: [i % 3], clientVoteId: `lv${i}xxxx` })) });

    let ip = 0;
    const client = () => {
      const cookies = new Map(); const myIp = `198.51.${Math.floor(++ip / 250) % 250}.${1 + (ip % 250)}`;
      const request = async (path, options = {}) => {
        const headers = new Headers(options.headers); headers.set('x-real-ip', myIp); headers.set('origin', url.origin);
        if (cookies.size) headers.set('cookie', [...cookies].map(([k, v]) => `${k}=${v}`).join('; '));
        const r = await fetch(new URL(path, origin), { ...options, headers, redirect: 'manual' });
        for (const v of r.headers.getSetCookie()) { const pair = v.split(';')[0]; const i = pair.indexOf('='); cookies.set(pair.slice(0, i), pair.slice(i + 1)); }
        return r;
      };
      return { request };
    };
    const clients = [];
    for (const [i, id] of students.entries()) {
      const c = client();
      const csrf = (await (await c.request('/api/auth/csrf')).json()).csrfToken;
      const r = await c.request('/api/auth/callback/credentials', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrfToken: csrf, email: `${id}@example.invalid`, password, json: 'true', callbackUrl: origin }) });
      if (![200, 302].includes(r.status)) throw new Error(`login ${i}: ${r.status}`);
      clients.push(c);
    }
    const base = `/api/live/${liveId}`;
    const paths = [`${base}/activity`, `${base}/board?after=0`, `${base}/breakout/me`, `${base}/recording`, `${base}/hand`];
    for (const level of LEVELS) {
      const lat = []; const status = {}; const t0 = performance.now(); let bytes = 0;
      for (let round = 0; round < ROUNDS; round++) {
        await Promise.all(clients.slice(0, level).map(async c => {
          for (const path of paths) {
            const s = performance.now();
            try { const r = await c.request(path, { cache: 'no-store' }); const b = await r.arrayBuffer(); bytes += b.byteLength; status[r.status] = (status[r.status] ?? 0) + 1; }
            catch { status.network = (status.network ?? 0) + 1; }
            lat.push(performance.now() - s);
          }
        }));
      }
      const secs = (performance.now() - t0) / 1000;
      const unexpected = Object.entries(status).filter(([k]) => k !== '200').reduce((s, [, v]) => s + v, 0);
      result.runs.push({ students: level, requests: lat.length, seconds: +secs.toFixed(2), throughputPerSec: +(lat.length / secs).toFixed(1), p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99), status, errorRate: +(unexpected / lat.length).toFixed(4), avgBytes: Math.round(bytes / lat.length) });
      console.log(JSON.stringify(result.runs.at(-1)));
    }
  } finally {
    await prisma.liveClass.deleteMany({ where: { id: liveId } });
    await prisma.enrollment.deleteMany({ where: { courseId } });
    await prisma.course.deleteMany({ where: { id: courseId } });
    await prisma.user.deleteMany({ where: { id: { in: [teacher, ...students] } } });
    await prisma.$disconnect();
  }
  result.finishedAt = new Date().toISOString();
  if (OUT) fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
}
main().catch(e => { console.error(e); process.exit(1); });
