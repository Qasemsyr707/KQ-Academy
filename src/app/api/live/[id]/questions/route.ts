import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { boardFailure as failure, boardHeaders as headers, jsonBody } from '../board/shared';
import { questionAction } from '@/lib/live-activity';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST { action: ask | vote | unvote | pin | unpin | answered | unanswered | hide | unhide, ... } */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireRequestUser(req);
    return NextResponse.json(await questionAction(actor, (await props.params).id, await jsonBody(req)), { headers });
  } catch (error) { return failure(error, 'qa'); }
}
