import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { readBoardPdf } from '@/lib/live-whiteboard';
import { boardFailure as failure, boardHeaders } from '../../../../../../board/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** A class PDF page the host placed on this group's board (the file itself is not duplicated). */
export async function GET(req: Request, props: { params: Promise<{ id: string; roomId: string; fileId: string }> }) {
  try {
    const { id, roomId, fileId } = await props.params;
    const file = await readBoardPdf(await requireRequestUser(req), id, fileId, roomId);
    return new NextResponse(new Uint8Array(file.bytes), { headers: { ...boardHeaders, 'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline; filename="board.pdf"', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin' } });
  } catch (error) { return failure(error, 'group board file'); }
}
