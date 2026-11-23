import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { boardFailure as failure, boardHeaders as headers } from '../board/shared';
import { readActivity } from '@/lib/live-activity';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Polls, quizzes and Q&A for this participant (restores the panel after a refresh or reconnect). */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireRequestUser(req);
    return NextResponse.json(await readActivity(actor, (await props.params).id), { headers });
  } catch (error) { return failure(error, 'activity'); }
}
