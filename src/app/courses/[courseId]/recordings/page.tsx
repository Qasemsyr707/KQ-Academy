'use client';

/**
 * Class recordings of a course (replay). The list and every player URL come from the server, which checks
 * enrollment on each request; the player is Bunny's signed embed (speed, quality and volume controls are
 * Bunny's own). The position is saved separately from lesson progress and resumed on the next visit.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { ChevronLeft, ChevronRight, Clock, Loader2, PlayCircle, RotateCcw } from 'lucide-react';
import { TranscriptViewer } from '@/components/ai/TranscriptViewer';

type Item = { id: string; title: string; part: number; classDate: string; chapter: { title: string; order: number } | null;
  state: 'ready' | 'processing' | 'failed' | 'recording'; durationSec: number | null; thumbnail: string | null;
  progress: { positionSec: number; durationSec: number | null; completed: boolean } | null };
type Playback = { url: string; startAt: number; durationSec: number | null; markers: { atSec: number; kind: string; label: string | null }[]; liveClassId: string };

const KIND: Record<string, string> = { page: 'صفحة سبورة', stage: 'تغيير العرض', poll: 'استطلاع', quiz: 'اختبار', question: 'سؤال' };
const time = (s: number) => `${Math.floor(s / 3600) ? `${Math.floor(s / 3600)}:` : ''}${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const STATE: Record<Item['state'], string> = { ready: 'جاهز', processing: 'جارٍ المعالجة', failed: 'تعذّرت المعالجة', recording: 'يُسجَّل الآن' };

export default function CourseRecordingsPage() {
  const { courseId } = useParams<{ courseId: string }>();
  const [data, setData] = useState<{ course: { title: string }; manager?: boolean; recordings: Item[] } | null>(null);
  const [clock, setClock] = useState(0);
  const deepLink = useRef(false);
  const [error, setError] = useState('');
  const [current, setCurrent] = useState<string | null>(null);
  const [playback, setPlayback] = useState<Playback | null>(null);
  const [playError, setPlayError] = useState('');
  const frame = useRef<HTMLIFrameElement>(null);
  const position = useRef<{ at: number; duration: number | null; saved: number }>({ at: 0, duration: null, saved: 0 });

  const loadList = useCallback(async () => {
    const r = await fetch(`/api/courses/${encodeURIComponent(courseId)}/recordings`, { cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { setError(d.error || 'تعذّر تحميل التسجيلات'); return; }
    setData(d);
  }, [courseId]);
  useEffect(() => { const t = setTimeout(() => void loadList(), 0); return () => clearTimeout(t); }, [loadList]);

  const save = useCallback(async (id: string) => {
    const p = position.current;
    if (Math.abs(p.at - p.saved) < 5) return;
    p.saved = p.at;
    await fetch(`/api/recordings/${encodeURIComponent(id)}/progress`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ positionSec: Math.floor(p.at), durationSec: p.duration }), keepalive: true }).catch(() => undefined);
  }, []);

  const open = useCallback(async (id: string, at?: number) => {
    if (current) void save(current);
    setCurrent(id); setPlayback(null); setPlayError(''); setClock(at ?? 0);
    const r = await fetch(`/api/recordings/${encodeURIComponent(id)}/playback`, { cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { setPlayError(d.error || 'تعذّر تشغيل التسجيل'); return; }
    // A reference from the transcript, search or "Ask your lecture" opens at that exact moment.
    if (typeof at === 'number' && Number.isFinite(at) && at >= 0) d.startAt = Math.floor(at);
    position.current = { at: d.startAt, duration: d.durationSec, saved: d.startAt };
    setPlayback(d);
  }, [current, save]);

  // ?r=<recordingId>&t=<seconds>: deep links from the AI learning center ("شاهد الشرح").
  useEffect(() => {
    if (!data || deepLink.current) return;
    deepLink.current = true;
    const q = new URLSearchParams(window.location.search);
    const id = q.get('r');
    if (id && data.recordings.some(x => x.id === id && x.state === 'ready')) { const t0 = setTimeout(() => void open(id, Number(q.get('t')) || 0), 0); return () => clearTimeout(t0); }
  }, [data, open]);

  // Bunny's player speaks the player.js protocol: listen for time updates, save every ~15 s and on leave.
  useEffect(() => {
    if (!playback || !current) return;
    const id = current;
    const onMessage = (event: MessageEvent) => {
      if (!/\.mediadelivery\.net$/.test(new URL(event.origin).hostname)) return;
      let m: { event?: string; value?: { seconds?: number; duration?: number } } | null = null;
      try { m = typeof event.data === 'string' ? JSON.parse(event.data) : event.data; } catch { return; }
      if (m?.event === 'ready') {
        for (const name of ['timeupdate', 'pause', 'ended']) frame.current?.contentWindow?.postMessage(JSON.stringify({ context: 'player.js', version: '0.0.11', method: 'addEventListener', value: name }), '*');
      }
      if (m?.event === 'timeupdate' && typeof m.value?.seconds === 'number') {
        position.current.at = m.value.seconds;
        const whole = Math.floor(m.value.seconds);
        setClock(c => (c === whole ? c : whole));
        if (typeof m.value.duration === 'number') position.current.duration = m.value.duration;
        if (position.current.at - position.current.saved >= 15) void save(id);
      }
      if (m?.event === 'pause' || m?.event === 'ended') void save(id);
    };
    window.addEventListener('message', onMessage);
    const onHide = () => void save(id);
    window.addEventListener('pagehide', onHide);
    // The signed URL lasts one hour: renew it before it expires, resuming from the saved position.
    const renew = setTimeout(() => { void save(id).then(() => open(id)); }, 50 * 60_000);
    return () => { window.removeEventListener('message', onMessage); window.removeEventListener('pagehide', onHide); clearTimeout(renew); void save(id); };
  }, [playback, current, save, open]);

  const seek = (sec: number) => frame.current?.contentWindow?.postMessage(JSON.stringify({ context: 'player.js', version: '0.0.11', method: 'setCurrentTime', value: sec }), '*');
  const seekTo = (recordingId: string, sec: number) => { if (recordingId === current) { seek(sec); setClock(sec); } else void open(recordingId, sec); };

  const list = data?.recordings ?? [];
  const index = list.findIndex(r => r.id === current);
  const src = playback ? (() => { const u = new URL(playback.url); if (playback.startAt > 5) u.searchParams.set('t', String(playback.startAt)); u.searchParams.set('responsive', 'true'); return u.toString(); })() : '';

  return (
    <main dir="rtl" style={{ maxWidth: 1180, margin: '0 auto', padding: '24px 16px', display: 'grid', gap: 18, fontFamily: 'Cairo, sans-serif' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <Link href={`/courses/${courseId}`} style={{ color: 'var(--primary, #c9a45c)' }}>العودة إلى الكورس</Link>
        <h1 style={{ margin: 0, fontSize: '1.4rem' }}>تسجيلات الحصص{data ? ` — ${data.course.title}` : ''}</h1>
        <Link href={`/courses/${courseId}/ai`} className="btn" style={{ marginInlineStart: 'auto' }}>المساعد الذكي</Link>
      </div>
      {error && <p role="alert" style={{ color: '#b91c1c' }}>{error}</p>}
      {!data && !error && <Loader2 className="kq-spin" aria-label="جاري التحميل" />}
      {current && (
        <section aria-label="المشغّل" style={{ display: 'grid', gap: 10 }}>
          <div style={{ position: 'relative', width: '100%', aspectRatio: '16/9', background: '#000', borderRadius: 14, overflow: 'hidden' }}>
            {playback ? <iframe ref={frame} src={src} title="تسجيل الحصة" allow="accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture; fullscreen" allowFullScreen
              referrerPolicy="strict-origin-when-cross-origin" style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', border: 0 }} />
              : <div style={{ display: 'grid', placeItems: 'center', height: '100%', color: '#ddd' }}>{playError || <Loader2 className="kq-spin" />}</div>}
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn" disabled={index <= 0} onClick={() => void open(list[index - 1].id)}><ChevronRight size={16} /> السابق</button>
            <button type="button" className="btn" disabled={index < 0 || index >= list.length - 1} onClick={() => void open(list[index + 1].id)}>التالي <ChevronLeft size={16} /></button>
            {playback && playback.startAt > 5 && <button type="button" className="btn" onClick={() => seek(0)}><RotateCcw size={15} /> من البداية</button>}
          </div>
          {!!playback?.markers.length && (
            <div style={{ display: 'grid', gap: 6 }}>
              <strong>محطات الحصة</strong>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {playback.markers.map((m, i) => <button key={i} type="button" className="btn" onClick={() => seek(m.atSec)} style={{ fontSize: 13 }}>
                  {time(m.atSec)} · {KIND[m.kind] ?? m.kind}{m.label ? `: ${m.label}` : ''}</button>)}
              </div>
            </div>
          )}
          {playback && current && <TranscriptViewer courseId={courseId} liveClassId={playback.liveClassId} recordingId={current} currentSec={clock} manager={!!data?.manager} onSeek={seekTo} />}
        </section>
      )}
      {data && !list.length && <p>لا توجد تسجيلات حصص في هذا الكورس بعد.</p>}
      <ol style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 10, gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
        {list.map((r, i) => (
          <li key={r.id}>
            {(i === 0 || list[i - 1].chapter?.title !== r.chapter?.title) && r.chapter && <h2 style={{ fontSize: 14, margin: '4px 0' }}>{r.chapter.title}</h2>}
            <button type="button" onClick={() => r.state === 'ready' && void open(r.id)} disabled={r.state !== 'ready'} aria-current={r.id === current}
              style={{ width: '100%', textAlign: 'start', display: 'grid', gap: 6, padding: 10, borderRadius: 12, border: `1px solid ${r.id === current ? '#c9a45c' : 'rgba(0,0,0,.12)'}`, background: 'transparent', cursor: r.state === 'ready' ? 'pointer' : 'default', font: 'inherit', color: 'inherit' }}>
              <div style={{ aspectRatio: '16/9', borderRadius: 8, background: '#1c1e21', display: 'grid', placeItems: 'center', overflow: 'hidden' }}>
                {/* eslint-disable-next-line @next/next/no-img-element -- Bunny CDN thumbnail, not a local asset */}
                {r.thumbnail ? <img src={r.thumbnail} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} /> : <PlayCircle size={36} color="#c9a45c" />}
              </div>
              <strong style={{ fontSize: 14 }}>{r.title}{r.part > 1 ? ` (الجزء ${r.part})` : ''}</strong>
              <span style={{ fontSize: 12, opacity: 0.75, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {new Date(r.classDate).toLocaleDateString('ar')} {r.durationSec ? <><Clock size={12} /> {time(r.durationSec)}</> : null} · {STATE[r.state]}
                {r.progress && !r.progress.completed && r.progress.positionSec > 5 ? ` · توقفت عند ${time(r.progress.positionSec)}` : r.progress?.completed ? ' · شاهدته' : ''}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </main>
  );
}
