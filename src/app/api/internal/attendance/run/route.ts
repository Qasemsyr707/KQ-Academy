import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { reconcileAttendance } from '@/lib/live-attendance';
import { runAccessJobs } from '@/lib/live-access-revocation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };

function authorized(req: Request) {
  const secret = process.env.RECORDING_WORKER_SECRET?.trim();
  if (!secret || secret.length < 32) return false;
  const given = Buffer.from((req.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Attendance reconciliation only. The recording worker tick also runs it, but independently, so a
 * Bunny/storage problem never delays attendance. Called by the external scheduler with the worker secret;
 * overlapping calls are harmless (a database try-lock lets only one pass run).
 */
export async function POST(req: Request) {
  if (!process.env.RECORDING_WORKER_SECRET?.trim()) return NextResponse.json({ error: 'not configured' }, { status: 503, headers });
  if (!authorized(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401, headers });
  try { return NextResponse.json({ ...(await reconcileAttendance()), access: await runAccessJobs().catch(() => null) }, { headers }); }
  catch (error) {
    console.error('[attendance worker]', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ error: 'temporary failure' }, { status: 503, headers });
  }
}
