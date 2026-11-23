'use client';

/**
 * KQ Classroom Pro — recording UI. Shows only what the server reports: "recording" appears only once
 * LiveKit has confirmed the egress (status RECORDING); a request in flight is shown as "starting". A
 * failed request never shows success, and a recording failure never interrupts the live class.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Circle, Loader2, Square, Video } from 'lucide-react';

type Rec = { id: string; part: number; status: string; processingStatus: string; errorCode: string | null; visibility: string;
  startedAt: string | null; endedAt: string | null; durationMs: number | null; fileSize: number | null; stopRequested: boolean };
type State = { serverNow: string; configured: boolean; setupMessage: string | null; recording: { since: string | null } | null; starting: boolean; recordings?: Rec[] };

const STATUS: Record<string, string> = {
  PENDING: 'بانتظار البدء', STARTING: 'جارٍ البدء…', RECORDING: 'يسجّل', STOPPING: 'جارٍ الإيقاف…',
  PROCESSING: 'قيد المعالجة', READY: 'جاهز للمشاهدة', FAILED: 'فشل', CANCELLED: 'أُلغي',
};
const ERRORS: Record<string, string> = {
  egress_start_rejected: 'رفض LiveKit بدء التسجيل', start_unconfirmed: 'لم يؤكد LiveKit البدء بعد', start_not_confirmed: 'لم يبدأ التسجيل فعلياً',
  egress_failed: 'فشل التسجيل في LiveKit', egress_aborted: 'توقف التسجيل قبل اكتماله', incomplete_file: 'الملف غير مكتمل؛ لن يُنشر',
  storage_missing: 'الملف لم يصل للتخزين بعد', storage_incomplete: 'الملف في التخزين غير مكتمل', bunny_error: 'تعذّر الرفع إلى Bunny', bunny_encoding_failed: 'فشلت معالجة Bunny',
};
const errorText = (code: string | null) => (code ? ERRORS[code] ?? ERRORS[code.replace(/^processing_/, '')] ?? code : '');
const clock = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const key = () => (crypto.randomUUID?.() ?? `${Date.now()}${Math.random()}`).replace(/[^A-Za-z0-9]/g, '').slice(0, 32);

export function useRecording(liveId: string, intervalMs = 5000) {
  const [state, setState] = useState<State | null>(null);
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState('');
  const base = `/api/live/${encodeURIComponent(liveId)}/recording`;
  const load = useCallback(async () => {
    try {
      const sent = Date.now();
      const r = await fetch(base, { cache: 'no-store' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) return;
      setOffset(new Date(d.serverNow).getTime() - (sent + Date.now()) / 2);
      setState(d);
    } catch { /* keep the last known state; the class goes on */ }
  }, [base]);
  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, intervalMs);
    return () => { clearTimeout(first); clearInterval(t); };
  }, [load, intervalMs]);
  const post = useCallback(async (body: Record<string, unknown>) => {
    // A lost reply is retried with the same body (same requestKey): the server answers with the same recording.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const d = await r.json().catch(() => ({}));
        await load();
        if (!r.ok) { setError(d.error || 'تعذّر تنفيذ الطلب'); return null; }
        setError(''); return d;
      } catch { await new Promise(res => setTimeout(res, 800 * (attempt + 1))); }
    }
    setError('تعذّر الاتصال بالخادم؛ تحقق من حالة التسجيل قبل المحاولة مجدداً');
    await load();
    return null;
  }, [base, load]);
  return { state, offset, error, setError, post, reload: load };
}

function Elapsed({ since, offset }: { since: string; offset: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  return <span style={{ fontVariantNumeric: 'tabular-nums' }}>{clock(now + offset - new Date(since).getTime())}</span>;
}

/** Studio header control: start, confirmed REC indicator with real duration, stop with confirmation. */
export function RecordingControl({ rec }: { rec: ReturnType<typeof useRecording> }) {
  const { state, offset, error, post } = rec;
  const [busy, setBusy] = useState(false);
  const pendingKey = useRef<string | null>(null);
  if (!state) return null;
  const active = state.recordings?.find(r => ['PENDING', 'STARTING', 'RECORDING', 'STOPPING'].includes(r.status));
  const start = async () => {
    setBusy(true);
    pendingKey.current = pendingKey.current ?? key();
    const d = await post({ action: 'start', requestKey: pendingKey.current });
    if (d) pendingKey.current = null;
    setBusy(false);
  };
  const stop = async () => {
    if (!active || !confirm('إيقاف التسجيل؟ سيُعالَج الجزء المسجّل ويُتاح للطلاب بعد اكتمال المعالجة.')) return;
    setBusy(true); await post({ action: 'stop', recordingId: active.id }); setBusy(false);
  };
  if (!state.configured) {
    return <span className="kqc-chip" title={state.setupMessage ?? ''}><Video size={13} /> التسجيل غير مُفعّل</span>;
  }
  return (
    <div className="kqc-row" role="group" aria-label="التسجيل">
      {active?.status === 'RECORDING' && active.startedAt ? (
        <span className="kqc-chip live" role="status"><Circle size={10} fill="currentColor" /> REC <Elapsed since={active.startedAt} offset={offset} /></span>
      ) : active ? <span className="kqc-chip" role="status"><Loader2 size={12} className="kq-spin" /> {STATUS[active.status]}</span> : null}
      {active && active.status !== 'STOPPING' ? (
        <button type="button" className="kqc-btn danger" disabled={busy} onClick={() => void stop()}><Square size={15} /><span className="kqc-label">إيقاف التسجيل</span></button>
      ) : !active ? (
        <button type="button" className="kqc-btn" disabled={busy} onClick={() => void start()}>
          {busy ? <Loader2 size={15} className="kq-spin" /> : <Circle size={15} color="#ef6b6b" />}<span className="kqc-label">بدء التسجيل</span>
        </button>
      ) : null}
      {error && <span className="kqc-chip live" role="alert"><AlertTriangle size={12} /> {error}</span>}
    </div>
  );
}

/** Studio settings tab: every recording of this class and its processing state. */
export function RecordingList({ rec }: { rec: ReturnType<typeof useRecording> }) {
  const list = rec.state?.recordings ?? [];
  if (!rec.state) return null;
  return (
    <div className="kqc-card">
      <strong style={{ fontSize: 14 }}>تسجيلات هذه الحصة</strong>
      {!rec.state.configured && <p className="kqc-note">{rec.state.setupMessage}</p>}
      {!list.length && rec.state.configured && <p className="kqc-note">لا توجد تسجيلات بعد.</p>}
      {list.map(r => (
        <div key={r.id} style={{ display: 'grid', gap: 4, borderTop: '1px solid var(--kqc-line)', paddingTop: 6 }}>
          <div className="kqc-row">
            <span className={`kqc-chip ${r.status === 'READY' ? 'gold' : r.status === 'FAILED' ? 'live' : ''}`}>{STATUS[r.status] ?? r.status}</span>
            {r.part > 1 && <span className="kqc-chip">الجزء {r.part}</span>}
            {r.durationMs !== null && <span className="kqc-note">{clock(r.durationMs)}</span>}
            {r.fileSize !== null && <span className="kqc-note">{(r.fileSize / 1048576).toFixed(0)} MB</span>}
          </div>
          {r.status === 'PROCESSING' && <span className="kqc-note">المعالجة: {r.processingStatus}{r.errorCode ? ` — ${errorText(r.errorCode)} (إعادة المحاولة تلقائياً)` : ''}</span>}
          {r.status === 'FAILED' && <span className="kqc-note" style={{ color: '#fca5a5' }}>{errorText(r.errorCode)}</span>}
          <div className="kqc-row">
            {r.status === 'FAILED' && r.errorCode?.startsWith('processing_') && <button type="button" className="kqc-btn" onClick={() => void rec.post({ action: 'retry', recordingId: r.id })}>إعادة المعالجة</button>}
            {['PROCESSING', 'READY'].includes(r.status) && (
              <label className="kqc-switch"><input type="checkbox" checked={r.visibility === 'course'} onChange={e => void rec.post({ action: 'visibility', recordingId: r.id, visibility: e.target.checked ? 'course' : 'hidden' })} /> متاح للمشتركين</label>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Student: recording indicator and notice. While a recording runs, media controls stay hidden until the
 * student confirms the notice (acknowledgement is audited on the server).
 */
export function useRecordingNotice(liveId: string) {
  const rec = useRecording(liveId, 6000);
  const [ackFor, setAckFor] = useState<string | null>(null);
  const on = !!rec.state?.recording || !!rec.state?.starting;
  const marker = rec.state?.recording?.since ?? (rec.state?.starting ? 'starting' : null);
  const acknowledged = !on || (ackFor !== null && (ackFor === marker || ackFor === 'starting'));
  const ack = async () => { setAckFor(marker); await rec.post({ action: 'ack' }); };
  return { on, recording: !!rec.state?.recording, acknowledged, ack, since: rec.state?.recording?.since ?? null, offset: rec.offset };
}

export function RecordingNotice({ notice }: { notice: ReturnType<typeof useRecordingNotice> }) {
  if (!notice.on) return null;
  return (
    <div role="status" style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', padding: '8px 14px', background: 'rgba(239,107,107,.12)', borderBottom: '1px solid rgba(239,107,107,.3)', fontSize: 13 }}>
      <span className="kqc-chip live"><Circle size={10} fill="currentColor" /> {notice.recording ? 'تُسجَّل هذه الحصة' : 'يبدأ التسجيل…'}</span>
      <span style={{ flex: 1, minWidth: 220, lineHeight: 1.8 }}>يُسجَّل المدرّب والشاشة والسبورة للمشتركين في الكورس. صوتك وصورتك يُسجّلان فقط إن شغّلت الميكروفون أو الكاميرا. الدردشة والأسئلة والاستطلاعات لا تُسجَّل.</span>
      {!notice.acknowledged && <button type="button" className="kqc-btn" onClick={() => void notice.ack()}>فهمت</button>}
    </div>
  );
}
