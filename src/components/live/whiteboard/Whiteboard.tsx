'use client';

/**
 * KQ Classroom Pro — smart whiteboard. Drawings are SVG in page units (see whiteboard-model), so they
 * stay exactly in place on any screen size and zoom. Every edit goes through useBoardSync (server-
 * numbered, stored in PostgreSQL); only the laser pointer travels peer-to-peer and is never stored.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useMaybeRoomContext } from '@livekit/components-react';
import { RoomEvent, type Participant } from 'livekit-client';
import {
  ArrowUpLeft, Circle, Download, Eraser, FileUp, Hand, Lock, LockOpen, Minus, MousePointer2, Moon, PenLine, Plus, Redo2, Square,
  Sun, Trash2, Type, Undo2, ZoomIn, ZoomOut, Maximize, ChevronRight, ChevronLeft, Crosshair, Loader2, MonitorPlay, Presentation,
} from 'lucide-react';
import { mayModify, pageElements, type BoardElement, type ElementKind } from '@/lib/whiteboard-model';
import { elementId, type BoardPage, type BoardSync, type OpInput } from './useBoardSync';
import { THEMES, arrowHead, exportBoardFile, inkFor, penPath, type Theme } from './render';
import { pdfPageImage } from './pdf';

export const BOARD_CSS = `
.kqb{position:relative;flex:1;min-height:0;display:flex;flex-direction:column;background:#141518;color:var(--kqc-ivory,#f5efe3);font-family:'Cairo',sans-serif}
.kqb-tools{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:6px 8px;background:var(--kqc-panel,#25282c);border-bottom:1px solid var(--kqc-line,rgba(245,239,227,.09))}
.kqb-group{display:flex;gap:3px;align-items:center;padding-inline-end:6px;border-inline-end:1px solid var(--kqc-line,rgba(245,239,227,.09))}
.kqb-group:last-child{border:none}
.kqb-tool{display:inline-grid;place-items:center;min-width:38px;height:38px;border-radius:10px;border:1px solid transparent;background:transparent;color:inherit;cursor:pointer;font-family:inherit;font-size:12px;padding:0 6px}
.kqb-tool:hover{border-color:rgba(201,164,92,.4)}
.kqb-tool[aria-pressed=true]{background:rgba(201,164,92,.16);color:#c9a45c;border-color:rgba(201,164,92,.5)}
.kqb-tool:disabled{opacity:.4;cursor:not-allowed}
.kqb-tool:focus-visible{outline:2px solid #c9a45c;outline-offset:1px}
.kqb-swatch{width:24px;height:24px;border-radius:50%;border:2px solid rgba(245,239,227,.25);cursor:pointer;padding:0}
.kqb-swatch[aria-pressed=true]{border-color:#c9a45c;box-shadow:0 0 0 2px rgba(201,164,92,.35)}
.kqb-surface{position:relative;flex:1;min-height:0;overflow:hidden;touch-action:none;user-select:none}
.kqb-surface svg{width:100%;height:100%;display:block}
.kqb-status{position:absolute;inset-inline-start:10px;bottom:10px;display:flex;gap:6px;flex-wrap:wrap;pointer-events:none}
.kqb-chip{padding:3px 9px;border-radius:999px;font-size:12px;background:rgba(28,30,33,.82);color:#bdb5a6}
.kqb-chip.gold{color:#c9a45c}.kqb-chip.red{color:#ef6b6b}
.kqb-error{margin:0;padding:6px 12px;background:rgba(239,107,107,.12);color:#fca5a5;font-size:13px}
.kqb-text{position:absolute;min-width:160px;min-height:44px;resize:both;background:rgba(255,255,255,.96);color:#1c1e21;border:2px solid #c9a45c;border-radius:8px;padding:6px;font-family:'Cairo',sans-serif;z-index:3}
.kqb-pip{position:absolute;inset-inline-end:12px;bottom:12px;width:min(240px,34%);aspect-ratio:16/9;border-radius:12px;overflow:hidden;border:2px solid rgba(201,164,92,.55);background:#000;z-index:2;box-shadow:0 8px 24px rgba(0,0,0,.4)}
.kqb-pip .lk-participant-tile{height:100%}
@media (max-width:700px){.kqb-label{display:none}.kqb-tool{min-width:34px;height:34px}.kqb-tools{gap:3px;padding:4px}}
`;

type Tool = 'select' | 'pen' | 'eraser' | 'line' | 'arrow' | 'rect' | 'ellipse' | 'text' | 'laser' | 'pan';
const COLORS = ['#1c1e21', '#c9a45c', '#d64545', '#2f7fd6', '#2e9e6a', '#7b4fc9'];
const WIDTHS = [2, 4, 8, 14];
const SHAPES: ElementKind[] = ['line', 'arrow', 'rect', 'ellipse'];
const LASER_TOPIC = 'kq-laser';
type View = { x: number; y: number; scale: number };
type History = { undo: OpInput; redo: OpInput };
type Draft = { kind: ElementKind; points: number[] } | null;

const strip = (e: BoardElement) => ({ id: e.id, kind: e.kind, color: e.color, width: e.width, points: e.points, ...(e.kind === 'text' ? { text: e.text, size: e.size } : {}) });
const moved = (points: number[], dx: number, dy: number) => points.map((v, i) => Math.round((v + (i % 2 ? dy : dx)) * 10) / 10);

export function ElementShape({ e, theme, selected }: { e: BoardElement; theme: Theme; selected: boolean }) {
  const color = inkFor(e.color, theme);
  const common = { 'data-id': e.id, stroke: color, strokeWidth: e.width, fill: 'none', strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const,
    style: { pointerEvents: 'visibleStroke' as const }, filter: selected ? 'drop-shadow(0 0 4px #c9a45c)' : undefined };
  const p = e.points;
  switch (e.kind) {
    case 'pen': return <path d={penPath(p)} {...common} />;
    case 'line': return <line x1={p[0]} y1={p[1]} x2={p[2]} y2={p[3]} {...common} />;
    case 'arrow': return <g {...common}><line x1={p[0]} y1={p[1]} x2={p[2]} y2={p[3]} /><path d={arrowHead(p, e.width)} /></g>;
    case 'rect': return <rect x={Math.min(p[0], p[2])} y={Math.min(p[1], p[3])} width={Math.abs(p[2] - p[0])} height={Math.abs(p[3] - p[1])} {...common} />;
    case 'ellipse': return <ellipse cx={(p[0] + p[2]) / 2} cy={(p[1] + p[3]) / 2} rx={Math.abs(p[2] - p[0]) / 2} ry={Math.abs(p[3] - p[1]) / 2} {...common} />;
    case 'text': {
      const size = e.size ?? 32;
      return (
        <text data-id={e.id} x={p[0]} y={p[1]} fill={color} fontSize={size} fontFamily="Cairo, sans-serif" direction="rtl" textAnchor="start" dominantBaseline="hanging"
          style={{ pointerEvents: 'visiblePainted', whiteSpace: 'pre' }} filter={common.filter}>
          {(e.text ?? '').split('\n').map((line, i) => <tspan key={i} x={p[0]} dy={i ? size * 1.45 : 0} unicodeBidi="plaintext">{line || ' '}</tspan>)}
        </text>
      );
    }
  }
}

export function PdfBackground({ page, url }: { page: BoardPage; url: string }) {
  const [src, setSrc] = useState<{ key: string; value: string } | null>(null);
  const key = `${url}#${page.pdfPage}`;
  useEffect(() => {
    let alive = true;
    pdfPageImage(url, page.pdfPage ?? 1, page.width).then(value => { if (alive) setSrc({ key, value }); }).catch(() => undefined);
    return () => { alive = false; };
  }, [key, url, page.pdfPage, page.width]);
  if (src?.key !== key) return <text x={page.width / 2} y={page.height / 2} textAnchor="middle" fill="#8a8478" fontSize={28} fontFamily="Cairo, sans-serif">جاري تحميل صفحة PDF…</text>;
  return <image href={src.value} x={0} y={0} width={page.width} height={page.height} preserveAspectRatio="none" />;
}

/** Laser pointer: sent lossy over LiveKit by the host only; receivers accept it only from a host token. */
function useLaser(pageId: string | null, enabled: boolean) {
  const room = useMaybeRoomContext();
  const [laser, setLaser] = useState<{ x: number; y: number; at: number } | null>(null);
  const last = useRef(0);
  useEffect(() => {
    if (!room) return;
    const onData = (data: Uint8Array, participant?: Participant, _kind?: unknown, topic?: string) => {
      if (topic !== LASER_TOPIC || participant?.metadata !== 'kq-role:host') return;
      try {
        const m = JSON.parse(new TextDecoder().decode(data));
        if (m?.p === pageId && Number.isFinite(m.x) && Number.isFinite(m.y)) setLaser(m.off ? null : { x: m.x, y: m.y, at: Date.now() });
      } catch { /* ignore */ }
    };
    room.on(RoomEvent.DataReceived, onData);
    return () => { room.off(RoomEvent.DataReceived, onData); };
  }, [room, pageId]);
  useEffect(() => {
    if (!laser) return;
    const t = setTimeout(() => setLaser(null), 1800);
    return () => clearTimeout(t);
  }, [laser]);
  const send = useCallback((x: number, y: number, off = false) => {
    if (!enabled || !room || !pageId) return;
    setLaser(off ? null : { x, y, at: Date.now() });
    const now = Date.now();
    if (!off && now - last.current < 40) return;
    last.current = now;
    void room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ p: pageId, x: Math.round(x), y: Math.round(y), off })), { reliable: false, topic: LASER_TOPIC }).catch(() => undefined);
  }, [enabled, room, pageId]);
  return { laser, send };
}

export function Whiteboard({ liveId, sync, me, pip }: { liveId: string; sync: BoardSync; me: string; pip?: ReactNode }) {
  const { meta, state, submit, control, upload, error, setError, online, pending, fileUrl } = sync;
  const [tool, setTool] = useState<Tool>('pen');
  const [color, setColor] = useState(COLORS[0]);
  const [width, setWidth] = useState(WIDTHS[1]);
  const [fontSize, setFontSize] = useState(36);
  const [view, setView] = useState<View>({ x: 0, y: 0, scale: 1 });
  const [draft, setDraft] = useState<Draft>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ id: string; dx: number; dy: number } | null>(null);
  const [text, setText] = useState<{ x: number; y: number; left: number; top: number; value: string; editing?: BoardElement } | null>(null);
  const [undo, setUndo] = useState<History[]>([]);
  const [redo, setRedo] = useState<History[]>([]);
  const [busy, setBusy] = useState('');
  const svg = useRef<SVGSVGElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ start: { x: number; y: number }; last: { x: number; y: number }; client: { x: number; y: number }; points: number[]; erased: Set<string> } | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; scale: number } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const page = meta?.pages.find(p => p.id === meta.activePageId) ?? meta?.pages[0] ?? null;
  const theme: Theme = meta?.theme === 'dark' && page?.kind !== 'pdf' ? 'dark' : 'light';
  const power = meta?.power ?? 'student';
  const host = power === 'host';
  const canDraw = !!meta?.canDraw;
  const elements = useMemo(() => (page ? pageElements(state, page.id) : []), [state, page]);
  const { laser, send: sendLaser } = useLaser(page?.id ?? null, host);
  const activeTool: Tool = canDraw ? tool : 'pan';

  const record = useCallback((h: History) => { setUndo(u => [...u.slice(-99), h]); setRedo([]); }, []);
  const run = useCallback(async (op: OpInput, history?: History) => {
    const ok = await submit(op);
    if (ok && history) record(history);
    return ok;
  }, [record, submit]);

  const doUndo = useCallback(async () => {
    const h = undo.at(-1); if (!h) return;
    setUndo(u => u.slice(0, -1));
    if (await submit(h.undo)) setRedo(r => [...r, h]);
  }, [submit, undo]);
  const doRedo = useCallback(async () => {
    const h = redo.at(-1); if (!h) return;
    setRedo(r => r.slice(0, -1));
    if (await submit(h.redo)) setUndo(u => [...u, h]);
  }, [redo, submit]);

  const removeElement = useCallback((e: BoardElement) => {
    if (!page) return;
    void run({ pageId: page.id, type: 'delete', elementId: e.id }, { undo: { pageId: page.id, type: 'add', data: strip(e) }, redo: { pageId: page.id, type: 'delete', elementId: e.id } });
  }, [page, run]);

  // Keyboard: undo/redo, delete selection, tool shortcuts. Ignored while typing.
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const t = ev.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      const k = ev.key.toLowerCase();
      if ((ev.ctrlKey || ev.metaKey) && k === 'z') { ev.preventDefault(); void (ev.shiftKey ? doRedo() : doUndo()); return; }
      if ((ev.ctrlKey || ev.metaKey) && k === 'y') { ev.preventDefault(); void doRedo(); return; }
      if ((k === 'delete' || k === 'backspace') && selected) {
        const e = elements.find(x => x.id === selected);
        if (e && mayModify(e, me, power)) { removeElement(e); setSelected(null); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [doRedo, doUndo, elements, me, power, removeElement, selected]);

  const toPage = (clientX: number, clientY: number) => {
    const el = svg.current;
    const m = el?.getScreenCTM();
    if (!el || !m) return { x: 0, y: 0 };
    const pt = new DOMPoint(clientX, clientY).matrixTransform(m.inverse());
    return { x: pt.x, y: pt.y };
  };
  const hit = (clientX: number, clientY: number) => {
    const node = document.elementFromPoint(clientX, clientY)?.closest('[data-id]');
    const id = node?.getAttribute('data-id');
    return id ? elements.find(e => e.id === id) ?? null : null;
  };

  const zoomAt = useCallback((factor: number, cx?: number, cy?: number) => {
    if (!page) return;
    setView(v => {
      const scale = Math.min(8, Math.max(0.25, v.scale * factor));
      const w = page.width / v.scale; const h = page.height / v.scale;
      const fx = cx === undefined ? 0.5 : (cx - v.x) / w; const fy = cy === undefined ? 0.5 : (cy - v.y) / h;
      const nw = page.width / scale; const nh = page.height / scale;
      return { scale, x: v.x + (w - nw) * fx, y: v.y + (h - nh) * fy };
    });
  }, [page]);

  const toPageRef = useRef(toPage);
  useEffect(() => { toPageRef.current = toPage; });
  // Wheel zoom (non-passive so the page itself does not scroll).
  useEffect(() => {
    const el = surface.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const p = toPageRef.current(ev.clientX, ev.clientY);
      zoomAt(ev.deltaY < 0 ? 1.12 : 1 / 1.12, p.x, p.y);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  const onDown = (ev: ReactPointerEvent<SVGSVGElement>) => {
    if (!page) return;
    (ev.target as Element).setPointerCapture?.(ev.pointerId);
    pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { dist: Math.hypot(a.x - b.x, a.y - b.y), scale: view.scale };
      gesture.current = null; setDraft(null);
      return;
    }
    const p = toPage(ev.clientX, ev.clientY);
    gesture.current = { start: p, last: p, client: { x: ev.clientX, y: ev.clientY }, points: [p.x, p.y], erased: new Set() };
    if (activeTool === 'pen') setDraft({ kind: 'pen', points: [p.x, p.y] });
    else if (SHAPES.includes(activeTool as ElementKind)) setDraft({ kind: activeTool as ElementKind, points: [p.x, p.y, p.x, p.y] });
    else if (activeTool === 'eraser') eraseAt(ev.clientX, ev.clientY);
    else if (activeTool === 'laser') sendLaser(p.x, p.y);
    else if (activeTool === 'select') {
      const e = hit(ev.clientX, ev.clientY);
      setSelected(e?.id ?? null);
      if (e && mayModify(e, me, power)) setDrag({ id: e.id, dx: 0, dy: 0 });
    } else if (activeTool === 'text') {
      const rect = surface.current!.getBoundingClientRect();
      const existing = hit(ev.clientX, ev.clientY);
      if (existing?.kind === 'text' && mayModify(existing, me, power)) {
        setText({ x: existing.points[0], y: existing.points[1], left: ev.clientX - rect.left - 160, top: ev.clientY - rect.top, value: existing.text ?? '', editing: existing });
      } else setText({ x: p.x, y: p.y, left: Math.max(4, ev.clientX - rect.left - 220), top: ev.clientY - rect.top, value: '' });
      gesture.current = null;
    }
  };

  const eraseAt = (cx: number, cy: number) => {
    const e = hit(cx, cy);
    const g = gesture.current;
    if (!e || !g || g.erased.has(e.id) || !mayModify(e, me, power)) return;
    g.erased.add(e.id);
    removeElement(e);
  };

  const onMove = (ev: ReactPointerEvent<SVGSVGElement>) => {
    if (pointers.current.has(ev.pointerId)) pointers.current.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pinch.current && pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const scale = pinch.current.scale * (Math.hypot(a.x - b.x, a.y - b.y) / Math.max(1, pinch.current.dist));
      zoomAt(scale / view.scale);
      return;
    }
    const p = toPage(ev.clientX, ev.clientY);
    if (activeTool === 'laser' && host) sendLaser(p.x, p.y);
    const g = gesture.current;
    if (!g) return;
    if (activeTool === 'pan') {
      const rect = svg.current!.getBoundingClientRect();
      const ratio = (page!.width / view.scale) / rect.width;
      const dx = (ev.clientX - g.client.x) * ratio; const dy = (ev.clientY - g.client.y) * ratio;
      g.client = { x: ev.clientX, y: ev.clientY };
      setView(v => ({ ...v, x: v.x - dx, y: v.y - dy }));
      return;
    }
    if (activeTool === 'pen') {
      if (Math.hypot(p.x - g.last.x, p.y - g.last.y) < 1.5 / view.scale) return;
      g.last = p;
      if (g.points.length < 3998) g.points.push(p.x, p.y);
      setDraft({ kind: 'pen', points: [...g.points] });
    } else if (SHAPES.includes(activeTool as ElementKind)) setDraft({ kind: activeTool as ElementKind, points: [g.start.x, g.start.y, p.x, p.y] });
    else if (activeTool === 'eraser') eraseAt(ev.clientX, ev.clientY);
    else if (activeTool === 'select' && drag) setDrag({ ...drag, dx: p.x - g.start.x, dy: p.y - g.start.y });
  };

  const onUp = (ev: ReactPointerEvent<SVGSVGElement>) => {
    pointers.current.delete(ev.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    const g = gesture.current;
    gesture.current = null;
    if (!g || !page) return;
    if (draft) {
      const minSize = draft.kind === 'pen' ? 0 : 4;
      const [x1, y1, x2, y2] = draft.points;
      if (draft.kind === 'pen' || Math.hypot((x2 ?? x1) - x1, (y2 ?? y1) - y1) > minSize) {
        const el = { id: elementId(), kind: draft.kind, color, width, points: draft.points };
        void run({ pageId: page.id, type: 'add', data: el }, { undo: { pageId: page.id, type: 'delete', elementId: el.id }, redo: { pageId: page.id, type: 'add', data: el } });
      }
      setDraft(null);
    }
    if (drag) {
      const e = elements.find(x => x.id === drag.id);
      if (e && (Math.abs(drag.dx) > 0.5 || Math.abs(drag.dy) > 0.5)) {
        const next = moved(e.points, drag.dx, drag.dy);
        void run({ pageId: page.id, type: 'update', elementId: e.id, data: { points: next } },
          { undo: { pageId: page.id, type: 'update', elementId: e.id, data: { points: e.points } }, redo: { pageId: page.id, type: 'update', elementId: e.id, data: { points: next } } });
      }
      setDrag(null);
    }
  };

  const commitText = () => {
    const t = text;
    setText(null);
    if (!t || !page) return;
    const value = t.value.replace(/\s+$/, '');
    if (t.editing) {
      if (!value.trim()) { removeElement(t.editing); return; }
      if (value === t.editing.text) return;
      void run({ pageId: page.id, type: 'update', elementId: t.editing.id, data: { text: value } },
        { undo: { pageId: page.id, type: 'update', elementId: t.editing.id, data: { text: t.editing.text ?? '' } }, redo: { pageId: page.id, type: 'update', elementId: t.editing.id, data: { text: value } } });
      return;
    }
    if (!value.trim()) return;
    const el = { id: elementId(), kind: 'text' as const, color, width: 1, points: [t.x, t.y], text: value, size: fontSize };
    void run({ pageId: page.id, type: 'add', data: el }, { undo: { pageId: page.id, type: 'delete', elementId: el.id }, redo: { pageId: page.id, type: 'add', data: el } });
  };

  const exportAs = async (format: 'png' | 'pdf') => {
    setBusy(format);
    try { await exportBoardFile(liveId, format, page?.id ?? null, fileUrl); }
    catch (e) { setError(e instanceof Error ? e.message : 'تعذّر التصدير'); }
    finally { setBusy(''); }
  };
  const go = (delta: number) => {
    if (!meta || !page) return;
    const index = meta.pages.findIndex(p => p.id === page.id) + delta;
    const target = meta.pages[index];
    if (target) { setView({ x: 0, y: 0, scale: 1 }); void control({ action: 'page', pageId: target.id }); }
  };

  if (!meta || !page) {
    return <div className="kqb" style={{ display: 'grid', placeItems: 'center' }}><style>{BOARD_CSS}</style>
      {error ? <p role="alert" style={{ color: '#fca5a5' }}>{error}</p> : <Loader2 size={32} className="kq-spin" aria-label="جاري تحميل السبورة" />}</div>;
  }

  const index = meta.pages.findIndex(p => p.id === page.id);
  const vb = `${view.x} ${view.y} ${page.width / view.scale} ${page.height / view.scale}`;
  const tb = (t: Tool, label: string, icon: ReactNode, disabled = false) => (
    <button type="button" className="kqb-tool" aria-pressed={activeTool === t} onClick={() => setTool(t)} disabled={disabled} title={label} aria-label={label}>{icon}</button>
  );
  const cursor = activeTool === 'pan' ? 'grab' : activeTool === 'select' ? 'default' : activeTool === 'text' ? 'text' : activeTool === 'eraser' ? 'cell' : 'crosshair';

  return (
    <div className="kqb" dir="rtl">
      <style>{BOARD_CSS}</style>
      <div className="kqb-tools" role="toolbar" aria-label="أدوات السبورة">
        <div className="kqb-group">
          {tb('select', 'تحديد وتحريك', <MousePointer2 size={17} />, !canDraw)}
          {tb('pen', 'قلم', <PenLine size={17} />, !canDraw)}
          {tb('eraser', 'ممحاة', <Eraser size={17} />, !canDraw)}
          {tb('text', 'نص', <Type size={17} />, !canDraw)}
          {tb('pan', 'تحريك اللوحة', <Hand size={17} />)}
          {host && tb('laser', 'مؤشر ليزري', <Crosshair size={17} />)}
        </div>
        {canDraw && <div className="kqb-group">
          {tb('line', 'خط', <Minus size={17} />)}
          {tb('arrow', 'سهم', <ArrowUpLeft size={17} />)}
          {tb('rect', 'مستطيل', <Square size={17} />)}
          {tb('ellipse', 'دائرة', <Circle size={17} />)}
        </div>}
        {canDraw && <div className="kqb-group" aria-label="اللون">
          {COLORS.map(c => <button key={c} type="button" className="kqb-swatch" style={{ background: inkFor(c, theme) }} aria-pressed={color === c} onClick={() => setColor(c)} aria-label={`اللون ${c}`} />)}
          <select aria-label="السماكة" value={width} onChange={e => setWidth(Number(e.target.value))} className="kqb-tool" style={{ background: 'transparent', color: 'inherit' }}>
            {WIDTHS.map(w => <option key={w} value={w} style={{ color: '#000' }}>{w}px</option>)}
          </select>
          {activeTool === 'text' && <select aria-label="حجم الخط" value={fontSize} onChange={e => setFontSize(Number(e.target.value))} className="kqb-tool" style={{ background: 'transparent', color: 'inherit' }}>
            {[24, 36, 48, 72].map(s => <option key={s} value={s} style={{ color: '#000' }}>{s}</option>)}
          </select>}
        </div>}
        {canDraw && <div className="kqb-group">
          <button type="button" className="kqb-tool" onClick={() => void doUndo()} disabled={!undo.length} title="تراجع (Ctrl+Z)" aria-label="تراجع"><Undo2 size={17} /></button>
          <button type="button" className="kqb-tool" onClick={() => void doRedo()} disabled={!redo.length} title="إعادة (Ctrl+Y)" aria-label="إعادة"><Redo2 size={17} /></button>
        </div>}
        <div className="kqb-group">
          <button type="button" className="kqb-tool" onClick={() => zoomAt(1 / 1.25)} aria-label="تصغير"><ZoomOut size={17} /></button>
          <button type="button" className="kqb-tool" onClick={() => setView({ x: 0, y: 0, scale: 1 })} aria-label="ملاءمة الصفحة" title={`${Math.round(view.scale * 100)}%`}><Maximize size={17} /></button>
          <button type="button" className="kqb-tool" onClick={() => zoomAt(1.25)} aria-label="تكبير"><ZoomIn size={17} /></button>
        </div>
        <div className="kqb-group" aria-label="الصفحات">
          {(host || (meta.scope === 'group' && canDraw)) && <button type="button" className="kqb-tool" onClick={() => go(-1)} disabled={index <= 0} aria-label="الصفحة السابقة"><ChevronRight size={17} /></button>}
          <span className="kqb-chip" aria-live="polite">صفحة {index + 1} / {meta.pages.length}</span>
          {(host || (meta.scope === 'group' && canDraw)) && <button type="button" className="kqb-tool" onClick={() => go(1)} disabled={index >= meta.pages.length - 1} aria-label="الصفحة التالية"><ChevronLeft size={17} /></button>}
          {(host || (meta.scope === 'group' && canDraw)) && <button type="button" className="kqb-tool" onClick={() => void control({ action: 'addPage' })} aria-label="صفحة جديدة" title="صفحة جديدة"><Plus size={17} /></button>}
        </div>
        {host && meta.scope !== 'group' && <div className="kqb-group">
          <button type="button" className="kqb-tool" onClick={() => void control({ action: 'theme', value: meta.theme === 'dark' ? 'light' : 'dark' })} aria-label="تبديل لون السبورة" title="سبورة بيضاء / داكنة">{meta.theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}</button>
          <button type="button" className="kqb-tool" aria-pressed={meta.editLocked} onClick={() => void control({ action: meta.editLocked ? 'unlock' : 'lock' })} aria-label={meta.editLocked ? 'السماح بالتعديل' : 'منع التعديل'} title={meta.editLocked ? 'السبورة مقفلة' : 'قفل التعديل'}>{meta.editLocked ? <Lock size={17} /> : <LockOpen size={17} />}</button>
          <button type="button" className="kqb-tool" onClick={() => fileInput.current?.click()} disabled={busy === 'upload'} aria-label="رفع PDF" title="رفع PDF">{busy === 'upload' ? <Loader2 size={17} className="kq-spin" /> : <FileUp size={17} />}</button>
          <input ref={fileInput} type="file" accept="application/pdf,.pdf" hidden onChange={async e => {
            const file = e.target.files?.[0]; e.target.value = '';
            if (!file) return;
            if (file.size > 20 * 1024 * 1024) { setError('حجم الملف يجب ألا يتجاوز 20 ميغابايت'); return; }
            setBusy('upload'); await upload(file); setBusy('');
          }} />
          <button type="button" className="kqb-tool" onClick={() => { if (confirm('مسح كل رسومات هذه الصفحة للجميع؟')) void submit({ pageId: page.id, type: 'clearPage' }); }} aria-label="مسح الصفحة" title="مسح الصفحة"><Trash2 size={17} /></button>
          <button type="button" className="kqb-tool" aria-pressed={meta.stage === 'board'} onClick={() => void control({ action: 'stage', value: meta.stage === 'board' ? 'video' : 'board' })}
            title={meta.stage === 'board' ? 'إعادة الفيديو للمسرح عند الطلاب' : 'عرض السبورة على المسرح عند الجميع'}>
            {meta.stage === 'board' ? <MonitorPlay size={17} /> : <Presentation size={17} />}<span className="kqb-label">{meta.stage === 'board' ? 'السبورة معروضة' : 'اعرضها للجميع'}</span>
          </button>
        </div>}
        {meta.canExport && <div className="kqb-group">
          <button type="button" className="kqb-tool" onClick={() => void exportAs('png')} disabled={!!busy} aria-label="تصدير الصفحة PNG"><Download size={15} /><span className="kqb-label">PNG</span></button>
          <button type="button" className="kqb-tool" onClick={() => void exportAs('pdf')} disabled={!!busy} aria-label="تصدير كل الصفحات PDF">{busy === 'pdf' ? <Loader2 size={15} className="kq-spin" /> : <Download size={15} />}<span className="kqb-label">PDF</span></button>
        </div>}
      </div>
      {error && <p className="kqb-error" role="alert" onClick={() => setError('')}>{error}</p>}
      <div className="kqb-surface" ref={surface} style={{ cursor }}>
        <svg ref={svg} viewBox={vb} preserveAspectRatio="xMidYMid meet" onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp}
          onPointerLeave={() => { if (activeTool === 'laser') sendLaser(0, 0, true); }} role="img" aria-label={`السبورة، صفحة ${index + 1}`}>
          <defs>
            <pattern id="kqb-grid" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M 40 0 L 0 0 0 40" fill="none" stroke={THEMES[theme].grid} strokeWidth="1" /></pattern>
          </defs>
          <rect x={0} y={0} width={page.width} height={page.height} fill={page.kind === 'pdf' ? '#fff' : THEMES[theme].board} />
          {page.kind === 'pdf' && page.fileId ? <PdfBackground page={page} url={fileUrl(page.fileId)} /> : <rect x={0} y={0} width={page.width} height={page.height} fill="url(#kqb-grid)" />}
          {elements.map(e => {
            const shown = drag?.id === e.id ? { ...e, points: moved(e.points, drag.dx, drag.dy) } : e;
            return <ElementShape key={e.id} e={shown} theme={theme} selected={selected === e.id} />;
          })}
          {draft && <ElementShape e={{ id: 'draft', kind: draft.kind, owner: me, ownerRole: power, color, width, points: draft.points, z: 0 }} theme={theme} selected={false} />}
          {laser && <g style={{ pointerEvents: 'none' }}><circle cx={laser.x} cy={laser.y} r={18} fill="rgba(239,68,68,.25)" /><circle cx={laser.x} cy={laser.y} r={7} fill="#ef4444" /></g>}
        </svg>
        {text && (
          <textarea className="kqb-text" dir="auto" autoFocus value={text.value} style={{ left: text.left, top: text.top, fontSize: Math.max(14, Math.min(28, (text.editing?.size ?? fontSize) / 2)) }}
            aria-label="نص على السبورة" placeholder="اكتب هنا… (Ctrl+Enter للحفظ)"
            onChange={e => setText({ ...text, value: e.target.value })} onBlur={commitText}
            onKeyDown={e => { if (e.key === 'Escape') setText(null); if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) commitText(); }} />
        )}
        <div className="kqb-status">
          {!canDraw && <span className="kqb-chip">{meta.editLocked ? 'السبورة مقفلة من المدرّب' : 'وضع المشاهدة'}</span>}
          {canDraw && power === 'student' && <span className="kqb-chip gold">مسموح لك بالرسم</span>}
          {pending > 0 && <span className="kqb-chip">جاري الحفظ…</span>}
          {!online && <span className="kqb-chip red">غير متصل — ستُستكمل السبورة عند عودة الاتصال</span>}
        </div>
        {pip && <div className="kqb-pip">{pip}</div>}
      </div>
    </div>
  );
}

type Seat = { userId: string; name: string; status: string; role: string };

/** Host / assistant tab: who may draw, plus the board switches. Assistants cannot change host decisions. */
export function BoardPermissions({ sync, seats }: { sync: BoardSync; seats: Seat[] }) {
  const { meta, control, submit } = sync;
  const [busy, setBusy] = useState('');
  if (!meta || meta.power === 'student') return null;
  const host = meta.power === 'host';
  const students = seats.filter(s => s.status === 'admitted' && s.role !== 'assistant');
  const act = async (key: string, body: Record<string, unknown>) => { setBusy(key); await control(body); setBusy(''); };
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      {host && (
        <div className="kqc-card">
          <label className="kqc-switch"><input type="checkbox" checked={meta.editLocked} onChange={e => void act('lock', { action: e.target.checked ? 'lock' : 'unlock' })} /> منع التعديل لغير المدرّب</label>
          <label className="kqc-switch"><input type="checkbox" checked={meta.allowExport} onChange={e => void act('export', { action: 'allowExport', value: e.target.checked })} /> السماح للطلاب بتصدير السبورة</label>
          <p className="kqc-note">المساعد يرسم ما لم تكن السبورة مقفلة، ويستطيع منح الرسم أو سحبه، لكنه لا يغيّر قراراً اتخذته أنت.</p>
        </div>
      )}
      {!students.length && <p className="kqc-note">لا يوجد طلاب مقبولون في الحصة الآن.</p>}
      {students.map(s => {
        const grant = meta.grants.find(g => g.userId === s.userId);
        const allowed = grant?.allowed === true;
        const lockedByHost = !host && grant?.setByRole === 'host';
        return (
          <div key={s.userId} className="kqc-card" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={{ fontSize: 14 }}>{s.name}{allowed && <span className="kqc-chip gold" style={{ marginInlineStart: 6 }}>يرسم</span>}</span>
            <span style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="kqc-btn" disabled={busy === s.userId || lockedByHost} title={lockedByHost ? 'قرار المدرّب' : undefined}
                onClick={() => void act(s.userId, { action: allowed ? 'revoke' : 'grant', userId: s.userId })}>{allowed ? 'سحب الرسم' : 'السماح بالرسم'}</button>
              {host && <button type="button" className="kqc-btn danger" title="حذف كل رسومات هذا الطالب"
                onClick={() => { if (meta.activePageId && confirm(`حذف كل رسومات ${s.name}؟`)) void submit({ pageId: meta.activePageId, type: 'clearUser', data: { userId: s.userId } }); }}><Trash2 size={15} /></button>}
            </span>
          </div>
        );
      })}
    </div>
  );
}
