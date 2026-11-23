import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { breakoutAction, breakoutDashboard } from '@/lib/live-breakout';
import { boardFailure as failure, boardHeaders as headers, jsonBody } from '../board/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Host / assistant dashboard of every group. */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try { return NextResponse.json(await breakoutDashboard(await requireRequestUser(req), (await props.params).id), { headers }); }
  catch (error) { return failure(error, 'breakout'); }
}

/** POST { action, ... } — staff: create, open, assign, timer, close, announce, …; students: chat, hand, help, return. */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  try { return NextResponse.json(await breakoutAction(await requireRequestUser(req), (await props.params).id, await jsonBody(req)), { headers }); }
  catch (error) { return failure(error, 'breakout'); }
}
