'use client';

/**
 * KQ Classroom Pro — attendance & learning analytics UI. Every number shown here comes from the server
 * (which enforces who may see what); nothing is computed from the browser's clock except "time zone"
 * for display. Attendance (connection time), participation (activities done) and performance (quiz
 * results) are shown separately; camera/microphone use is never shown as attention.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import s from './attendance.module.css';

export const STATUS_LABEL: Record<string, string> = {
  present: 'حاضر', late: 'متأخر', partial: 'حضور جزئي', absent: 'غائب', left_early: 'خرج مبكراً', needs_review: 'يحتاج مراجعة',
};
const END_REASON: Record<string, string> = {
  last_proof: 'آخر إثبات للحضور', leave: 'خروج', abort: 'انقطاع مفاجئ', replaced: 'اتصال جديد (نافذة أخرى أو إعادة اتصال)', room_finished: 'إغلاق الغرفة', class_ended: 'انتهاء الحصة', missing: 'لم يظهر في المطابقة',
};
const zone = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } };
export const dur = (sec: number) => { const h = Math.floor(sec / 3600); const m = Math.floor((sec % 3600) / 60); return h ? `${h} س ${m} د` : `${m} د ${sec % 60} ث`; };
export const when = (v: string | null | undefined) => (v ? new Date(v).toLocaleString('ar', { dateStyle: 'medium', timeStyle: 'short', numberingSystem: 'latn' }) : '—');
const Badge = ({ status }: { status: string }) => <span className={`${s.badge} ${s[status] ?? ''}`}>{STATUS_LABEL[status] ?? status}</span>;

function useJson<T>(url: string | null, every = 0) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    if (!url) return;
    try {
      const r = await fetch(url, { cache: 'no-store' });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { setError(d.error || 'تعذّر تحميل البيانات'); return; }
      setError(''); setData(d as T);
    } catch { setError('تعذّر الاتصال بالخادم'); }
  }, [url]);
  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const timer = every ? setInterval(() => { if (document.visibilityState === 'visible') void load(); }, every) : null;
    return () => { clearTimeout(first); if (timer) clearInterval(timer); };
  }, [load, every]);
  return { data, error, reload: load };
}

async function post(url: string, body: object) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || 'تعذّر تنفيذ الإجراء');
  return d;
}

type Row = {
  userId: string; name: string; status: string; provisional: boolean; corrected: boolean; percent: number; firstJoinAt: string | null; lastLeaveAt: string | null;
  connected: boolean; totalSec: number; mainSec: number; breakoutSec: number; bridgedSec: number; estimatedSec: number; unknownSec: number; disconnects: number; reconnects: number;
  rooms: { scope: string; name: string; sec: number }[]; polls: number; quizzes: { title: string; score: number | null; total: number | null }[]; questions: number; qaVotes: number; help: number;
};
type Policy = { minPercent: number | null; absentBelowPercent: number | null; lateAfterSec: number | null; earlyLeaveSec: number | null; graceSec: number; source?: string };
type Breakout = {
  id: string; status: string; startedAt: string | null; closedAt: string | null; closeReason: string | null; plannedSec: number; actualSec: number; completed: boolean; earlyClose: boolean;
  rooms: { id: string; name: string; status: string; help: number; members: { userId: string; name: string; assigned: boolean; sec: number }[] }[];
  events: { type: string; at: string; user: string | null; from: string | null; to: string | null }[];
};
type ClassReport = {
  liveClass: { id: string; title: string; courseId: string; courseTitle: string; status: string; startedAt: string | null; endedAt: string | null };
  durationSec: number; policy: Policy; finalized: boolean;
  summary: { registered: number; connectedNow: number; present: number; absent: number; late: number; partial: number; leftEarly: number; needsReview: number; averageSec: number; disconnects: number; activityParticipants: number; questions: number; help: number };
  polls: { id: string; question: string; votes: number }[]; quizzes: { id: string; title: string; status: string; students: number; averagePercent: number | null }[];
  rows: Row[]; breakouts: Breakout[];
};

/** Compact live indicators for the studio side panel (refreshed every 15 s). */
export function AttendanceLivePanel({ liveId }: { liveId: string }) {
  const { data, error } = useJson<ClassReport>(`/api/live/${encodeURIComponent(liveId)}/attendance`, 15000);
  if (error) return <p className={s.live} role="alert">{error}</p>;
  if (!data) return <p className={s.live}>جارٍ التحميل…</p>;
  const m = data.summary;
  return (
    <div className={s.live}>
      <div className={s.liveStats}>
        <div><b>{m.connectedNow}</b>متصل الآن</div>
        <div><b>{m.present}/{m.registered}</b>حضروا</div>
        <div><b>{m.absent}</b>لم يحضروا بعد</div>
        <div><b>{dur(m.averageSec)}</b>متوسط الحضور</div>
        <div><b>{m.disconnects}</b>انقطاعات</div>
        <div><b>{m.help}</b>طلبات مساعدة</div>
      </div>
      <p className={s.note}>الحضور من اتصال LiveKit الفعلي فقط، لا من فتح الصفحة.{data.policy.source === 'none' ? ' لم تُحدَّد سياسة حضور؛ تُعرض حالة «حاضر/غائب» فقط.' : ''}</p>
      <Link className={s.liveLink} href={`/instructor/live/${encodeURIComponent(liveId)}/attendance`} target="_blank">التقرير الكامل ←</Link>
    </div>
  );
}

function PolicyForm({ value, onSave, scopeLabel }: { value: Policy; onSave: (p: Policy | null) => Promise<void>; scopeLabel: string }) {
  const [p, setP] = useState(() => ({
    minPercent: value.minPercent?.toString() ?? '', absentBelowPercent: value.absentBelowPercent?.toString() ?? '',
    lateMin: value.lateAfterSec !== null ? String(Math.round(value.lateAfterSec / 60)) : '', earlyMin: value.earlyLeaveSec !== null ? String(Math.round(value.earlyLeaveSec / 60)) : '', graceSec: String(value.graceSec),
  }));
  const [msg, setMsg] = useState('');
  const num = (v: string, k = 1) => (v.trim() === '' ? null : Math.round(Number(v) * k));
  const save = async (clear = false) => {
    try {
      await onSave(clear ? null : { minPercent: num(p.minPercent), absentBelowPercent: num(p.absentBelowPercent), lateAfterSec: num(p.lateMin, 60), earlyLeaveSec: num(p.earlyMin, 60), graceSec: num(p.graceSec) ?? 20 });
      setMsg('حُفظت السياسة. النتائج المعتمدة سابقاً لا تتغير إلا بإعادة الاحتساب.');
    } catch (e) { setMsg((e as Error).message); }
  };
  const field = (k: keyof typeof p, label: string, hint: string) => (
    <label>{label}<input className={s.input} inputMode="numeric" value={p[k]} onChange={e => setP({ ...p, [k]: e.target.value })} placeholder="غير مستخدم" aria-describedby={`h-${k}`} /><span id={`h-${k}`} className={s.note}>{hint}</span></label>
  );
  return (
    <div>
      <p className={s.muted}>سياسة {scopeLabel}. الحقل الفارغ يعني أنه غير مستخدم؛ لا توجد نسب افتراضية.</p>
      <div className={s.form}>
        {field('minPercent', 'الحد الأدنى للحضور %', 'أقل منه: حضور جزئي')}
        {field('absentBelowPercent', 'يُعتبر غائباً تحت %', 'أقل منه: غائب')}
        {field('lateMin', 'متأخر بعد (دقائق)', 'من بدء الحصة الفعلي')}
        {field('earlyMin', 'خروج مبكر قبل النهاية (دقائق)', '')}
        {field('graceSec', 'مهلة إعادة الاتصال (ثوانٍ)', '0–120؛ الفجوات الأقصر تُحتسب')}
      </div>
      <div className={s.toolbar} style={{ marginTop: 10 }}>
        <button type="button" className={`${s.btn} ${s.primary}`} onClick={() => void save()}>حفظ السياسة</button>
        <button type="button" className={s.btn} onClick={() => void save(true)}>إلغاء السياسة</button>
        {msg && <span className={s.muted} role="status">{msg}</span>}
      </div>
    </div>
  );
}

function ExportButtons({ type, id, userId }: { type: string; id: string; userId?: string }) {
  const href = (format: string) => `/api/attendance/export?type=${type}&id=${encodeURIComponent(id)}${userId ? `&userId=${encodeURIComponent(userId)}` : ''}&format=${format}&tz=${encodeURIComponent(zone())}`;
  return <><a className={s.btn} href={href('csv')}>CSV</a><a className={s.btn} href={href('pdf')}>PDF</a></>;
}

function StudentDetails({ liveId, row, onChanged }: { liveId: string; row: Row; onChanged: () => void }) {
  const { data, error, reload } = useJson<{ intervals: { room: string; joinedAt: string; leftAt: string | null; endReason: string | null; certainty: string }[]; adjustments: { at: string; by: string; previousStatus: string | null; newStatus: string; reason: string }[] }>(
    `/api/live/${encodeURIComponent(liveId)}/attendance/students/${encodeURIComponent(row.userId)}`);
  const [status, setStatus] = useState(row.status);
  const [reason, setReason] = useState('');
  const [msg, setMsg] = useState('');
  const save = async () => {
    try { await post(`/api/live/${encodeURIComponent(liveId)}/attendance`, { action: 'adjust', userId: row.userId, status, reason }); setReason(''); setMsg('حُفظ التعديل وسُجّل في السجل.'); void reload(); onChanged(); }
    catch (e) { setMsg((e as Error).message); }
  };
  return (
    <div className={s.grid2}>
      <div>
        <h3>تفاصيل الاتصال</h3>
        {error && <p className={s.error}>{error}</p>}
        <ul className={s.list}>
          {data?.intervals.map((i, n) => <li key={n}><span>{i.room}: {when(i.joinedAt)} ← {i.leftAt ? when(i.leftAt) : 'متصل'}</span><span className={s.note}>{i.endReason ? END_REASON[i.endReason] ?? i.endReason : ''}{i.certainty === 'estimated' ? ' · تقديري' : i.certainty === 'unknown' ? ' · غير مثبت — غير محتسب' : ''}</span></li>)}
          {data && !data.intervals.length && <li>لا يوجد اتصال مسجّل.</li>}
        </ul>
        <p className={s.note}>انقطاع: {row.disconnects} · إعادة اتصال: {row.reconnects} · مهلة محتسبة: {dur(row.bridgedSec)}{row.estimatedSec ? ` · وقت تقديري: ${dur(row.estimatedSec)}` : ''}{row.unknownSec ? ` · نهاية غير مثبتة: ${dur(row.unknownSec)} (غير محتسبة)` : ''}</p>
      </div>
      <div>
        <h3>تصحيح الحالة</h3>
        <div className={s.form}>
          <label>الحالة<select className={s.select} value={status} onChange={e => setStatus(e.target.value)}>{Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <label>السبب (إلزامي)<input className={s.input} value={reason} maxLength={500} onChange={e => setReason(e.target.value)} placeholder="مثال: انقطاع كهرباء موثّق" /></label>
          <button type="button" className={`${s.btn} ${s.primary}`} onClick={() => void save()} disabled={reason.trim().length < 5}>حفظ التصحيح</button>
        </div>
        {msg && <p className={s.muted} role="status">{msg}</p>}
        <ul className={s.list} aria-label="سجل التعديلات">
          {data?.adjustments.map((a, n) => <li key={n}><span>{when(a.at)} — {a.by}: {a.previousStatus ? STATUS_LABEL[a.previousStatus] : '—'} ← {STATUS_LABEL[a.newStatus]}</span><span className={s.note}>{a.reason}</span></li>)}
        </ul>
        <p className={s.note}>التعديلات لا تُحذف ولا تُعدَّل؛ كل تصحيح يُضاف للسجل مع اسمك وسببه.</p>
      </div>
    </div>
  );
}

type SortKey = 'name' | 'status' | 'percent' | 'totalSec' | 'firstJoinAt' | 'disconnects';

/** Full host report of one class: summary, policy, students table (search/sort/filter), activities, groups. */
export function ClassAttendanceReport({ liveId }: { liveId: string }) {
  const { data, error, reload } = useJson<ClassReport>(`/api/live/${encodeURIComponent(liveId)}/attendance`, 30000);
  const [q, setQ] = useState('');
  const [filter, setFilter] = useState('all');
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'name', dir: 1 });
  const [open, setOpen] = useState<string | null>(null);
  const [msg, setMsg] = useState('');
  const rows = useMemo(() => {
    const list = (data?.rows ?? []).filter(r => (filter === 'all' || r.status === filter || (filter === 'connected' && r.connected)) && r.name.toLowerCase().includes(q.trim().toLowerCase()));
    const v = (r: Row) => (sort.key === 'name' ? r.name : sort.key === 'status' ? STATUS_LABEL[r.status] ?? r.status : sort.key === 'firstJoinAt' ? r.firstJoinAt ?? '9' : r[sort.key]);
    return [...list].sort((a, b) => { const x = v(a); const y = v(b); return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'ar')) * sort.dir; });
  }, [data, q, filter, sort]);
  if (error && !data) return <main className={s.page}><div className={s.wrap}><p className={s.error} role="alert">{error}</p></div></main>;
  if (!data) return <main className={s.page}><div className={s.wrap}><p>جارٍ تحميل التقرير…</p></div></main>;
  const m = data.summary;
  const th = (key: SortKey, label: string) => <th aria-sort={sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}><button type="button" onClick={() => setSort({ key, dir: sort.key === key ? (sort.dir === 1 ? -1 : 1) : 1 })}>{label}{sort.key === key ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''}</button></th>;
  const recompute = async () => { try { await post(`/api/live/${encodeURIComponent(liveId)}/attendance`, { action: 'recompute' }); setMsg('أُعيد الاحتساب بالسياسة الحالية وسُجّل ذلك في سجل الحصة.'); void reload(); } catch (e) { setMsg((e as Error).message); } };
  return (
    <main className={s.page}>
      <div className={s.wrap}>
        <header className={s.head}>
          <div>
            <h1>تقرير الحضور: {data.liveClass.title}</h1>
            <p className={s.muted}>{data.liveClass.courseTitle} · بدأت {when(data.liveClass.startedAt)} · المدة الفعلية {dur(data.durationSec)} · {data.liveClass.status === 'live' ? 'مباشر الآن (النتائج مؤقتة)' : data.finalized ? 'نتائج معتمدة' : 'منتهية'} · التوقيت حسب جهازك ({zone()})</p>
          </div>
          <div className={s.toolbar}><Link className={s.btn} href={`/instructor/live/${encodeURIComponent(liveId)}/ai`}>استوديو الذكاء الاصطناعي</Link><span className={s.muted}>الحضور:</span><ExportButtons type="class" id={liveId} /><span className={s.muted}>التفاعل:</span><ExportButtons type="activity" id={liveId} /><span className={s.muted}>المجموعات:</span><ExportButtons type="groups" id={liveId} /></div>
        </header>
        {error && <p className={s.error}>{error}</p>}
        <section className={s.stats} aria-label="ملخص">
          {[[m.registered, 'المسجّلون'], [m.connectedNow, 'متصل الآن'], [m.present, 'حضروا'], [m.absent, 'غائبون'], [m.late, 'متأخرون'], [m.partial, 'حضور جزئي'], [m.leftEarly, 'خرجوا مبكراً'], [m.needsReview, 'تحتاج مراجعة'],
            [dur(m.averageSec), 'متوسط مدة الحضور'], [m.disconnects, 'مرات الانقطاع'], [m.activityParticipants, 'شاركوا في الأنشطة'], [m.questions, 'أسئلة مطروحة'], [m.help, 'طلبات مساعدة']]
            .map(([v, l]) => <div key={String(l)} className={s.stat}><b>{v}</b><span>{l}</span></div>)}
        </section>

        <section className={s.card}>
          <h2>الطلاب</h2>
          <div className={s.toolbar}>
            <input className={s.input} type="search" placeholder="بحث بالاسم" value={q} onChange={e => setQ(e.target.value)} aria-label="بحث بالاسم" />
            <select className={s.select} value={filter} onChange={e => setFilter(e.target.value)} aria-label="تصفية">
              <option value="all">الكل</option><option value="connected">المتصلون الآن</option>
              {Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <span className={s.muted}>{rows.length} طالب</span>
          </div>
          <div className={s.tableWrap}>
            <table className={s.table}>
              <thead><tr>{th('name', 'الطالب')}{th('status', 'الحالة')}{th('percent', 'النسبة')}{th('firstJoinAt', 'الدخول')}{th('totalSec', 'مدة الحضور')}<th>الخروج</th><th>الأنشطة</th>{th('disconnects', 'الاتصال')}<th /></tr></thead>
              <tbody>
                {rows.map(r => [
                  <tr key={r.userId}>
                    <td>{r.name}</td>
                    <td><Badge status={r.status} />{r.provisional && <div className={s.note}>مؤقت</div>}{r.corrected && <div className={s.note}>معدّل يدوياً</div>}</td>
                    <td><div className={s.bar} aria-hidden><i style={{ width: `${Math.min(100, r.percent)}%` }} /></div>{r.percent}%</td>
                    <td>{when(r.firstJoinAt)}</td>
                    <td>{dur(r.totalSec)}<div className={s.note}>الفصل {dur(r.mainSec)} · المجموعات {dur(r.breakoutSec)}</div></td>
                    <td>{r.connected ? 'متصل الآن' : when(r.lastLeaveAt)}</td>
                    <td className={s.note}>استطلاعات {r.polls} · أسئلة {r.questions} · مساعدة {r.help}{r.quizzes.map(z => <div key={z.title}>{z.title}: {z.score ?? '—'}/{z.total ?? '—'}</div>)}</td>
                    <td>{r.disconnects} انقطاع{r.estimatedSec ? <div className={s.note}>يتضمن وقتاً تقديرياً</div> : null}{r.unknownSec ? <div className={s.note}>نهاية غير مثبتة: {dur(r.unknownSec)}</div> : null}</td>
                    <td><button type="button" className={s.btn} aria-expanded={open === r.userId} onClick={() => setOpen(open === r.userId ? null : r.userId)}>تفاصيل</button></td>
                  </tr>,
                  open === r.userId && <tr key={`${r.userId}-d`}><td colSpan={9} className={s.details}><StudentDetails liveId={liveId} row={r} onChanged={() => void reload()} /></td></tr>,
                ])}
                {!rows.length && <tr><td colSpan={9}>لا يوجد طلاب مطابقون.</td></tr>}
              </tbody>
            </table>
          </div>
          <p className={s.note}>الحضور = مجموع فترات الاتصال الفعلية غير المتداخلة. الانتقال بين الغرف لا يُحتسب مرتين. «تقديري» = وقت أثبتته المطابقة الدورية دون حدث دخول/خروج مؤكد. «غير مثبت» = اتصال لم يصل حدث خروجه؛ لا يُحتسب حضوراً ويجعل الحالة «يحتاج مراجعة» إن كان قد يغيّر النتيجة.</p>
        </section>

        <div className={s.grid2}>
          <section className={s.card}>
            <h2>الاختبارات المباشرة</h2>
            <ul className={s.list}>{data.quizzes.map(z => <li key={z.id}><span>{z.title}</span><span>{z.students} طالب · متوسط {z.averagePercent ?? '—'}%</span></li>)}{!data.quizzes.length && <li>لا توجد اختبارات.</li>}</ul>
          </section>
          <section className={s.card}>
            <h2>الاستطلاعات</h2>
            <ul className={s.list}>{data.polls.map(p => <li key={p.id}><span>{p.question}</span><span>{p.votes} مشاركة</span></li>)}{!data.polls.length && <li>لا توجد استطلاعات.</li>}</ul>
          </section>
        </div>

        <section className={s.card}>
          <h2>الغرف الفرعية</h2>
          {!data.breakouts.length && <p className={s.muted}>لم تُستخدم غرف فرعية في هذه الحصة.</p>}
          {data.breakouts.map((b, i) => (
            <div key={b.id} style={{ marginBottom: 16 }}>
              <p><b>نشاط {i + 1}</b> · المخطط {dur(b.plannedSec)} · الفعلي {dur(b.actualSec)} · {b.completed ? 'اكتمل بانتهاء الوقت' : b.earlyClose ? 'أُغلق مبكراً' : b.status}</p>
              <div className={s.grid2}>
                {b.rooms.map(r => (
                  <div key={r.id} className={s.stat}>
                    <b style={{ fontSize: '1rem' }}>{r.name}</b><span>طلبات مساعدة: {r.help}</span>
                    <ul className={s.list}>{r.members.map(mm => <li key={mm.userId}><span>{mm.name}{mm.assigned ? '' : ' (انتقل منها)'}</span><span>{dur(mm.sec)}</span></li>)}</ul>
                  </div>
                ))}
              </div>
              <details><summary>سجل الأحداث ({b.events.length})</summary><ul className={s.list}>{b.events.map((e, n) => <li key={n}><span>{when(e.at)} — {e.type}{e.user ? ` — ${e.user}` : ''}</span><span className={s.note}>{e.from ?? ''}{e.to ? ` ← ${e.to}` : ''}</span></li>)}</ul></details>
            </div>
          ))}
          <p className={s.note}>لا تُعرض محادثات المجموعات في التقارير.</p>
        </section>

        <section className={s.card}>
          <h2>سياسة الحضور</h2>
          <p className={s.muted}>المصدر الحالي: {data.policy.source === 'class' ? 'خاصة بهذه الحصة' : data.policy.source === 'course' ? 'سياسة الكورس' : 'لا توجد سياسة'}</p>
          <PolicyForm value={data.policy} scopeLabel="هذه الحصة (تتقدّم على سياسة الكورس)" onSave={async p => { await post(`/api/live/${encodeURIComponent(liveId)}/attendance`, { action: 'policy', policy: p }); void reload(); }} />
          {data.liveClass.status === 'ended' && <div className={s.toolbar} style={{ marginTop: 10 }}><button type="button" className={s.btn} onClick={() => void recompute()}>إعادة احتساب النتائج بالسياسة الحالية</button>{msg && <span className={s.muted}>{msg}</span>}</div>}
          <p className={s.note}>تصنيفات الحضور لا تغيّر تقدّم الكورس ولا الشهادات.</p>
          <Link className={s.btn} href={`/instructor/courses/${encodeURIComponent(data.liveClass.courseId)}/attendance`}>تقرير الكورس</Link>
        </section>
      </div>
    </main>
  );
}

type CourseReport = {
  course: { id: string; title: string }; policy: Policy;
  classes: { id: string; title: string; status: string; startedAt: string | null; registered: number; present: number; absent: number }[];
  students: { userId: string; name: string; classes: number; attended: number; totalSec: number; averagePercent: number; statuses: Record<string, number> }[];
};

export function CourseAttendanceReport({ courseId }: { courseId: string }) {
  const { data, error, reload } = useJson<CourseReport>(`/api/courses/${encodeURIComponent(courseId)}/attendance`);
  const [q, setQ] = useState('');
  const [student, setStudent] = useState<string | null>(null);
  if (error && !data) return <main className={s.page}><div className={s.wrap}><p className={s.error} role="alert">{error}</p></div></main>;
  if (!data) return <main className={s.page}><div className={s.wrap}><p>جارٍ تحميل التقرير…</p></div></main>;
  const list = data.students.filter(x => x.name.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <main className={s.page}>
      <div className={s.wrap}>
        <header className={s.head}><div><h1>حضور الكورس: {data.course.title}</h1><p className={s.muted}>{data.classes.length} حصة مباشرة</p></div><div className={s.toolbar}><ExportButtons type="course" id={courseId} /></div></header>
        <section className={s.card}>
          <h2>الحصص</h2>
          <div className={s.tableWrap}><table className={s.table}><thead><tr><th>الحصة</th><th>التاريخ</th><th>المسجّلون</th><th>حضروا</th><th>غائبون</th><th /></tr></thead>
            <tbody>{data.classes.map(c => <tr key={c.id}><td>{c.title}</td><td>{when(c.startedAt)}</td><td>{c.registered}</td><td>{c.present}</td><td>{c.absent}</td><td><Link className={s.btn} href={`/instructor/live/${encodeURIComponent(c.id)}/attendance`}>التقرير</Link></td></tr>)}</tbody></table></div>
        </section>
        <section className={s.card}>
          <h2>الطلاب</h2>
          <div className={s.toolbar}><input className={s.input} type="search" placeholder="بحث بالاسم" value={q} onChange={e => setQ(e.target.value)} aria-label="بحث بالاسم" /></div>
          <div className={s.tableWrap}><table className={s.table}><thead><tr><th>الطالب</th><th>حضر</th><th>مجموع المدة</th><th>متوسط النسبة</th><th>التفصيل</th><th /></tr></thead>
            <tbody>{list.map(x => [
              <tr key={x.userId}><td>{x.name}</td><td>{x.attended} من {x.classes}</td><td>{dur(x.totalSec)}</td><td>{x.averagePercent}%</td>
                <td className={s.note}>{Object.entries(x.statuses).map(([k, n]) => `${STATUS_LABEL[k] ?? k}: ${n}`).join(' · ')}</td>
                <td><button type="button" className={s.btn} onClick={() => setStudent(student === x.userId ? null : x.userId)}>تقرير الطالب</button></td></tr>,
              student === x.userId && <tr key={`${x.userId}-r`}><td colSpan={6} className={s.details}><StudentReport url={`/api/courses/${encodeURIComponent(courseId)}/attendance/students/${encodeURIComponent(x.userId)}`} /><ExportButtons type="student" id={courseId} userId={x.userId} /></td></tr>,
            ])}</tbody></table></div>
        </section>
        <section className={s.card}>
          <h2>سياسة الكورس</h2>
          <PolicyForm value={data.policy} scopeLabel="كل حصص هذا الكورس (ما لم تحدد الحصة سياستها)" onSave={async p => { await post(`/api/courses/${encodeURIComponent(courseId)}/attendance`, { action: 'policy', policy: p }); void reload(); }} />
        </section>
      </div>
    </main>
  );
}

type Learning = {
  totals: { classes: number; attended: number; totalSec: number; polls: number; quizzes: number; questions: number; help: number };
  classes: { liveClassId: string; title: string; courseId: string; courseTitle: string; status: string; date: string;
    attendance: { status: string; provisional: boolean; percent: number; totalSec: number; mainSec: number; breakoutSec: number; firstJoinAt: string | null; lastLeaveAt: string | null };
    participation: { polls: number; quizzes: number; questions: number; help: number; breakout: boolean };
    performance: { title: string; score: number | null; total: number | null }[]; questions: { text: string; answered: boolean }[]; recordings: number; replayWatched: boolean }[];
};

function StudentReport({ url }: { url: string }) {
  const { data, error } = useJson<Learning>(url);
  if (error) return <p className={s.error} role="alert">{error}</p>;
  if (!data) return <p>جارٍ التحميل…</p>;
  const t = data.totals;
  return (
    <div style={{ display: 'grid', gap: 14 }}>
      <section className={s.stats} aria-label="ملخص">
        {[[`${t.attended}/${t.classes}`, 'حصص حضرتها'], [dur(t.totalSec), 'مدة المشاركة'], [t.polls, 'استطلاعات أجبت عنها'], [t.quizzes, 'اختبارات شاركت فيها'], [t.questions, 'أسئلة طرحتها'], [t.help, 'طلبات مساعدة']]
          .map(([v, l]) => <div key={String(l)} className={s.stat}><b>{v}</b><span>{l}</span></div>)}
      </section>
      <div className={s.cards}>
        {data.classes.map(c => (
          <article key={c.liveClassId} className={s.classCard}>
            <div className={s.row}><b>{c.title}</b><Badge status={c.attendance.status} />{c.attendance.provisional && <span className={s.note}>نتيجة مؤقتة</span>}</div>
            <div className={s.row}><span className={s.muted}>{c.courseTitle}</span><span className={s.muted}>{when(c.date)}</span></div>
            <div className={s.row}><span>الحضور: {dur(c.attendance.totalSec)} ({c.attendance.percent}%)</span>{c.participation.breakout && <span>في المجموعات: {dur(c.attendance.breakoutSec)}</span>}</div>
            <div className={s.row}><span>المشاركة: استطلاعات {c.participation.polls} · اختبارات {c.participation.quizzes} · أسئلة {c.participation.questions}</span></div>
            {!!c.performance.length && <div className={s.row}>النتائج: {c.performance.map(p => <span key={p.title}>{p.title}: {p.score ?? '—'}/{p.total ?? '—'}</span>)}</div>}
            {!!c.questions.length && <details><summary>أسئلتي ({c.questions.length})</summary><ul className={s.list}>{c.questions.map((x, n) => <li key={n}><span>{x.text}</span><span className={s.note}>{x.answered ? 'أُجيب' : ''}</span></li>)}</ul></details>}
            {c.recordings > 0 && <div className={s.row}><Link className={s.btn} href={`/courses/${encodeURIComponent(c.courseId)}/recordings`}>تسجيل الحصة</Link>{c.replayWatched && <span className={s.note}>شاهدت التسجيل (لا يُحتسب حضوراً مباشراً)</span>}</div>}
          </article>
        ))}
        {!data.classes.length && <p className={s.muted}>لا توجد حصص مباشرة في كورساتك بعد.</p>}
      </div>
    </div>
  );
}

/** The student's own page: own data only (the server never returns anyone else's). */
export function MyAttendance() {
  return (
    <main className={s.page}>
      <div className={s.wrap}>
        <header className={s.head}><div><h1>حضوري ومشاركتي</h1><p className={s.muted}>الحضور من اتصالك الفعلي بالحصة المباشرة. مشاهدة التسجيل تظهر منفصلة ولا تُحتسب حضوراً.</p></div></header>
        <StudentReport url="/api/me/attendance" />
      </div>
    </main>
  );
}
