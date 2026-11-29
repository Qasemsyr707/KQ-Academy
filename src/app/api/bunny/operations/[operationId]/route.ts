import { NextResponse } from 'next/server';
import { BUNNY_PRIVATE_HEADERS, BunnyServerError, currentUploader, isBunnyVideoId } from '@/lib/bunny-upload-server';
import { operationAction } from '@/lib/bunny-upload-followup';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** { action: 'check' | 'link' | 'auto-link' | 'dismiss' } on the instructor's own operation. */
export async function POST(req: Request, { params }: { params: Promise<{ operationId: string }> }) {
  try {
    const user = await currentUploader();
    const { operationId } = await params;
    if (!isBunnyVideoId(operationId)) throw new BunnyServerError(400, 'معرّف عملية الرفع غير صالح');
    let body: { action?: unknown };
    try { body = await req.json(); } catch { throw new BunnyServerError(400, 'طلب غير صالح'); }
    if (typeof body?.action !== 'string') throw new BunnyServerError(400, 'طلب غير صالح');
    return NextResponse.json({ operation: await operationAction(user, operationId, body.action) }, { headers: BUNNY_PRIVATE_HEADERS });
  } catch (error) {
    const known = error instanceof BunnyServerError;
    if (!known) console.error('Bunny operation action failed', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json({ error: known ? error.message : 'تعذر تنفيذ الإجراء؛ أعد المحاولة', code: known ? error.code : 'server_error' },
      { status: known ? error.status : 500, headers: BUNNY_PRIVATE_HEADERS });
  }
}
