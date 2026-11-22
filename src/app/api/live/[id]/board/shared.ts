import { NextResponse } from 'next/server';
import { RequestUserError } from '@/lib/request-user';
import { ClassroomError } from '@/lib/live-classroom';

export const boardHeaders = { 'Cache-Control': 'private, no-store', Vary: 'Cookie, Authorization', 'X-Content-Type-Options': 'nosniff' };

export function boardFailure(error: unknown, label: string) {
  if (error instanceof RequestUserError || error instanceof ClassroomError) {
    return NextResponse.json({ error: error.message }, { status: error.status, headers: boardHeaders });
  }
  console.error(`[live board ${label}]`, error instanceof Error ? error.name : 'unknown');
  return NextResponse.json({ error: 'تعذّر تنفيذ الطلب' }, { status: 503, headers: boardHeaders });
}

export async function jsonBody(req: Request) {
  if (!(req.headers.get('content-type') ?? '').includes('application/json')) throw new ClassroomError(415, 'نوع الطلب غير مدعوم');
  return req.json().catch(() => { throw new ClassroomError(400, 'الطلب غير صالح'); });
}
