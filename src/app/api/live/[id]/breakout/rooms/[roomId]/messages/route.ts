import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { roomMessages } from '@/lib/live-breakout';
import { boardFailure as failure, boardHeaders as headers } from '../../../../board/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Group chat and announcements (members of that group and staff only). ?after=<ISO time> */
export async function GET(req: Request, props: { params: Promise<{ id: string; roomId: string }> }) {
  try {
    const { id, roomId } = await props.params;
    return NextResponse.json(await roomMessages(await requireRequestUser(req), id, roomId, new URL(req.url).searchParams.get('after')), { headers });
  } catch (error) { return failure(error, 'breakout messages'); }
}
