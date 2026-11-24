import { NextResponse } from 'next/server';
import { learningCenter } from '@/lib/ai/lecture-ai';
import { aiFailure, aiHeaders as headers, aiViewer } from '../../../ai/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Student AI learning center: published, approved content of lectures the viewer may watch. */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try { return NextResponse.json(await learningCenter(await aiViewer(req), (await props.params).id), { headers }); }
  catch (error) { return aiFailure(error); }
}
