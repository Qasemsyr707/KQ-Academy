import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { myBreakout } from '@/lib/live-breakout';
import { boardFailure as failure, boardHeaders as headers } from '../../board/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Where the server says the caller is: main class or a group (polled; restores after reconnect). */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try { return NextResponse.json(await myBreakout(await requireRequestUser(req), (await props.params).id), { headers }); }
  catch (error) { return failure(error, 'breakout me'); }
}
