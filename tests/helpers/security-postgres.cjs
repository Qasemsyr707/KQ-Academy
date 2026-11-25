/* eslint-disable @typescript-eslint/no-require-imports -- Node test runner. */
const { PrismaClient } = require('@prisma/client');

/** Never discover credentials or fall back to the application's DATABASE_URL. */
function testDatabaseUrl(value = process.env.KQ_SECURITY_TEST_DATABASE_URL) {
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { throw new Error('Invalid isolated security test database URL'); }
  if (!['postgresql:', 'postgres:'].includes(url.protocol)
    || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    || !/^\/kq_security_test_[a-z0-9_]+$/.test(url.pathname)
    || url.hash || !url.username) {
    throw new Error('Security PostgreSQL tests require a named disposable database on loopback');
  }
  for (const [key, entry] of url.searchParams) {
    if (!((key === 'schema' && entry === 'public')
      || (key === 'connection_limit' && /^[1-9]\d?$/.test(entry)))) {
      throw new Error('Unsupported security test database connection option');
    }
  }
  return url.toString();
}

function createTestPrisma() {
  const url = testDatabaseUrl();
  if (!url) throw new Error('Set KQ_SECURITY_TEST_DATABASE_URL explicitly to run PostgreSQL tests');
  return new PrismaClient({ datasources: { db: { url } } });
}

/**
 * A private, disposable schema in the same isolated test database, built by the real migrations.
 * Tests that run platform-wide jobs (reconciliation, workers) use it so parallel test files never see
 * each other's rows. Only "kqt_*" schemas are ever created or dropped.
 */
async function createIsolatedSchema(label, clientOptions = {}) {
  const base = testDatabaseUrl();
  if (!base) throw new Error('Set KQ_SECURITY_TEST_DATABASE_URL explicitly to run PostgreSQL tests');
  const schema = `kqt_${String(label).replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 20)}_${require('node:crypto').randomBytes(4).toString('hex')}`;
  if (!/^kqt_[a-z0-9_]{1,40}$/.test(schema)) throw new Error('bad schema name');
  const url = new URL(base);
  url.searchParams.set('schema', schema);
  const { execFileSync } = require('node:child_process');
  const path = require('node:path');
  const cli = path.join(__dirname, '..', '..', 'node_modules', 'prisma', 'build', 'index.js');
  execFileSync(process.execPath, [cli, 'migrate', 'deploy'], { cwd: path.join(__dirname, '..', '..'), env: { ...process.env, DATABASE_URL: url.toString() }, stdio: 'pipe' });
  const prisma = new PrismaClient({ ...clientOptions, datasources: { db: { url: url.toString() } } });
  return {
    prisma, schema,
    async drop() {
      try { await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
      finally { await prisma.$disconnect(); }
    },
  };
}

module.exports = { testDatabaseUrl, createTestPrisma, createIsolatedSchema };
