import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { consume } from '@/lib/rate-limit';
import { LectureAIError, draftTranscriptFile, studio, studioAction } from '@/lib/ai/lecture-ai';
import { aiFailure, aiHeaders as headers, aiJson, transcriptFile } from '../../../ai/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Instructor AI studio: status, drafts (with answer keys), usage and audit. ?format=txt|srt|vtt exports a transcript version. */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireRequestUser(req);
    const id = (await props.params).id;
    const q = new URL(req.url).searchParams;
    const version = q.get('version') ? Number(q.get('version')) : undefined;
    const format = q.get('format');
    if (format === 'txt' || format === 'srt' || format === 'vtt') {
      return transcriptFile(await draftTranscriptFile(user, id, version, format), format, `lecture-${id.slice(0, 24)}-v${version ?? 'latest'}`);
    }
    return NextResponse.json(await studio(user, id, { version, from: q.get('from') ? Number(q.get('from')) : undefined }), { headers });
  } catch (error) { return aiFailure(error); }
}

/** POST (JSON) { action: start | regenerate | retry | cancel | editTranscript | publishTranscript | unpublishTranscript | review | publish | unpublish | editChapter | editQuestion | delete | purge }. */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireRequestUser(req);
    if (!consume({ name: 'ai-studio', burst: 20, perMinute: 60 }, user.id).allowed) throw new LectureAIError(429, 'طلبات كثيرة، حاول بعد قليل');
    return NextResponse.json(await studioAction(user, (await props.params).id, await aiJson(req)), { headers });
  } catch (error) { return aiFailure(error); }
}
