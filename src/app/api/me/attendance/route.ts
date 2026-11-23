import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { myAttendance } from '@/lib/live-attendance';
import { attendanceFailure as failure, attendanceHeaders as headers } from '../../live/[id]/attendance/shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The signed-in student's own attendance, participation and allowed results. Never anyone else's. */
export async function GET(req: Request) {
  try { return NextResponse.json(await myAttendance(await requireRequestUser(req)), { headers }); }
  catch (error) { return failure(error); }
}
