import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { AttendanceError, courseAttendance, effectivePolicy, setPolicy } from '@/lib/live-attendance';
import { attendanceFailure as failure, attendanceHeaders as headers, jsonBody } from '../../../live/[id]/attendance/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Course instructor/admin: attendance across every class of the course, plus the course policy. */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const id = (await props.params).id;
    const report = await courseAttendance(await requireRequestUser(req), id);
    return NextResponse.json({ ...report, policy: await effectivePolicy('-', id) }, { headers });
  } catch (error) { return failure(error); }
}

/** POST (JSON) { action: 'policy', policy | null } — the course-wide thresholds (a class may override). */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireRequestUser(req);
    const body = await jsonBody(req) as { action?: unknown; policy?: unknown };
    if (body.action !== 'policy') throw new AttendanceError(400, 'إجراء غير معروف');
    return NextResponse.json(await setPolicy(user, { courseId: (await props.params).id }, body.policy ?? null), { headers });
  } catch (error) { return failure(error); }
}
