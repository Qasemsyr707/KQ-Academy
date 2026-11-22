import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { readBoard, submitOp } from '@/lib/live-whiteboard';
import { boardFailure, boardHeaders, jsonBody } from './shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET ?after=<seq>: operations after seq (reconnect); without it the full state (late join, refresh). */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireRequestUser(req);
    const raw = new URL(req.url).searchParams.get('after');
    const after = raw !== null && /^\d{1,9}$/.test(raw) ? Number(raw) : undefined;
    return NextResponse.json(await readBoard(actor, (await props.params).id, after), { headers: boardHeaders });
  } catch (error) { return boardFailure(error, 'read'); }
}

/** POST one operation { clientOpId, pageId, type, elementId?, data? }. Stored before it is acknowledged. */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireRequestUser(req);
    const result = await submitOp(actor, (await props.params).id, await jsonBody(req));
    return NextResponse.json(result, { status: result.duplicate ? 200 : 201, headers: boardHeaders });
  } catch (error) { return boardFailure(error, 'op'); }
}
