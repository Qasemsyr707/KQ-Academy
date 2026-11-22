import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { ClassroomError } from '@/lib/live-classroom';
import { uploadPdf } from '@/lib/live-whiteboard';
import { MAX_DOCUMENT_BYTES } from '@/lib/private-file-storage';
import { boardFailure, boardHeaders } from '../shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST multipart/form-data with field "file": a PDF for the board (host only, private storage). */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const actor = await requireRequestUser(req, undefined, undefined, { multipart: true });
    const length = Number(req.headers.get('content-length') || 0);
    if (length > MAX_DOCUMENT_BYTES + 64 * 1024) throw new ClassroomError(413, 'حجم الملف يجب ألا يتجاوز 20 ميغابايت');
    if (!(req.headers.get('content-type') ?? '').startsWith('multipart/form-data')) throw new ClassroomError(415, 'نوع الطلب غير مدعوم');
    const form = await req.formData().catch(() => { throw new ClassroomError(400, 'الطلب غير صالح'); });
    const file = form.get('file');
    if (!(file instanceof File)) throw new ClassroomError(400, 'لم يُرفق ملف');
    if (file.size > MAX_DOCUMENT_BYTES) throw new ClassroomError(413, 'حجم الملف يجب ألا يتجاوز 20 ميغابايت');
    const result = await uploadPdf(actor, (await props.params).id, { name: file.name, type: file.type, bytes: Buffer.from(await file.arrayBuffer()) });
    return NextResponse.json(result, { status: 201, headers: boardHeaders });
  } catch (error) { return boardFailure(error, 'upload'); }
}
