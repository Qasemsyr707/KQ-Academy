import { NextResponse } from 'next/server';
import { courseRecordings } from '@/lib/recording-replay';
import { replayFailure, replayHeaders, viewer } from '../../../recordings/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Class recordings of a course: managers see all, enrolled students the visible ones, nobody else any. */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    return NextResponse.json(await courseRecordings(await viewer(req), (await props.params).id), { headers: replayHeaders });
  } catch (error) { return replayFailure(error); }
}
