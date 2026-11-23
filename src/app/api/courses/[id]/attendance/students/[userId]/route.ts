import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { studentInCourse } from '@/lib/live-attendance';
import { attendanceFailure as failure, attendanceHeaders as headers } from '../../../../../live/[id]/attendance/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Course instructor/admin: one enrolled student's learning report in this course. */
export async function GET(req: Request, props: { params: Promise<{ id: string; userId: string }> }) {
  try { const p = await props.params; return NextResponse.json(await studentInCourse(await requireRequestUser(req), p.id, p.userId), { headers }); }
  catch (error) { return failure(error); }
}
