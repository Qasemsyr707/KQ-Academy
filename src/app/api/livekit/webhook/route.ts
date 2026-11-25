import { NextResponse } from 'next/server';
import { WebhookReceiver } from 'livekit-server-sdk';
import { enforceJoin } from '@/lib/live-classroom';
import { applyEgressInfo } from '@/lib/live-recording';
import { enforceBreakoutJoin } from '@/lib/live-breakout';
import { attendanceFromWebhook } from '@/lib/live-attendance';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'no-store' };

/**
 * LiveKit webhook (configure in the LiveKit project: <app>/api/livekit/webhook).
 * The signature is verified with the project's API key/secret; unsigned or forged requests are rejected.
 * On participant_joined, anyone whose class seat is not admitted is removed immediately, whether or not
 * the host's panel is open. Safe to retry: removal is idempotent.
 * egress_started / egress_updated / egress_ended update the class recording; each delivery is applied once
 * (keyed by the event id) and states only move forward, so redelivered or out-of-order events are harmless.
 * No file transfer happens here: a completed recording is only queued for the processing job.
 * Attendance: participant_joined / participant_left / participant_connection_aborted / room_finished are
 * stored once per event id (server time) and the student's attendance is rebuilt; someone removed by the
 * seat check is not counted. The recorder and other non-human participants are never counted.
 */
export async function POST(req: Request) {
  const key = process.env.LIVEKIT_API_KEY?.trim();
  const secret = process.env.LIVEKIT_API_SECRET?.trim();
  if (!key || !secret) return NextResponse.json({ error: 'not configured' }, { status: 503, headers });
  const body = await req.text();
  if (body.length > 64_000) return NextResponse.json({ error: 'too large' }, { status: 413, headers });
  let event;
  try { event = await new WebhookReceiver(key, secret).receive(body, req.headers.get('authorization') ?? undefined); }
  catch { return NextResponse.json({ error: 'invalid signature' }, { status: 401, headers }); }
  try {
    let removed = false;
    if (event.event === 'participant_joined') {
      // "live_" rooms are classes, "bo_" rooms are breakout groups; each has its own admission rule.
      if (event.room?.name?.startsWith('bo_')) removed = await enforceBreakoutJoin(event.room.name, event.participant?.identity, event.participant?.kind);
      else removed = await enforceJoin(event.room?.name, event.participant?.identity, event.participant?.kind);
    }
    if (!removed && ['participant_joined', 'participant_left', 'participant_connection_aborted', 'room_finished'].includes(event.event)) {
      await attendanceFromWebhook(event as unknown as Parameters<typeof attendanceFromWebhook>[0]);
    }
    if ((event.event === 'egress_started' || event.event === 'egress_updated' || event.event === 'egress_ended') && event.egressInfo) {
      await applyEgressInfo(event.egressInfo, 'webhook', event.id ? `lk:${event.id}` : undefined);
    }
    return NextResponse.json({ ok: true }, { headers });
  } catch (error) {
    console.error('[livekit webhook]', error instanceof Error ? error.name : 'unknown');
    // 5xx lets LiveKit retry the delivery.
    return NextResponse.json({ error: 'temporary failure' }, { status: 503, headers });
  }
}
