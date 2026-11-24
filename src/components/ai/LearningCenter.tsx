'use client';

/**
 * «المساعد الذكي» inside a course: published, instructor-approved material of the lectures the student
 * may watch — summaries, chapters, search, "Ask your lecture", flashcards and practice questions.
 * Every reference opens the recording at its minute. Nothing here is graded or tied to certificates.
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import s from './ai.module.css';

type Seek = { recordingId: string; sec: number } | null;
type Item = { text: string; refs: number[] };
type Summary = { title: string; description: string; mainIdeas: Item[]; keyPoints: Item[]; terms: { term: string; meaning: string }[]; examples: Item[]; review: Item[]; selfCheck: Item[] };
type Lecture = {
  liveClassId: string; title: string; date: string;
  transcript: { origin: string; experimental: boolean; complete: boolean } | null;
  summary: { content: Summary; complete: boolean; experimental: boolean } | null;
  chapters: { startMs: number; title: string; origin: string; seek: Seek }[];
  questions: { id: string; kind: string; text: string; options: string[]; difficulty: string; seek: Seek; experimental: boolean }[];
  flashcards: { id: string; front: string; back: string; seek: Seek; experimental: boolean }[];
};
type Center = { course: { id: string; title: string }; manager: boolean; ready: boolean; lectures: Lecture[]; limits: { questionsPerDay: number } };
type Citation = { ref: string; lecture: string; time: string; quote: string; seek: Seek };

const mmss = (ms: number) => { const t = Math.floor(ms / 1000); const h = Math.floor(t / 3600); return `${h ? `${h}:` : ''}${String(Math.floor(t / 60) % 60).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };
const TABS = [['summaries', 'الملخصات'], ['search', 'البحث في المحاضرات'], ['ask', 'اسأل محاضرتك'], ['cards', 'بطاقات المراجعة'], ['practice', 'اختبارات تدريبية']] as const;
type Tab = (typeof TABS)[number][0];

function Watch({ courseId, seek, label = 'شاهد الشرح' }: { courseId: string; seek: Seek; label?: string }) {
  if (!seek) return null;
  return <Link className={s.btn} href={`/courses/${encodeURIComponent(courseId)}/recordings?r=${encodeURIComponent(seek.recordingId)}&t=${seek.sec}`}>{label} ▶</Link>;
}

async function post(url: string, body: object) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'تعذّر تنفيذ الطلب');
  return d;
}

export function LearningCenter({ courseId }: { courseId: string }) {
  const api = `/api/courses/${encodeURIComponent(courseId)}/ai`;
  const [data, setData] = useState<Center | null>(null);
  const [error, setError] = useState('');
  const [tab, setTab] = useState<Tab>('summaries');
  useEffect(() => {
    const t = setTimeout(async () => {
      try { const r = await fetch(api, { cache: 'no-store' }); const d = await r.json().catch(() => ({})); if (!r.ok) setError(d.error || 'تعذّر التحميل'); else setData(d); }
      catch { setError('تعذّر الاتصال بالخادم'); }
    }, 0);
    return () => clearTimeout(t);
  }, [api]);

  if (error) return <main className={s.page}><div className={s.wrap}><p className={s.error} role="alert">{error}</p><Link className={s.btn} href={`/courses/${courseId}`}>العودة إلى الكورس</Link></div></main>;
  if (!data) return <main className={s.page}><div className={s.wrap}><p>جارٍ التحميل…</p></div></main>;
  return (
    <main className={s.page}>
      <div className={s.wrap}>
        <header className={s.head}>
          <div>
            <h1>المساعد الذكي — {data.course.title}</h1>
            <p className={s.muted}>كل ما هنا مأخوذ من محاضرات الكورس ووافق عليه المدرّب، ومرتبط بموضعه في التسجيل. التدريب هنا لا يؤثر على درجاتك أو شهادتك.</p>
          </div>
          <div className={s.row}><Link className={s.btn} href={`/courses/${courseId}/recordings`}>تسجيلات الحصص</Link><Link className={s.btn} href={`/courses/${courseId}`}>الكورس</Link></div>
        </header>
        {!data.ready ? (
          <section className={s.card}><h2>لا يوجد محتوى بعد</h2><p className={s.muted}>لم يُنشر المدرّب أي ملخص أو نص لمحاضرات هذا الكورس حتى الآن. ستظهر هنا عند نشرها.</p></section>
        ) : (
          <>
            <div className={s.tabs} role="tablist" aria-label="أقسام المساعد">
              {TABS.map(([k, label]) => <button key={k} type="button" role="tab" className={s.tab} aria-selected={tab === k} onClick={() => setTab(k)}>{label}</button>)}
            </div>
            {tab === 'summaries' && <Summaries courseId={courseId} lectures={data.lectures} />}
            {tab === 'search' && <Search api={api} courseId={courseId} />}
            {tab === 'ask' && <Ask api={api} courseId={courseId} perDay={data.limits.questionsPerDay} />}
            {tab === 'cards' && <Cards courseId={courseId} lectures={data.lectures} />}
            {tab === 'practice' && <Practice api={api} courseId={courseId} lectures={data.lectures} />}
          </>
        )}
      </div>
    </main>
  );
}

function Origin({ experimental }: { experimental: boolean }) {
  return <><span className={`${s.badge} ${s.approved}`}>وافق عليه المدرّب</span> <span className={`${s.badge} ${s.generated}`}>مُولَّد بالذكاء الاصطناعي</span>{experimental && <> <span className={`${s.badge} ${s.experimental}`}>تجريبي</span></>}</>;
}

function Summaries({ courseId, lectures }: { courseId: string; lectures: Lecture[] }) {
  const list = (title: string, items: Item[]) => items.length ? <><h3>{title}</h3><ul className={s.list}>{items.map((x, i) => <li key={i}>{x.text}</li>)}</ul></> : null;
  return (
    <div className={s.list}>
      {lectures.map(l => (
        <article key={l.liveClassId} className={s.card}>
          <div className={s.row} style={{ justifyContent: 'space-between' }}><h2 style={{ margin: 0 }}>{l.summary?.content.title || l.title}</h2><span className={s.muted}>{new Date(l.date).toLocaleDateString('ar')}</span></div>
          {l.summary ? (
            <>
              <p><Origin experimental={l.summary.experimental} />{!l.summary.complete && <> <span className={`${s.badge} ${s.stale}`}>ملخص غير مكتمل</span></>}</p>
              <p>{l.summary.content.description}</p>
              {list('الأفكار الرئيسية', l.summary.content.mainIdeas)}
              {list('نقاط مهمة', l.summary.content.keyPoints)}
              {!!l.summary.content.terms.length && <><h3>المصطلحات</h3><ul className={s.list}>{l.summary.content.terms.map((x, i) => <li key={i}><b>{x.term}</b>: {x.meaning}</li>)}</ul></>}
              {list('أمثلة من المحاضرة', l.summary.content.examples)}
              {list('راجع هذه النقاط', l.summary.content.review)}
              {list('أسئلة للمراجعة الذاتية', l.summary.content.selfCheck)}
            </>
          ) : <p className={s.muted}>لا يوجد ملخص منشور لهذه المحاضرة.</p>}
          {!!l.chapters.length && <><h3>فصول المحاضرة</h3><ul className={s.list}>{l.chapters.map((c, i) => <li key={i} className={s.row}><span className={s.time}>{mmss(c.startMs)}</span> {c.title}{c.origin === 'instructor' && <span className={`${s.badge} ${s.corrected}`}>كتبه المدرّب</span>}<Watch courseId={courseId} seek={c.seek} label="انتقل" /></li>)}</ul></>}
          {l.transcript && <p className={s.row}><Link className={s.btn} href={`/courses/${courseId}/recordings`}>نص المحاضرة مع التسجيل</Link>{l.transcript.origin === 'edited' ? <span className={`${s.badge} ${s.corrected}`}>نص مصحّح</span> : <span className={`${s.badge} ${s.original}`}>تفريغ آلي</span>}</p>}
        </article>
      ))}
    </div>
  );
}

function Search({ api, courseId }: { api: string; courseId: string }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState<{ liveClassId: string; title: string; time: string; text: string; seek: Seek }[] | null>(null);
  const [error, setError] = useState('');
  const run = async () => {
    setError('');
    try { const r = await fetch(`${api}/search?q=${encodeURIComponent(q)}`, { cache: 'no-store' }); const d = await r.json().catch(() => ({})); if (!r.ok) setError(d.error || 'تعذّر البحث'); else setResults(d.results); }
    catch { setError('تعذّر الاتصال بالخادم'); }
  };
  return (
    <section className={s.card}>
      <form className={s.row} onSubmit={e => { e.preventDefault(); void run(); }}>
        <input className={s.input} style={{ flex: 1 }} value={q} onChange={e => setQ(e.target.value)} placeholder="ابحث عن كلمة أو مصطلح داخل المحاضرات" aria-label="بحث" />
        <button className={`${s.btn} ${s.primary}`} type="submit" disabled={q.trim().length < 2}>بحث</button>
      </form>
      {error && <p className={s.error}>{error}</p>}
      {results && (results.length ? <ul className={s.list} style={{ marginTop: 10 }}>{results.map((x, i) => <li key={i} className={s.item}><div className={s.row}><b>{x.title}</b><span className={s.time}>{x.time}</span><Watch courseId={courseId} seek={x.seek} /></div><span>{x.text}</span></li>)}</ul> : <p className={s.muted}>لا نتائج في المحاضرات المنشورة.</p>)}
    </section>
  );
}

function Ask({ api, courseId, perDay }: { api: string; courseId: string; perDay: number }) {
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [messages, setMessages] = useState<{ role: 'user' | 'assistant'; text: string; citations: Citation[]; grounded: boolean }[]>([]);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ask = useCallback(async () => {
    const question = q.trim(); if (question.length < 3) return;
    setBusy(true); setError('');
    setMessages(m => [...m, { role: 'user', text: question, citations: [], grounded: false }]); setQ('');
    try {
      const d = await post(`${api}/ask`, { question, conversationId });
      setConversationId(d.conversationId);
      setMessages(m => [...m, { role: 'assistant', text: d.answer, citations: d.citations, grounded: d.grounded }]);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }, [api, q, conversationId]);
  return (
    <section className={s.card}>
      <h2>اسأل محاضرتك</h2>
      <p className={s.muted}>تأتي الإجابة من نصوص المحاضرات المنشورة فقط، مع المصدر والدقيقة. إن لم يوجد دليل في المحاضرات فستُبلَّغ بذلك بدل اختلاق إجابة. الحد اليومي: {perDay} سؤالاً.</p>
      <div className={s.chat} aria-live="polite">
        {messages.map((m, i) => (
          <div key={i} className={`${s.msg} ${m.role === 'user' ? s.user : s.bot}`}>
            {m.role === 'assistant' && <div style={{ marginBottom: 4 }}>{m.grounded ? <span className={`${s.badge} ${s.generated}`}>إجابة مولّدة من نص المحاضرة</span> : <span className={`${s.badge} ${s.stale}`}>لا يوجد دليل في المحاضرات</span>}</div>}
            <div>{m.text}</div>
            {!!m.citations.length && <div className={s.list} style={{ marginTop: 8 }}>{m.citations.map(c => <div key={c.ref} className={s.cite}><div className={s.row}><b>{c.lecture}</b><span className={s.time}>{c.time}</span><Watch courseId={courseId} seek={c.seek} /></div><span className={s.muted}>«{c.quote}»</span></div>)}</div>}
          </div>
        ))}
      </div>
      {error && <p className={s.error} role="alert">{error}</p>}
      <form className={s.row} style={{ marginTop: 10 }} onSubmit={e => { e.preventDefault(); void ask(); }}>
        <input className={s.input} style={{ flex: 1 }} value={q} onChange={e => setQ(e.target.value)} maxLength={1000} placeholder="اكتب سؤالك عن المحاضرات (بالعربية أو الإنجليزية)" aria-label="سؤالك" />
        <button className={`${s.btn} ${s.primary}`} type="submit" disabled={busy || q.trim().length < 3}>{busy ? '…' : 'اسأل'}</button>
        {conversationId && <button type="button" className={s.btn} onClick={() => { setConversationId(null); setMessages([]); }}>محادثة جديدة</button>}
      </form>
    </section>
  );
}

function Cards({ courseId, lectures }: { courseId: string; lectures: Lecture[] }) {
  const cards = lectures.flatMap(l => l.flashcards.map(c => ({ ...c, lecture: l.title })));
  const [i, setI] = useState(0);
  const [flip, setFlip] = useState(false);
  if (!cards.length) return <section className={s.card}><p className={s.muted}>لا توجد بطاقات مراجعة منشورة بعد.</p></section>;
  const c = cards[Math.min(i, cards.length - 1)];
  return (
    <section className={s.card}>
      <p className={s.row}><span className={s.muted}>{c.lecture} · بطاقة {i + 1} من {cards.length}</span><Origin experimental={c.experimental} /></p>
      <div className={s.flash}><button type="button" className={s.flashInner} onClick={() => setFlip(f => !f)} aria-label={flip ? 'الوجه الأمامي' : 'اقلب البطاقة'}>{flip ? c.back : c.front}</button></div>
      <div className={s.row} style={{ marginTop: 10 }}>
        <button type="button" className={s.btn} disabled={i === 0} onClick={() => { setI(i - 1); setFlip(false); }}>السابقة</button>
        <button type="button" className={s.btn} disabled={i >= cards.length - 1} onClick={() => { setI(i + 1); setFlip(false); }}>التالية</button>
        <Watch courseId={courseId} seek={c.seek} />
      </div>
    </section>
  );
}

function Practice({ api, courseId, lectures }: { api: string; courseId: string; lectures: Lecture[] }) {
  const qs = lectures.flatMap(l => l.questions.map(q => ({ ...q, lecture: l.title })));
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [results, setResults] = useState<Record<string, { correct: boolean | null; answer?: number; modelAnswer?: string; explanation: string; seek: Seek } | { error: string }>>({});
  if (!qs.length) return <section className={s.card}><p className={s.muted}>لا توجد أسئلة تدريبية منشورة بعد.</p></section>;
  const check = async (id: string, kind: string) => {
    try { const d = await post(`${api}/practice`, { questionId: id, answer: kind === 'mcq' || kind === 'truefalse' ? Number(answers[id]) : answers[id] }); setResults(r => ({ ...r, [id]: d })); }
    catch (e) { setResults(r => ({ ...r, [id]: { error: (e as Error).message } })); }
  };
  return (
    <section className={s.card}>
      <p className={s.muted}>تدريب ذاتي فقط: لا يُحفظ ولا يُحتسب في درجاتك أو شهادتك.</p>
      <ol className={s.list}>
        {qs.map(q => {
          const r = results[q.id];
          return (
            <li key={q.id} className={s.item}>
              <div className={s.row}><b>{q.text}</b><span className={s.muted}>{q.lecture}</span><Origin experimental={q.experimental} /></div>
              {q.kind === 'mcq' || q.kind === 'truefalse'
                ? <div className={s.list}>{q.options.map((o, i) => <label key={i} className={s.row}><input type="radio" name={q.id} value={i} checked={answers[q.id] === String(i)} onChange={() => setAnswers(a => ({ ...a, [q.id]: String(i) }))} /> {o}</label>)}</div>
                : <textarea className={s.input} value={answers[q.id] ?? ''} onChange={e => setAnswers(a => ({ ...a, [q.id]: e.target.value }))} aria-label="إجابتك" />}
              <div className={s.row}><button type="button" className={s.btn} disabled={!answers[q.id]} onClick={() => void check(q.id, q.kind)}>تحقّق</button></div>
              {r && ('error' in r ? <p className={s.error}>{r.error}</p> : (
                <div className={r.correct === false ? s.warn : s.ok}>
                  {r.correct === true && 'إجابة صحيحة. '}{r.correct === false && `الإجابة الصحيحة: ${q.options[r.answer ?? 0]}. `}
                  {r.modelAnswer && <>إجابة نموذجية: {r.modelAnswer}. </>}{r.explanation} <Watch courseId={courseId} seek={r.seek} />
                </div>))}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
