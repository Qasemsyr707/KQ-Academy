import { prisma } from '@/lib/db';
import { roomName, roomService, sweepClass } from '@/lib/live-classroom';
import { enforceBreakoutJoin } from '@/lib/live-breakout';

/**
 * KQ Classroom Pro — ending LIVE access when access is revoked (ban, enrollment removed, account deleted).
 *
 * Refusing new tokens is not enough: someone already connected keeps receiving audio/video until LiveKit
 * disconnects them. So a revocation:
 *  1. writes one durable LiveAccessRevocation row per room the user may be in (class room + its open
 *     breakout rooms) BEFORE calling LiveKit — an outage never loses the decision;
 *  2. tries the removal at once; LiveKit "not in this room" counts as done; any other failure stays
 *     pending and is retried by the worker with back-off (never reported as done);
 *  3. join webhooks keep refusing the user afterwards (banned / unenrolled checks), so an old token, a
 *     second device or a reconnect cannot bring them back.
 * Nothing educational is deleted here: attendance, answers, progress and certificates stay as they are.
 */

export type RevokeReason = 'banned' | 'unenrolled' | 'deleted';
const MAX_BACKOFF_MS = 10 * 60_000;

async function kickOnce(livekitRoom: string, identity: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const svc = roomService();
  if (!svc) return { ok: false, error: 'livekit_not_configured' };
  try { await svc.removeParticipant(livekitRoom, identity); return { ok: true }; }
  catch (e) {
    const x = e as { status?: number; code?: string };
    if (x?.status === 404 || x?.code === 'not_found') return { ok: true }; // not (or no longer) in that room
    return { ok: false, error: x?.code ?? (e instanceof Error ? e.name : 'livekit_error') };
  }
}

async function attempt(row: { id: string; livekitRoom: string; userId: string; attempts: number }) {
  const r = await kickOnce(row.livekitRoom, row.userId);
  const attempts = row.attempts + 1;
  if (r.ok) await prisma.liveAccessRevocation.update({ where: { id: row.id }, data: { status: 'done', attempts, doneAt: new Date(), lastError: null } });
  else await prisma.liveAccessRevocation.update({ where: { id: row.id }, data: { attempts, lastError: r.error.slice(0, 120), nextAttemptAt: new Date(Date.now() + Math.min(MAX_BACKOFF_MS, 5000 * 2 ** Math.min(attempts, 10))) } });
  return r.ok;
}

/**
 * Removes the user from every LIVE class room they may be in (optionally only one course's classes) and
 * from that class's open breakout rooms. Returns how many removals LiveKit confirmed and how many are pending.
 */
export async function revokeLiveAccess(userId: string, reason: RevokeReason, scope: { courseId?: string } = {}) {
  const classes = await prisma.liveClass.findMany({
    where: { status: 'live', ...(scope.courseId ? { courseId: scope.courseId } : {}), participants: { some: { userId } } },
    select: { id: true, breakouts: { where: { status: { in: ['OPENING', 'ACTIVE', 'CLOSING'] } }, select: { rooms: { where: { status: 'OPEN' }, select: { livekitRoom: true } } } } },
  });
  const targets = classes.flatMap(c => [{ liveClassId: c.id, livekitRoom: roomName(c.id) }, ...c.breakouts.flatMap(b => b.rooms.map(r => ({ liveClassId: c.id, livekitRoom: r.livekitRoom })))]);
  if (reason === 'unenrolled' || reason === 'deleted') {
    // Leaves the groups too, so the class register shows them out; history (events, messages) is kept.
    await prisma.breakoutAssignment.deleteMany({ where: { userId, session: { liveClassId: { in: classes.map(c => c.id) }, status: { in: ['DRAFT', 'OPENING', 'ACTIVE', 'CLOSING'] } } } });
  }
  let removed = 0; let pending = 0;
  for (const t of targets) {
    // One pending row per user+room is enough; a second revocation reuses it.
    const existing = await prisma.liveAccessRevocation.findFirst({ where: { userId, livekitRoom: t.livekitRoom, status: 'pending' } });
    const row = existing ?? await prisma.liveAccessRevocation.create({ data: { userId, liveClassId: t.liveClassId, livekitRoom: t.livekitRoom, reason } });
    if (await attempt(row)) removed++; else pending++;
  }
  return { rooms: targets.length, removed, pending };
}

/** Worker: retries pending removals that are due. Independent of recording/AI work. */
export async function processRevocations(limit = 50) {
  const due = await prisma.liveAccessRevocation.findMany({ where: { status: 'pending', nextAttemptAt: { lte: new Date() } }, orderBy: { createdAt: 'asc' }, take: limit });
  let done = 0;
  for (const row of due) {
    // The room closed meanwhile: nobody can be in it any more.
    const live = await prisma.liveClass.findUnique({ where: { id: row.liveClassId }, select: { status: true } });
    if (!live || live.status !== 'live') { await prisma.liveAccessRevocation.update({ where: { id: row.id }, data: { status: 'done', doneAt: new Date(), lastError: 'class_not_live' } }); done++; continue; }
    if (await attempt(row)) done++;
  }
  return { due: due.length, done };
}

/**
 * Periodic safety net for access revoked WITHOUT passing through revokeLiveAccess (e.g. changed directly in
 * the database): every live class room is swept (banned / unenrolled / removed seats out) and every open
 * breakout room re-checks each connected identity with the same rule as its join webhook.
 */
export async function sweepRevokedAccess(limitClasses = 100) {
  const svc = roomService();
  if (!svc) return { classes: 0, removed: 0 };
  const live = await prisma.liveClass.findMany({ where: { status: 'live' }, select: { id: true }, take: limitClasses });
  let removed = 0;
  for (const c of live) {
    removed += (await sweepClass(c.id, true)).length;
    const rooms = await prisma.breakoutRoom.findMany({ where: { liveClassId: c.id, status: 'OPEN' }, select: { livekitRoom: true } });
    for (const r of rooms) {
      let people: { identity: string; kind?: unknown }[] = [];
      try { people = await svc.listParticipants(r.livekitRoom); } catch { continue; } // unknown ≠ allowed or refused
      for (const p of people) if (await enforceBreakoutJoin(r.livekitRoom, p.identity, p.kind).catch(() => false)) removed++;
    }
  }
  return { classes: live.length, removed };
}

/** One tick of the access jobs (pending retries, then the safety sweep). */
export async function runAccessJobs() {
  const retried = await processRevocations().catch(() => null);
  const swept = await sweepRevokedAccess().catch(() => null);
  return { retried, swept };
}
