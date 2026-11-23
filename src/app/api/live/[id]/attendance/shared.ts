import { NextResponse } from 'next/server';
import { RequestUserError } from '@/lib/request-user';
import { AttendanceError } from '@/lib/live-attendance';

export const attendanceHeaders = { 'Cache-Control': 'private, no-store', Vary: 'Cookie, Authorization', 'X-Content-Type-Options': 'nosniff' };

export function attendanceFailure(error: unknown) {
  if (error instanceof RequestUserError || error instanceof AttendanceError) {
    return NextResponse.json({ error: error.message }, { status: error.status, headers: attendanceHeaders });
  }
  console.error('[attendance]', error instanceof Error ? error.name : 'unknown');
  return NextResponse.json({ error: 'تعذّر تنفيذ الطلب' }, { status: 503, headers: attendanceHeaders });
}

export async function jsonBody(req: Request) {
  if (!(req.headers.get('content-type') ?? '').includes('application/json')) throw new AttendanceError(415, 'نوع الطلب غير مدعوم');
  return req.json().catch(() => { throw new AttendanceError(400, 'الطلب غير صالح'); });
}
