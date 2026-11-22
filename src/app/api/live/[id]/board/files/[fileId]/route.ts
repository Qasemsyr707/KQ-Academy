import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { readBoardPdf } from '@/lib/live-whiteboard';
import { boardFailure, boardHeaders } from '../../shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The board PDF, streamed from private storage to someone allowed to see this class only. */
export async function GET(req: Request, props: { params: Promise<{ id: string; fileId: string }> }) {
  try {
    const actor = await requireRequestUser(req);
    const { id, fileId } = await props.params;
    const file = await readBoardPdf(actor, id, fileId);
    return new NextResponse(new Uint8Array(file.bytes), { headers: { ...boardHeaders, 'Content-Type': 'application/pdf',
      'Content-Disposition': `inline; filename="board.pdf"`, 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin' } });
  } catch (error) { return boardFailure(error, 'file'); }
}
