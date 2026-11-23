import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { studentIntervals } from '@/lib/live-attendance';
import { attendanceFailure as failure, attendanceHeaders as headers } from '../../shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Host/admin: one student's connection intervals and correction history in this class. */
export async function GET(req: Request, props: { params: Promise<{ id: string; userId: string }> }) {
  try { const p = await props.params; return NextResponse.json(await studentIntervals(await requireRequestUser(req), p.id, p.userId), { headers }); }
  catch (error) { return failure(error); }
}
