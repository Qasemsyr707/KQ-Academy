import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { controlBoard } from '@/lib/live-whiteboard';
import { boardFailure as failure, boardHeaders as headers, jsonBody } from '../../../../../board/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request, props: { params: Promise<{ id: string; roomId: string }> }) {
  try {
    const { id, roomId } = await props.params;
    return NextResponse.json(await controlBoard(await requireRequestUser(req), id, await jsonBody(req), roomId), { headers });
  } catch (error) { return failure(error, 'group board control'); }
}
