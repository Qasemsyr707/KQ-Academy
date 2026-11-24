'use client';

/**
 * Instructor AI studio for one class: explicit start (with cost estimate and consent), processing status,
 * transcript versions (edit / publish), and review of every generated draft. Nothing reaches students
 * until the instructor approves AND publishes it.
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import s from './ai.module.css';

type Job = { id: string; kind: string; status: string; attempts: number; errorCode: string | null; steps: { step: string; status: string; at: string }[]; createdAt: string; nextAttemptAt: string };
type TVersion = { version: number; origin: string; basedOnVersion: number | null; provider: string | null; model: string | null; experimental: boolean; durationMs: number; complete: boolean; publishedAt: string | null; createdAt: string };
type Base = { id: string; status: string; stale: boolean; publishedAt: string | null; transcriptVersion: number };
type Studio = {
  liveClass: { id: string; title: string; courseId: string; courseTitle: string };
  providers: { transcription: { id: string; model: string; experimental: boolean } | null; generation: { id: string; model: string; experimental: boolean } | null; reason: string | null };
  recording: { parts: number; pending: number; failed: number; durationMs: number; changedSinceAnalysis: boolean };
  limits: { lecturesPerMonth: number; maxRecordingMin: number; maxRegenerations: number; studentPerDay: number; monthlyBudgetUsd: number | null };
  estimate: { parts: number; audioMinutes: number; transcriptionUsd: number | null; generationUsd: number | null; totalUsd: number | null };
  usage: { calls: number; audioSec: number; inputTokens: number; outputTokens: number; costUsd: number | null; courseMonthUsd: number; courseMonthCalls: number };
  transcripts: TVersion[]; transcript: { version: number; segments: { position: number; startMs: number; endMs: number; text: string; edited: boolean }[]; from: number; more: boolean } | null;
  jobs: Job[];
  summaries: (Base & { content: { title: string; description: string; mainIdeas: { text: string; refs: number[] }[]; keyPoints: { text: string; refs: number[] }[]; review: { text: string; refs: number[] }[]; selfCheck: { text: string; refs: number[] }[]; dropped: number }; complete: boolean; experimental: boolean })[];
  chapters: (Base & { startMs: number; title: string; origin: string; refs: number[] })[];
  questions: (Base & { kind: string; text: string; options: string[]; answer: number | string; explanation: string; difficulty: string; refs: number[]; startMs: number; experimental: boolean })[];
  flashcards: (Base & { front: string; back: string; refs: number[]; startMs: number; experimental: boolean })[];
  events: { id: string; action: string; actorId: string; createdAt: string }[];
};

const mmss = (ms: number) => { const t = Math.floor(ms / 1000); const h = Math.floor(t / 3600); return `${h ? `${h}:` : ''}${String(Math.floor(t / 60) % 60).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };
const usd = (v: number | null) => (v === null ? 'غير معروفة (لم يُضبط التسعير)' : `$${v.toFixed(4)}`);
const STATUS: Record<string, string> = { QUEUED: 'في الانتظار', RUNNING: 'قيد التنفيذ', RETRYABLE: 'ستُعاد المحاولة', NEEDS_REVIEW: 'تحتاج مراجعة', FAILED: 'فشلت', DONE: 'اكتملت', CANCELLED: 'أُلغيت' };
const KIND: Record<string, string> = { transcribe: 'التفريغ النصي', summary: 'الملخص', chapters: 'الفصول', quiz: 'الأسئلة', flashcards: 'البطاقات' };
const ERR: Record<string, string> = {
  audio_extractor_missing: 'لا يوجد أداة استخراج الصوت (FFMPEG_PATH) على الخادم', recording_not_ready: 'التسجيل غير جاهز', empty_audio: 'لم يُعثر على كلام في التسجيل',
  invalid_output: 'أعاد المزود مخرجات غير صالحة', no_verifiable_content: 'لا يوجد محتوى يمكن ربطه بمصدر من النص', budget_exceeded: 'تجاوز سقف الميزانية',
  provider_not_configured: 'المزود غير مضبوط', transcript_changed: 'تغيّر النص؛ أعد التوليد', source_unavailable: 'ملف التسجيل الأصلي غير متاح', chunk_too_large: 'مقطع الصوت أكبر من حد المزود',
};

function State({ item }: { item: Base & { experimental?: boolean; origin?: string } }) {
  return (
    <span className={s.row}>
      {item.origin === 'instructor' ? <span className={`${s.badge} ${s.corrected}`}>كتبه المدرّب</span> : item.origin === 'board' ? <span className={`${s.badge} ${s.original}`}>من السبورة</span> : <span className={`${s.badge} ${s.generated}`}>مولّد بالذكاء الاصطناعي</span>}
      {item.status === 'APPROVED' && <span className={`${s.badge} ${s.approved}`}>وافقت عليه</span>}
      {item.status === 'REJECTED' && <span className={`${s.badge} ${s.stale}`}>مرفوض</span>}
      {item.status === 'DRAFT' && <span className={`${s.badge} ${s.original}`}>مسودة</span>}
      {item.publishedAt && <span className={`${s.badge} ${s.approved}`}>منشور للطلاب</span>}
      {item.stale && <span className={`${s.badge} ${s.stale}`}>قديم — تغيّر النص</span>}
      {item.experimental && <span className={`${s.badge} ${s.experimental}`}>تجريبي</span>}
    </span>
  );
}

export function LectureAIStudio({ liveId }: { liveId: string }) {
  const api = `/api/live/${encodeURIComponent(liveId)}/ai`;
  const [data, setData] = useState<Studio | null>(null);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [consent, setConsent] = useState({ confirm: false, voices: false });
  const [edits, setEdits] = useState<Record<number, string>>({});
  const [version, setVersion] = useState<number | null>(null);
  const load = useCallback(async () => {
    try {
      const r = await fetch(`${api}${version ? `?version=${version}` : ''}`, { cache: 'no-store' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) setError(d.error || 'تعذّر التحميل'); else { setError(''); setData(d); }
    } catch { setError('تعذّر الاتصال بالخادم'); }
  }, [api, version]);
  useEffect(() => { const t = setTimeout(() => void load(), 0); const i = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 15000); return () => { clearTimeout(t); clearInterval(i); }; }, [load]);
  const act = async (body: object, ok = 'تم.') => {
    setMsg('');
    try {
      const r = await fetch(api, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setMsg(d.error || 'تعذّر تنفيذ الإجراء'); return false; }
      setMsg(d.message || ok); void load(); return true;
    } catch { setMsg('تعذّر الاتصال بالخادم'); return false; }
  };

  if (error && !data) return <main className={s.page}><div className={s.wrap}><p className={s.error} role="alert">{error}</p></div></main>;
  if (!data) return <main className={s.page}><div className={s.wrap}><p>جارٍ التحميل…</p></div></main>;
  const p = data.providers;
  const exp = p.transcription?.experimental || p.generation?.experimental;
  const items = (kind: string, row: Base) => (
    <div className={s.row}>
      {row.status !== 'APPROVED' && <button type="button" className={s.btn} disabled={row.stale} onClick={() => void act({ action: 'review', kind, id: row.id, decision: 'approve' })}>موافقة</button>}
      {row.status !== 'REJECTED' && <button type="button" className={s.btn} onClick={() => void act({ action: 'review', kind, id: row.id, decision: 'reject' })}>رفض</button>}
      {row.status === 'APPROVED' && !row.publishedAt && !row.stale && <button type="button" className={`${s.btn} ${s.primary}`} onClick={() => void act({ action: 'publish', kind, id: row.id }, 'نُشر للطلاب.')}>نشر للطلاب</button>}
      {row.publishedAt && <button type="button" className={s.btn} onClick={() => void act({ action: 'unpublish', kind, id: row.id }, 'أُلغي النشر.')}>إلغاء النشر</button>}
      <button type="button" className={`${s.btn} ${s.danger}`} onClick={() => void act({ action: 'delete', kind, id: row.id }, 'حُذف.')}>حذف</button>
    </div>
  );
  const regen = (kind: string) => <button type="button" className={s.btn} onClick={() => void act({ action: 'regenerate', kind }, 'أُضيفت إعادة التوليد إلى قائمة المعالجة.')}>إعادة التوليد</button>;
  const t = data.transcript;
  const tv = data.transcripts.find(x => x.version === t?.version);

  return (
    <main className={s.page}>
      <div className={s.wrap}>
        <header className={s.head}>
          <div><h1>استوديو الذكاء الاصطناعي: {data.liveClass.title}</h1><p className={s.muted}>{data.liveClass.courseTitle} · لا يُنشر شيء للطلاب إلا بموافقتك ونشرك الصريح.</p></div>
          <div className={s.row}><Link className={s.btn} href={`/courses/${data.liveClass.courseId}/recordings`}>التسجيلات</Link><Link className={s.btn} href={`/courses/${data.liveClass.courseId}/ai`}>معاينة صفحة الطالب</Link></div>
        </header>
        {msg && <p className={s.ok} role="status">{msg}</p>}
        {exp && <p className={s.warn}>المزود الحالي محاكٍ للاختبار؛ كل المخرجات «تجريبية» وليست تفريغاً حقيقياً.</p>}

        <section className={s.card}>
          <h2>حالة المعالجة والتكلفة</h2>
          <div className={s.stats}>
            <div className={s.stat}><b>{data.recording.parts}</b>أجزاء جاهزة</div>
            <div className={s.stat}><b>{mmss(data.recording.durationMs)}</b>مدة التسجيل</div>
            <div className={s.stat}><b>{usd(data.estimate.totalUsd)}</b>التكلفة التقديرية</div>
            <div className={s.stat}><b>{data.usage.calls}</b>طلبات مزود لهذه الحصة</div>
            <div className={s.stat}><b>{usd(data.usage.costUsd)}</b>التكلفة الفعلية للحصة</div>
            <div className={s.stat}><b>${data.usage.courseMonthUsd.toFixed(4)}</b>إنفاق الكورس هذا الشهر{data.limits.monthlyBudgetUsd !== null ? ` من $${data.limits.monthlyBudgetUsd}` : ''}</div>
          </div>
          <p className={s.muted}>المزود: {p.transcription ? `${p.transcription.id} / ${p.transcription.model}` : '—'} للتفريغ، {p.generation ? `${p.generation.id} / ${p.generation.model}` : '—'} للتوليد. الحدود: {data.limits.lecturesPerMonth} محاضرة شهرياً للكورس، {data.limits.maxRecordingMin} دقيقة للتسجيل، {data.limits.maxRegenerations} إعادات توليد.</p>
          {p.reason && <p className={s.warn}>{p.reason}</p>}
          {data.recording.pending > 0 && <p className={s.warn}>تسجيل هذه الحصة لم يصبح جاهزاً (READY) بعد؛ لا يمكن التحليل الآن.</p>}
          {data.recording.changedSinceAnalysis && <p className={s.warn}>تغيّر التسجيل بعد آخر تحليل؛ يمكنك إعادة المعالجة.</p>}
          <fieldset className={s.item} style={{ border: '1px solid var(--ivory-line)' }}>
            <legend>بدء التحليل</legend>
            <label className={s.row}><input type="checkbox" checked={consent.confirm} onChange={e => setConsent(c => ({ ...c, confirm: e.target.checked }))} /> أؤكد إرسال صوت هذا التسجيل إلى مزود الذكاء الاصطناعي المضبوط، بالتكلفة التقديرية أعلاه.</label>
            <label className={s.row}><input type="checkbox" checked={consent.voices} onChange={e => setConsent(c => ({ ...c, voices: e.target.checked }))} /> أعلم أن التسجيل قد يتضمن أصوات الطلاب ومداخلاتهم.</label>
            <div className={s.row}>
              <button type="button" className={`${s.btn} ${s.primary}`} disabled={!consent.confirm || !consent.voices || !p.transcription || data.recording.pending > 0 || !data.recording.parts} onClick={() => void act({ action: 'start', confirm: true, acknowledgeStudentVoices: true }, 'أُضيف التحليل إلى قائمة المعالجة.')}>بدء التحليل</button>
              {!!data.transcripts.length && <button type="button" className={s.btn} disabled={!consent.confirm || !consent.voices} onClick={() => void act({ action: 'start', confirm: true, acknowledgeStudentVoices: true, reprocess: true }, 'أُضيفت إعادة المعالجة.')}>إعادة المعالجة</button>}
            </div>
          </fieldset>
          <h3>المهام</h3>
          <ul className={s.list}>
            {data.jobs.map(j => (
              <li key={j.id} className={s.item}>
                <div className={s.row}><b>{KIND[j.kind] ?? j.kind}</b><span className={`${s.badge} ${j.status === 'DONE' ? s.approved : ['FAILED', 'NEEDS_REVIEW'].includes(j.status) ? s.stale : s.original}`}>{STATUS[j.status] ?? j.status}</span>
                  {j.errorCode && <span className={s.muted}>{ERR[j.errorCode] ?? j.errorCode}</span>}<span className={s.muted}>محاولات: {j.attempts}</span>
                  {['NEEDS_REVIEW', 'FAILED'].includes(j.status) && <button type="button" className={s.btn} onClick={() => void act({ action: 'retry', jobId: j.id })}>إعادة المحاولة</button>}
                  {['QUEUED', 'RETRYABLE'].includes(j.status) && <button type="button" className={s.btn} onClick={() => void act({ action: 'cancel', jobId: j.id })}>إلغاء</button>}
                </div>
                <span className={s.muted}>{j.steps.slice(-4).map(x => x.step).join(' ← ')}</span>
              </li>
            ))}
            {!data.jobs.length && <li className={s.muted}>لم يبدأ أي تحليل بعد.</li>}
          </ul>
        </section>

        <section className={s.card}>
          <h2>نص المحاضرة</h2>
          {!data.transcripts.length ? <p className={s.muted}>لا يوجد نص بعد.</p> : (
            <>
              <div className={s.row}>
                <label>النسخة <select className={s.input} value={t?.version ?? ''} onChange={e => { setVersion(Number(e.target.value)); setEdits({}); }}>
                  {data.transcripts.map(v => <option key={v.version} value={v.version}>{v.version} — {v.origin === 'edited' ? `مصحّحة (من ${v.basedOnVersion})` : 'تفريغ آلي أصلي'}{v.publishedAt ? ' · منشورة' : ''}</option>)}
                </select></label>
                {tv && (tv.publishedAt ? <button type="button" className={s.btn} onClick={() => void act({ action: 'unpublishTranscript' }, 'أُلغي نشر النص.')}>إلغاء نشر النص</button>
                  : <button type="button" className={`${s.btn} ${s.primary}`} onClick={() => void act({ action: 'publishTranscript', version: tv.version }, 'نُشر النص للطلاب.')}>نشر هذه النسخة</button>)}
                {tv && ['txt', 'srt', 'vtt'].map(f => <a key={f} className={s.btn} href={`${api}?format=${f}&version=${tv.version}`}>{f.toUpperCase()}</a>)}
                {tv?.experimental && <span className={`${s.badge} ${s.experimental}`}>تجريبي</span>}
                {tv && !tv.complete && <span className={`${s.badge} ${s.stale}`}>غير مكتمل (جزء من التسجيل فشل)</span>}
              </div>
              <p className={s.muted}>التعديل ينشئ نسخة جديدة ويحفظ الأصلية؛ ويُعلَّم الملخص والأسئلة المبنية على النسخة السابقة بأنها قديمة حتى تعيد توليدها.</p>
              <div className={s.transcript} style={{ maxHeight: 520 }}>
                {t?.segments.map(seg => (
                  <div key={seg.position} className={s.seg} style={{ cursor: 'default' }}>
                    <span className={s.time}>{mmss(seg.startMs)}</span>
                    <textarea className={`${s.input} ${s.editSeg}`} value={edits[seg.position] ?? seg.text} onChange={e => setEdits(x => ({ ...x, [seg.position]: e.target.value }))} aria-label={`النص عند ${mmss(seg.startMs)}`} rows={2} />
                  </div>
                ))}
              </div>
              <div className={s.row} style={{ marginTop: 8 }}>
                <button type="button" className={`${s.btn} ${s.primary}`} disabled={!Object.keys(edits).length} onClick={async () => { if (await act({ action: 'editTranscript', edits: Object.entries(edits).map(([position, text]) => ({ position: Number(position), text })) }, 'حُفظت نسخة مصحّحة جديدة.')) { setEdits({}); setVersion(null); } }}>حفظ التصحيحات ({Object.keys(edits).length})</button>
              </div>
            </>
          )}
        </section>

        <section className={s.card}>
          <div className={s.row} style={{ justifyContent: 'space-between' }}><h2 style={{ margin: 0 }}>الملخص</h2>{regen('summary')}</div>
          {data.summaries.map(x => (
            <div key={x.id} className={s.item}>
              <State item={x} />
              <b>{x.content.title}</b><p>{x.content.description}</p>
              {[['الأفكار الرئيسية', x.content.mainIdeas], ['نقاط مهمة', x.content.keyPoints], ['للمراجعة', x.content.review], ['أسئلة ذاتية', x.content.selfCheck]].map(([title, list]) => (list as { text: string; refs: number[] }[]).length ? <div key={title as string}><h3>{title as string}</h3><ul className={s.list}>{(list as { text: string; refs: number[] }[]).map((i, n) => <li key={n}>{i.text} <span className={s.muted}>(مقاطع {i.refs.join('، ')})</span></li>)}</ul></div> : null)}
              {x.content.dropped > 0 && <p className={s.muted}>حُذفت {x.content.dropped} نقطة لم يمكن ربطها بمصدر من النص.</p>}
              {!x.complete && <p className={s.warn}>الملخص غير مكتمل: النص ناقص أو أطول من حد المعالجة.</p>}
              {items('summary', x)}
            </div>
          ))}
          {!data.summaries.length && <p className={s.muted}>لا يوجد ملخص بعد.</p>}
        </section>

        <ChaptersSection data={data} act={act} items={items} regen={regen} />

        <section className={s.card}>
          <div className={s.row} style={{ justifyContent: 'space-between' }}><h2 style={{ margin: 0 }}>الأسئلة التدريبية</h2>{regen('quiz')}</div>
          <p className={s.muted}>مسودات خاصة بك حتى تنشرها؛ لا ترتبط بدرجات الطلاب أو شهاداتهم، والإجابات لا تُرسل للطالب قبل أن يجيب.</p>
          <ul className={s.list}>{data.questions.map(q => <QuestionEditor key={q.id} q={q} act={act} items={items} />)}</ul>
        </section>

        <section className={s.card}>
          <div className={s.row} style={{ justifyContent: 'space-between' }}><h2 style={{ margin: 0 }}>بطاقات المراجعة</h2>{regen('flashcards')}</div>
          <ul className={s.list}>{data.flashcards.map(c => <li key={c.id} className={s.item}><State item={c} /><b>{c.front}</b><span>{c.back}</span><span className={s.time}>{mmss(c.startMs)}</span>{items('flashcard', c)}</li>)}</ul>
        </section>

        <section className={s.card}>
          <h2>سجل التغييرات</h2>
          <ul className={s.list}>{data.events.map(e => <li key={e.id} className={s.row}><span className={s.muted}>{new Date(e.createdAt).toLocaleString('ar')}</span> {e.action} {e.actorId === 'system' ? '(النظام)' : ''}</li>)}</ul>
          <button type="button" className={`${s.btn} ${s.danger}`} onClick={() => { if (confirm('حذف كل مخرجات الذكاء الاصطناعي لهذه الحصة؟')) void act({ action: 'purge' }, 'حُذفت المخرجات.'); }}>حذف كل مخرجات الذكاء الاصطناعي لهذه الحصة</button>
        </section>
      </div>
    </main>
  );
}

function ChaptersSection({ data, act, items, regen }: { data: Studio; act: (b: object, ok?: string) => Promise<boolean>; items: (kind: string, row: Base) => React.ReactNode; regen: (k: string) => React.ReactNode }) {
  const [draft, setDraft] = useState({ time: '', title: '' });
  const toMs = (v: string) => { const p = v.split(':').map(Number); return p.some(n => !Number.isFinite(n)) ? NaN : p.reduce((a, b) => a * 60 + b, 0) * 1000; };
  return (
    <section className={s.card}>
      <div className={s.row} style={{ justifyContent: 'space-between' }}><h2 style={{ margin: 0 }}>الفصول الزمنية</h2>{regen('chapters')}</div>
      <ul className={s.list}>{data.chapters.map(c => <li key={c.id} className={s.item}><div className={s.row}><span className={s.time}>{mmss(c.startMs)}</span><b>{c.title}</b><State item={c} /></div>{items('chapter', c)}</li>)}</ul>
      <form className={s.row} style={{ marginTop: 10 }} onSubmit={async e => { e.preventDefault(); if (await act({ action: 'editChapter', startMs: toMs(draft.time), title: draft.title }, 'أُضيف الفصل (مسودة).')) setDraft({ time: '', title: '' }); }}>
        <input className={s.input} value={draft.time} onChange={e => setDraft({ ...draft, time: e.target.value })} placeholder="mm:ss" aria-label="وقت الفصل" style={{ width: 90, direction: 'ltr' }} />
        <input className={s.input} value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} placeholder="عنوان الفصل" aria-label="عنوان الفصل" style={{ flex: 1 }} />
        <button className={s.btn} type="submit">إضافة فصل</button>
      </form>
    </section>
  );
}

function QuestionEditor({ q, act, items }: { q: Studio['questions'][number]; act: (b: object, ok?: string) => Promise<boolean>; items: (kind: string, row: Base) => React.ReactNode }) {
  const [edit, setEdit] = useState(false);
  const [v, setV] = useState({ text: q.text, explanation: q.explanation, answer: String(q.answer), options: q.options.join('\n') });
  return (
    <li className={s.item}>
      <State item={q} />
      {!edit ? (
        <>
          <b>{q.text}</b>
          {!!q.options.length && <ol>{q.options.map((o, i) => <li key={i} style={{ fontWeight: i === q.answer ? 700 : 400 }}>{o}{i === q.answer ? ' ✓' : ''}</li>)}</ol>}
          {typeof q.answer === 'string' && <p>الإجابة النموذجية: {q.answer}</p>}
          <p className={s.muted}>{q.explanation} · الصعوبة: {q.difficulty} · <span className={s.time}>{mmss(q.startMs)}</span> · مقاطع {q.refs.join('، ')}</p>
          <div className={s.row}><button type="button" className={s.btn} onClick={() => setEdit(true)}>تعديل</button></div>
        </>
      ) : (
        <div className={s.list}>
          <textarea className={s.input} value={v.text} onChange={e => setV({ ...v, text: e.target.value })} aria-label="نص السؤال" />
          {q.kind === 'mcq' && <textarea className={s.input} value={v.options} onChange={e => setV({ ...v, options: e.target.value })} aria-label="الخيارات (سطر لكل خيار)" />}
          <input className={s.input} value={v.answer} onChange={e => setV({ ...v, answer: e.target.value })} aria-label="الإجابة (رقم الخيار يبدأ من 0، أو نص)" />
          <textarea className={s.input} value={v.explanation} onChange={e => setV({ ...v, explanation: e.target.value })} aria-label="الشرح" />
          <div className={s.row}>
            <button type="button" className={`${s.btn} ${s.primary}`} onClick={async () => { if (await act({ action: 'editQuestion', id: q.id, text: v.text, explanation: v.explanation, answer: q.kind === 'mcq' || q.kind === 'truefalse' ? Number(v.answer) : v.answer, ...(q.kind === 'mcq' ? { options: v.options.split('\n').map(x => x.trim()).filter(Boolean) } : {}) }, 'حُفظ السؤال كمسودة.')) setEdit(false); }}>حفظ</button>
            <button type="button" className={s.btn} onClick={() => setEdit(false)}>إلغاء</button>
          </div>
        </div>
      )}
      {items('question', q)}
    </li>
  );
}
