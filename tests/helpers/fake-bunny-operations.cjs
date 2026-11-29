/* eslint-disable @typescript-eslint/no-require-imports -- Node test helper. */
/**
 * In-memory stand-in for prisma.bunnyUploadOperation, for unit tests that mock '@/lib/db'.
 * Same unique constraints as the migration ((userId, operationId) and videoId -> P2002), the same
 * defaults, @updatedAt, `{ increment }` and the filters the upload code uses. The real PostgreSQL
 * behaviour is covered by tests/bunny-upload-v3-postgres.test.cjs.
 */
const { randomUUID } = require('node:crypto');

function matches(row, where = {}) {
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'OR') { if (!cond.some(c => matches(row, c))) return false; continue; }
    if (key === 'AND') { if (!cond.every(c => matches(row, c))) return false; continue; }
    if (key === 'NOT') { if (matches(row, cond)) return false; continue; }
    if (key === 'userId_operationId') { if (row.userId !== cond.userId || row.operationId !== cond.operationId) return false; continue; }
    const value = row[key];
    if (cond !== null && typeof cond === 'object' && !(cond instanceof Date) && typeof cond !== 'bigint') {
      // Like SQL: a comparison with NULL is never true.
      if ((value === null || value === undefined) && ['gt', 'lt', 'lte', 'gte'].some(k => k in cond)) return false;
      if ('in' in cond && !cond.in.includes(value)) return false;
      if ('notIn' in cond && cond.notIn.includes(value)) return false;
      if ('not' in cond && (cond.not === null ? value === null || value === undefined : value === cond.not)) return false;
      if ('gt' in cond && !(value > cond.gt)) return false;
      if ('lt' in cond && !(value < cond.lt)) return false;
      if ('lte' in cond && !(value <= cond.lte)) return false;
      if ('gte' in cond && !(value >= cond.gte)) return false;
      continue;
    }
    if (cond instanceof Date ? value?.getTime() !== cond.getTime() : value !== cond) return false;
  }
  return true;
}

function fakeBunnyOperations() {
  const rows = [];
  const conflict = () => Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
  const copy = row => (row ? { ...row } : null);
  const apply = (row, data) => {
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === 'object' && 'increment' in value) row[key] = (row[key] ?? 0) + value.increment;
      else if (value !== undefined) row[key] = value;
    }
    row.updatedAt = new Date(Date.now());
  };
  const api = {
    rows,
    async findUnique({ where }) { return copy(rows.find(r => matches(r, where))); },
    async findFirst({ where, orderBy }) {
      const list = rows.filter(r => matches(r, where));
      if (orderBy?.createdAt === 'desc') list.sort((a, b) => b.createdAt - a.createdAt);
      return copy(list[0]);
    },
    async findMany({ where, take } = {}) { return rows.filter(r => matches(r, where)).slice(0, take ?? Infinity).map(copy); },
    async create({ data }) {
      if (rows.some(r => r.userId === data.userId && r.operationId === data.operationId)) throw conflict();
      if (data.videoId && rows.some(r => r.videoId === data.videoId)) throw conflict();
      const now = new Date(Date.now());
      const row = { id: randomUUID(), courseId: null, fileName: null, fileSize: null, fileType: null, fileFingerprint: null, status: 'CREATING',
        videoId: null, createAttempts: 1, tusUploadUrl: null, tusExpiresAt: null, uploadedBytes: 0n, bunnyStatus: null, linkIntent: null,
        autoLink: false, linkedLessonId: null, linkAttempts: 0, checks: 0, nextCheckAt: null, lastErrorCode: null, lastError: null,
        createdAt: now, updatedAt: now, uploadedAt: null, readyAt: null, linkedAt: null, leaseUntil: null, ...data };
      rows.push(row);
      return copy(row);
    },
    async update({ where, data }) {
      const row = rows.find(r => matches(r, where));
      if (!row) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
      if (data.videoId && rows.some(r => r !== row && r.videoId === data.videoId)) throw conflict();
      apply(row, data);
      return copy(row);
    },
    async updateMany({ where, data }) {
      const list = rows.filter(r => matches(r, where));
      for (const row of list) apply(row, data);
      return { count: list.length };
    },
  };
  return api;
}

module.exports = { fakeBunnyOperations };
