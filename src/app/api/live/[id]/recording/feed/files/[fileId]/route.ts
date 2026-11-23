import { NextResponse } from 'next/server';
import { verifyTemplateToken } from '@/lib/live-recording';
import { readBoardPdfForRecording } from '@/lib/live-whiteboard';
import { boardFailure as failure, boardHeaders } from '../../../../board/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** A board PDF for the recording template (template token required; this class's files only). */
export async function GET(req: Request, props: { params: Promise<{ id: string; fileId: string }> }) {
  try {
    const { id, fileId } = await props.params;
    const token = req.headers.get('x-kq-recorder') ?? new URL(req.url).searchParams.get('rt');
    if (!await verifyTemplateToken(token, id)) return NextResponse.json({ error: 'غير مصرح' }, { status: 401, headers: boardHeaders });
    const bytes = await readBoardPdfForRecording(id, fileId);
    return new NextResponse(new Uint8Array(bytes), { headers: { ...boardHeaders, 'Content-Type': 'application/pdf', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin' } });
  } catch (error) { return failure(error, 'recording file'); }
}
