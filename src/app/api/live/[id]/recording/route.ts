import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { acknowledgeRecording, recordingState, retryProcessing, setVisibility, startRecording, stopRecording } from '@/lib/live-recording';
import { boardFailure as failure, boardHeaders as headers, jsonBody } from '../board/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Host: all recordings of the class with their real state. Everyone else in the class: is it recording. */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireRequestUser(req);
    return NextResponse.json(await recordingState(actor, (await props.params).id), { headers });
  } catch (error) { return failure(error, 'recording'); }
}

/** POST { action: start (requestKey) | stop (recordingId) | visibility | retry | ack } */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireRequestUser(req);
    const id = (await props.params).id;
    const body = await jsonBody(req) as Record<string, unknown>;
    const result = body?.action === 'start' ? await startRecording(actor, id, body)
      : body?.action === 'stop' ? await stopRecording(actor, id, body)
        : body?.action === 'visibility' ? await setVisibility(actor, id, body)
          : body?.action === 'retry' ? await retryProcessing(actor, id, body)
            : body?.action === 'ack' ? await acknowledgeRecording(actor, id)
              : null;
    if (!result) return NextResponse.json({ error: 'إجراء غير معروف' }, { status: 400, headers });
    return NextResponse.json(result, { headers });
  } catch (error) { return failure(error, 'recording'); }
}
