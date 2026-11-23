import { NextResponse } from 'next/server';
import { requireRequestUser } from '@/lib/request-user';
import { AttendanceError, adjustAttendance, classAttendance, finalize, setPolicy } from '@/lib/live-attendance';
import { classroomAccess } from '@/lib/live-classroom';
import { attendanceFailure as failure, attendanceHeaders as headers, jsonBody } from './shared';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Host/admin: the class attendance + participation report (real database values only). */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  try { return NextResponse.json(await classAttendance(await requireRequestUser(req), (await props.params).id), { headers }); }
  catch (error) { return failure(error); }
}

/**
 * POST (JSON) { action: 'adjust', userId, status, reason } — reasoned correction (append-only history);
 *             { action: 'policy', policy | null }          — this class's thresholds;
 *             { action: 'recompute' }                      — re-apply today's policy to the frozen result (audited).
 */
export async function POST(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireRequestUser(req);
    const id = (await props.params).id;
    const body = await jsonBody(req) as { action?: unknown; policy?: unknown };
    if (body.action === 'adjust') return NextResponse.json(await adjustAttendance(user, id, body), { headers });
    if (body.action === 'policy') return NextResponse.json(await setPolicy(user, { liveClassId: id }, body.policy ?? null), { headers });
    if (body.action === 'recompute') {
      const { power, session } = await classroomAccess(user, id).catch(() => ({ power: null, session: null }));
      if (power !== 'host' || !session) throw new AttendanceError(403, 'غير مسموح');
      if (session.status !== 'ended') throw new AttendanceError(409, 'يُعاد الاحتساب بعد انتهاء الحصة فقط');
      return NextResponse.json({ updated: await finalize(id, user.id, true) }, { headers });
    }
    throw new AttendanceError(400, 'إجراء غير معروف');
  } catch (error) { return failure(error); }
}
