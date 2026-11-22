import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { controlBoard } from '@/lib/live-whiteboard';
import { boardFailure, boardHeaders, jsonBody } from '../shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST { action: grant|revoke|lock|unlock|stage|theme|page|addPage|allowExport, ... } */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireRequestUser(req);
    return NextResponse.json(await controlBoard(actor, (await props.params).id, await jsonBody(req)), { headers: boardHeaders });
  } catch (error) { return boardFailure(error, 'control'); }
}
