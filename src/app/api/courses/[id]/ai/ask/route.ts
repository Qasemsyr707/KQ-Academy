import { NextResponse } from 'next/server';
import { askLecture } from '@/lib/ai/lecture-ai';
import { aiFailure, aiHeaders as headers, aiJson, aiViewer } from '../../../../ai/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST (JSON) { question, conversationId? } — "Ask your lecture": answers only with cited lecture excerpts. */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  try { return NextResponse.json(await askLecture(await aiViewer(req), (await props.params).id, await aiJson(req)), { headers }); }
  catch (error) { return aiFailure(error); }
}
