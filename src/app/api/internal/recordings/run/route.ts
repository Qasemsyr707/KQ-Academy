import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { runRecordingJobs } from '@/lib/recording-pipeline';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 3600;
const headers = { 'Cache-Control': 'no-store' };

function authorized(req: Request) {
  const secret = process.env.RECORDING_WORKER_SECRET?.trim();
  if (!secret || secret.length < 32) return false;
  const given = Buffer.from((req.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * One tick of the recording worker (reconcile with LiveKit, process to Bunny, retention). Called every
 * minute by an external scheduler (e.g. a Coolify scheduled task) with Authorization: Bearer
 * RECORDING_WORKER_SECRET. All state is in PostgreSQL, so a crash or restart loses nothing.
 */
export async function POST(req: Request) {
  if (!process.env.RECORDING_WORKER_SECRET?.trim()) return NextResponse.json({ error: 'not configured' }, { status: 503, headers });
  if (!authorized(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401, headers });
  try {
    return NextResponse.json(await runRecordingJobs(), { headers });
  } catch (error) {
    console.error('[recording worker]', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ error: 'temporary failure' }, { status: 503, headers });
  }
}
