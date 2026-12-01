'use client';

/**
 * KQ Classroom Pro — breakout rooms UI. The server decides everything (who is where, timers, closing);
 * the browser follows. A student is connected to ONE LiveKit room at a time: the class page unmounts the
 * main connection before the group connection is mounted, so two lectures/groups are never heard at once.
 * A visiting host keeps the main connection (so the class room never empties and its recording continues)
 * with their main microphone/camera off and the lecture audio muted locally.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RoomAudioRenderer, useMaybeRoomContext } from '@livekit/components-react';
import { RoomEvent, type Participant } from 'livekit-client';
import { ArrowRightLeft, Bell, Clock, DoorOpen, Hand, LifeBuoy, Loader2, Megaphone, Send, Users, X } from 'lucide-react';
import { ClassroomStage, ClassroomStatus, KQC_CSS, MediaToggles, roomOptionsFor, type JoinChoices } from '@/components/live/ClassroomPro';
import { Whiteboard } from '@/components/live/whiteboard/Whiteboard';
import { useBoardSync } from '@/components/live/whiteboard/useBoardSync';
import { StudentActivityOverlay, useActivity } from '@/components/live/activity/ClassroomActivity';
import { ConnectionScreen } from '@/components/live/LiveConnectionHelp';
import { LiveRoomProvider, fetchLiveToken, useLiveConnection } from '@/components/live/useLiveConnection';
import { LiveTokenError, type Failure } from '@/lib/live-connection';

/** Live polls and quizzes stay available inside a group (same server state; polled every 4 s). */
function GroupActivity({ liveId }: { liveId: string }) {
  const api = useActivity(liveId);
  return <StudentActivityOverlay api={api} />;
}

const TOPIC = 'kq-breakout';
const newKey = () => (crypto.randomUUID?.() ?? `${Date.now()}${Math.random()}`).replace(/[^A-Za-z0-9]/g, '').slice(0, 32);
const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.max(0, s) % 60).padStart(2, '0')}`;

export type MyBreakout = {
  serverNow: string; power: string; mode: 'main' | 'room'; canRejoin: boolean; helpOpen: boolean;
  session: { id: string; status: string; endsAt: string | null; closingAt: string | null; allowReturn: boolean; allowScreenShare: boolean } | null;
  room: { id: string; name: string; members: { userId: string; name: string; handRaised: boolean; me: boolean }[] } | null;
  announcements: { id: string; text: string; createdAt: string }[];
};

async function post(liveId: string, body: Record<string, unknown>) {
  const r = await fetch(`/api/live/${encodeURIComponent(liveId)}/breakout`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, data: d as Record<string, unknown> & { error?: string } };
}

/** Server-clock countdown (offset measured on every poll). */
function useServerCountdown(until: string | null | undefined, offset: number) {
  const [t, setT] = useState(() => Date.now());
  useEffect(() => { if (!until) return; const i = setInterval(() => setT(Date.now()), 500); return () => clearInterval(i); }, [until]);
  return until ? Math.max(0, Math.ceil((new Date(until).getTime() - (t + offset)) / 1000)) : null;
}

export function BreakoutTimer({ endsAt, closingAt, offset }: { endsAt: string | null; closingAt: string | null; offset: number }) {
  const closing = useServerCountdown(closingAt, offset);
  const left = useServerCountdown(endsAt, offset);
  if (closing !== null) return <span className="kqc-chip live" role="timer"><DoorOpen size={12} /> العودة للفصل خلال {closing} ث</span>;
  if (left === null) return null;
  return <span className={`kqc-chip ${left <= 60 ? 'live' : 'gold'}`} role="timer" aria-live={left <= 60 ? 'assertive' : 'off'}>
    <Clock size={12} /> {clock(left)}{left <= 60 ? ' — يقترب انتهاء الوقت' : ''}</span>;
}

/**
 * The caller's breakout state, polled every 4 s and refreshed on a server notice. `onMode` is called from
 * the fetch callback (not an effect) whenever the server moves the caller between the class and a group.
 */
export function useBreakoutMe(liveId: string, onMode?: (mode: 'main' | 'room', roomId: string | null) => void) {
  const room = useMaybeRoomContext();
  const [me, setMe] = useState<MyBreakout | null>(null);
  const [offset, setOffset] = useState(0);
  const last = useRef<string>('main:');
  const onModeRef = useRef(onMode);
  useEffect(() => { onModeRef.current = onMode; }, [onMode]);
  const inflight = useRef<Promise<void> | null>(null);
  const again = useRef(false);
  const fetchOnce = useCallback(async () => {
    try {
      const sent = Date.now();
      const r = await fetch(`/api/live/${encodeURIComponent(liveId)}/breakout/me`, { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json() as MyBreakout;
      setOffset(new Date(d.serverNow).getTime() - (sent + Date.now()) / 2);
      setMe(d);
      const key = `${d.mode}:${d.room?.id ?? ''}`;
      if (key !== last.current) { last.current = key; onModeRef.current?.(d.mode, d.room?.id ?? null); }
    } catch { /* keep the last known state */ }
  }, [liveId]);
  /** Never two requests at once: a call during a request schedules exactly one more afterwards. */
  const load = useCallback((): Promise<void> => {
    if (inflight.current) { again.current = true; return inflight.current; }
    const run = async () => { do { again.current = false; await fetchOnce(); } while (again.current); };
    inflight.current = run().finally(() => { inflight.current = null; });
    return inflight.current;
  }, [fetchOnce]);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (pending.current) clearTimeout(pending.current); }, []);
  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const t = setInterval(() => void load(), 4000);
    const wake = () => void load();
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => { clearTimeout(first); clearInterval(t); window.removeEventListener('online', wake); document.removeEventListener('visibilitychange', wake); };
  }, [load]);
  useEffect(() => {
    if (!room) return;
    const onData = (d: Uint8Array, p?: Participant, _k?: unknown, topic?: string) => {
      if (p || topic !== TOPIC) return;
      // Chat notices are for the chat panel (it fetches messages itself); they never change "where am I".
      try { if (JSON.parse(new TextDecoder().decode(d))?.t === 'chat') return; } catch { /* treat as a state notice */ }
      // Moves must be fast but a burst of notices becomes one request, spread over a few hundred ms.
      if (!pending.current) pending.current = setTimeout(() => { pending.current = null; void load(); }, 100 + Math.random() * 300);
    };
    const onReconnected = () => void load();
    room.on(RoomEvent.DataReceived, onData);
    room.on(RoomEvent.Reconnected, onReconnected);
    return () => { room.off(RoomEvent.DataReceived, onData); room.off(RoomEvent.Reconnected, onReconnected); };
  }, [room, load]);
  return { me, offset, reload: load };
}

/** The latest announcement (hidden after 10 minutes by the server's clock, or when dismissed). */
export function AnnouncementBanner({ items, now }: { items: { id: string; text: string; createdAt: string }[]; now?: string }) {
  const [hidden, setHidden] = useState<string | null>(null);
  const latest = items[0];
  if (!latest || hidden === latest.id || (now && new Date(now).getTime() - new Date(latest.createdAt).getTime() > 10 * 60_000)) return null;
  return (
    <div role="alert" style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 14px', background: 'rgba(201,164,92,.14)', borderBottom: '1px solid rgba(201,164,92,.35)', fontSize: 14 }}>
      <Megaphone size={16} color="#c9a45c" /><span style={{ flex: 1, lineHeight: 1.7 }}>إعلان من المدرّب: {latest.text}</span>
      <button type="button" className="kqc-btn" aria-label="إخفاء" onClick={() => setHidden(latest.id)}><X size={14} /></button>
    </div>
  );
}

// ------------------------------------------------------------------ group chat

function GroupChat({ liveId, roomId, staff }: { liveId: string; roomId: string; staff: boolean }) {
  const room = useMaybeRoomContext();
  const [messages, setMessages] = useState<{ id: string; kind: string; text: string; from: string; mine: boolean; at: string }[]>([]);
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const lastAt = useRef<string | null>(null);
  const load = useCallback(async () => {
    try {
      const q = lastAt.current ? `?after=${encodeURIComponent(lastAt.current)}` : '';
      const r = await fetch(`/api/live/${encodeURIComponent(liveId)}/breakout/rooms/${encodeURIComponent(roomId)}/messages${q}`, { cache: 'no-store' });
      if (!r.ok) return;
      const d = await r.json();
      if (d.messages.length) {
        lastAt.current = d.messages.at(-1).at;
        setMessages(m => [...m, ...d.messages.filter((x: { id: string }) => !m.some(y => y.id === x.id))].slice(-300));
      }
    } catch { /* next poll */ }
  }, [liveId, roomId]);
  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const t = setInterval(() => void load(), 4000);
    return () => { clearTimeout(first); clearInterval(t); };
  }, [load]);
  useEffect(() => {
    if (!room) return;
    const onData = (_d: Uint8Array, p?: Participant, _k?: unknown, topic?: string) => { if (!p && topic === TOPIC) void load(); };
    room.on(RoomEvent.DataReceived, onData);
    return () => { room.off(RoomEvent.DataReceived, onData); };
  }, [room, load]);
  const send = async () => {
    const value = text.trim();
    if (!value) return;
    const body = staff ? { action: 'staffChat', roomId, text: value, clientId: newKey() } : { action: 'chat', text: value, clientId: newKey() };
    const r = await post(liveId, body);
    if (!r.ok) { setError(r.data.error || 'تعذّر الإرسال'); return; }
    setText(''); setError(''); void load();
  };
  return (
    <div style={{ display: 'grid', gap: 8, alignContent: 'start' }}>
      <p className="kqc-note">محادثة المجموعة: لا يراها إلا أعضاؤها والمدرّب.</p>
      <div style={{ display: 'grid', gap: 6, maxHeight: 340, overflowY: 'auto' }} aria-live="polite">
        {messages.map(m => (
          <div key={m.id} className="kqc-card" style={m.kind === 'announcement' ? { borderColor: 'rgba(201,164,92,.5)' } : undefined}>
            <span className="kqc-note">{m.kind === 'announcement' ? 'إعلان من المدرّب' : m.mine ? 'أنت' : m.from}</span>
            <span style={{ fontSize: 14, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }} dir="auto">{m.text}</span>
          </div>
        ))}
      </div>
      {error && <p className="kqc-alert err" role="alert">{error}</p>}
      <div style={{ display: 'flex', gap: 6 }}>
        <input className="kqc-select" dir="auto" value={text} maxLength={500} placeholder="اكتب رسالة للمجموعة…" aria-label="رسالة للمجموعة"
          onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void send(); }} />
        <button type="button" className="kqc-btn" onClick={() => void send()} aria-label="إرسال"><Send size={16} /></button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ group room (student or visiting staff)


function GroupInside({ liveId, roomId, name, staff, me, offset, onLeave, leaveLabel, extra }: {
  liveId: string; roomId: string; name: string; staff: boolean; me?: MyBreakout | null; offset: number; onLeave: () => void; leaveLabel: string; extra?: React.ReactNode;
}) {
  const [tab, setTab] = useState<'board' | 'video' | 'chat' | 'people'>('video');
  const [deviceError, setDeviceError] = useState('');
  const room = useMaybeRoomContext();
  const board = useBoardSync(liveId, room?.localParticipant.identity ?? '', `/api/live/${encodeURIComponent(liveId)}/breakout/rooms/${encodeURIComponent(roomId)}/board`);
  const members = me?.room?.members ?? [];
  const tabs = [['video', 'الفيديو'], ['board', 'سبورة المجموعة'], ['chat', 'المحادثة'], ['people', `المشاركون${members.length ? ` (${members.length})` : ''}`]] as const;
  return (
    <div dir="rtl" className="kqc" style={{ position: 'fixed', inset: 0, zIndex: 50 }}>
      <style>{KQC_CSS}</style>
      <header className="kqc-top">
        <div className="kqc-row">
          <span className="kqc-chip gold"><Users size={13} /> {name}</span>
          {staff && <span className="kqc-chip">زيارة</span>}
          <ClassroomStatus />
          {me?.session && <BreakoutTimer endsAt={me.session.endsAt} closingAt={me.session.closingAt} offset={offset} />}
        </div>
        <div className="kqc-row">
          {extra}
          <button type="button" className="kqc-btn" onClick={onLeave}><ArrowRightLeft size={16} /><span className="kqc-label">{leaveLabel}</span></button>
        </div>
      </header>
      {me && <AnnouncementBanner items={me.announcements} now={me.serverNow} />}
      {deviceError && <p className="kqc-alert err" role="alert">{deviceError}</p>}
      <nav className="kqc-tabs" role="tablist" aria-label="أقسام المجموعة">
        {tabs.map(([k, label]) => <button key={k} type="button" role="tab" className="kqc-tab" aria-selected={tab === k} onClick={() => setTab(k)}>{label}</button>)}
      </nav>
      <div className="kqc-body">
        {/* All panes stay mounted (hidden) so the board, chat and video keep their state while switching. */}
        <main className="kqc-stage" style={{ display: tab === 'video' ? 'flex' : 'none', position: 'relative' }} aria-label="فيديو المجموعة"><ClassroomStage view="grid" />{!staff && <GroupActivity liveId={liveId} />}</main>
        <section style={{ flex: 1, minHeight: 0, display: tab === 'board' ? 'flex' : 'none', flexDirection: 'column' }} aria-label="سبورة المجموعة">
          <Whiteboard liveId={liveId} sync={board} me={room?.localParticipant.identity ?? ''} />
        </section>
        <section className="kqc-scroll" hidden={tab !== 'chat'}><GroupChat liveId={liveId} roomId={roomId} staff={staff} /></section>
        <section className="kqc-scroll" hidden={tab !== 'people'}>
          {members.map(m => <div key={m.userId} className="kqc-card" style={{ display: 'flex', justifyContent: 'space-between' }}>
            <span>{m.name}{m.me ? ' (أنت)' : ''}</span>{m.handRaised && <span className="kqc-chip gold"><Hand size={12} /> يد مرفوعة</span>}</div>)}
          {!members.length && <p className="kqc-note">{staff ? 'قائمة الأعضاء في لوحة الغرف الفرعية.' : 'لا يوجد أعضاء آخرون بعد.'}</p>}
        </section>
      </div>
      <RoomAudioRenderer />
      <nav className="kqc-bar" aria-label="أدوات المجموعة">
        {/* Media start off; nothing is published until the person turns it on. */}
        <MediaToggles screenAllowed={staff || !!me?.session?.allowScreenShare} onError={setDeviceError} />
        {!staff && me && <StudentGroupButtons liveId={liveId} me={me} />}
      </nav>
    </div>
  );
}

function StudentGroupButtons({ liveId, me }: { liveId: string; me: MyBreakout }) {
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState('');
  const mine = me.room?.members.find(m => m.me);
  const act = async (body: Record<string, unknown>, key: string, ok: string) => {
    setBusy(key); const r = await post(liveId, body); setBusy('');
    setNote(r.ok ? ok : r.data.error || 'تعذّر تنفيذ الطلب');
  };
  return <>
    <button type="button" className="kqc-btn" aria-pressed={!!mine?.handRaised} disabled={busy === 'hand'} onClick={() => void act({ action: 'hand', raised: !mine?.handRaised }, 'hand', mine?.handRaised ? 'أُنزلت يدك' : 'رُفعت يدك')}>
      <Hand size={16} /><span className="kqc-label">{mine?.handRaised ? 'إنزال اليد' : 'رفع اليد'}</span></button>
    <button type="button" className="kqc-btn" aria-pressed={me.helpOpen} disabled={me.helpOpen || busy === 'help'} onClick={() => void act({ action: 'help' }, 'help', 'وصل طلبك إلى المدرّب')}>
      <LifeBuoy size={16} /><span className="kqc-label">{me.helpOpen ? 'طلبت المساعدة' : 'طلب مساعدة المدرّب'}</span></button>
    {note && <span className="kqc-chip" role="status">{note}</span>}
  </>;
}

/**
 * Student in a group: fetches a token for the group the server assigned (never chosen here) and connects.
 * Transient drops are retried by the connection owner (fresh token, backoff); a removal or a closed group
 * asks the server where the student belongs now (moved, room closed, back to class).
 */
export function BreakoutStudentRoom({ liveId, me, offset, choices, reload }: { liveId: string; me: MyBreakout; offset: number; choices: JoinChoices | null; reload: () => Promise<void> }) {
  const roomId = me.room!.id;
  const [error, setError] = useState('');
  const options = useMemo(() => (choices ? roomOptionsFor(choices) : undefined), [choices]);
  const fetchToken = useCallback(async (signal: AbortSignal) => {
    const r = await fetchLiveToken(`/api/live/${encodeURIComponent(liveId)}/breakout/token`, signal, (_d, status) => { if (status === 409) void reload(); });
    if (r.data.roomId !== roomId) { void reload(); throw new LiveTokenError(409, 'تغيّرت مجموعتك؛ نحدّث مكانك…'); }
    return r;
  }, [liveId, roomId, reload]);
  const onFailed = useCallback((f: Failure) => {
    void reload();
    if (f.kind === 'token-denied' && f.status !== 409) setError(f.message || 'تعذّر الانضمام للمجموعة؛ أعد المحاولة');
  }, [reload]);
  const conn = useLiveConnection({ sessionKey: `group:${liveId}:${roomId}`, enabled: !error, fetchToken, roomOptions: options, onFailed });
  const leave = async () => {
    if (!me.session?.allowReturn) return;
    const r = await post(liveId, { action: 'return' });
    if (r.ok) await reload(); else setError(r.data.error || 'تعذّرت العودة');
  };
  if (error) return <div dir="rtl" className="kqc" style={{ position: 'fixed', inset: 0, display: 'grid', placeItems: 'center' }}><style>{KQC_CSS}</style>
    <div style={{ display: 'grid', gap: 10, justifyItems: 'center' }}><p role="alert">{error}</p>
      <button type="button" className="kqc-btn" onClick={() => setError('')}>إعادة المحاولة</button></div></div>;
  if (conn.room && (conn.status === 'connected' || conn.status === 'reconnecting')) {
    return (
      <LiveRoomProvider key={conn.roomSeq} room={conn.room}>
        <GroupInside liveId={liveId} roomId={roomId} name={me.room!.name} staff={false} me={me} offset={offset}
          onLeave={() => void leave()} leaveLabel={me.session?.allowReturn ? 'العودة للفصل' : 'العودة غير متاحة'} />
      </LiveRoomProvider>
    );
  }
  if (conn.status === 'waiting' || conn.status === 'failed') {
    return <div style={{ position: 'fixed', inset: 0, zIndex: 50 }}><ConnectionScreen status={conn.status} failure={conn.failure} retry={conn.retry} maxRetries={conn.maxRetries}
      nextRetryAt={conn.nextRetryAt} paused={conn.paused} role="student" onRetry={conn.retryNow} /></div>;
  }
  return <div dir="rtl" className="kqc" style={{ position: 'fixed', inset: 0, display: 'grid', placeItems: 'center' }}><style>{KQC_CSS}</style>
    <span><Loader2 className="kq-spin" size={28} /> جارٍ الانتقال إلى {me.room!.name}…</span></div>;
}

/** Host / assistant visiting a group (a second connection; the main connection stays as described above). */
const VISIT_OPTIONS = { adaptiveStream: true, dynacast: true } as const;

export function BreakoutVisit({ liveId, roomId, offset, endsAt, closingAt, onLeave }: { liveId: string; roomId: string; offset: number; endsAt: string | null; closingAt: string | null; onLeave: () => void }) {
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const leaveRef = useRef(onLeave);
  useEffect(() => { leaveRef.current = onLeave; }, [onLeave]);
  const fetchToken = useCallback(async (signal: AbortSignal) => {
    const r = await fetchLiveToken(`/api/live/${encodeURIComponent(liveId)}/breakout/token?visit=${encodeURIComponent(roomId)}`, signal);
    setName(typeof r.data.name === 'string' ? r.data.name : '');
    return r;
  }, [liveId, roomId]);
  const onFailed = useCallback((f: Failure) => {
    // The group was closed or the visitor removed: back to the class (the main connection never left).
    if (f.kind === 'ended' || f.kind === 'removed') { leaveRef.current(); return; }
    if (f.kind === 'token-denied') setError(f.message || 'تعذّرت زيارة المجموعة');
  }, []);
  // Visiting staff join with microphone and camera OFF; they decide when to speak.
  // Same media economy as every classroom connection: only visible videos are received, at the displayed size.
  const conn = useLiveConnection({ sessionKey: `visit:${liveId}:${roomId}`, enabled: !error, fetchToken, roomOptions: VISIT_OPTIONS, onFailed });
  if (error) return <div className="kqc" style={{ position: 'fixed', inset: 0, zIndex: 50, display: 'grid', placeItems: 'center' }} dir="rtl"><style>{KQC_CSS}</style>
    <div style={{ display: 'grid', gap: 10, justifyItems: 'center' }}><p role="alert">{error}</p><button type="button" className="kqc-btn" onClick={onLeave}>العودة للفصل الرئيسي</button></div></div>;
  if (!conn.room || (conn.status !== 'connected' && conn.status !== 'reconnecting')) {
    const back = <button type="button" className="kqc-btn" onClick={onLeave} style={{ justifySelf: 'center' }}>العودة للفصل الرئيسي</button>;
    if (conn.status === 'waiting' || conn.status === 'failed') {
      return <div style={{ position: 'fixed', inset: 0, zIndex: 50 }}><ConnectionScreen status={conn.status} failure={conn.failure} retry={conn.retry} maxRetries={conn.maxRetries}
        nextRetryAt={conn.nextRetryAt} paused={conn.paused} role="host" onRetry={conn.retryNow} extra={back} /></div>;
    }
    return <div className="kqc" style={{ position: 'fixed', inset: 0, zIndex: 50, display: 'grid', placeItems: 'center' }} dir="rtl"><style>{KQC_CSS}</style><Loader2 className="kq-spin" /></div>;
  }
  const me: MyBreakout | null = { serverNow: '', power: 'host', mode: 'room', canRejoin: false, helpOpen: false, announcements: [], room: null,
    session: { id: '', status: 'ACTIVE', endsAt, closingAt, allowReturn: true, allowScreenShare: true } };
  return (
    <LiveRoomProvider key={conn.roomSeq} room={conn.room}>
      <GroupInside liveId={liveId} roomId={roomId} name={name} staff me={me} offset={offset} onLeave={onLeave} leaveLabel="العودة للفصل الرئيسي" />
    </LiveRoomProvider>
  );
}

// ------------------------------------------------------------------ host / assistant dashboard

type Dash = {
  serverNow: string; power: string; livekit: boolean;
  session: { id: string; status: string; durationSec: number; endsAt: string | null; closingAt: string | null; allowReturn: boolean; allowDraw: boolean; allowScreenShare: boolean; autoAssignLate: boolean; assistantCanManage: boolean; closeReason: string | null } | null;
  rooms: { id: string; name: string; status: string; capacity: number | null; failReason: string | null; connectedCount: number | null; help: number;
    members: { userId: string; name: string; handRaised: boolean; returned: boolean; connected: boolean | null; recentlySeen: boolean }[] }[];
  unassigned: { userId: string; name?: string }[];
  help: { id: string; roomId: string; roomName: string; name: string; at: string }[];
  announcements: { id: string; text: string; createdAt: string }[];
};
const STATUS: Record<string, string> = { DRAFT: 'معاينة', OPENING: 'جارٍ الفتح', ACTIVE: 'نشط', CLOSING: 'جارٍ الإغلاق', CLOSED: 'مغلق', OPEN: 'مفتوحة', FAILED: 'تعذّر فتحها' };

export function BreakoutHostPanel({ liveId, onVisit }: { liveId: string; onVisit: (roomId: string, s: { endsAt: string | null; closingAt: string | null; offset: number }) => void }) {
  const [d, setD] = useState<Dash | null>(null);
  const [offset, setOffset] = useState(0);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState('');
  const [form, setForm] = useState({ count: 3, capacity: '', minutes: 10, mode: 'auto', allowReturn: true, allowDraw: true, allowScreenShare: false, assistantCanManage: false });
  const [announce, setAnnounce] = useState('');
  const load = useCallback(async () => {
    try {
      const sent = Date.now();
      const r = await fetch(`/api/live/${encodeURIComponent(liveId)}/breakout`, { cache: 'no-store' });
      if (!r.ok) return;
      const j = await r.json();
      setOffset(new Date(j.serverNow).getTime() - (sent + Date.now()) / 2);
      setD(j);
    } catch { /* next poll */ }
  }, [liveId]);
  useEffect(() => { const f = setTimeout(() => void load(), 0); const t = setInterval(() => void load(), 3000); return () => { clearTimeout(f); clearInterval(t); }; }, [load]);
  const act = async (body: Record<string, unknown>, key: string, ok?: string) => {
    setBusy(key); setMsg('');
    const r = await post(liveId, body);
    setBusy('');
    setMsg(r.ok ? ok ?? '' : r.data.error || 'تعذّر تنفيذ الإجراء');
    await load();
    return r.ok;
  };
  const boardAction = async (body: Record<string, unknown>, ok: string) => {
    const r = await fetch(`/api/live/${encodeURIComponent(liveId)}/board/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    setMsg(r.ok ? ok : j.error || 'تعذّر تنفيذ الإجراء');
  };
  if (!d) return <Loader2 className="kq-spin" aria-label="جاري التحميل" />;
  const host = d.power === 'host';
  const s = d.session && d.session.status !== 'CLOSED' ? d.session : null;
  const canManage = host || !!s?.assistantCanManage;
  const rooms = s ? d.rooms : [];
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <strong style={{ fontSize: 15 }}>الغرف الفرعية</strong>
      {msg && <p className="kqc-note" role="status">{msg}</p>}
      {!d.livekit && <p className="kqc-note">خدمة البث غير مهيأة على الخادم: يمكن تجهيز المجموعات، لكن لا يمكن فتحها.</p>}
      {!s && host && (
        <div className="kqc-card">
          <label className="kqc-note">عدد المجموعات <input className="kqc-select" type="number" min={1} max={20} value={form.count} onChange={e => setForm({ ...form, count: Number(e.target.value) })} /></label>
          <label className="kqc-note">سعة كل مجموعة (اختياري) <input className="kqc-select" type="number" min={1} max={50} value={form.capacity} onChange={e => setForm({ ...form, capacity: e.target.value })} /></label>
          <label className="kqc-note">مدة النشاط (دقائق) <input className="kqc-select" type="number" min={1} max={180} value={form.minutes} onChange={e => setForm({ ...form, minutes: Number(e.target.value) })} /></label>
          <select className="kqc-select" value={form.mode} onChange={e => setForm({ ...form, mode: e.target.value })} aria-label="طريقة التوزيع">
            <option value="auto">توزيع تلقائي بالتساوي</option><option value="manual">توزيع يدوي</option>
          </select>
          {([['allowReturn', 'السماح للطلاب بالعودة للفصل'], ['allowDraw', 'السماح بالرسم على سبورة المجموعة'], ['allowScreenShare', 'السماح بمشاركة الشاشة في المجموعات'], ['assistantCanManage', 'المساعد يدير التوزيع والإعلانات وطلبات المساعدة']] as const).map(([k, label]) => (
            <label key={k} className="kqc-switch"><input type="checkbox" checked={form[k]} onChange={e => setForm({ ...form, [k]: e.target.checked })} /> {label}</label>
          ))}
          <button type="button" className="kqc-btn" disabled={!!busy} onClick={() => void act({ action: 'create', count: form.count, capacity: form.capacity ? Number(form.capacity) : null,
            durationSec: Math.round(form.minutes * 60), mode: form.mode, allowReturn: form.allowReturn, allowDraw: form.allowDraw, allowScreenShare: form.allowScreenShare, assistantCanManage: form.assistantCanManage }, 'create', 'جُهّزت المجموعات للمعاينة')}>
            تجهيز المجموعات (معاينة)</button>
        </div>
      )}
      {s && (
        <div className="kqc-card">
          <div className="kqc-row"><span className="kqc-chip gold">{STATUS[s.status]}</span>
            <BreakoutTimer endsAt={s.status === 'ACTIVE' ? s.endsAt : null} closingAt={s.status === 'CLOSING' ? s.closingAt : null} offset={offset} /></div>
          {host && s.status === 'DRAFT' && <div className="kqc-row">
            <button type="button" className="kqc-btn" disabled={!!busy} onClick={() => void act({ action: 'open' }, 'open', 'فُتحت الغرف')}>فتح الغرف ونقل الطلاب</button>
            <button type="button" className="kqc-btn" disabled={!!busy} onClick={() => void act({ action: 'redistribute' }, 'redistribute', 'أُعيد التوزيع')}>إعادة التوزيع</button>
            <button type="button" className="kqc-btn danger" disabled={!!busy} onClick={() => void act({ action: 'close', graceSec: 0 }, 'close', 'أُلغي النشاط')}>إلغاء</button>
          </div>}
          {host && s.status === 'ACTIVE' && <div className="kqc-row">
            <button type="button" className="kqc-btn" onClick={() => void act({ action: 'timer', deltaSec: 60 }, 't1')}>+1 د</button>
            <button type="button" className="kqc-btn" onClick={() => void act({ action: 'timer', deltaSec: 300 }, 't5')}>+5 د</button>
            <button type="button" className="kqc-btn" onClick={() => void act({ action: 'timer', deltaSec: -60 }, 't-1')}>−1 د</button>
            <button type="button" className="kqc-btn" onClick={() => { if (confirm('إعادة جميع الطلاب إلى الفصل الرئيسي؟ يُمنحون 15 ثانية.')) void act({ action: 'close', reason: 'recall' }, 'recall', 'يعود الجميع خلال 15 ثانية'); }}>إعادة الجميع</button>
            <button type="button" className="kqc-btn danger" onClick={() => { if (confirm('إغلاق الغرف الآن؟')) void act({ action: 'close', graceSec: 0 }, 'closeNow', 'أُغلقت الغرف'); }}>إغلاق الغرف الآن</button>
            <button type="button" className="kqc-btn" onClick={() => void boardAction({ action: 'pushToGroups' }, 'أُرسلت صفحة السبورة الحالية إلى المجموعات')}>إرسال صفحة السبورة للمجموعات</button>
          </div>}
          {canManage && s.status === 'ACTIVE' && <div style={{ display: 'flex', gap: 6 }}>
            <input className="kqc-select" dir="auto" value={announce} maxLength={500} placeholder="إعلان لجميع المجموعات…" aria-label="إعلان" onChange={e => setAnnounce(e.target.value)} />
            <button type="button" className="kqc-btn" disabled={!announce.trim()} onClick={async () => { if (await act({ action: 'announce', text: announce, clientId: newKey() }, 'announce', 'وصل الإعلان إلى المجموعات')) setAnnounce(''); }}><Megaphone size={15} /></button>
          </div>}
        </div>
      )}
      {d.help.length > 0 && <div className="kqc-card" style={{ borderColor: 'rgba(239,107,107,.45)' }}>
        <strong style={{ fontSize: 13 }}><Bell size={13} /> طلبات المساعدة</strong>
        {d.help.map(h => <div key={h.id} className="kqc-row" style={{ justifyContent: 'space-between' }}>
          <span className="kqc-note">{h.name} — {h.roomName} — {new Date(h.at).toLocaleTimeString('ar')}</span>
          <span className="kqc-row">
            {s?.status === 'ACTIVE' && <button type="button" className="kqc-btn" onClick={() => onVisit(h.roomId, { endsAt: s.endsAt, closingAt: s.closingAt, offset })}>دخول</button>}
            {canManage && <button type="button" className="kqc-btn" onClick={() => void act({ action: 'resolveHelp', helpId: h.id }, `h${h.id}`)}>تمت</button>}
          </span>
        </div>)}
      </div>}
      {rooms.map(r => (
        <div key={r.id} className="kqc-card">
          <div className="kqc-row" style={{ justifyContent: 'space-between' }}>
            <strong style={{ fontSize: 14 }}>{r.name}</strong>
            <span className="kqc-row">
              <span className={`kqc-chip ${r.status === 'OPEN' ? 'gold' : r.status === 'FAILED' ? 'live' : ''}`}>{STATUS[r.status]}</span>
              <span className="kqc-chip">{r.members.length}{r.capacity ? `/${r.capacity}` : ''}{r.connectedCount !== null ? ` · متصل ${r.connectedCount}` : ''}</span>
              {r.help > 0 && <span className="kqc-chip live"><LifeBuoy size={11} /> {r.help}</span>}
            </span>
          </div>
          {r.status === 'FAILED' && <span className="kqc-note">تعذّر فتحها على خادم البث؛ أعضاؤها باقون في الفصل الرئيسي. {host && <button type="button" className="kqc-btn" onClick={() => void act({ action: 'retryRoom', roomId: r.id }, `retry${r.id}`)}>إعادة المحاولة</button>}</span>}
          {r.members.map(m => (
            <div key={m.userId} className="kqc-row" style={{ justifyContent: 'space-between' }}>
              <span style={{ fontSize: 13 }}>{m.name}{m.handRaised ? ' ✋' : ''}{m.returned ? ' (عاد للفصل)' : ''}
                <span className="kqc-note"> · {m.connected === true ? 'متصل' : m.connected === false ? (m.recentlySeen ? 'جارٍ الاتصال' : 'غير متصل') : m.recentlySeen ? 'نشط' : '—'}</span></span>
              {canManage && (s?.status === 'DRAFT' || s?.status === 'ACTIVE') && (
                <select className="kqc-select" style={{ width: 'auto' }} value={r.id} aria-label={`نقل ${m.name}`}
                  onChange={e => void act(e.target.value === '__main' ? { action: 'unassign', userId: m.userId } : { action: 'assign', userId: m.userId, roomId: e.target.value }, `m${m.userId}`, 'نُقل الطالب')}>
                  {rooms.filter(x => x.status !== 'CLOSED' && x.status !== 'FAILED').map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
                  <option value="__main">الفصل الرئيسي</option>
                </select>
              )}
            </div>
          ))}
          <div className="kqc-row">
            {s?.status === 'ACTIVE' && r.status === 'OPEN' && (host || s.assistantCanManage) && <button type="button" className="kqc-btn" onClick={() => onVisit(r.id, { endsAt: s.endsAt, closingAt: s.closingAt, offset })}><DoorOpen size={14} /> دخول المجموعة</button>}
            {host && s && <button type="button" className="kqc-btn" onClick={() => void boardAction({ action: 'showGroup', roomId: r.id }, `عُرضت سبورة ${r.name} على سبورة الفصل`)}>عرض سبورتها في الفصل</button>}
            {host && s?.status === 'DRAFT' && <button type="button" className="kqc-btn" onClick={() => { const name = prompt('اسم المجموعة', r.name); if (name) void act({ action: 'rename', roomId: r.id, name }, `rn${r.id}`); }}>إعادة تسمية</button>}
          </div>
        </div>
      ))}
      {s && d.unassigned.length > 0 && (
        <div className="kqc-card">
          <strong style={{ fontSize: 13 }}>في الفصل الرئيسي (غير موزعين)</strong>
          {d.unassigned.map(u => (
            <div key={u.userId} className="kqc-row" style={{ justifyContent: 'space-between' }}>
              <span style={{ fontSize: 13 }}>{u.name}</span>
              {canManage && <select className="kqc-select" style={{ width: 'auto' }} defaultValue="" aria-label={`توزيع ${u.name}`}
                onChange={e => e.target.value && void act({ action: 'assign', userId: u.userId, roomId: e.target.value }, `a${u.userId}`, 'وُزّع الطالب')}>
                <option value="">اختر مجموعة…</option>{rooms.filter(x => x.status === 'DRAFT' || x.status === 'OPEN').map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>}
            </div>
          ))}
          {host && <button type="button" className="kqc-btn" onClick={() => void act({ action: 'autoAssign' }, 'auto', 'وُزّع الباقون')}>توزيعهم تلقائياً</button>}
        </div>
      )}
    </div>
  );
}
