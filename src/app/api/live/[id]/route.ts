import { NextResponse } from 'next/server';
import { requireRequestUser, RequestUserError } from '@/lib/request-user';
import { LiveSessionError, transitionLiveSession } from '@/lib/live-sessions';
import { closeLiveRoom, syncRoomSettings } from '@/lib/live-classroom';
import { stopActiveRecordings } from '@/lib/live-recording';
import { closeAllBreakouts } from '@/lib/live-breakout';
import { closeClassAttendance } from '@/lib/live-attendance';

const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie, Authorization' };

/**
 * PATCH { action: 'start' | 'end' | 'cancel' }.
 * start  : upcoming -> live   (sent by the host's studio only after it connected to LiveKit)
 * end    : live|upcoming -> ended
 * cancel : upcoming -> cancelled
 * Only the session's host, OWNER, or an ADMIN with LIVE_CLASSES may change it.
 */
export async function PATCH(req: Request, props: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireRequestUser(req, ['INSTRUCTOR', 'ADMIN', 'OWNER']);
    const { id } = await props.params;
    const body = await req.json().catch(() => null);
    const result = await transitionLiveSession(user, id, body?.action);
    // Ending must also close the LiveKit room; the database status alone would leave people connected.
    // Recordings are stopped first, so their files are finalised before the room is deleted.
    const recordingsStopped = result.status === 'ended' ? await stopActiveRecordings(id, user.id).catch(() => 0) : undefined;
    const breakoutsClosed = result.status === 'ended' ? await closeAllBreakouts(id, user.id).catch(() => 0) : undefined;
    const roomClosed = result.status === 'ended' ? await closeLiveRoom(user.id, id) : undefined;
    // Closes open attendance at the end time and freezes results; the scheduled reconciliation retries on failure.
    const attendanceFinalized = result.status === 'ended' ? await closeClassAttendance(id, user.id).catch(() => null) : undefined;
    if (result.status === 'live') await syncRoomSettings(id).catch(() => undefined);
    return NextResponse.json({ success: true, status: result.status, roomClosed, recordingsStopped, breakoutsClosed, attendanceFinalized }, { headers });
  } catch (error) {
    if (error instanceof RequestUserError || error instanceof LiveSessionError) return NextResponse.json({ error: error.message }, { status: error.status, headers });
    console.error('[live status]', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'تعذّر تحديث حالة الجلسة' }, { status: 500, headers });
  }
}
