import { NextResponse } from 'next/server';
import { saveReplayProgress } from '@/lib/recording-replay';
import { jsonBody } from '../../../live/[id]/board/shared';
import { replayFailure, replayHeaders, viewer } from '../../shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST { positionSec, durationSec? }: the viewer's own replay position (separate from lesson progress). */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const who = await viewer(req);
    return NextResponse.json(await saveReplayProgress(who, (await props.params).id, await jsonBody(req)), { headers: replayHeaders });
  } catch (error) { return replayFailure(error); }
}
