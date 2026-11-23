import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { boardFailure as failure, boardHeaders as headers, jsonBody } from '../board/shared';
import { pollAction } from '@/lib/live-activity';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST { action: create | close | vote, ... } */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireRequestUser(req);
    return NextResponse.json(await pollAction(actor, (await props.params).id, await jsonBody(req)), { headers });
  } catch (error) { return failure(error, 'poll'); }
}
