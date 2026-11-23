import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { readBoard, submitOp } from '@/lib/live-whiteboard';
import { boardFailure as failure, boardHeaders as headers, jsonBody } from '../../../../board/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The group's own board (same engine as the class board, separate data and permissions). */
export async function GET(req: Request, props: { params: Promise<{ id: string; roomId: string }> }) {
  try {
    const { id, roomId } = await props.params;
    const raw = new URL(req.url).searchParams.get('after');
    const after = raw !== null && /^\d{1,9}$/.test(raw) ? Number(raw) : undefined;
    return NextResponse.json(await readBoard(await requireRequestUser(req), id, after, roomId), { headers });
  } catch (error) { return failure(error, 'group board'); }
}

export async function POST(req: Request, props: { params: Promise<{ id: string; roomId: string }> }) {
  try {
    const { id, roomId } = await props.params;
    const result = await submitOp(await requireRequestUser(req), id, await jsonBody(req), roomId);
    return NextResponse.json(result, { status: result.duplicate ? 200 : 201, headers });
  } catch (error) { return failure(error, 'group board'); }
}
