import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { followUpUploads } from '@/lib/bunny-upload-followup';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };

/** Its own secret: independent of the class-recording / attendance worker (RECORDING_WORKER_SECRET). */
function authorized(req: Request, secret: string) {
  const given = Buffer.from((req.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
  const expected = Buffer.from(secret);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Bunny Upload V3 follow-up tick (external scheduler, e.g. every minute): checks finished transfers at
 * Bunny and links READY videos the instructor asked to link automatically. Overlapping calls are harmless.
 */
export async function POST(req: Request) {
  const secret = process.env.BUNNY_WORKER_SECRET?.trim();
  if (!secret || secret.length < 32) return NextResponse.json({ error: 'not configured' }, { status: 503, headers });
  if (!authorized(req, secret)) return NextResponse.json({ error: 'unauthorized' }, { status: 401, headers });
  try { return NextResponse.json(await followUpUploads({ limit: 50 }), { headers }); }
  catch (error) {
    console.error('[bunny upload worker]', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ error: 'temporary failure' }, { status: 503, headers });
  }
}
