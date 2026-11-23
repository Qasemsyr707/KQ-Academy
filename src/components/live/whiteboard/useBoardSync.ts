'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMaybeRoomContext } from '@livekit/components-react';
import { RoomEvent, type Participant } from 'livekit-client';
import { BoardReplica, applyOp, type BoardElement, type BoardOp, type BoardState, type OpType, type OwnerRole } from '@/lib/whiteboard-model';

export const BOARD_TOPIC = 'kq-board';
const POLL_MS = 5000;

export type BoardPage = { id: string; position: number; kind: 'blank' | 'pdf'; fileId: string | null; pdfPage: number | null; width: number; height: number };
export type BoardMeta = {
  seq: number; theme: 'light' | 'dark'; stage: 'video' | 'board'; activePageId: string | null; editLocked: boolean; allowExport: boolean;
  pages: BoardPage[]; power: OwnerRole; canDraw: boolean; canExport: boolean; grants: { userId: string; allowed: boolean; setByRole: string }[]; scope?: 'main' | 'group';
};
type Response = BoardMeta & { ops?: BoardOp[]; state?: BoardState };
export type OpInput = { pageId: string; type: OpType; elementId?: string; data?: unknown };
type Pending = OpInput & { clientOpId: string };

const newId = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
export const elementId = () => `e${newId().slice(0, 24)}`;

/**
 * Board replica for one class. The server's numbered operations are applied strictly in order; the
 * user's own operations show at once (optimistic) and are retried with the SAME clientOpId until the
 * server stores them, so a retry can never create a duplicate. LiveKit notifications are only a fast
 * path: a 5 s poll, the reconnect event and any detected gap all fetch exactly the missing range.
 */
export function useBoardSync(liveId: string, me: string, basePath?: string) {
  const room = useMaybeRoomContext();
  const replica = useRef(new BoardReplica());
  const [confirmed, setConfirmed] = useState<{ seq: number; state: BoardState }>({ seq: 0, state: {} });
  const publish = useCallback(() => setConfirmed({ seq: replica.current.seq, state: replica.current.state }), []);
  const [meta, setMeta] = useState<BoardMeta | null>(null);
  const [pending, setPending] = useState<Pending[]>([]);
  const [error, setError] = useState('');
  const [online, setOnline] = useState(true);
  const loading = useRef<Promise<void> | null>(null);
  const loaded = useRef(false);
  // A breakout group's board uses its own route; same engine, separate data and permissions.
  const base = basePath ?? `/api/live/${encodeURIComponent(liveId)}/board`;

  const absorb = useCallback((d: Response) => {
    const { ops, state, ...info } = d;
    if (state) replica.current.reset(info.seq, state);
    for (const op of ops ?? []) replica.current.receive(op);
    loaded.current = true;
    setMeta(info);
    publish();
  }, [publish]);

  /** Fetches what this replica lacks (everything on first load). Concurrent calls share one request. */
  const sync = useCallback(() => {
    if (loading.current) return loading.current;
    const after = loaded.current ? `?after=${replica.current.seq}` : '';
    loading.current = fetch(`${base}${after}`, { cache: 'no-store' })
      .then(async r => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) { setError(d.error || 'تعذّر تحميل السبورة'); return; }
        setError(''); setOnline(true); absorb(d);
      })
      .catch(() => setOnline(false))
      .finally(() => { loading.current = null; });
    return loading.current;
  }, [absorb, base]);

  useEffect(() => {
    const first = setTimeout(() => void sync(), 0);
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void sync(); }, POLL_MS);
    const wake = () => void sync();
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => { clearTimeout(first); clearInterval(timer); window.removeEventListener('online', wake); document.removeEventListener('visibilitychange', wake); };
  }, [sync]);

  // Fast path: notifications sent by the server (never by a participant) over LiveKit.
  useEffect(() => {
    if (!room) return;
    const onData = (data: Uint8Array, participant?: Participant, _kind?: unknown, topic?: string) => {
      if (participant || topic !== BOARD_TOPIC) return;
      try {
        const m = JSON.parse(new TextDecoder().decode(data));
        if (m?.t === 'op' && m.op && typeof m.op.seq === 'number') {
          const result = replica.current.receive(m.op as BoardOp);
          if (result === 'applied') { publish(); }
          if (result === 'gap') void sync();
        } else if (m?.t === 'op' && m.ref) {
          if (m.seq > replica.current.seq) void sync();
        } else if (m?.t === 'meta') void sync();
      } catch { /* not a board packet */ }
    };
    const onReconnected = () => void sync();
    room.on(RoomEvent.DataReceived, onData);
    room.on(RoomEvent.Reconnected, onReconnected);
    return () => { room.off(RoomEvent.DataReceived, onData); room.off(RoomEvent.Reconnected, onReconnected); };
  }, [room, sync, publish]);

  const submit = useCallback(async (input: OpInput) => {
    const op: Pending = { ...input, clientOpId: newId() };
    setPending(p => [...p, op]);
    try {
      for (let attempt = 0; ; attempt++) {
        let res: Response | null = null;
        try {
          const r = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(op) });
          const d = await r.json().catch(() => ({}));
          if (r.ok) {
            setOnline(true);
            if (replica.current.receive(d.op as BoardOp) === 'gap') await sync();
            publish();
            return true;
          }
          // Refused for good (permission, validation): drop it and refresh permissions.
          if (r.status < 500 && r.status !== 429) { setError(d.error || 'رُفضت العملية'); if (r.status === 403) void sync(); return false; }
          res = d;
        } catch { setOnline(false); }
        if (attempt >= 5) { setError(res && 'error' in res ? String((res as { error: string }).error) : 'تعذّر حفظ آخر تعديل؛ تحقق من الاتصال'); return false; }
        await new Promise(r => setTimeout(r, 400 * 2 ** attempt)); // same clientOpId: the server answers a retry with the stored result
      }
    } finally {
      setPending(p => p.filter(x => x.clientOpId !== op.clientOpId));
    }
  }, [base, sync, publish]);

  const control = useCallback(async (body: Record<string, unknown>) => {
    try {
      const r = await fetch(`${base}/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setError(d.error || 'تعذّر تنفيذ الإجراء'); return false; }
      setError(''); absorb(d); return true;
    } catch { setError('تعذّر الاتصال بالخادم'); return false; }
  }, [absorb, base]);

  const upload = useCallback(async (file: File) => {
    const form = new FormData();
    form.append('file', file);
    try {
      const r = await fetch(`${base}/files`, { method: 'POST', body: form });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setError(d.error || 'تعذّر رفع الملف'); return false; }
      setError(''); await sync(); return true;
    } catch { setError('تعذّر رفع الملف'); return false; }
  }, [base, sync]);

  /** Confirmed state with this user's not-yet-confirmed operations drawn on top. */
  const state = useMemo(() => {
    let view = confirmed.state;
    pending.forEach((p, i) => {
      const data = p.type === 'add' ? { ...(p.data as object), owner: me, ownerRole: meta?.power ?? 'student', z: 1e9 + i } as BoardElement : p.data;
      view = applyOp(view, { seq: -1, actorId: me, clientOpId: p.clientOpId, pageId: p.pageId, type: p.type, elementId: p.elementId ?? (p.type === 'add' ? (p.data as BoardElement).id : null), data });
    });
    return view;
  }, [confirmed, pending, me, meta?.power]);

  return { meta, state, seq: confirmed.seq, pending: pending.length, error, setError, online, submit, control, upload, sync, fileUrl: (fileId: string) => `${base}/files/${encodeURIComponent(fileId)}` };
}

export type BoardSync = ReturnType<typeof useBoardSync>;
