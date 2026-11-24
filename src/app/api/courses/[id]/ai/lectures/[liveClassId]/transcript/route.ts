import { NextResponse } from 'next/server';
import { lectureTranscript } from '@/lib/ai/lecture-ai';
import { aiFailure, aiHeaders as headers, aiViewer, transcriptFile } from '../../../../../../ai/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Published transcript, page by page (?from=&limit=), or as TXT / SRT / VTT (?format=). */
export async function GET(req: Request, props: { params: Promise<{ id: string; liveClassId: string }> }) {
  try {
    const p = await props.params;
    const q = new URL(req.url).searchParams;
    const format = q.get('format') ?? undefined;
    const r = await lectureTranscript(await aiViewer(req), p.id, p.liveClassId, { from: Number(q.get('from') ?? 0), limit: Number(q.get('limit') ?? 150), format });
    if ('file' in r && r.file !== undefined) return transcriptFile(r.file, r.format as 'txt' | 'srt' | 'vtt', `lecture-${p.liveClassId.slice(0, 24)}`);
    return NextResponse.json(r, { headers });
  } catch (error) { return aiFailure(error); }
}
