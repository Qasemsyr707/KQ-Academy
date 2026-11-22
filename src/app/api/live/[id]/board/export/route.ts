import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { exportBoard } from '@/lib/live-whiteboard';
import { boardFailure, boardHeaders } from '../shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The complete board for PNG / multi-page PDF export (rendered in the browser so Arabic text is shaped). */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireRequestUser(req);
    return NextResponse.json(await exportBoard(actor, (await props.params).id), { headers: boardHeaders });
  } catch (error) { return boardFailure(error, 'export'); }
}
