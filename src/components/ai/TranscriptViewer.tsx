'use client';

/**
 * «نص المحاضرة» under the class-recording player. Loads the published transcript in pages, highlights
 * the segment being played, seeks on click (also across parts of a multi-part class), searches the
 * loaded text and copies a segment. It is isolated from the player: any failure here only shows a note.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import s from './ai.module.css';

type Seg = { position: number; startMs: number; endMs: number; text: string; edited: boolean };
type Part = { recordingId: string; part: number; offsetMs: number; durationMs: number };
type Page = { version: number; origin: string; experimental: boolean; complete: boolean; parts: Part[]; segments: Seg[]; next: number | null };

const mmss = (ms: number) => { const t = Math.floor(ms / 1000); const h = Math.floor(t / 3600); return `${h ? `${h}:` : ''}${String(Math.floor(t / 60) % 60).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };
const norm = (x: string) => x.normalize('NFKC').replace(/[ً-ٰٟـ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').toLowerCase();

export function TranscriptViewer({ courseId, liveClassId, recordingId, currentSec, onSeek, manager }: {
  courseId: string; liveClassId: string; recordingId: string; currentSec: number; manager: boolean;
  onSeek: (recordingId: string, sec: number) => void;
}) {
  const [segments, setSegments] = useState<Seg[]>([]);
  const [meta, setMeta] = useState<Omit<Page, 'segments' | 'next'> | null>(null);
  const [next, setNext] = useState<number | null>(0);
  const [state, setState] = useState<'loading' | 'ready' | 'none' | 'error'>('loading');
  const [q, setQ] = useState('');
  const [copied, setCopied] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const base = `/api/courses/${encodeURIComponent(courseId)}/ai/lectures/${encodeURIComponent(liveClassId)}/transcript`;

  const load = useCallback(async (from: number) => {
    try {
      const r = await fetch(`${base}?from=${from}&limit=150`, { cache: 'no-store' });
      if (r.status === 404) { setState(from ? 'ready' : 'none'); setNext(null); return; }
      if (!r.ok) { setState('error'); return; }
      const d = await r.json() as Page;
      setMeta({ version: d.version, origin: d.origin, experimental: d.experimental, complete: d.complete, parts: d.parts });
      setSegments(prev => (from ? [...prev, ...d.segments] : d.segments));
      setNext(d.next); setState('ready');
    } catch { setState('error'); }
  }, [base]);
  useEffect(() => { const t = setTimeout(() => { setSegments([]); setNext(0); setState('loading'); void load(0); }, 0); return () => clearTimeout(t); }, [load]);

  const part = meta?.parts.find(p => p.recordingId === recordingId);
  const nowMs = (part?.offsetMs ?? 0) + currentSec * 1000;
  const current = segments.find(x => nowMs >= x.startMs && nowMs < x.endMs)?.position ?? null;
  // Keep the playing segment in view without moving the page.
  useEffect(() => {
    if (current === null || !box.current) return;
    const el = box.current.querySelector<HTMLElement>(`[data-pos="${current}"]`);
    if (el) box.current.scrollTo({ top: el.offsetTop - box.current.clientHeight / 3, behavior: 'smooth' });
  }, [current]);

  const shown = useMemo(() => { const n = norm(q.trim()); return n.length >= 2 ? segments.filter(x => norm(x.text).includes(n)) : segments; }, [segments, q]);
  const go = (seg: Seg) => {
    const p = [...(meta?.parts ?? [])].reverse().find(x => seg.startMs >= x.offsetMs) ?? meta?.parts[0];
    if (p) onSeek(p.recordingId, Math.max(0, Math.floor((seg.startMs - p.offsetMs) / 1000)));
  };
  const copy = async (seg: Seg) => { try { await navigator.clipboard.writeText(`${seg.text} (${mmss(seg.startMs)})`); setCopied(seg.position); setTimeout(() => setCopied(null), 1500); } catch { /* clipboard blocked */ } };
  const highlight = (text: string) => {
    const n = q.trim(); if (n.length < 2) return text;
    const i = text.toLowerCase().indexOf(n.toLowerCase());
    return i < 0 ? text : <>{text.slice(0, i)}<mark>{text.slice(i, i + n.length)}</mark>{text.slice(i + n.length)}</>;
  };

  if (state === 'none') return manager ? <p className={s.muted}>لا يوجد نص منشور لهذه المحاضرة. <Link href={`/instructor/live/${encodeURIComponent(liveClassId)}/ai`}>استوديو الذكاء الاصطناعي</Link></p> : null;
  if (state === 'error') return <p className={s.muted} role="status">تعذّر تحميل نص المحاضرة الآن؛ المشغّل يعمل بشكل طبيعي.</p>;
  return (
    <section className={s.card} aria-label="نص المحاضرة" dir="rtl">
      <div className={s.row} style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>نص المحاضرة</h2>
        <div className={s.row}>
          {meta && <span className={`${s.badge} ${meta.origin === 'edited' ? s.corrected : s.original}`}>{meta.origin === 'edited' ? 'نص صحّحه المدرّب' : 'تفريغ آلي لكلام المحاضرة'}</span>}
          {meta?.experimental && <span className={`${s.badge} ${s.experimental}`}>تجريبي</span>}
          {meta && !meta.complete && <span className={`${s.badge} ${s.stale}`}>غير مكتمل</span>}
          {manager && <Link className={s.btn} href={`/instructor/live/${encodeURIComponent(liveClassId)}/ai`}>تعديل النص</Link>}
          <a className={s.btn} href={`${base}?format=txt`}>TXT</a><a className={s.btn} href={`${base}?format=srt`}>SRT</a><a className={s.btn} href={`${base}?format=vtt`}>VTT</a>
        </div>
      </div>
      <p className={s.muted}>اضغط على أي فقرة للانتقال إلى وقتها. المتحدث غير محدد في النص.</p>
      <input className={s.input} type="search" value={q} onChange={e => setQ(e.target.value)} placeholder="ابحث في النص…" aria-label="ابحث في نص المحاضرة" style={{ width: '100%', margin: '8px 0' }} />
      <div ref={box} className={s.transcript}>
        {state === 'loading' && <p className={s.muted}>جارٍ تحميل النص…</p>}
        {shown.map(seg => (
          <div key={seg.position} data-pos={seg.position} style={{ display: 'flex', gap: 4, alignItems: 'start' }}>
            <button type="button" className={s.seg} aria-current={seg.position === current} onClick={() => go(seg)} style={{ flex: 1 }}>
              <span className={s.time}>{mmss(seg.startMs)}</span>
              <span>{highlight(seg.text)}{seg.edited && <span className={`${s.badge} ${s.corrected}`} style={{ marginInlineStart: 6 }}>مصحّح</span>}</span>
            </button>
            <button type="button" className={s.btn} onClick={() => void copy(seg)} aria-label="نسخ الفقرة" style={{ padding: '2px 8px', fontSize: 12 }}>{copied === seg.position ? 'نُسخ' : 'نسخ'}</button>
          </div>
        ))}
        {q.trim().length >= 2 && !shown.length && <p className={s.muted}>لا نتائج في الجزء المحمّل{next !== null ? '؛ حمّل المزيد للبحث في بقية النص' : ''}.</p>}
      </div>
      {next !== null && state === 'ready' && <button type="button" className={s.btn} style={{ marginTop: 8 }} onClick={() => void load(next)}>تحميل المزيد</button>}
    </section>
  );
}
