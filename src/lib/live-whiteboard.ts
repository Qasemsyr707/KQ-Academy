import { createHash } from 'node:crypto';
import { DataPacket_Kind } from 'livekit-server-sdk';
import { PDFDocument } from 'pdf-lib';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { ClassroomError, classroomAccess, roomName, roomService } from '@/lib/live-classroom';
import { consume } from '@/lib/rate-limit';
import { markRecording } from '@/lib/live-recording';
import { MAX_DOCUMENT_BYTES, isPrivateFileId, readPrivateFile, storePrivateFile } from '@/lib/private-file-storage';
import {
  BoardInputError, PAGE_WIDTH, applyAll, applyOp, emptyState, mayModify, pageElements, parseNewElement, parseOpRequest, parsePatch,
  type BoardElement, type BoardOp, type BoardState, type OwnerRole,
} from '@/lib/whiteboard-model';

/**
 * KQ Classroom Pro — whiteboard server. PostgreSQL is the source of truth:
 *  - every edit gets the next sequence number inside a transaction that locks the board row;
 *  - it is stored before the caller gets its acknowledgement and before anything is broadcast;
 *  - a retried request (same actor + clientOpId) returns the original sequence number, never a copy;
 *  - LiveKit only carries notifications; a client that misses one fetches the range it lacks.
 * Laser-pointer movement is never sent here: it is ephemeral and travels peer-to-peer over LiveKit.
 */

export const BOARD_TOPIC = 'kq-board';
export const SNAPSHOT_EVERY = 100;
const MAX_OPS_PER_FETCH = 2000;
const MAX_PAGES = 200;
const MAX_ELEMENTS_PER_PAGE = 5000;
const MAX_OP_BYTES = 48_000;
const BROADCAST_LIMIT = 12_000; // larger operations are announced by number only and fetched
const DRAW_RULE = { name: 'live-board-draw', burst: 120, perMinute: 900 } as const;
const CONTROL_RULE = { name: 'live-board-control', burst: 30, perMinute: 120 } as const;
const UPLOAD_RULE = { name: 'live-board-upload', burst: 3, perMinute: 6 } as const;

type Actor = { id: string; role?: string | null };
type Power = OwnerRole;
type Tx = Prisma.TransactionClient;

const BOARD_SELECT = { id: true, liveClassId: true, courseId: true, seq: true, theme: true, stage: true, activePageId: true, editLocked: true, allowExport: true } as const;
type BoardRow = Prisma.LiveBoardGetPayload<{ select: typeof BOARD_SELECT }>;

/** Who is asking: the host, an assistant, an admitted student — or nobody allowed to see this board. */
export async function boardAccess(actor: Actor, id: string) {
  const { session, power, seat } = await classroomAccess(actor, id);
  if (power) return { session, power: power as Power };
  if (seat?.status !== 'admitted') throw new ClassroomError(403, 'لا تملك صلاحية الوصول إلى سبورة هذه الحصة');
  // Seats are only created for enrolled students; re-check so an unenrolled account can never read content.
  const enrolled = await prisma.enrollment.findUnique({ where: { userId_courseId: { userId: actor.id, courseId: session.course.id } }, select: { id: true } });
  if (!enrolled) throw new ClassroomError(403, 'لا تملك صلاحية الوصول إلى سبورة هذه الحصة');
  return { session, power: 'student' as Power };
}

/**
 * Board scope: the class's main board (roomId null) or one breakout room's board. Both use the same engine
 * and tables; only the scope key, the access rule and the LiveKit room that is notified differ.
 */
const scopeKey = (liveId: string, roomId: string | null) => (roomId ? `bo:${roomId}` : liveId);
const livekitRoomOf = (liveId: string, roomId: string | null) => (roomId ? `bo_${roomId}` : roomName(liveId));
type Group = { id: string; status: string; session: { status: string; allowDraw: boolean } };

/**
 * Access to a board. Main board: as before. Group board: the host and assistants of the class, or a student
 * currently assigned (by the server) to that open room; everyone else, including other groups, is refused.
 */
async function scopedAccess(actor: Actor, id: string, roomId: string | null) {
  if (!roomId) return { ...(await boardAccess(actor, id)), group: null as Group | null };
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(roomId)) throw new ClassroomError(400, 'الغرفة غير صالحة');
  const { session, power } = await classroomAccess(actor, id);
  const group = await prisma.breakoutRoom.findFirst({ where: { id: roomId, liveClassId: id },
    select: { id: true, status: true, session: { select: { id: true, status: true, allowDraw: true } } } });
  if (!group) throw new ClassroomError(404, 'الغرفة غير موجودة');
  if (power) return { session, power: power as Power, group };
  const member = await boardAccess(actor, id); // admitted seat + enrolment, as for the main board
  const assignment = await prisma.breakoutAssignment.findUnique({ where: { sessionId_userId: { sessionId: group.session.id, userId: actor.id } }, select: { roomId: true, returnedAt: true } });
  if (assignment?.roomId !== group.id || assignment.returnedAt || group.status !== 'OPEN' || group.session.status !== 'ACTIVE') {
    throw new ClassroomError(403, 'هذه السبورة لمجموعة أخرى');
  }
  return { session: member.session, power: 'student' as Power, group };
}

/** Creates the board and its first page on first use (idempotent and safe under concurrency). */
async function ensureBoard(session: { id: string; course: { id: string } }, roomId: string | null = null): Promise<BoardRow> {
  const key = scopeKey(session.id, roomId);
  const existing = await prisma.liveBoard.findUnique({ where: { scopeKey: key }, select: BOARD_SELECT });
  if (existing?.activePageId) return existing;
  return prisma.$transaction(async tx => {
    // INSERT … ON CONFLICT DO NOTHING: many students opening a new class at the same moment all succeed.
    // (Prisma's upsert is read-then-insert, so concurrent first loads collided on scopeKey and failed.)
    await tx.liveBoard.createMany({ data: [{ liveClassId: session.id, courseId: session.course.id, scopeKey: key, breakoutRoomId: roomId }], skipDuplicates: true });
    const [row] = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "LiveBoard" WHERE "scopeKey" = ${key} FOR UPDATE`;
    const board = await tx.liveBoard.findUniqueOrThrow({ where: { id: row.id }, select: BOARD_SELECT });
    if (board.activePageId) return board;
    const page = await tx.liveBoardPage.create({ data: { boardId: board.id, position: 0, width: PAGE_WIDTH, height: 900 } });
    return tx.liveBoard.update({ where: { id: board.id }, data: { activePageId: page.id }, select: BOARD_SELECT });
  });
}

// ---------------------------------------------------------------- authoritative state + snapshots

const cache = new Map<string, { seq: number; state: BoardState }>();

const toOp = (row: { seq: number; pageId: string; actorId: string; clientOpId: string; type: string; elementId: string | null; data: Prisma.JsonValue }): BoardOp =>
  ({ seq: row.seq, pageId: row.pageId, actorId: row.actorId, clientOpId: row.clientOpId, type: row.type as BoardOp['type'], elementId: row.elementId, data: row.data });

const OP_FIELDS = { seq: true, pageId: true, actorId: true, clientOpId: true, type: true, elementId: true, data: true } as const;

/** State at `seq`: the newest verified snapshot at or below it, plus the operations after it. */
async function stateAt(db: Tx | typeof prisma, boardId: string, seq: number): Promise<BoardState> {
  const hit = cache.get(boardId);
  if (hit?.seq === seq) return hit.state;
  let base = emptyState();
  let from = 0;
  const snapshots = await db.liveBoardSnapshot.findMany({ where: { boardId, upToSeq: { lte: seq } }, orderBy: { upToSeq: 'desc' }, take: 3 });
  for (const snap of snapshots) {
    // A damaged snapshot is skipped, never trusted: the operations it covers are still stored.
    if (sha(snap.state) === snap.sha256) { base = snap.state as unknown as BoardState; from = snap.upToSeq; break; }
  }
  const ops = await db.liveBoardOp.findMany({ where: { boardId, seq: { gt: from, lte: seq } }, orderBy: { seq: 'asc' }, select: OP_FIELDS });
  const state = applyAll(base, ops.map(toOp));
  cache.set(boardId, { seq, state });
  if (cache.size > 500) cache.delete(cache.keys().next().value as string);
  return state;
}

/** Canonical JSON (sorted keys): PostgreSQL JSONB does not keep key order, so hashes use this form. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}
const sha = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

/**
 * Writes a snapshot and reads it back to verify it. Operations are never deleted here: a snapshot only
 * speeds up loading, so a failed or damaged one costs time, not content.
 */
export async function writeSnapshot(boardId: string, seq: number) {
  const state = await stateAt(prisma, boardId, seq);
  const digest = sha(state);
  try {
    await prisma.liveBoardSnapshot.create({ data: { boardId, upToSeq: seq, state: state as unknown as Prisma.InputJsonValue, sha256: digest } });
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') return true; // already written by a parallel request
    throw error;
  }
  const check = await prisma.liveBoardSnapshot.findUnique({ where: { boardId_upToSeq: { boardId, upToSeq: seq } } });
  return !!check && sha(check.state) === digest && check.sha256 === digest;
}

// ---------------------------------------------------------------- broadcast (best effort)

async function broadcast(liveId: string, payload: { t: 'op' | 'meta'; seq?: number; op?: BoardOp }, roomId: string | null = null) {
  const svc = roomService();
  if (!svc) return false;
  try {
    let body = JSON.stringify(payload);
    if (body.length > BROADCAST_LIMIT && payload.op) body = JSON.stringify({ t: 'op', seq: payload.seq, ref: true });
    await svc.sendData(livekitRoomOf(liveId, roomId), new TextEncoder().encode(body), DataPacket_Kind.RELIABLE, { topic: BOARD_TOPIC });
    return true;
  } catch { return false; } // clients also poll, so a lost notification only delays them
}

// ---------------------------------------------------------------- reading

async function grantOf(boardId: string, userId: string) {
  return prisma.liveBoardGrant.findUnique({ where: { boardId_userId: { boardId, userId } }, select: { allowed: true, setByRole: true } });
}

function canDraw(power: Power, board: BoardRow, status: string, grant: { allowed: boolean } | null, group: Group | null = null) {
  if (status === 'ended' || status === 'cancelled') return false;
  if (power === 'host') return true;
  if (group) {
    // Group boards: members draw while their room is open (if the host allows drawing in groups).
    if (board.editLocked) return false;
    if (power === 'assistant') return true;
    return group.status === 'OPEN' && group.session.status === 'ACTIVE' && group.session.allowDraw;
  }
  if (status !== 'live' || board.editLocked) return false;
  return power === 'assistant' || grant?.allowed === true;
}

async function meta(board: BoardRow, power: Power, status: string, actorId: string, group: Group | null = null) {
  const [pages, grant, grants] = await Promise.all([
    prisma.liveBoardPage.findMany({ where: { boardId: board.id }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, position: true, kind: true, fileId: true, pdfPage: true, width: true, height: true } }),
    power === 'student' && !group ? grantOf(board.id, actorId) : null,
    power === 'student' || group ? [] : prisma.liveBoardGrant.findMany({ where: { boardId: board.id }, select: { userId: true, allowed: true, setByRole: true } }),
  ]);
  return {
    seq: board.seq, theme: board.theme, stage: board.stage, activePageId: board.activePageId, editLocked: board.editLocked,
    allowExport: board.allowExport, pages, power, canDraw: canDraw(power, board, status, grant, group),
    canExport: !group && (power !== 'student' || board.allowExport), grants, scope: group ? 'group' : 'main',
  };
}

/**
 * GET: without `after` (late joiner, page refresh) the full state; with `after` (reconnect, missed
 * notification) only the operations after it, in order. Too far behind falls back to the full state.
 */
export async function readBoard(actor: Actor, id: string, after?: number, roomId: string | null = null) {
  const { session, power, group } = await scopedAccess(actor, id, roomId);
  const board = await ensureBoard(session, roomId);
  const info = await meta(board, power, session.status, actor.id, group);
  if (after !== undefined && Number.isInteger(after) && after >= 0 && after <= board.seq && board.seq - after <= MAX_OPS_PER_FETCH) {
    const ops = await prisma.liveBoardOp.findMany({ where: { boardId: board.id, seq: { gt: after, lte: board.seq } }, orderBy: { seq: 'asc' }, select: OP_FIELDS });
    return { ...info, ops: ops.map(toOp) };
  }
  return { ...info, state: await stateAt(prisma, board.id, board.seq) };
}

// ---------------------------------------------------------------- writing operations

export async function submitOp(actor: Actor, id: string, body: unknown, roomId: string | null = null) {
  if (!consume(DRAW_RULE, actor.id).allowed) throw new ClassroomError(429, 'عمليات كثيرة خلال وقت قصير');
  if (JSON.stringify(body ?? null).length > MAX_OP_BYTES) throw new ClassroomError(413, 'العملية كبيرة جداً');
  let request;
  try { request = parseOpRequest(body); } catch (e) { throw new ClassroomError(400, (e as Error).message); }
  const { session, power, group } = await scopedAccess(actor, id, roomId);
  const boardId = (await ensureBoard(session, roomId)).id;

  const result = await prisma.$transaction(async tx => {
    // Locks the board: operations of one board are numbered strictly one after another.
    await tx.$queryRaw`SELECT id FROM "LiveBoard" WHERE id = ${boardId} FOR UPDATE`;
    const board = await tx.liveBoard.findUniqueOrThrow({ where: { id: boardId }, select: BOARD_SELECT });
    // Retry of an operation already stored: same answer, nothing new is written or broadcast.
    const previous = await tx.liveBoardOp.findUnique({ where: { boardId_actorId_clientOpId: { boardId, actorId: actor.id, clientOpId: request.clientOpId } }, select: OP_FIELDS });
    if (previous) return { op: toOp(previous), duplicate: true, board };
    // Permission is checked on every operation, so a revoked grant stops the very next stroke.
    const grant = power === 'student' && !group ? await grantOf(boardId, actor.id) : null;
    // A group's state is re-read inside the transaction: a closed room or a moved student stops at once.
    const liveGroup = group ? await tx.breakoutRoom.findUnique({ where: { id: group.id }, select: { id: true, status: true, session: { select: { status: true, allowDraw: true } } } }) : null;
    if (group && power === 'student') {
      const still = await tx.breakoutAssignment.findFirst({ where: { roomId: group.id, userId: actor.id, returnedAt: null }, select: { id: true } });
      if (!still) throw new ClassroomError(403, 'لم تعد في هذه المجموعة');
    }
    if (!canDraw(power, board, session.status, grant, liveGroup)) throw new ClassroomError(403, board.editLocked ? 'السبورة مقفلة من المدرّب' : 'لا تملك إذن الرسم على السبورة');
    if ((request.type === 'clearPage' || request.type === 'clearUser') && power !== 'host') throw new ClassroomError(403, 'هذا الإجراء للمدرّب فقط');
    const page = await tx.liveBoardPage.findFirst({ where: { id: request.pageId, boardId }, select: { id: true } });
    if (!page) throw new ClassroomError(404, 'الصفحة غير موجودة');

    const state = await stateAt(tx, boardId, board.seq);
    const elements = state[request.pageId] ?? {};
    const seq = board.seq + 1;
    let data: unknown = null;
    try {
      if (request.type === 'add') {
        if (Object.keys(elements).length >= MAX_ELEMENTS_PER_PAGE) throw new ClassroomError(409, 'امتلأت هذه الصفحة؛ أضف صفحة جديدة');
        const element = parseNewElement(request.data);
        if (elements[element.id] || Object.values(state).some(p => p[element.id])) throw new ClassroomError(409, 'العنصر موجود مسبقاً');
        data = { ...element, owner: actor.id, ownerRole: power, z: seq } satisfies BoardElement;
        request.elementId = element.id;
      } else if (request.type === 'update' || request.type === 'delete') {
        const target = elements[request.elementId!];
        if (!target) throw new ClassroomError(404, 'العنصر غير موجود');
        if (!mayModify(target, actor.id, power)) throw new ClassroomError(403, 'لا يمكنك تعديل رسومات غيرك');
        if (request.type === 'update') data = parsePatch(request.data, target.kind);
      } else if (request.type === 'clearUser') {
        data = { userId: (request.data as { userId: string }).userId };
      }
    } catch (e) {
      if (e instanceof BoardInputError) throw new ClassroomError(400, e.message);
      throw e;
    }
    const stored = await tx.liveBoardOp.create({
      data: { boardId, seq, pageId: request.pageId, actorId: actor.id, clientOpId: request.clientOpId, type: request.type,
        elementId: request.elementId, data: data === null ? undefined : (data as Prisma.InputJsonValue) },
      select: OP_FIELDS,
    });
    await tx.liveBoard.update({ where: { id: boardId }, data: { seq } });
    if (request.type === 'clearPage' || request.type === 'clearUser') {
      await tx.liveClassAuditLog.create({ data: { liveClassId: id, actorId: actor.id, action: `board.${request.type}`,
        targetUserId: request.type === 'clearUser' ? (data as { userId: string }).userId : null, detail: { pageId: request.pageId, seq } } });
    }
    const op = toOp(stored);
    return { op, duplicate: false, board, next: applyOp(state, op) };
  }, { timeout: 15_000 });

  if (!result.duplicate) {
    cache.set(boardId, { seq: result.op.seq, state: result.next! });
    await broadcast(id, { t: 'op', seq: result.op.seq, op: result.op }, roomId);
    if (result.op.seq % SNAPSHOT_EVERY === 0) void writeSnapshot(boardId, result.op.seq).catch(() => undefined);
  }
  return { seq: result.op.seq, duplicate: result.duplicate, op: result.op };
}

// ---------------------------------------------------------------- control: grants, lock, stage, pages

const HOST_ONLY = new Set(['lock', 'unlock', 'stage', 'theme', 'page', 'addPage', 'allowExport']);

const GROUP_ACTIONS = new Set(['lock', 'unlock', 'theme', 'page', 'addPage']);
const GROUP_MEMBER_ACTIONS = new Set(['page', 'addPage']);

export async function controlBoard(actor: Actor, id: string, body: unknown, roomId: string | null = null) {
  if (!consume(CONTROL_RULE, actor.id).allowed) throw new ClassroomError(429, 'إجراءات كثيرة خلال وقت قصير');
  const raw = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const action = typeof raw?.action === 'string' ? raw.action : '';
  if (roomId) return controlGroupBoard(actor, id, roomId, raw, action);
  if (action === 'pushToGroups' || action === 'showGroup') return shareBetweenBoards(actor, id, raw, action);
  const { session, power } = await boardAccess(actor, id);
  if (power === 'student') throw new ClassroomError(403, 'لا تملك صلاحية إدارة السبورة');
  if (!raw || !(HOST_ONLY.has(action) || action === 'grant' || action === 'revoke')) throw new ClassroomError(400, 'إجراء غير معروف');
  if (HOST_ONLY.has(action) && power !== 'host') throw new ClassroomError(403, 'هذا الإجراء للمدرّب فقط');
  const board = await ensureBoard(session);
  const log = (detail: object, targetUserId: string | null = null) =>
    prisma.liveClassAuditLog.create({ data: { liveClassId: id, actorId: actor.id, action: `board.${action}`, targetUserId, detail: detail as Prisma.InputJsonValue } });

  switch (action) {
    case 'grant':
    case 'revoke': {
      const userId = typeof raw.userId === 'string' ? raw.userId : '';
      const seat = userId ? await prisma.liveClassParticipant.findUnique({ where: { liveClassId_userId: { liveClassId: id, userId } }, select: { status: true, role: true } }) : null;
      if (!seat || seat.status !== 'admitted') throw new ClassroomError(404, 'الطالب ليس في الحصة');
      if (seat.role === 'assistant') throw new ClassroomError(409, 'المساعد يرسم دون إذن منفصل');
      const current = await grantOf(board.id, userId);
      // An assistant never overrides the host: a decision the host made stays until the host changes it.
      if (power === 'assistant' && current?.setByRole === 'host') throw new ClassroomError(403, 'قرار المدرّب لا يغيّره المساعد');
      const allowed = action === 'grant';
      await prisma.liveBoardGrant.upsert({
        where: { boardId_userId: { boardId: board.id, userId } },
        update: { allowed, setBy: actor.id, setByRole: power },
        create: { boardId: board.id, userId, allowed, setBy: actor.id, setByRole: power },
      });
      await log({ allowed }, userId);
      break;
    }
    case 'lock':
    case 'unlock':
      await prisma.liveBoard.update({ where: { id: board.id }, data: { editLocked: action === 'lock' } });
      await log({});
      break;
    case 'allowExport':
      if (typeof raw.value !== 'boolean') throw new ClassroomError(400, 'قيمة غير صالحة');
      await prisma.liveBoard.update({ where: { id: board.id }, data: { allowExport: raw.value } });
      await log({ value: raw.value });
      break;
    case 'stage':
      if (raw.value !== 'video' && raw.value !== 'board') throw new ClassroomError(400, 'عرض غير صالح');
      await prisma.liveBoard.update({ where: { id: board.id }, data: { stage: raw.value } });
      await markRecording(id, 'stage', null, raw.value === 'board' ? 'السبورة' : 'الفيديو');
      break;
    case 'theme':
      if (raw.value !== 'light' && raw.value !== 'dark') throw new ClassroomError(400, 'مظهر غير صالح');
      await prisma.liveBoard.update({ where: { id: board.id }, data: { theme: raw.value } });
      break;
    case 'page': {
      const pageId = typeof raw.pageId === 'string' ? raw.pageId : '';
      const page = await prisma.liveBoardPage.findFirst({ where: { id: pageId, boardId: board.id }, select: { id: true } });
      if (!page) throw new ClassroomError(404, 'الصفحة غير موجودة');
      await prisma.liveBoard.update({ where: { id: board.id }, data: { activePageId: page.id } });
      await markRecording(id, 'page', page.id, null);
      break;
    }
    case 'addPage': {
      const count = await prisma.liveBoardPage.count({ where: { boardId: board.id } });
      if (count >= MAX_PAGES) throw new ClassroomError(409, 'وصلت السبورة إلى الحد الأقصى من الصفحات');
      const page = await prisma.liveBoardPage.create({ data: { boardId: board.id, position: count, width: PAGE_WIDTH, height: 900 } });
      await prisma.liveBoard.update({ where: { id: board.id }, data: { activePageId: page.id } });
      break;
    }
  }
  await broadcast(id, { t: 'meta' });
  return readBoard(actor, id, board.seq);
}

/** Group board controls: pages for members; lock and theme for the host and assistants. */
async function controlGroupBoard(actor: Actor, id: string, roomId: string, raw: Record<string, unknown> | null, action: string) {
  const { session, power, group } = await scopedAccess(actor, id, roomId);
  if (!raw || !GROUP_ACTIONS.has(action)) throw new ClassroomError(400, 'إجراء غير متاح لسبورة المجموعة');
  if (power === 'student' && (!GROUP_MEMBER_ACTIONS.has(action) || !canDraw(power, await ensureBoard(session, roomId), session.status, null, group))) {
    throw new ClassroomError(403, 'لا تملك صلاحية هذا الإجراء');
  }
  if ((action === 'lock' || action === 'unlock') && power === 'student') throw new ClassroomError(403, 'هذا الإجراء للمدرّب');
  const board = await ensureBoard(session, roomId);
  if (action === 'lock' || action === 'unlock') await prisma.liveBoard.update({ where: { id: board.id }, data: { editLocked: action === 'lock' } });
  if (action === 'theme') {
    if (raw.value !== 'light' && raw.value !== 'dark') throw new ClassroomError(400, 'مظهر غير صالح');
    await prisma.liveBoard.update({ where: { id: board.id }, data: { theme: raw.value } });
  }
  if (action === 'page') {
    const page = await prisma.liveBoardPage.findFirst({ where: { id: typeof raw.pageId === 'string' ? raw.pageId : '', boardId: board.id }, select: { id: true } });
    if (!page) throw new ClassroomError(404, 'الصفحة غير موجودة');
    await prisma.liveBoard.update({ where: { id: board.id }, data: { activePageId: page.id } });
  }
  if (action === 'addPage') {
    const count = await prisma.liveBoardPage.count({ where: { boardId: board.id } });
    if (count >= MAX_PAGES) throw new ClassroomError(409, 'وصلت السبورة إلى الحد الأقصى من الصفحات');
    const page = await prisma.liveBoardPage.create({ data: { boardId: board.id, position: count, width: PAGE_WIDTH, height: 900 } });
    await prisma.liveBoard.update({ where: { id: board.id }, data: { activePageId: page.id } });
  }
  await broadcast(id, { t: 'meta' }, roomId);
  return readBoard(actor, id, board.seq, roomId);
}

const PAGE_FIELDS = { id: true, position: true, kind: true, fileId: true, pdfPage: true, width: true, height: true } as const;

/**
 * Host only. pushToGroups: the main board's current page (blank or a PDF page, by reference: the PDF file is
 * not copied) becomes the current page of every open group board. showGroup: a group's current page and its
 * drawings are copied onto a new page of the main board, so the class can see that group's work.
 */
async function shareBetweenBoards(actor: Actor, id: string, raw: Record<string, unknown> | null, action: string) {
  const { session, power } = await boardAccess(actor, id);
  if (power !== 'host') throw new ClassroomError(403, 'هذا الإجراء للمدرّب فقط');
  const main = await ensureBoard(session);
  const log = (detail: object) => prisma.liveClassAuditLog.create({ data: { liveClassId: id, actorId: actor.id, action: `board.${action}`, detail: detail as Prisma.InputJsonValue } });
  if (action === 'pushToGroups') {
    const page = await prisma.liveBoardPage.findFirst({ where: { id: main.activePageId ?? '', boardId: main.id }, select: PAGE_FIELDS });
    if (!page) throw new ClassroomError(404, 'الصفحة غير موجودة');
    const rooms = await prisma.breakoutRoom.findMany({ where: { liveClassId: id, status: 'OPEN', session: { status: 'ACTIVE' } }, select: { id: true } });
    for (const room of rooms) {
      const board = await ensureBoard(session, room.id);
      const count = await prisma.liveBoardPage.count({ where: { boardId: board.id } });
      if (count >= MAX_PAGES) continue;
      const copy = await prisma.liveBoardPage.create({ data: { boardId: board.id, position: count, kind: page.kind, fileId: page.fileId, pdfPage: page.pdfPage, width: page.width, height: page.height } });
      await prisma.liveBoard.update({ where: { id: board.id }, data: { activePageId: copy.id } });
      await broadcast(id, { t: 'meta' }, room.id);
    }
    await log({ pageId: page.id, rooms: rooms.length });
    return { pushed: rooms.length };
  }
  const roomId = typeof raw?.roomId === 'string' ? raw.roomId : '';
  const room = await prisma.breakoutRoom.findFirst({ where: { id: roomId, liveClassId: id }, select: { id: true, name: true } });
  if (!room) throw new ClassroomError(404, 'الغرفة غير موجودة');
  const groupBoard = await prisma.liveBoard.findUnique({ where: { scopeKey: scopeKey(id, room.id) }, select: BOARD_SELECT });
  const source = groupBoard ? await prisma.liveBoardPage.findFirst({ where: { id: groupBoard.activePageId ?? '', boardId: groupBoard.id }, select: PAGE_FIELDS }) : null;
  if (!groupBoard || !source) throw new ClassroomError(404, 'لا توجد سبورة لهذه المجموعة بعد');
  const elements = pageElements(await stateAt(prisma, groupBoard.id, groupBoard.seq), source.id);
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "LiveBoard" WHERE id = ${main.id} FOR UPDATE`;
    const board = await tx.liveBoard.findUniqueOrThrow({ where: { id: main.id }, select: BOARD_SELECT });
    const count = await tx.liveBoardPage.count({ where: { boardId: main.id } });
    if (count >= MAX_PAGES) throw new ClassroomError(409, 'وصلت السبورة إلى الحد الأقصى من الصفحات');
    const page = await tx.liveBoardPage.create({ data: { boardId: main.id, position: count, kind: source.kind, fileId: source.fileId, pdfPage: source.pdfPage, width: source.width, height: source.height } });
    let seq = board.seq;
    for (const [i, e] of elements.entries()) {
      seq += 1;
      // New ids on the main board; authorship is kept so the work stays attributed to its group members.
      const copy = { ...e, id: `g${page.id.slice(-10)}${i}`, z: seq };
      await tx.liveBoardOp.create({ data: { boardId: main.id, seq, pageId: page.id, actorId: actor.id, clientOpId: `show-${page.id}-${i}`, type: 'add', elementId: copy.id, data: copy as unknown as Prisma.InputJsonValue } });
    }
    await tx.liveBoard.update({ where: { id: main.id }, data: { seq, activePageId: page.id } });
    return { pageId: page.id, seq };
  }, { timeout: 30_000 });
  cache.delete(main.id);
  await log({ roomId: room.id, elements: elements.length });
  await broadcast(id, { t: 'meta' });
  return { pageId: result.pageId, copied: elements.length };
}

// ---------------------------------------------------------------- PDF

/** Uploads a PDF to private storage and appends one board page per PDF page (host only). */
export async function uploadPdf(actor: Actor, id: string, file: { name: string; type: string; bytes: Buffer }) {
  if (!consume(UPLOAD_RULE, actor.id).allowed) throw new ClassroomError(429, 'انتظر قليلاً قبل رفع ملف آخر');
  const { session, power } = await boardAccess(actor, id);
  if (power !== 'host') throw new ClassroomError(403, 'رفع الملفات للمدرّب فقط');
  if (!file.bytes.length || file.bytes.length > MAX_DOCUMENT_BYTES) throw new ClassroomError(413, 'حجم الملف يجب ألا يتجاوز 20 ميغابايت');
  // The content decides, not the name or the browser's type: the file must start with a PDF header.
  if (file.bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw new ClassroomError(415, 'الملف ليس PDF صالحاً');
  let sizes: { width: number; height: number }[];
  try {
    // A damaged file may load but fail when its page tree is read, so both steps are validated here.
    const pdf = await PDFDocument.load(file.bytes, { updateMetadata: false });
    sizes = pdf.getPages().map(p => p.getSize());
    if (sizes.some(s => !(s.width > 0 && s.height > 0))) throw new Error('size');
  } catch { throw new ClassroomError(415, 'تعذّرت قراءة ملف PDF (قد يكون تالفاً أو محمياً بكلمة مرور)'); }
  if (!sizes.length) throw new ClassroomError(415, 'ملف PDF فارغ');
  const board = await ensureBoard(session);
  const existing = await prisma.liveBoardPage.count({ where: { boardId: board.id } });
  if (existing + sizes.length > MAX_PAGES) throw new ClassroomError(409, `لا تتسع السبورة لـ ${sizes.length} صفحة إضافية (الحد ${MAX_PAGES})`);
  const name = (file.name || 'document.pdf').replace(/[^\p{L}\p{N} ._()-]/gu, '_').slice(0, 120);
  const stored = await storePrivateFile(file.bytes, { ownerId: actor.id, name, mimeType: 'application/pdf' });
  const first = await prisma.$transaction(async tx => {
    await tx.liveBoardFile.create({ data: { id: stored.fileKey, boardId: board.id, ownerId: actor.id, name, size: file.bytes.length, pages: sizes.length } });
    let firstId = '';
    for (const [index, size] of sizes.entries()) {
      const height = Math.max(200, Math.min(6000, Math.round(PAGE_WIDTH * (size.height / Math.max(1, size.width)))));
      const page = await tx.liveBoardPage.create({ data: { boardId: board.id, position: existing + index, kind: 'pdf', fileId: stored.fileKey, pdfPage: index + 1, width: PAGE_WIDTH, height } });
      if (!index) firstId = page.id;
    }
    await tx.liveBoard.update({ where: { id: board.id }, data: { activePageId: firstId } });
    await tx.liveClassAuditLog.create({ data: { liveClassId: id, actorId: actor.id, action: 'board.uploadPdf', detail: { fileId: stored.fileKey, pages: sizes.length, size: file.bytes.length } } });
    return firstId;
  });
  await broadcast(id, { t: 'meta' });
  return { fileId: stored.fileKey, pages: sizes.length, firstPageId: first };
}

/** The PDF bytes, only for someone allowed to see this board, and only for a file of this board. */
export async function readBoardPdf(actor: Actor, id: string, fileId: string, roomId: string | null = null) {
  if (!isPrivateFileId(fileId)) throw new ClassroomError(404, 'الملف غير موجود');
  const { session } = await scopedAccess(actor, id, roomId);
  const board = await prisma.liveBoard.findUnique({ where: { scopeKey: session.id }, select: { id: true } });
  let row = board ? await prisma.liveBoardFile.findFirst({ where: { id: fileId, boardId: board.id }, select: { id: true, name: true } }) : null;
  if (row && roomId) {
    // A group sees a class PDF only if the host put one of its pages on that group's board.
    const groupBoard = await prisma.liveBoard.findUnique({ where: { scopeKey: scopeKey(id, roomId) }, select: { id: true } });
    const used = groupBoard ? await prisma.liveBoardPage.findFirst({ where: { boardId: groupBoard.id, fileId }, select: { id: true } }) : null;
    if (!used) row = null;
  }
  if (!row) throw new ClassroomError(404, 'الملف غير موجود');
  const file = await readPrivateFile(fileId);
  if (!file || file.metadata.mimeType !== 'application/pdf') throw new ClassroomError(404, 'الملف غير موجود');
  return { name: row.name, bytes: file.bytes };
}

// ---------------------------------------------------------------- export

/** Everything needed to export the board (all pages, in order). Host and assistant; students only if allowed. */
export async function exportBoard(actor: Actor, id: string) {
  const { session, power } = await boardAccess(actor, id);
  const board = await ensureBoard(session);
  if (power === 'student' && !board.allowExport) throw new ClassroomError(403, 'لم يسمح المدرّب بتصدير السبورة');
  const data = await readBoard(actor, id);
  await prisma.liveClassAuditLog.create({ data: { liveClassId: id, actorId: actor.id, action: 'board.export', detail: { seq: board.seq } } });
  return data;
}

// ---------------------------------------------------------------- recording template (read-only)

/**
 * The board as the recording template draws it: pages, stage, theme and drawings only. No grants, no
 * permissions and no participant names. The caller has already verified the template token.
 */
export async function readBoardForRecording(liveId: string, after?: number) {
  const session = await prisma.liveClass.findUnique({ where: { id: liveId }, select: { id: true, course: { select: { id: true } } } });
  if (!session) throw new ClassroomError(404, 'الجلسة غير موجودة');
  const board = await ensureBoard(session);
  const pages = await prisma.liveBoardPage.findMany({ where: { boardId: board.id }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    select: { id: true, position: true, kind: true, fileId: true, pdfPage: true, width: true, height: true } });
  const info = { seq: board.seq, theme: board.theme, stage: board.stage, activePageId: board.activePageId, pages };
  if (after !== undefined && Number.isInteger(after) && after >= 0 && after <= board.seq && board.seq - after <= MAX_OPS_PER_FETCH) {
    const ops = await prisma.liveBoardOp.findMany({ where: { boardId: board.id, seq: { gt: after, lte: board.seq } }, orderBy: { seq: 'asc' }, select: OP_FIELDS });
    return { ...info, ops: ops.map(toOp) };
  }
  return { ...info, state: await stateAt(prisma, board.id, board.seq) };
}

export async function readBoardPdfForRecording(liveId: string, fileId: string) {
  if (!isPrivateFileId(fileId)) throw new ClassroomError(404, 'الملف غير موجود');
  const board = await prisma.liveBoard.findUnique({ where: { scopeKey: liveId }, select: { id: true } });
  const row = board ? await prisma.liveBoardFile.findFirst({ where: { id: fileId, boardId: board.id }, select: { id: true } }) : null;
  const file = row ? await readPrivateFile(fileId) : null;
  if (!file || file.metadata.mimeType !== 'application/pdf') throw new ClassroomError(404, 'الملف غير موجود');
  return file.bytes;
}
