import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { boardFailure as failure, boardHeaders as headers, jsonBody } from '../board/shared';
import { importableQuizzes, quizAction } from '@/lib/live-activity';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET: course quizzes the host can copy into this class (read-only). */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireRequestUser(req);
    return NextResponse.json({ sources: await importableQuizzes(actor, (await props.params).id) }, { headers });
  } catch (error) { return failure(error, 'quiz sources'); }
}

/** POST { action: create | import | open | close | start | answer | submit, ... } */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireRequestUser(req);
    return NextResponse.json(await quizAction(actor, (await props.params).id, await jsonBody(req)), { headers });
  } catch (error) { return failure(error, 'quiz'); }
}
