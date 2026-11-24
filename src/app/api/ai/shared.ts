import { NextResponse } from 'next/server';
import { RequestUserError, requireRequestUser } from '@/lib/request-user';
import { LectureAIError } from '@/lib/ai/lecture-ai';

/** Private, never cached: AI content and drafts are per-user and per-permission. */
export const aiHeaders = { 'Cache-Control': 'private, no-store', Vary: 'Cookie, Authorization', 'X-Content-Type-Options': 'nosniff' };

export async function aiViewer(req: Request) {
  try { return await requireRequestUser(req); }
  catch (error) { if (error instanceof RequestUserError && error.status === 401) return null; throw error; }
}

export function aiFailure(error: unknown) {
  if (error instanceof LectureAIError || error instanceof RequestUserError) {
    return NextResponse.json({ error: error.message }, { status: error.status, headers: aiHeaders });
  }
  console.error('[lecture ai]', error instanceof Error ? error.name : 'unknown');
  return NextResponse.json({ error: 'تعذّر تنفيذ الطلب' }, { status: 503, headers: aiHeaders });
}

export async function aiJson(req: Request) {
  if (!(req.headers.get('content-type') ?? '').includes('application/json')) throw new LectureAIError(415, 'نوع الطلب غير مدعوم');
  const text = await req.text();
  if (text.length > 200_000) throw new LectureAIError(413, 'الطلب كبير جداً');
  try { return JSON.parse(text); } catch { throw new LectureAIError(400, 'الطلب غير صالح'); }
}

const ATTACH = { txt: 'text/plain; charset=utf-8', srt: 'application/x-subrip; charset=utf-8', vtt: 'text/vtt; charset=utf-8' } as const;
export function transcriptFile(file: string, format: keyof typeof ATTACH, name: string) {
  return new NextResponse(`\uFEFF${file}`, { headers: { ...aiHeaders, 'Content-Type': ATTACH[format], 'Content-Disposition': `attachment; filename="${name}.${format}"` } });
}
