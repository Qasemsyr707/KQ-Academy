import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { runAIJobs } from '@/lib/ai/lecture-ai';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 3600;
const headers = { 'Cache-Control': 'no-store' };

function authorized(req: Request) {
  const secret = process.env.AI_WORKER_SECRET?.trim();
  if (!secret || secret.length < 32) return false;
  const given = Buffer.from((req.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * One tick of the AI worker — separate from the recording worker (own endpoint, own secret
 * AI_WORKER_SECRET, own jobs table), so a failure in one never stops the other. Called by an external
 * scheduler; all state is in PostgreSQL, so a restart resumes where it stopped.
 */
export async function POST(req: Request) {
  if (!process.env.AI_WORKER_SECRET?.trim()) return NextResponse.json({ error: 'not configured' }, { status: 503, headers });
  if (!authorized(req)) return NextResponse.json({ error: 'unauthorized' }, { status: 401, headers });
  try { return NextResponse.json(await runAIJobs(), { headers }); }
  catch (error) {
    console.error('[ai worker]', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ error: 'temporary failure' }, { status: 503, headers });
  }
}
