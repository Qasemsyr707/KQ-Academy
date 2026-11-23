import { NextResponse } from 'next/server';
import { verifyTemplateToken } from '@/lib/live-recording';
import { readBoardForRecording } from '@/lib/live-whiteboard';
import { boardFailure as failure, boardHeaders } from '../../board/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { ...boardHeaders, 'Referrer-Policy': 'no-referrer' };

/**
 * Board feed for the recording template only (LiveKit's headless recorder has no user session).
 * Requires the class-scoped template token, which is valid only while that recording is running.
 * Returns drawings, pages and stage, nothing about participants.
 */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const id = (await props.params).id;
    const params = new URL(req.url).searchParams;
    if (!await verifyTemplateToken(req.headers.get('x-kq-recorder') ?? params.get('rt'), id)) {
      return NextResponse.json({ error: 'غير مصرح' }, { status: 401, headers });
    }
    const raw = params.get('after');
    const after = raw !== null && /^\d{1,9}$/.test(raw) ? Number(raw) : undefined;
    return NextResponse.json(await readBoardForRecording(id, after), { headers });
  } catch (error) { return failure(error, 'recording feed'); }
}
