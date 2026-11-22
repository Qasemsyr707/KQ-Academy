/**
 * KQ Classroom Pro — whiteboard data model, shared by the server (validation + authoritative state) and
 * the browser (replica + rendering). Pure functions only: no I/O, no React.
 *
 * Coordinates are in page units (a page is `width` x `height`, 1600 wide), never in screen pixels, so a
 * drawing keeps its exact place on any screen size or zoom level.
 */

export const ELEMENT_KINDS = ['pen', 'line', 'arrow', 'rect', 'ellipse', 'text'] as const;
export type ElementKind = (typeof ELEMENT_KINDS)[number];
export type OwnerRole = 'host' | 'assistant' | 'student';
export const OP_TYPES = ['add', 'update', 'delete', 'clearPage', 'clearUser'] as const;
export type OpType = (typeof OP_TYPES)[number];

export interface BoardElement {
  id: string;
  kind: ElementKind;
  owner: string;
  ownerRole: OwnerRole;
  color: string;
  width: number;
  /** pen: x,y,x,y…; line/arrow/rect/ellipse: [x1, y1, x2, y2]; text: [x, y] (top-right anchor for RTL). */
  points: number[];
  text?: string;
  size?: number;
  /** Server sequence of the add, for stable z-order on every client. */
  z: number;
}

/** page id -> element id -> element */
export type BoardState = Record<string, Record<string, BoardElement>>;

export interface BoardOp {
  seq: number;
  pageId: string;
  actorId: string;
  clientOpId: string;
  type: OpType;
  elementId?: string | null;
  data?: unknown;
}

export class BoardInputError extends Error {}

export const PAGE_WIDTH = 1600;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const MAX_POINTS = 4000; // numbers, i.e. 2000 points per stroke
const LIMIT = 20_000;
const MAX_TEXT = 2000;

const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= LIMIT;
const round = (v: number) => Math.round(v * 10) / 10;

function points(value: unknown, kind: ElementKind) {
  if (!Array.isArray(value) || !value.every(num)) throw new BoardInputError('نقاط الرسم غير صالحة');
  const need = kind === 'pen' ? null : kind === 'text' ? 2 : 4;
  if (need !== null && value.length !== need) throw new BoardInputError('نقاط الشكل غير صالحة');
  if (kind === 'pen' && (value.length < 2 || value.length % 2 || value.length > MAX_POINTS)) throw new BoardInputError('الخط طويل جداً أو غير صالح');
  return (value as number[]).map(round);
}

function style(raw: Record<string, unknown>, partial: boolean) {
  const out: Partial<BoardElement> = {};
  if (raw.color !== undefined || !partial) {
    if (typeof raw.color !== 'string' || !COLOR.test(raw.color)) throw new BoardInputError('اللون غير صالح');
    out.color = raw.color.toLowerCase();
  }
  if (raw.width !== undefined || !partial) {
    if (typeof raw.width !== 'number' || !(raw.width >= 1 && raw.width <= 64)) throw new BoardInputError('السماكة غير صالحة');
    out.width = round(raw.width);
  }
  return out;
}

function text(raw: Record<string, unknown>, out: Partial<BoardElement>, partial: boolean) {
  if (raw.text !== undefined || !partial) {
    if (typeof raw.text !== 'string') throw new BoardInputError('النص غير صالح');
    // Control characters are removed; Arabic, RTL marks and new lines are kept.
    const clean = raw.text.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').slice(0, MAX_TEXT);
    if (!partial && !clean.trim()) throw new BoardInputError('النص فارغ');
    out.text = clean;
  }
  if (raw.size !== undefined || !partial) {
    if (typeof raw.size !== 'number' || !(raw.size >= 10 && raw.size <= 160)) throw new BoardInputError('حجم الخط غير صالح');
    out.size = Math.round(raw.size);
  }
}

/** Normalises a client element for an `add`. Owner, role and z are always set by the server. */
export function parseNewElement(value: unknown): Omit<BoardElement, 'owner' | 'ownerRole' | 'z'> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BoardInputError('العنصر غير صالح');
  const raw = value as Record<string, unknown>;
  if (!isId(raw.id)) throw new BoardInputError('معرّف العنصر غير صالح');
  if (!ELEMENT_KINDS.includes(raw.kind as ElementKind)) throw new BoardInputError('نوع العنصر غير مدعوم');
  const kind = raw.kind as ElementKind;
  const out = { id: raw.id, kind, points: points(raw.points, kind), ...style(raw, false) } as Omit<BoardElement, 'owner' | 'ownerRole' | 'z'>;
  if (kind === 'text') text(raw, out, false);
  return out;
}

/** Normalises an `update` patch for an element of the given kind (move, reshape, restyle, edit text). */
export function parsePatch(value: unknown, kind: ElementKind): Partial<BoardElement> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BoardInputError('التعديل غير صالح');
  const raw = value as Record<string, unknown>;
  const allowed = new Set(['points', 'color', 'width', ...(kind === 'text' ? ['text', 'size'] : [])]);
  const keys = Object.keys(raw);
  if (!keys.length || keys.some(k => !allowed.has(k))) throw new BoardInputError('حقول التعديل غير مسموحة');
  const out: Partial<BoardElement> = { ...style(raw, true) };
  if (raw.points !== undefined) out.points = points(raw.points, kind);
  if (kind === 'text') text(raw, out, true);
  return out;
}

/** Shape check for an incoming request (before any permission or state check). */
export function parseOpRequest(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BoardInputError('الطلب غير صالح');
  const raw = value as Record<string, unknown>;
  if (!isId(raw.clientOpId)) throw new BoardInputError('معرّف العملية غير صالح');
  if (!isId(raw.pageId)) throw new BoardInputError('الصفحة غير صالحة');
  if (!OP_TYPES.includes(raw.type as OpType)) throw new BoardInputError('نوع العملية غير مدعوم');
  const type = raw.type as OpType;
  if ((type === 'update' || type === 'delete') && !isId(raw.elementId)) throw new BoardInputError('العنصر غير محدد');
  if (type === 'clearUser' && !isId((raw.data as { userId?: unknown } | undefined)?.userId)) throw new BoardInputError('المستخدم غير محدد');
  return { clientOpId: raw.clientOpId as string, pageId: raw.pageId as string, type,
    elementId: isId(raw.elementId) ? raw.elementId : null, data: raw.data };
}

export const emptyState = (): BoardState => ({});

/** Who may change an existing element: its owner, the host always, an assistant anything except the host's. */
export function mayModify(element: BoardElement, actorId: string, power: OwnerRole) {
  if (power === 'host' || element.owner === actorId) return true;
  return power === 'assistant' && element.ownerRole !== 'host';
}

/**
 * Applies one stored (already validated) operation. Returns a new state object for the touched page only,
 * so React can re-render cheaply. Unknown elements are ignored: applying is total and deterministic.
 */
export function applyOp(state: BoardState, op: BoardOp): BoardState {
  const page = state[op.pageId] ?? {};
  switch (op.type) {
    case 'add': {
      const el = op.data as BoardElement;
      if (!el || page[el.id]) return state;
      return { ...state, [op.pageId]: { ...page, [el.id]: el } };
    }
    case 'update': {
      const current = op.elementId ? page[op.elementId] : undefined;
      if (!current) return state;
      return { ...state, [op.pageId]: { ...page, [current.id]: { ...current, ...(op.data as Partial<BoardElement>), id: current.id, kind: current.kind, owner: current.owner, ownerRole: current.ownerRole, z: current.z } } };
    }
    case 'delete': {
      if (!op.elementId || !page[op.elementId]) return state;
      const next = { ...page };
      delete next[op.elementId];
      return { ...state, [op.pageId]: next };
    }
    case 'clearPage':
      return { ...state, [op.pageId]: {} };
    case 'clearUser': {
      const userId = (op.data as { userId: string }).userId;
      const next: BoardState = {};
      for (const [pageId, elements] of Object.entries(state)) {
        next[pageId] = Object.fromEntries(Object.entries(elements).filter(([, e]) => e.owner !== userId));
      }
      return next;
    }
  }
}

export const applyAll = (state: BoardState, ops: BoardOp[]) => ops.reduce(applyOp, state);

/** Elements of a page in drawing order. */
export const pageElements = (state: BoardState, pageId: string) =>
  Object.values(state[pageId] ?? {}).sort((a, b) => a.z - b.z || (a.id < b.id ? -1 : 1));

/**
 * Client replica: applies server operations strictly in sequence. Duplicates are dropped, operations that
 * arrive early are held until the gap is filled; `gap` tells the caller to fetch the missing range.
 */
export class BoardReplica {
  seq: number;
  state: BoardState;
  private early = new Map<number, BoardOp>();

  constructor(seq = 0, state: BoardState = emptyState()) { this.seq = seq; this.state = state; }

  reset(seq: number, state: BoardState) { this.seq = seq; this.state = state; for (const k of this.early.keys()) if (k <= seq) this.early.delete(k); this.drain(); }

  /** Returns 'applied', 'duplicate' or 'gap' (some earlier operation is still missing). */
  receive(op: BoardOp): 'applied' | 'duplicate' | 'gap' {
    if (op.seq <= this.seq || this.early.has(op.seq)) return 'duplicate';
    if (op.seq !== this.seq + 1) {
      if (this.early.size < 5000) this.early.set(op.seq, op);
      return 'gap';
    }
    this.state = applyOp(this.state, op);
    this.seq = op.seq;
    this.drain();
    return 'applied';
  }

  get waiting() { return this.early.size; }

  private drain() {
    for (let next = this.early.get(this.seq + 1); next; next = this.early.get(this.seq + 1)) {
      this.early.delete(next.seq);
      this.state = applyOp(this.state, next);
      this.seq = next.seq;
    }
  }
}
