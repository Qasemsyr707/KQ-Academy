import { NextResponse } from 'next/server';
import { recordingPlayback } from '@/lib/recording-replay';
import { replayFailure, replayHeaders, viewer } from '../../shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Signed Bunny player URL (1 h), resume position and timeline. Access re-checked on every request. */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    return NextResponse.json(await recordingPlayback(await viewer(req), (await props.params).id), { headers: replayHeaders });
  } catch (error) { return replayFailure(error); }
}
