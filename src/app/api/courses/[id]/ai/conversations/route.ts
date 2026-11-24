import { NextResponse } from 'next/server';
import { conversations } from '@/lib/ai/lecture-ai';
import { aiFailure, aiHeaders as headers, aiViewer } from '../../../../ai/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The student's own conversations (?id= for one). */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try { return NextResponse.json(await conversations(await aiViewer(req), (await props.params).id, new URL(req.url).searchParams.get('id')), { headers }); }
  catch (error) { return aiFailure(error); }
}

/** ?id= — the student deletes one of their own conversations. */
export async function DELETE(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const id = new URL(req.url).searchParams.get('id');
    return NextResponse.json(await conversations(await aiViewer(req), (await props.params).id, id || '-', true), { headers });
  } catch (error) { return aiFailure(error); }
}
