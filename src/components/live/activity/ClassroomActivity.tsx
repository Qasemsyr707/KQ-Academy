'use client';

/**
 * KQ Classroom Pro — interactive learning UI: live polls, live quizzes and Q&A.
 * The server (/api/live/[id]/activity, polls, quizzes, questions) holds all state and decides everything;
 * this UI only shows it. It refetches on a LiveKit "kq-activity" notification, after a reconnect, when
 * the tab becomes visible, and every 4 s, so a lost notification or a dropped connection self-heals.
 * Countdowns use the server's clock (offset measured on each fetch), never the browser's.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useMaybeRoomContext } from '@livekit/components-react';
import { RoomEvent, type Participant } from 'livekit-client';
import { BarChart3, Check, CheckCircle2, ChevronDown, ChevronUp, EyeOff, ListChecks, Loader2, MessageCircleQuestion, Pin, Plus, ThumbsUp, Timer, Trash2, Eye } from 'lucide-react';

const TOPIC = 'kq-activity';
const POLL_MS = 4000;

type Poll = { id: string; question: string; kind: 'single' | 'multiple' | 'truefalse'; options: string[]; status: 'open' | 'closed'; allowChange: boolean;
  showResults: 'live' | 'after' | 'never'; closesAt: string | null; createdAt: string; myChoices: number[] | null; results: { totals: number[]; voters: number } | null };
type QuizQuestion = { id: string; text: string; kind: 'single' | 'truefalse'; options: string[]; points: number; correct?: number };
type Attempt = { attemptNo: number; deadline: string; submitted: boolean; answers: Record<string, number>; score: number | null; total: number | null };
type Progress = { userId: string; name: string; attemptNo: number; answered: number; submitted: boolean; autoSubmitted: boolean; score: number | null; total: number | null };
type Quiz = { id: string; title: string; status: 'draft' | 'open' | 'closed'; durationSec: number; maxAttempts: number; showResults: 'none' | 'score' | 'full';
  openedAt: string | null; endsAt: string | null; totalPoints: number; questions: QuizQuestion[]; attempts?: Attempt[]; progress?: Progress[] };
type Question = { id: string; text: string; author: string; mine: boolean; votes: number; myVote: boolean; pinned: boolean; answered: boolean; hidden: boolean; hiddenReason: string | null; createdAt: string };
type Activity = { serverNow: string; power: 'host' | 'assistant' | 'student'; status: string; polls: Poll[]; quizzes: Quiz[]; questions: Question[] };

export const ACTIVITY_CSS = `
.kqa-card{border:1px solid var(--kqc-line);border-radius:12px;padding:10px;background:rgba(245,239,227,.03);display:grid;gap:8px}
.kqa-title{margin:0;font-size:14px;font-weight:700;line-height:1.7}
.kqa-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.kqa-opt{display:flex;align-items:center;gap:8px;width:100%;text-align:start;padding:9px 10px;border-radius:10px;border:1px solid var(--kqc-line);background:rgba(245,239,227,.04);color:var(--kqc-ivory);cursor:pointer;font:inherit;font-size:14px;position:relative;overflow:hidden}
.kqa-opt[aria-pressed=true]{border-color:var(--kqc-gold);background:var(--kqc-gold-soft);color:var(--kqc-gold)}
.kqa-opt:disabled{cursor:default}
.kqa-opt.correct{border-color:#2e9e6a;color:#6fd3a2}.kqa-opt.wrong{border-color:rgba(239,107,107,.6);color:#fca5a5}
.kqa-bar{position:absolute;inset-block:0;inset-inline-start:0;background:rgba(201,164,92,.16);pointer-events:none}
.kqa-opt>span{position:relative}
.kqa-input{width:100%;padding:8px 10px;border-radius:10px;background:#1c1e21;color:var(--kqc-ivory);border:1px solid var(--kqc-line);font:inherit;font-size:14px}
.kqa-small{font-size:12px;color:var(--kqc-muted)}
.kqa-btn{display:inline-flex;align-items:center;gap:6px;min-height:36px;padding:0 12px;border-radius:10px;border:1px solid var(--kqc-line);background:rgba(245,239,227,.06);color:var(--kqc-ivory);cursor:pointer;font:inherit;font-size:13px}
.kqa-btn[aria-selected=true],.kqa-btn[aria-pressed=true]{background:var(--kqc-gold-soft);color:var(--kqc-gold);border-color:rgba(201,164,92,.45)}
.kqa-btn.gold{background:var(--kqc-gold-soft);color:var(--kqc-gold);border-color:rgba(201,164,92,.45)}
.kqa-btn.danger{color:var(--kqc-red);border-color:rgba(239,107,107,.35)}
.kqa-btn:disabled{opacity:.45;cursor:not-allowed}
.kqa-btn:focus-visible,.kqa-opt:focus-visible{outline:2px solid var(--kqc-gold);outline-offset:2px}
.kqa-overlay{position:absolute;inset-inline:12px;bottom:12px;z-index:4;max-width:520px;margin-inline-start:auto;max-height:55%;overflow:auto;border-radius:14px;
  background:rgba(37,40,44,.97);border:1px solid rgba(201,164,92,.4);box-shadow:0 10px 30px rgba(0,0,0,.45);padding:12px;display:grid;gap:8px;color:var(--kqc-ivory);font-family:'Cairo',sans-serif}
.kqa-pill{position:absolute;inset-inline-end:12px;bottom:12px;z-index:4}
.kqa-table{width:100%;border-collapse:collapse;font-size:12px}.kqa-table td,.kqa-table th{padding:4px;border-bottom:1px solid var(--kqc-line);text-align:start}
@media (max-width:700px){.kqa-overlay{inset-inline:6px;bottom:6px;max-height:60%}}
`;

const newClientId = () => (typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}${Math.random()}`).replace(/[^A-Za-z0-9]/g, '').slice(0, 32);

export function useActivity(liveId: string) {
  const room = useMaybeRoomContext();
  const [data, setData] = useState<Activity | null>(null);
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const base = `/api/live/${encodeURIComponent(liveId)}`;
  const inflight = useRef<Promise<void> | null>(null);
  const again = useRef(false);
  const fetchOnce = useCallback(async () => {
    try {
      const sent = Date.now();
      const r = await fetch(`${base}/activity`, { cache: 'no-store' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setError(d.error || 'تعذّر تحميل النشاط'); return; }
      setOffset(new Date(d.serverNow).getTime() - (sent + Date.now()) / 2);
      setData(d); setError('');
    } catch { setError('تعذّر الاتصال بالخادم'); }
  }, [base]);
  /** Never two requests at once: a call during a request schedules exactly one more afterwards. */
  const load = useCallback((): Promise<void> => {
    if (inflight.current) { again.current = true; return inflight.current; }
    const run = async () => { do { again.current = false; await fetchOnce(); } while (again.current); };
    inflight.current = run().finally(() => { inflight.current = null; });
    return inflight.current;
  }, [fetchOnce]);
  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void load(); }, POLL_MS);
    const wake = () => void load();
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    return () => { clearTimeout(first); clearInterval(timer); document.removeEventListener('visibilitychange', wake); window.removeEventListener('online', wake); };
  }, [load]);
  // Notices are coalesced: one reload in flight at most, a burst of notices becomes one reload, spread by a
  // short random delay so a whole class does not hit the server in the same millisecond.
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  const soon = useCallback(() => {
    if (pending.current) return;
    pending.current = setTimeout(() => { pending.current = null; void load(); }, 150 + Math.random() * 450);
  }, [load]);
  useEffect(() => () => { if (pending.current) clearTimeout(pending.current); }, []);
  useEffect(() => {
    if (!room) return;
    const onData = (_d: Uint8Array, participant?: Participant, _k?: unknown, topic?: string) => { if (!participant && topic === TOPIC) soon(); };
    const onReconnected = () => void load();
    room.on(RoomEvent.DataReceived, onData);
    room.on(RoomEvent.Reconnected, onReconnected);
    return () => { room.off(RoomEvent.DataReceived, onData); room.off(RoomEvent.Reconnected, onReconnected); };
  }, [room, load, soon]);
  /** POSTs an action. A network failure is retried with the same body (and so the same client id). */
  const post = useCallback(async (path: 'polls' | 'quizzes' | 'questions', body: Record<string, unknown>, key = String(body.action)) => {
    setBusy(key);
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const r = await fetch(`${base}/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) { setError(d.error || 'تعذّر تنفيذ الطلب'); if (r.status >= 500 && attempt < 2) continue; await load(); return null; }
          setError(''); await load(); return d;
        } catch {
          if (attempt >= 2) { setError('تعذّر الاتصال بالخادم'); return null; }
          await new Promise(res => setTimeout(res, 600 * (attempt + 1)));
        }
      }
    } finally { setBusy(''); }
  }, [base, load]);
  return { data, error, setError, busy, post, offset, reload: load, base };
}
export type ActivityApi = ReturnType<typeof useActivity>;

/** Seconds left until `until`, by the server's clock. */
function useRemaining(until: string | null | undefined, offset: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!until) return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [until]);
  if (!until) return null;
  return Math.max(0, Math.ceil((new Date(until).getTime() - (now + offset)) / 1000));
}
const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

function Countdown({ until, offset, label }: { until: string | null; offset: number; label?: string }) {
  const left = useRemaining(until, offset);
  if (left === null) return null;
  return <span className={`kqc-chip ${left <= 10 ? 'live' : 'gold'}`} role="timer" aria-live={left <= 10 ? 'assertive' : 'off'}><Timer size={12} /> {label ?? ''}{clock(left)}</span>;
}

// ----------------------------------------------------------------- polls

function PollResults({ poll }: { poll: Poll }) {
  if (!poll.results) return <p className="kqa-small">{poll.showResults === 'never' ? 'النتائج للمدرّب فقط' : 'تظهر النتائج بعد إغلاق الاستطلاع'}</p>;
  const { totals, voters } = poll.results;
  return (
    <div style={{ display: 'grid', gap: 6 }}>
      {poll.options.map((o, i) => {
        const pct = voters ? Math.round((totals[i] / voters) * 100) : 0;
        return <div key={i} className="kqa-opt" aria-label={`${o}: ${totals[i]} صوت`} style={{ cursor: 'default' }}>
          <div className="kqa-bar" style={{ width: `${pct}%` }} /><span style={{ flex: 1 }}>{o}</span><span>{totals[i]} · {pct}%</span>
        </div>;
      })}
      <span className="kqa-small">{voters} مشارك</span>
    </div>
  );
}

function StudentPoll({ poll, api }: { poll: Poll; api: ActivityApi }) {
  const [picked, setPicked] = useState<number[] | null>(null);
  const choices = picked ?? poll.myChoices ?? [];
  const open = poll.status === 'open';
  const locked = !!poll.myChoices && !poll.allowChange;
  const toggle = (i: number) => setPicked(poll.kind === 'multiple' ? (choices.includes(i) ? choices.filter(x => x !== i) : [...choices, i]) : [i]);
  const send = async () => {
    const r = await api.post('polls', { action: 'vote', pollId: poll.id, choices, clientVoteId: newClientId() }, `vote-${poll.id}`);
    if (r) setPicked(null);
  };
  return (
    <div className="kqa-card" role="group" aria-label={`استطلاع: ${poll.question}`}>
      <div className="kqa-row"><BarChart3 size={15} color="#c9a45c" /><p className="kqa-title" style={{ flex: 1 }}>{poll.question}</p>
        {open ? <Countdown until={poll.closesAt} offset={api.offset} /> : <span className="kqc-chip">مغلق</span>}</div>
      {open && !locked ? (
        <>
          {poll.kind === 'multiple' && <span className="kqa-small">يمكنك اختيار أكثر من إجابة</span>}
          {poll.options.map((o, i) => <button key={i} type="button" className="kqa-opt" aria-pressed={choices.includes(i)} onClick={() => toggle(i)}><span>{o}</span></button>)}
          <div className="kqa-row">
            <button type="button" className="kqa-btn gold" disabled={!choices.length || api.busy === `vote-${poll.id}` || (picked === null && !!poll.myChoices)} onClick={() => void send()}>
              {api.busy === `vote-${poll.id}` ? <Loader2 size={14} className="kq-spin" /> : <Check size={14} />}{poll.myChoices ? 'تغيير إجابتي' : 'إرسال'}
            </button>
            {poll.myChoices && <span className="kqa-small"><CheckCircle2 size={12} /> سُجّل صوتك</span>}
          </div>
        </>
      ) : (
        <>
          {poll.myChoices && <span className="kqa-small"><CheckCircle2 size={12} /> إجابتك: {poll.myChoices.map(i => poll.options[i]).join('، ')}</span>}
          {!poll.myChoices && open && <span className="kqa-small">لم تصوّت</span>}
          <PollResults poll={poll} />
        </>
      )}
    </div>
  );
}

function PollComposer({ api }: { api: ActivityApi }) {
  const [question, setQuestion] = useState('');
  const [kind, setKind] = useState<'single' | 'multiple' | 'truefalse'>('single');
  const [options, setOptions] = useState(['', '']);
  const [timer, setTimer] = useState('0');
  const [showResults, setShowResults] = useState<'live' | 'after' | 'never'>('after');
  const [allowChange, setAllowChange] = useState(false);
  const ready = question.trim() && (kind === 'truefalse' || options.filter(o => o.trim()).length >= 2);
  const create = async () => {
    const r = await api.post('polls', { action: 'create', question, kind, options: options.map(o => o.trim()).filter(Boolean),
      durationSec: Number(timer) || null, showResults, allowChange }, 'poll-create');
    if (r) { setQuestion(''); setOptions(['', '']); }
  };
  return (
    <div className="kqa-card">
      <p className="kqa-title">استطلاع جديد</p>
      <input className="kqa-input" placeholder="السؤال" value={question} onChange={e => setQuestion(e.target.value)} maxLength={300} aria-label="سؤال الاستطلاع" />
      <div className="kqa-row">
        <select className="kqa-input" style={{ width: 'auto' }} value={kind} onChange={e => setKind(e.target.value as typeof kind)} aria-label="نوع الاستطلاع">
          <option value="single">اختيار واحد</option><option value="multiple">اختيارات متعددة</option><option value="truefalse">صح / خطأ</option>
        </select>
        <select className="kqa-input" style={{ width: 'auto' }} value={timer} onChange={e => setTimer(e.target.value)} aria-label="المؤقت">
          <option value="0">بلا مؤقت</option><option value="30">30 ثانية</option><option value="60">دقيقة</option><option value="120">دقيقتان</option><option value="300">5 دقائق</option>
        </select>
      </div>
      {kind !== 'truefalse' && options.map((o, i) => (
        <div key={i} className="kqa-row">
          <input className="kqa-input" style={{ flex: 1 }} placeholder={`الخيار ${i + 1}`} value={o} maxLength={120} aria-label={`الخيار ${i + 1}`}
            onChange={e => setOptions(options.map((x, j) => (j === i ? e.target.value : x)))} />
          {options.length > 2 && <button type="button" className="kqa-btn" aria-label="حذف الخيار" onClick={() => setOptions(options.filter((_, j) => j !== i))}><Trash2 size={13} /></button>}
        </div>
      ))}
      {kind !== 'truefalse' && options.length < 6 && <button type="button" className="kqa-btn" onClick={() => setOptions([...options, ''])}><Plus size={13} /> خيار</button>}
      <select className="kqa-input" value={showResults} onChange={e => setShowResults(e.target.value as typeof showResults)} aria-label="ظهور النتائج للطلاب">
        <option value="live">يرى الطلاب النتائج مباشرة</option><option value="after">يرى الطلاب النتائج بعد الإغلاق</option><option value="never">النتائج للمدرّب فقط</option>
      </select>
      <label className="kqc-switch"><input type="checkbox" checked={allowChange} onChange={e => setAllowChange(e.target.checked)} /> السماح بتغيير الإجابة قبل الإغلاق</label>
      <button type="button" className="kqa-btn gold" disabled={!ready || api.busy === 'poll-create'} onClick={() => void create()}>
        {api.busy === 'poll-create' ? <Loader2 size={14} className="kq-spin" /> : <BarChart3 size={14} />} نشر الاستطلاع
      </button>
    </div>
  );
}

// ----------------------------------------------------------------- quizzes

type Draft = { text: string; kind: 'single' | 'truefalse'; options: string[]; correct: number; points: number };
const blank = (): Draft => ({ text: '', kind: 'single', options: ['', ''], correct: 0, points: 1 });

function QuizComposer({ api }: { api: ActivityApi }) {
  const [title, setTitle] = useState('');
  const [minutes, setMinutes] = useState('5');
  const [showResults, setShowResults] = useState<'none' | 'score' | 'full'>('score');
  const [maxAttempts, setMaxAttempts] = useState('1');
  const [questions, setQuestions] = useState<Draft[]>([blank()]);
  const [sources, setSources] = useState<{ id: string; title: string; questions: number }[] | null>(null);
  const set = (i: number, patch: Partial<Draft>) => setQuestions(qs => qs.map((q, j) => (j === i ? { ...q, ...patch } : q)));
  const settings = { durationSec: Math.round(Number(minutes) * 60), showResults, maxAttempts: Number(maxAttempts) };
  const save = async () => {
    const r = await api.post('quizzes', { action: 'create', title, ...settings,
      questions: questions.map(q => ({ ...q, options: q.kind === 'truefalse' ? undefined : q.options.map(o => o.trim()) })) }, 'quiz-create');
    if (r) { setTitle(''); setQuestions([blank()]); }
  };
  const loadSources = async () => {
    const r = await fetch(`${api.base}/quizzes`, { cache: 'no-store' });
    const d = await r.json().catch(() => ({}));
    if (r.ok) setSources(d.sources); else api.setError(d.error || 'تعذّر تحميل اختبارات الكورس');
  };
  return (
    <div className="kqa-card">
      <p className="kqa-title">اختبار قصير جديد</p>
      <input className="kqa-input" placeholder="عنوان الاختبار" value={title} onChange={e => setTitle(e.target.value)} maxLength={200} aria-label="عنوان الاختبار" />
      <div className="kqa-row">
        <label className="kqa-small">المدة (دقائق) <input className="kqa-input" style={{ width: 70 }} type="number" min={1} max={180} value={minutes} onChange={e => setMinutes(e.target.value)} /></label>
        <label className="kqa-small">المحاولات <input className="kqa-input" style={{ width: 60 }} type="number" min={1} max={5} value={maxAttempts} onChange={e => setMaxAttempts(e.target.value)} /></label>
      </div>
      <select className="kqa-input" value={showResults} onChange={e => setShowResults(e.target.value as typeof showResults)} aria-label="ما يراه الطالب">
        <option value="none">لا تظهر النتيجة للطالب</option><option value="score">تظهر الدرجة بعد التسليم</option><option value="full">الدرجة، والإجابات الصحيحة بعد إغلاق الاختبار</option>
      </select>
      {questions.map((q, i) => (
        <div key={i} className="kqa-card">
          <div className="kqa-row">
            <strong className="kqa-small">سؤال {i + 1}</strong>
            <select className="kqa-input" style={{ width: 'auto' }} value={q.kind} onChange={e => set(i, { kind: e.target.value as Draft['kind'], correct: 0 })} aria-label="نوع السؤال">
              <option value="single">اختيار من متعدد</option><option value="truefalse">صح / خطأ</option>
            </select>
            <label className="kqa-small">الدرجة <input className="kqa-input" style={{ width: 60 }} type="number" min={0.5} max={100} step={0.5} value={q.points} onChange={e => set(i, { points: Number(e.target.value) })} /></label>
            {questions.length > 1 && <button type="button" className="kqa-btn danger" aria-label="حذف السؤال" onClick={() => setQuestions(questions.filter((_, j) => j !== i))}><Trash2 size={13} /></button>}
          </div>
          <input className="kqa-input" placeholder="نص السؤال" value={q.text} maxLength={500} onChange={e => set(i, { text: e.target.value })} aria-label={`نص السؤال ${i + 1}`} />
          {(q.kind === 'truefalse' ? ['صح', 'خطأ'] : q.options).map((o, j) => (
            <div key={j} className="kqa-row">
              <input type="radio" name={`correct-${i}`} checked={q.correct === j} onChange={() => set(i, { correct: j })} aria-label={`الإجابة الصحيحة: الخيار ${j + 1}`} />
              {q.kind === 'truefalse' ? <span>{o}</span> : <input className="kqa-input" style={{ flex: 1 }} placeholder={`الخيار ${j + 1}`} value={o} maxLength={120}
                onChange={e => set(i, { options: q.options.map((x, k) => (k === j ? e.target.value : x)) })} />}
              {q.kind === 'single' && q.options.length > 2 && <button type="button" className="kqa-btn" aria-label="حذف الخيار"
                onClick={() => set(i, { options: q.options.filter((_, k) => k !== j), correct: q.correct >= j && q.correct > 0 ? q.correct - 1 : q.correct })}><Trash2 size={12} /></button>}
            </div>
          ))}
          {q.kind === 'single' && q.options.length < 6 && <button type="button" className="kqa-btn" onClick={() => set(i, { options: [...q.options, ''] })}><Plus size={12} /> خيار</button>}
        </div>
      ))}
      <div className="kqa-row">
        {questions.length < 30 && <button type="button" className="kqa-btn" onClick={() => setQuestions([...questions, blank()])}><Plus size={13} /> سؤال</button>}
        <button type="button" className="kqa-btn gold" disabled={!title.trim() || api.busy === 'quiz-create'} onClick={() => void save()}><ListChecks size={14} /> حفظ كمسودة</button>
      </div>
      <div className="kqa-row">
        <button type="button" className="kqa-btn" onClick={() => void loadSources()}>استيراد من اختبارات الكورس</button>
        {sources && !sources.length && <span className="kqa-small">لا توجد اختبارات تلقائية في هذا الكورس</span>}
      </div>
      {sources?.map(s => (
        <div key={s.id} className="kqa-row"><span style={{ flex: 1, fontSize: 13 }}>{s.title} <span className="kqa-small">({s.questions} سؤال)</span></span>
          <button type="button" className="kqa-btn" disabled={api.busy === `import-${s.id}`} onClick={() => void api.post('quizzes', { action: 'import', sourceQuizId: s.id, ...settings }, `import-${s.id}`)}>نسخ كمسودة</button></div>
      ))}
      <p className="kqa-small">الاستيراد ينسخ الأسئلة فقط؛ اختبار الكورس ونتائجه وشهاداته لا تتغير.</p>
    </div>
  );
}

function HostQuiz({ quiz, api }: { quiz: Quiz; api: ActivityApi }) {
  const progress = quiz.progress ?? [];
  const submitted = progress.filter(p => p.submitted);
  const average = submitted.length ? submitted.reduce((s, p) => s + (p.score ?? 0), 0) / submitted.length : null;
  return (
    <div className="kqa-card">
      <div className="kqa-row"><ListChecks size={15} color="#c9a45c" /><p className="kqa-title" style={{ flex: 1 }}>{quiz.title}</p>
        <span className="kqc-chip">{quiz.status === 'draft' ? 'مسودة' : quiz.status === 'open' ? 'مفتوح' : 'مغلق'}</span>
        {quiz.status === 'open' && <Countdown until={quiz.endsAt} offset={api.offset} />}</div>
      <span className="kqa-small">{quiz.questions.length} سؤال · {quiz.totalPoints} درجة · {Math.round(quiz.durationSec / 60)} دقيقة · {quiz.maxAttempts} محاولة</span>
      <div className="kqa-row">
        {quiz.status === 'draft' && <button type="button" className="kqa-btn gold" disabled={!!api.busy} onClick={() => void api.post('quizzes', { action: 'open', quizId: quiz.id }, `open-${quiz.id}`)}>بدء الاختبار للطلاب</button>}
        {quiz.status === 'open' && <button type="button" className="kqa-btn danger" disabled={!!api.busy} onClick={() => void api.post('quizzes', { action: 'close', quizId: quiz.id }, `close-${quiz.id}`)}>إنهاء الاختبار الآن</button>}
      </div>
      {quiz.status !== 'draft' && (
        <>
          <span className="kqa-small">بدأ {progress.length} · سلّم {submitted.length}{average !== null ? ` · المتوسط ${average.toFixed(1)} / ${quiz.totalPoints}` : ''}</span>
          {progress.length > 0 && <table className="kqa-table"><thead><tr><th>الطالب</th><th>أجاب</th><th>الحالة</th><th>الدرجة</th></tr></thead><tbody>
            {progress.map(p => <tr key={`${p.userId}-${p.attemptNo}`}><td>{p.name}{p.attemptNo > 1 ? ` (${p.attemptNo})` : ''}</td><td>{p.answered}/{quiz.questions.length}</td>
              <td>{p.submitted ? (p.autoSubmitted ? 'انتهى الوقت' : 'سلّم') : 'يجيب'}</td><td>{p.score ?? '—'}</td></tr>)}
          </tbody></table>}
        </>
      )}
    </div>
  );
}

function StudentQuiz({ quiz, api }: { quiz: Quiz; api: ActivityApi }) {
  const attempts = quiz.attempts ?? [];
  const current = attempts.find(a => !a.submitted);
  const last = attempts.at(-1);
  const [local, setLocal] = useState<Record<string, number>>({});
  const answers = { ...(current?.answers ?? {}), ...local };
  const canStart = quiz.status === 'open' && !current && attempts.length < quiz.maxAttempts;
  const answer = async (questionId: string, choice: number) => {
    setLocal(a => ({ ...a, [questionId]: choice }));
    await api.post('quizzes', { action: 'answer', quizId: quiz.id, questionId, choice }, `answer-${questionId}`);
  };
  const submit = async () => {
    if (!confirm('تسليم الاختبار؟ لا يمكن تعديل الإجابات بعد التسليم.')) return;
    if (await api.post('quizzes', { action: 'submit', quizId: quiz.id }, `submit-${quiz.id}`)) setLocal({});
  };
  return (
    <div className="kqa-card" role="group" aria-label={`اختبار: ${quiz.title}`}>
      <div className="kqa-row"><ListChecks size={15} color="#c9a45c" /><p className="kqa-title" style={{ flex: 1 }}>{quiz.title}</p>
        {current ? <Countdown until={current.deadline} offset={api.offset} label="متبقٍّ " /> : quiz.status === 'open' ? <Countdown until={quiz.endsAt} offset={api.offset} /> : <span className="kqc-chip">مغلق</span>}</div>
      {canStart && <button type="button" className="kqa-btn gold" disabled={!!api.busy} onClick={() => void api.post('quizzes', { action: 'start', quizId: quiz.id }, `start-${quiz.id}`)}>
        {attempts.length ? 'محاولة جديدة' : 'ابدأ الاختبار'} ({quiz.questions.length} سؤال)</button>}
      {current && (
        <>
          {quiz.questions.map((q, i) => (
            <div key={q.id} style={{ display: 'grid', gap: 5 }}>
              <strong style={{ fontSize: 13 }}>{i + 1}. {q.text} <span className="kqa-small">({q.points} درجة)</span></strong>
              {q.options.map((o, j) => <button key={j} type="button" className="kqa-opt" aria-pressed={answers[q.id] === j} onClick={() => void answer(q.id, j)}><span>{o}</span></button>)}
            </div>
          ))}
          <button type="button" className="kqa-btn gold" disabled={api.busy === `submit-${quiz.id}`} onClick={() => void submit()}>
            تسليم ({Object.keys(answers).length}/{quiz.questions.length})</button>
          <span className="kqa-small">تُحفظ كل إجابة فور اختيارها؛ وعند انتهاء الوقت تُسلَّم تلقائياً.</span>
        </>
      )}
      {!current && last?.submitted && (
        <>
          <span className="kqa-small"><CheckCircle2 size={12} /> سُلّمت المحاولة {last.attemptNo}</span>
          {last.score !== null ? <p className="kqa-title">درجتك: {last.score} / {last.total}</p> : <span className="kqa-small">ستظهر النتيجة عندما يسمح المدرّب</span>}
          {quiz.questions.some(q => q.correct !== undefined) && quiz.questions.map((q, i) => (
            <div key={q.id} style={{ display: 'grid', gap: 4 }}>
              <strong style={{ fontSize: 13 }}>{i + 1}. {q.text}</strong>
              {q.options.map((o, j) => {
                const mine = last.answers[q.id] === j;
                return <div key={j} className={`kqa-opt ${q.correct === j ? 'correct' : mine ? 'wrong' : ''}`} style={{ cursor: 'default' }}><span>{o}{mine ? ' — إجابتك' : ''}{q.correct === j ? ' ✓' : ''}</span></div>;
              })}
            </div>
          ))}
        </>
      )}
      {!current && !last && quiz.status === 'closed' && <span className="kqa-small">انتهى الاختبار</span>}
    </div>
  );
}

// ----------------------------------------------------------------- Q&A

export function QaPanel({ api }: { api: ActivityApi }) {
  const [text, setText] = useState('');
  const [sort, setSort] = useState<'top' | 'new'>('top');
  const [showHidden, setShowHidden] = useState(false);
  const data = api.data;
  const staff = data?.power === 'host' || data?.power === 'assistant';
  const list = useMemo(() => {
    const rows = (data?.questions ?? []).filter(q => showHidden || !q.hidden || q.mine);
    return [...rows].sort((a, b) => Number(b.pinned) - Number(a.pinned) || Number(a.answered) - Number(b.answered)
      || (sort === 'top' ? b.votes - a.votes : 0) || (new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()));
  }, [data?.questions, sort, showHidden]);
  if (!data) return <Loader2 size={20} className="kq-spin" aria-label="جاري التحميل" />;
  const act = (body: Record<string, unknown>) => void api.post('questions', body, `${body.action}-${body.questionId}`);
  const ask = async () => { if (await api.post('questions', { action: 'ask', text, clientId: newClientId() }, 'ask')) setText(''); };
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <style>{ACTIVITY_CSS}</style>
      {data.status === 'live' && <div className="kqa-card">
        <textarea className="kqa-input" rows={2} dir="auto" placeholder="اكتب سؤالك للمدرّب…" value={text} maxLength={500} onChange={e => setText(e.target.value)} aria-label="سؤال جديد" />
        <button type="button" className="kqa-btn gold" disabled={!text.trim() || api.busy === 'ask'} onClick={() => void ask()}><MessageCircleQuestion size={14} /> إرسال السؤال</button>
      </div>}
      <div className="kqa-row">
        <button type="button" className="kqa-btn" aria-pressed={sort === 'top'} onClick={() => setSort('top')}>الأكثر تصويتاً</button>
        <button type="button" className="kqa-btn" aria-pressed={sort === 'new'} onClick={() => setSort('new')}>الأحدث</button>
        {staff && <label className="kqc-switch kqa-small"><input type="checkbox" checked={showHidden} onChange={e => setShowHidden(e.target.checked)} /> عرض المخفي</label>}
      </div>
      {api.error && <p className="kqc-alert err" role="alert">{api.error}</p>}
      {!list.length && <p className="kqc-note">لا توجد أسئلة بعد.</p>}
      {list.map(q => (
        <div key={q.id} className="kqa-card" style={q.pinned ? { borderColor: 'rgba(201,164,92,.6)' } : q.hidden ? { opacity: 0.6 } : undefined}>
          <div className="kqa-row">
            {q.pinned && <span className="kqc-chip gold"><Pin size={11} /> مثبّت</span>}
            {q.answered && <span className="kqc-chip"><CheckCircle2 size={11} /> تمت الإجابة</span>}
            {q.hidden && <span className="kqc-chip live"><EyeOff size={11} /> مخفي{q.hiddenReason ? ` (${q.hiddenReason === 'duplicate' ? 'مكرر' : 'مخالف'})` : ''}</span>}
            <span className="kqa-small" style={{ marginInlineStart: 'auto' }}>{q.author}{q.mine ? ' (أنت)' : ''}</span>
          </div>
          <p style={{ margin: 0, fontSize: 14, lineHeight: 1.8, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }} dir="auto">{q.text}</p>
          <div className="kqa-row">
            <button type="button" className="kqa-btn" aria-pressed={q.myVote} disabled={q.mine || q.hidden || data.status !== 'live'} aria-label={`تصويت، ${q.votes}`}
              onClick={() => act({ action: q.myVote ? 'unvote' : 'vote', questionId: q.id })}><ThumbsUp size={13} /> {q.votes}</button>
            {staff && <>
              {!q.hidden && <button type="button" className="kqa-btn" onClick={() => act({ action: q.pinned ? 'unpin' : 'pin', questionId: q.id })}><Pin size={13} /> {q.pinned ? 'إلغاء التثبيت' : 'تثبيت'}</button>}
              <button type="button" className="kqa-btn" onClick={() => act({ action: q.answered ? 'unanswered' : 'answered', questionId: q.id })}><Check size={13} /> {q.answered ? 'لم تُجب' : 'تمت الإجابة'}</button>
              {q.hidden ? <button type="button" className="kqa-btn" onClick={() => act({ action: 'unhide', questionId: q.id })}><Eye size={13} /> إظهار</button> : <>
                <button type="button" className="kqa-btn" onClick={() => act({ action: 'hide', questionId: q.id, reason: 'duplicate' })}><EyeOff size={13} /> مكرر</button>
                <button type="button" className="kqa-btn danger" onClick={() => act({ action: 'hide', questionId: q.id, reason: 'inappropriate' })}><EyeOff size={13} /> مخالف</button>
              </>}
            </>}
          </div>
        </div>
      ))}
    </div>
  );
}

// ----------------------------------------------------------------- panels

/** Host / assistant side-panel tab. Assistants follow along (results, progress) but create nothing. */
export function HostActivityPanel({ api }: { api: ActivityApi }) {
  const [section, setSection] = useState<'polls' | 'quizzes'>('polls');
  const data = api.data;
  if (!data) return <Loader2 size={20} className="kq-spin" aria-label="جاري التحميل" />;
  const host = data.power === 'host';
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <style>{ACTIVITY_CSS}</style>
      <div className="kqa-row" role="tablist">
        <button type="button" role="tab" className="kqa-btn" aria-selected={section === 'polls'} onClick={() => setSection('polls')}><BarChart3 size={13} /> الاستطلاعات</button>
        <button type="button" role="tab" className="kqa-btn" aria-selected={section === 'quizzes'} onClick={() => setSection('quizzes')}><ListChecks size={13} /> الاختبارات</button>
      </div>
      {api.error && <p className="kqc-alert err" role="alert" onClick={() => api.setError('')}>{api.error}</p>}
      {!host && <p className="kqc-note">بصفتك مساعداً تتابع النتائج والتقدّم؛ إنشاء الاستطلاعات والاختبارات للمدرّب.</p>}
      {section === 'polls' && <>
        {host && data.status === 'live' && <PollComposer api={api} />}
        {data.polls.map(p => (
          <div key={p.id} className="kqa-card">
            <div className="kqa-row"><p className="kqa-title" style={{ flex: 1 }}>{p.question}</p>
              {p.status === 'open' ? <Countdown until={p.closesAt} offset={api.offset} /> : <span className="kqc-chip">مغلق</span>}</div>
            <PollResults poll={p} />
            {host && p.status === 'open' && <button type="button" className="kqa-btn danger" onClick={() => void api.post('polls', { action: 'close', pollId: p.id }, `close-${p.id}`)}>إغلاق الاستطلاع</button>}
          </div>
        ))}
      </>}
      {section === 'quizzes' && <>
        {host && <QuizComposer api={api} />}
        {data.quizzes.map(q => <HostQuiz key={q.id} quiz={q} api={api} />)}
      </>}
    </div>
  );
}

/** Student history tab (closed polls and quizzes with their results, when the host allows it). */
export function StudentActivityTab({ api }: { api: ActivityApi }) {
  const data = api.data;
  if (!data) return <Loader2 size={20} className="kq-spin" aria-label="جاري التحميل" />;
  if (!data.polls.length && !data.quizzes.length) return <p className="kqc-note">لا توجد استطلاعات أو اختبارات بعد.</p>;
  return (
    <div style={{ display: 'grid', gap: 8 }}>
      <style>{ACTIVITY_CSS}</style>
      {data.quizzes.map(q => <StudentQuiz key={q.id} quiz={q} api={api} />)}
      {data.polls.map(p => <StudentPoll key={p.id} poll={p} api={api} />)}
    </div>
  );
}

/**
 * The active poll or quiz over the stage for a student: compact, collapsible, never covering more than
 * half of the lecture or board. It reappears whenever a new activity starts.
 */
export function StudentActivityOverlay({ api }: { api: ActivityApi }) {
  const data = api.data;
  const quiz = data?.quizzes.find(q => q.status === 'open' && ((q.attempts ?? []).some(a => !a.submitted) || (q.attempts ?? []).length < q.maxAttempts));
  const poll = data?.polls.find(p => p.status === 'open' && (!p.myChoices || p.allowChange));
  const key = quiz ? `q:${quiz.id}` : poll ? `p:${poll.id}` : '';
  const [collapsedKey, setCollapsedKey] = useState('');
  if (!data || !key) return null;
  if (collapsedKey === key) {
    return <div className="kqa-pill"><style>{ACTIVITY_CSS}</style>
      <button type="button" className="kqa-btn gold" onClick={() => setCollapsedKey('')}><ChevronUp size={14} /> {quiz ? 'الاختبار' : 'الاستطلاع'} مفتوح</button></div>;
  }
  const content: ReactNode = quiz ? <StudentQuiz quiz={quiz} api={api} /> : poll ? <StudentPoll poll={poll} api={api} /> : null;
  return (
    <section className="kqa-overlay" aria-label="نشاط الحصة" dir="rtl">
      <style>{ACTIVITY_CSS}</style>
      <div className="kqa-row"><strong style={{ flex: 1, fontSize: 13, color: '#c9a45c' }}>{quiz ? 'اختبار مباشر' : 'استطلاع مباشر'}</strong>
        <button type="button" className="kqa-btn" aria-label="تصغير" onClick={() => setCollapsedKey(key)}><ChevronDown size={14} /></button></div>
      {api.error && <p className="kqc-alert err" role="alert">{api.error}</p>}
      {content}
    </section>
  );
}
