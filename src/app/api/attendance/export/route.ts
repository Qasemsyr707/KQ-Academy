import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { AttendanceError } from '@/lib/live-attendance';
import { safeZone } from '@/lib/attendance-model';
import { buildTable, tableCsv, tablePdf } from '@/lib/attendance-export';
import { consume } from '@/lib/rate-limit';
import { attendanceFailure as failure, attendanceHeaders as headers } from '../../live/[id]/attendance/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const ID = /^[A-Za-z0-9_-]{1,200}$/;
const TYPES = new Set(['class', 'activity', 'groups', 'course', 'student']);
const RULE = { name: 'attendance-export', burst: 10, perMinute: 20 } as const;

/**
 * GET ?type=class|activity|groups|course|student&id=<class or course>&userId=&format=csv|pdf&tz=<IANA zone>
 * Same server-side permission checks as the on-screen reports; nothing from other courses is reachable.
 */
export async function GET(req: Request) {
  try {
    const user = await requireRequestUser(req);
    if (!consume(RULE, user.id).allowed) throw new AttendanceError(429, 'طلبات كثيرة، حاول بعد قليل');
    const q = new URL(req.url).searchParams;
    const type = q.get('type') ?? ''; const id = q.get('id') ?? ''; const userId = q.get('userId');
    const format = q.get('format') === 'pdf' ? 'pdf' : 'csv';
    if (!TYPES.has(type) || !ID.test(id) || (userId !== null && !ID.test(userId))) throw new AttendanceError(400, 'الطلب غير صالح');
    const table = await buildTable(user, type, id, userId, safeZone(q.get('tz')));
    const name = `kq-attendance-${type}-${id.slice(0, 24)}.${format}`;
    const body = format === 'pdf' ? new Uint8Array(await tablePdf(table)) : tableCsv(table);
    return new NextResponse(body, { headers: { ...headers, 'Content-Type': format === 'pdf' ? 'application/pdf' : 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"` } });
  } catch (error) { return failure(error); }
}
