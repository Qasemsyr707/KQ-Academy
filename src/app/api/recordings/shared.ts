import { NextResponse } from 'next/server';
import { requireRequestUser, RequestUserError } from '@/lib/request-user';
import { ReplayError } from '@/lib/recording-replay';
import { BunnyServerError } from '@/lib/bunny-upload-server';

export const replayHeaders = { 'Cache-Control': 'private, no-store', Vary: 'Cookie, Authorization', 'Referrer-Policy': 'no-referrer' };

export async function viewer(req: Request) {
  try { return await requireRequestUser(req); }
  catch (error) { if (error instanceof RequestUserError && error.status === 401) return null; throw error; }
}

export function replayFailure(error: unknown) {
  if (error instanceof ReplayError || error instanceof RequestUserError || error instanceof BunnyServerError) {
    return NextResponse.json({ error: error.message }, { status: error.status, headers: replayHeaders });
  }
  console.error('[replay]', error instanceof Error ? error.name : 'unknown');
  return NextResponse.json({ error: 'تعذّر تنفيذ الطلب' }, { status: 503, headers: replayHeaders });
}
