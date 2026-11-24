import { NextResponse } from 'next/server';
import { searchLectures } from '@/lib/ai/lecture-ai';
import { aiFailure, aiHeaders as headers, aiViewer } from '../../../../ai/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** ?q= — search inside the published transcripts of this course's watchable lectures only. */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try { return NextResponse.json(await searchLectures(await aiViewer(req), (await props.params).id, new URL(req.url).searchParams.get('q')), { headers }); }
  catch (error) { return aiFailure(error); }
}
