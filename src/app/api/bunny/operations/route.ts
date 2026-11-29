import { NextResponse } from 'next/server';
import { BUNNY_PRIVATE_HEADERS, BunnyServerError, currentUploader } from '@/lib/bunny-upload-server';
import { listOperations } from '@/lib/bunny-upload-followup';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The instructor's own recent upload operations (optionally for one course). */
export async function GET(req: Request) {
  try {
    const user = await currentUploader();
    const courseId = new URL(req.url).searchParams.get('courseId') || undefined;
    if (courseId && courseId.length > 200) throw new BunnyServerError(400, 'معرّف الكورس غير صالح');
    return NextResponse.json({ operations: await listOperations(user, courseId) }, { headers: BUNNY_PRIVATE_HEADERS });
  } catch (error) {
    const known = error instanceof BunnyServerError;
    if (!known) console.error('Bunny operations list failed', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ error: known ? error.message : 'تعذر تحميل عمليات الرفع', code: known ? error.code : 'server_error' },
      { status: known ? error.status : 500, headers: BUNNY_PRIVATE_HEADERS });
  }
}
