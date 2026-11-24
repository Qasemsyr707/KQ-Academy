import { NextResponse } from 'next/server';
import { checkPractice } from '@/lib/ai/lecture-ai';
import { aiFailure, aiHeaders as headers, aiJson, aiViewer } from '../../../../ai/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST (JSON) { questionId, answer } — practice only: not stored, not graded, not linked to certificates. */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  try { return NextResponse.json(await checkPractice(await aiViewer(req), (await props.params).id, await aiJson(req)), { headers }); }
  catch (error) { return aiFailure(error); }
}
