import { DataPacket_Kind } from 'livekit-server-sdk';
import type { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';
import { ClassroomError, roomName, roomService } from '@/lib/live-classroom';
import { boardAccess } from '@/lib/live-whiteboard';
import { consume } from '@/lib/rate-limit';
import { markRecording } from '@/lib/live-recording';

/**
 * KQ Classroom Pro — interactive learning: live polls, live quizzes and Q&A.
 *  - PostgreSQL is the source of truth; every timer is server time; the browser's clock is never used.
 *  - LiveKit only carries "something changed" notifications (topic kq-activity); clients then refetch,
 *    and also poll, so a lost notification only delays an update.
 *  - Independent of the chat and reaction switches: those never affect polls, quizzes or Q&A.
 *  - Students never receive another student's individual vote or answer, and never receive a correct
 *    answer before the quiz is closed and the host chose to reveal it.
 */

export const ACTIVITY_TOPIC = 'kq-activity';
type Actor = { id: string; role?: string | null };
type Power = 'host' | 'assistant' | 'student';

const VOTE_RULE = { name: 'live-poll-vote', burst: 10, perMinute: 30 } as const;
const ANSWER_RULE = { name: 'live-quiz-answer', burst: 60, perMinute: 240 } as const;
const ASK_RULE = { name: 'live-qa-ask', burst: 3, perMinute: 6 } as const;
const QA_VOTE_RULE = { name: 'live-qa-vote', burst: 20, perMinute: 60 } as const;
const STAFF_RULE = { name: 'live-activity-staff', burst: 40, perMinute: 150 } as const;

const CLIENT_ID = /^[A-Za-z0-9_-]{6,64}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const TRUE_FALSE = ['صح', 'خطأ'];
const MAX_QUIZ_QUESTIONS = 30;
const SUBMIT_GRACE_MS = 2000; // network latency allowance after the deadline (server clock)

const fail = (status: number, message: string): never => { throw new ClassroomError(status, message); };
const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : fail(400, 'الطلب غير صالح'));
const text = (v: unknown, max: number, label: string) => {
  if (typeof v !== 'string') return fail(400, `${label} غير صالح`);
  const clean = v.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim();
  if (!clean || clean.length > max) return fail(400, `${label} يجب أن يكون بين 1 و${max} حرفاً`);
  return clean;
};
const clientId = (v: unknown) => (typeof v === 'string' && CLIENT_ID.test(v) ? v : fail(400, 'معرّف الطلب غير صالح'));
const id = (v: unknown) => (typeof v === 'string' && ID.test(v) ? v : fail(400, 'المعرّف غير صالح'));
const limit = (rule: { name: string; burst: number; perMinute: number }, key: string) => {
  if (!consume(rule, key).allowed) fail(429, 'طلبات كثيرة خلال وقت قصير، انتظر قليلاً');
};

async function access(actor: Actor, liveId: string) {
  const { session, power } = await boardAccess(actor, liveId);
  return { session, power: power as Power, staff: power === 'host' || power === 'assistant' };
}
const requireLive = (status: string) => { if (status !== 'live') fail(409, 'الحصة ليست مباشرة الآن'); };
const requireHost = (power: Power) => { if (power !== 'host') fail(403, 'هذا الإجراء للمدرّب فقط'); };

async function audit(liveClassId: string, actorId: string, action: string, detail?: object, targetUserId?: string | null) {
  await prisma.liveClassAuditLog.create({ data: { liveClassId, actorId, action, targetUserId: targetUserId ?? null, detail: (detail ?? undefined) as Prisma.InputJsonValue | undefined } });
}

/** Best effort: clients poll as well, so a lost or unsent notification only delays them. */
export async function notifyActivity(liveId: string, kind: 'poll' | 'quiz' | 'qa') {
  const svc = roomService();
  if (!svc) return false;
  try {
    const body = new TextEncoder().encode(JSON.stringify({ t: kind }));
    await svc.sendData(roomName(liveId), body, DataPacket_Kind.RELIABLE, { topic: ACTIVITY_TOPIC });
    // Students in breakout groups get the same notice (their clients also poll every few seconds).
    let groups: { livekitRoom: string }[] = [];
    try { groups = await prisma.breakoutRoom.findMany({ where: { liveClassId: liveId, status: 'OPEN' }, select: { livekitRoom: true } }); } catch { /* main room already notified */ }
    for (const g of groups) await svc.sendData(g.livekitRoom, body, DataPacket_Kind.RELIABLE, { topic: ACTIVITY_TOPIC }).catch(() => undefined);
    return true;
  } catch { return false; }
}

const NOTIFY_GAP_MS = 1000;
const notifyState = new Map<string, { last: number; trailing: ReturnType<typeof setTimeout> | null }>();
/**
 * Vote-driven notices (live poll totals, Q&A votes) are coalesced: at most one per second per class, the
 * last one always delivered. Without this, 100 students voting within seconds made every client reload
 * once per vote (~N² requests). Purely a fast path: clients poll anyway, so a lost notice only delays them.
 */
export function notifyActivitySoon(liveId: string, kind: 'poll' | 'qa') {
  const key = `${liveId}:${kind}`;
  const s = notifyState.get(key) ?? { last: 0, trailing: null };
  notifyState.set(key, s);
  if (notifyState.size > 2000) notifyState.delete(notifyState.keys().next().value as string);
  const wait = s.last + NOTIFY_GAP_MS - Date.now();
  if (wait <= 0) { s.last = Date.now(); return notifyActivity(liveId, kind); }
  if (!s.trailing) s.trailing = setTimeout(() => { s.trailing = null; s.last = Date.now(); void notifyActivity(liveId, kind); }, wait);
  return Promise.resolve(true);
}

// ================================================================ polls

/** Closes polls whose timer ran out (server time). Called on every read and write. */
async function closeExpiredPolls(liveId: string) {
  await prisma.livePoll.updateMany({ where: { liveClassId: liveId, status: 'open', closesAt: { lte: new Date() } }, data: { status: 'closed', closedAt: new Date() } });
}

function parseOptions(kind: string, raw: unknown) {
  if (kind === 'truefalse') return TRUE_FALSE;
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 6) fail(400, 'أضف بين خيارين وستة خيارات');
  const options = (raw as unknown[]).map(v => text(v, 120, 'الخيار'));
  if (new Set(options).size !== options.length) fail(400, 'الخيارات مكررة');
  return options;
}

export async function pollAction(actor: Actor, liveId: string, body: unknown) {
  const raw = obj(body);
  const { session, power, staff } = await access(actor, liveId);
  await closeExpiredPolls(liveId);
  switch (raw.action) {
    case 'create': {
      requireHost(power); requireLive(session.status); limit(STAFF_RULE, actor.id);
      const kind = raw.kind === 'multiple' || raw.kind === 'truefalse' ? raw.kind : raw.kind === 'single' ? 'single' : fail(400, 'نوع الاستطلاع غير صالح');
      const seconds = raw.durationSec === undefined || raw.durationSec === null ? null : Number(raw.durationSec);
      if (seconds !== null && !(Number.isInteger(seconds) && seconds >= 10 && seconds <= 3600)) fail(400, 'المؤقت بين 10 ثوانٍ وساعة');
      const showResults = ['live', 'after', 'never'].includes(raw.showResults as string) ? raw.showResults as string : 'after';
      const poll = await prisma.livePoll.create({ data: {
        liveClassId: liveId, createdBy: actor.id, question: text(raw.question, 300, 'السؤال'), kind, options: parseOptions(kind, raw.options),
        allowChange: raw.allowChange === true, showResults, closesAt: seconds ? new Date(Date.now() + seconds * 1000) : null,
      } });
      await audit(liveId, actor.id, 'poll.create', { pollId: poll.id });
      await markRecording(liveId, 'poll', poll.id, poll.question);
      await notifyActivity(liveId, 'poll');
      return { pollId: poll.id };
    }
    case 'close': {
      requireHost(power); limit(STAFF_RULE, actor.id);
      const result = await prisma.livePoll.updateMany({ where: { id: id(raw.pollId), liveClassId: liveId, status: 'open' }, data: { status: 'closed', closedAt: new Date() } });
      if (!result.count) fail(409, 'الاستطلاع مغلق أو غير موجود');
      await audit(liveId, actor.id, 'poll.close', { pollId: raw.pollId });
      await notifyActivity(liveId, 'poll');
      return { closed: true };
    }
    case 'vote': {
      if (staff) fail(403, 'التصويت للطلاب');
      requireLive(session.status); limit(VOTE_RULE, actor.id);
      const vote = clientId(raw.clientVoteId);
      const poll = await prisma.livePoll.findFirst({ where: { id: id(raw.pollId), liveClassId: liveId } });
      if (!poll) return fail(404, 'الاستطلاع غير موجود');
      const options = poll.options as string[];
      if (!Array.isArray(raw.choices) || !raw.choices.length || !raw.choices.every(c => Number.isInteger(c) && c >= 0 && c < options.length)) fail(400, 'اختيار غير صالح');
      const choices = [...new Set(raw.choices as number[])].sort((a, b) => a - b);
      if (poll.kind !== 'multiple' && choices.length !== 1) fail(400, 'اختر خياراً واحداً');
      // The vote is always the caller's own: the user comes from the session, never from the body.
      return prisma.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM "LivePoll" WHERE id = ${poll.id} FOR UPDATE`;
        const current = await tx.livePoll.findUniqueOrThrow({ where: { id: poll.id }, select: { status: true, closesAt: true, allowChange: true } });
        if (current.status !== 'open' || (current.closesAt && current.closesAt <= new Date())) fail(409, 'أُغلق الاستطلاع');
        const existing = await tx.livePollVote.findUnique({ where: { pollId_userId: { pollId: poll.id, userId: actor.id } } });
        if (existing) {
          if (existing.clientVoteId === vote) return { choices: existing.choices as number[], duplicate: true };
          if (!current.allowChange) fail(409, 'سجّلت صوتك مسبقاً، ولا يسمح هذا الاستطلاع بتغييره');
          const updated = await tx.livePollVote.update({ where: { id: existing.id }, data: { choices, clientVoteId: vote } });
          return { choices: updated.choices as number[], duplicate: false, changed: true };
        }
        const created = await tx.livePollVote.create({ data: { pollId: poll.id, userId: actor.id, choices, clientVoteId: vote } });
        return { choices: created.choices as number[], duplicate: false };
      }).then(async result => { if (!result.duplicate && poll.showResults === 'live') await notifyActivitySoon(liveId, 'poll'); return result; });
    }
  }
  return fail(400, 'إجراء غير معروف');
}

async function pollsView(liveId: string, actorId: string, staff: boolean) {
  const now = new Date();
  // A poll past its closing time is shown closed even before housekeeping writes it (votes are refused at
  // that instant by the vote transaction), so the reduced settle frequency never shows a stale "open".
  const polls = (await prisma.livePoll.findMany({ where: { liveClassId: liveId }, orderBy: { createdAt: 'desc' }, take: 15 }))
    .map(p => (p.status === 'open' && p.closesAt && p.closesAt <= now ? { ...p, status: 'closed' } : p));
  if (!polls.length) return [];
  const ids = polls.map(p => p.id);
  const isVisible = (p: (typeof polls)[number]) => staff || p.showResults === 'live' || (p.showResults === 'after' && p.status === 'closed');
  const shown = polls.filter(isVisible).map(p => p.id);
  // Totals are counted by PostgreSQL (one row per poll × option) instead of shipping every vote of the
  // class to every student on every poll; nothing is counted for polls whose results are hidden.
  const [counts, voters, mine] = await Promise.all([
    shown.length ? prisma.$queryRaw<{ pollId: string; choice: number; n: number }[]>`
      SELECT v."pollId", c.value::int AS choice, count(*)::int AS n
      FROM "LivePollVote" v, jsonb_array_elements_text(v."choices") AS c
      WHERE v."pollId" = ANY(${shown}) GROUP BY v."pollId", c.value` : [],
    shown.length ? prisma.livePollVote.groupBy({ by: ['pollId'], where: { pollId: { in: shown } }, _count: { _all: true } }) : [],
    prisma.livePollVote.findMany({ where: { pollId: { in: ids }, userId: actorId }, select: { pollId: true, choices: true } }),
  ]);
  return polls.map(p => {
    const options = p.options as string[];
    const visible = isVisible(p);
    const totals = options.map((_, i) => counts.find(c => c.pollId === p.id && c.choice === i)?.n ?? 0);
    const own = { length: voters.find(v => v.pollId === p.id)?._count._all ?? 0 };
    return {
      id: p.id, question: p.question, kind: p.kind, options, status: p.status, allowChange: p.allowChange, showResults: p.showResults,
      closesAt: p.closesAt, createdAt: p.createdAt,
      myChoices: (mine.find(v => v.pollId === p.id)?.choices as number[] | undefined) ?? null,
      // Aggregates only. Nobody receives who voted for what.
      results: visible ? { totals, voters: own.length } : null,
    };
  });
}

// ================================================================ quizzes

type QuizInput = { text: string; kind: 'single' | 'truefalse'; options: string[]; correct: number; points: number };

function parseQuestions(raw: unknown): QuizInput[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_QUIZ_QUESTIONS) fail(400, `أضف بين سؤال و${MAX_QUIZ_QUESTIONS} سؤالاً`);
  return (raw as unknown[]).map((q, i) => {
    const r = obj(q);
    const kind = r.kind === 'truefalse' ? 'truefalse' : r.kind === 'single' || r.kind === undefined ? 'single' : fail(400, `نوع السؤال ${i + 1} غير صالح`);
    const options = parseOptions(kind === 'truefalse' ? 'truefalse' : 'single', r.options);
    const correct = Number(r.correct);
    if (!Number.isInteger(correct) || correct < 0 || correct >= options.length) fail(400, `حدد الإجابة الصحيحة للسؤال ${i + 1}`);
    const points = r.points === undefined ? 1 : Number(r.points);
    if (!(Number.isFinite(points) && points > 0 && points <= 100)) fail(400, `درجة السؤال ${i + 1} بين 0 و100`);
    return { text: text(r.text, 500, `نص السؤال ${i + 1}`), kind, options, correct, points: Math.round(points * 100) / 100 };
  });
}

function quizSettings(raw: Record<string, unknown>) {
  const durationSec = Number(raw.durationSec);
  if (!(Number.isInteger(durationSec) && durationSec >= 30 && durationSec <= 3 * 3600)) fail(400, 'مدة الاختبار بين 30 ثانية و3 ساعات');
  const maxAttempts = raw.maxAttempts === undefined ? 1 : Number(raw.maxAttempts);
  if (!(Number.isInteger(maxAttempts) && maxAttempts >= 1 && maxAttempts <= 5)) fail(400, 'عدد المحاولات بين 1 و5');
  const showResults = ['none', 'score', 'full'].includes(raw.showResults as string) ? raw.showResults as string : 'score';
  return { durationSec, maxAttempts, showResults };
}

/** Course quizzes of this class's course that can be copied (automatic, with questions). Read-only. */
export async function importableQuizzes(actor: Actor, liveId: string) {
  const { session, power } = await access(actor, liveId);
  requireHost(power);
  const quizzes = await prisma.quiz.findMany({
    where: { type: 'AUTOMATIC', OR: [{ courseId: session.course.id }, { chapter: { courseId: session.course.id } }] },
    select: { id: true, title: true, _count: { select: { questions: true } } }, orderBy: { createdAt: 'asc' }, take: 100,
  });
  return quizzes.filter(q => q._count.questions > 0).map(q => ({ id: q.id, title: q.title, questions: q._count.questions }));
}

/** Grades an attempt from the stored answers and the stored key. Nothing from the browser is trusted. */
function grade(questions: { id: string; correct: number; points: number }[], answers: Record<string, number>) {
  let score = 0; let total = 0;
  for (const q of questions) { total += q.points; if (answers[q.id] === q.correct) score += q.points; }
  return { score: Math.round(score * 100) / 100, total: Math.round(total * 100) / 100 };
}

/** Finalises attempts whose deadline has passed, and closes quizzes whose window has ended. */
async function settleQuizzes(liveId: string) {
  const now = new Date();
  await prisma.liveQuiz.updateMany({ where: { liveClassId: liveId, status: 'open', endsAt: { lte: now } }, data: { status: 'closed', closedAt: now } });
  const overdue = await prisma.liveQuizAttempt.findMany({
    where: { submittedAt: null, quiz: { liveClassId: liveId }, OR: [{ deadline: { lte: new Date(now.getTime() - SUBMIT_GRACE_MS) } }, { quiz: { status: 'closed' } }] },
    select: { id: true, answers: true, deadline: true, quiz: { select: { questions: { select: { id: true, correct: true, points: true } }, closedAt: true } } },
  });
  for (const a of overdue) {
    const { score, total } = grade(a.quiz.questions, a.answers as Record<string, number>);
    const at = a.quiz.closedAt && a.quiz.closedAt < a.deadline ? a.quiz.closedAt : a.deadline;
    await prisma.liveQuizAttempt.updateMany({ where: { id: a.id, submittedAt: null }, data: { submittedAt: at, autoSubmitted: true, score, total } });
  }
}

export async function quizAction(actor: Actor, liveId: string, body: unknown) {
  const raw = obj(body);
  const { session, power, staff } = await access(actor, liveId);
  await settleQuizzes(liveId);
  const quizFor = async (quizId: unknown) => (await prisma.liveQuiz.findFirst({ where: { id: id(quizId), liveClassId: liveId }, include: { questions: { orderBy: { position: 'asc' } } } })) ?? fail(404, 'الاختبار غير موجود');

  switch (raw.action) {
    case 'create':
    case 'import': {
      requireHost(power); limit(STAFF_RULE, actor.id);
      const settings = quizSettings(raw);
      let questions: QuizInput[];
      let sourceQuizId: string | null = null;
      if (raw.action === 'import') {
        const source = await prisma.quiz.findFirst({
          where: { id: id(raw.sourceQuizId), type: 'AUTOMATIC', OR: [{ courseId: session.course.id }, { chapter: { courseId: session.course.id } }] },
          select: { id: true, title: true, questions: { select: { text: true, options: true, correctAnswer: true, points: true }, orderBy: { createdAt: 'asc' } } },
        });
        if (!source || !source.questions.length) return fail(404, 'اختبار الكورس غير موجود');
        // A copy: the course quiz, its attempts and certificates are never touched.
        questions = parseQuestions(source.questions.slice(0, MAX_QUIZ_QUESTIONS).map(q => {
          let options: unknown = [];
          try { options = JSON.parse(q.options); } catch { /* refused below */ }
          return { text: q.text, kind: 'single', options, correct: q.correctAnswer, points: q.points || 1 };
        }));
        sourceQuizId = source.id;
        raw.title = raw.title ?? source.title;
      } else questions = parseQuestions(raw.questions);
      const quiz = await prisma.liveQuiz.create({ data: {
        liveClassId: liveId, createdBy: actor.id, title: text(raw.title, 200, 'عنوان الاختبار'), ...settings, sourceQuizId,
        questions: { create: questions.map((q, position) => ({ ...q, position })) },
      } });
      await audit(liveId, actor.id, `quiz.${raw.action}`, { quizId: quiz.id, questions: questions.length, sourceQuizId });
      return { quizId: quiz.id };
    }
    case 'open': {
      requireHost(power); requireLive(session.status); limit(STAFF_RULE, actor.id);
      const now = new Date();
      const quiz = await quizFor(raw.quizId);
      const result = await prisma.liveQuiz.updateMany({ where: { id: quiz.id, status: 'draft' },
        data: { status: 'open', openedAt: now, endsAt: new Date(now.getTime() + quiz.durationSec * 1000) } });
      if (!result.count) fail(409, 'لا يمكن فتح هذا الاختبار مرة أخرى');
      await audit(liveId, actor.id, 'quiz.open', { quizId: quiz.id });
      await markRecording(liveId, 'quiz', quiz.id, quiz.title);
      await notifyActivity(liveId, 'quiz');
      return { opened: true };
    }
    case 'close': {
      requireHost(power); limit(STAFF_RULE, actor.id);
      const result = await prisma.liveQuiz.updateMany({ where: { id: id(raw.quizId), liveClassId: liveId, status: 'open' }, data: { status: 'closed', closedAt: new Date() } });
      if (!result.count) fail(409, 'الاختبار ليس مفتوحاً');
      await settleQuizzes(liveId);
      await audit(liveId, actor.id, 'quiz.close', { quizId: raw.quizId });
      await notifyActivity(liveId, 'quiz');
      return { closed: true };
    }
    case 'start':
    case 'answer':
    case 'submit': {
      if (staff) fail(403, 'الاختبار للطلاب');
      requireLive(session.status); limit(ANSWER_RULE, actor.id);
      const quiz = await quizFor(raw.quizId);
      return prisma.$transaction(async tx => {
        // One lock per (quiz, student): concurrent start / answer / submit requests are serialised.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${quiz.id}:${actor.id}`}))`;
        const now = new Date();
        const attempts = await tx.liveQuizAttempt.findMany({ where: { quizId: quiz.id, userId: actor.id }, orderBy: { attemptNo: 'desc' } });
        const current = attempts.find(a => !a.submittedAt);
        const live = quiz.status === 'open' && !!quiz.endsAt && quiz.endsAt > now;
        if (raw.action === 'start') {
          if (current) return { attemptNo: current.attemptNo, deadline: current.deadline, resumed: true };
          if (!live) fail(409, 'الاختبار غير مفتوح');
          if (attempts.length >= quiz.maxAttempts) fail(409, `استنفدت عدد المحاولات (${quiz.maxAttempts})`);
          const deadline = new Date(Math.min(now.getTime() + quiz.durationSec * 1000, quiz.endsAt!.getTime()));
          const created = await tx.liveQuizAttempt.create({ data: { quizId: quiz.id, userId: actor.id, attemptNo: attempts.length + 1, deadline } });
          return { attemptNo: created.attemptNo, deadline: created.deadline, resumed: false };
        }
        if (!current) {
          // A retried submit of an attempt already finished returns its stored result.
          if (raw.action === 'submit' && attempts[0]) return { submitted: true, duplicate: true, ...studentResult(quiz, attempts[0]) };
          return fail(409, 'ابدأ الاختبار أولاً');
        }
        // Server clock only: an answer after the deadline (plus a short network grace) is refused.
        if (now.getTime() > current.deadline.getTime() + SUBMIT_GRACE_MS || quiz.status !== 'open') fail(409, 'انتهى وقت الاختبار');
        const answers = { ...(current.answers as Record<string, number>) };
        if (raw.action === 'answer') {
          const question = quiz.questions.find(q => q.id === raw.questionId) ?? fail(400, 'السؤال غير موجود في هذا الاختبار');
          const choice = Number(raw.choice);
          if (!Number.isInteger(choice) || choice < 0 || choice >= (question.options as string[]).length) fail(400, 'اختيار غير صالح');
          answers[question.id] = choice;
          await tx.liveQuizAttempt.update({ where: { id: current.id }, data: { answers } });
          return { saved: true, answered: Object.keys(answers).length };
        }
        // Submitted scores, totals or "correct" flags in the body are ignored: grading uses the stored key.
        const { score, total } = grade(quiz.questions, answers);
        const done = await tx.liveQuizAttempt.update({ where: { id: current.id }, data: { submittedAt: now, score, total } });
        return { submitted: true, duplicate: false, ...studentResult(quiz, done) };
      });
    }
  }
  return fail(400, 'إجراء غير معروف');
}

function studentResult(quiz: { showResults: string }, attempt: { score: number | null; total: number | null }) {
  return quiz.showResults === 'none' ? { score: null, total: null } : { score: attempt.score, total: attempt.total };
}

async function quizzesView(liveId: string, actorId: string, staff: boolean) {
  const quizzes = await prisma.liveQuiz.findMany({
    where: { liveClassId: liveId, ...(staff ? {} : { status: { in: ['open', 'closed'] } }) },
    orderBy: { createdAt: 'desc' }, take: 10, include: { questions: { orderBy: { position: 'asc' } } },
  });
  if (!quizzes.length) return [];
  const attempts = await prisma.liveQuizAttempt.findMany({
    where: { quizId: { in: quizzes.map(q => q.id) }, ...(staff ? {} : { userId: actorId }) }, orderBy: { attemptNo: 'asc' },
  });
  const names = staff ? new Map((await prisma.user.findMany({ where: { id: { in: [...new Set(attempts.map(a => a.userId))] } }, select: { id: true, name: true } })).map(u => [u.id, u.name])) : null;
  return quizzes.map(q => {
    const reveal = staff || (q.status === 'closed' && q.showResults === 'full');
    const mine = attempts.filter(a => a.quizId === q.id);
    return {
      id: q.id, title: q.title, status: q.status, durationSec: q.durationSec, maxAttempts: q.maxAttempts, showResults: q.showResults,
      openedAt: q.openedAt, endsAt: q.endsAt, sourceQuizId: staff ? q.sourceQuizId : undefined,
      totalPoints: q.questions.reduce((s, x) => s + x.points, 0),
      // The correct option is sent only to staff, or to students once the quiz is closed and revealed.
      questions: q.questions.map(x => ({ id: x.id, text: x.text, kind: x.kind, options: x.options as string[], points: x.points, ...(reveal ? { correct: x.correct } : {}) })),
      ...(staff
        ? { progress: mine.map(a => ({ userId: a.userId, name: names?.get(a.userId) ?? '', attemptNo: a.attemptNo, answered: Object.keys(a.answers as object).length,
          submitted: !!a.submittedAt, autoSubmitted: a.autoSubmitted, score: a.score, total: a.total, deadline: a.deadline })) }
        : { attempts: mine.map(a => ({ attemptNo: a.attemptNo, deadline: a.deadline, submitted: !!a.submittedAt, answers: a.answers as Record<string, number>,
          ...(a.submittedAt ? studentResult(q, a) : { score: null, total: null }) })) }),
    };
  });
}

// ================================================================ Q&A

export async function questionAction(actor: Actor, liveId: string, body: unknown) {
  const raw = obj(body);
  const { session, power, staff } = await access(actor, liveId);
  const find = async () => (await prisma.liveQuestion.findFirst({ where: { id: id(raw.questionId), liveClassId: liveId } })) ?? fail(404, 'السؤال غير موجود');
  switch (raw.action) {
    case 'ask': {
      requireLive(session.status); limit(ASK_RULE, actor.id);
      const key = clientId(raw.clientId);
      const value = text(raw.text, 500, 'السؤال');
      try {
        const q = await prisma.liveQuestion.create({ data: { liveClassId: liveId, userId: actor.id, clientId: key, text: value } });
        await notifyActivity(liveId, 'qa');
        await markRecording(liveId, 'question', q.id, null);
        return { questionId: q.id, duplicate: false };
      } catch (error) {
        if ((error as { code?: string }).code !== 'P2002') throw error;
        const q = await prisma.liveQuestion.findUniqueOrThrow({ where: { liveClassId_userId_clientId: { liveClassId: liveId, userId: actor.id, clientId: key } } });
        return { questionId: q.id, duplicate: true };
      }
    }
    case 'vote':
    case 'unvote': {
      requireLive(session.status); limit(QA_VOTE_RULE, actor.id);
      const q = await find();
      if (q.hidden) fail(409, 'السؤال مخفي');
      if (q.userId === actor.id) fail(409, 'لا يمكنك التصويت لسؤالك');
      if (raw.action === 'vote') await prisma.liveQuestionVote.upsert({ where: { questionId_userId: { questionId: q.id, userId: actor.id } }, update: {}, create: { questionId: q.id, userId: actor.id } });
      else await prisma.liveQuestionVote.deleteMany({ where: { questionId: q.id, userId: actor.id } });
      await notifyActivitySoon(liveId, 'qa');
      return { voted: raw.action === 'vote' };
    }
    case 'pin':
    case 'unpin':
    case 'answered':
    case 'unanswered':
    case 'hide':
    case 'unhide': {
      if (!staff) fail(403, 'إدارة الأسئلة للمدرّب والمساعد');
      limit(STAFF_RULE, actor.id);
      const q = await find();
      if (raw.action === 'pin') {
        if (q.hidden) fail(409, 'لا يمكن تثبيت سؤال مخفي');
        await prisma.$transaction([
          prisma.liveQuestion.updateMany({ where: { liveClassId: liveId, pinned: true }, data: { pinned: false } }),
          prisma.liveQuestion.update({ where: { id: q.id }, data: { pinned: true } }),
        ]);
      } else if (raw.action === 'unpin') await prisma.liveQuestion.update({ where: { id: q.id }, data: { pinned: false } });
      else if (raw.action === 'answered' || raw.action === 'unanswered') await prisma.liveQuestion.update({ where: { id: q.id }, data: { answered: raw.action === 'answered' } });
      else if (raw.action === 'hide') {
        const reason = raw.reason === 'duplicate' || raw.reason === 'inappropriate' ? raw.reason : fail(400, 'سبب الإخفاء غير صالح');
        await prisma.liveQuestion.update({ where: { id: q.id }, data: { hidden: true, pinned: false, hiddenReason: reason, hiddenByRole: power } });
      } else {
        // An assistant never reverses a host's moderation decision.
        if (power === 'assistant' && q.hiddenByRole === 'host') fail(403, 'قرار المدرّب لا يغيّره المساعد');
        await prisma.liveQuestion.update({ where: { id: q.id }, data: { hidden: false, hiddenReason: null, hiddenByRole: null } });
      }
      await audit(liveId, actor.id, `qa.${raw.action}`, { questionId: q.id }, q.userId);
      await notifyActivity(liveId, 'qa');
      return { ok: true };
    }
  }
  return fail(400, 'إجراء غير معروف');
}

async function questionsView(liveId: string, actorId: string, staff: boolean) {
  const rows = await prisma.liveQuestion.findMany({
    // Hidden questions are visible to staff, and to their author (marked hidden), never to other students.
    where: { liveClassId: liveId, ...(staff ? {} : { OR: [{ hidden: false }, { userId: actorId }] }) },
    orderBy: { createdAt: 'desc' }, take: 300,
    include: { _count: { select: { votes: true } }, votes: { where: { userId: actorId }, select: { id: true } } },
  });
  const names = new Map((await prisma.user.findMany({ where: { id: { in: [...new Set(rows.map(r => r.userId))] } }, select: { id: true, name: true } })).map(u => [u.id, u.name]));
  return rows.map(r => ({
    id: r.id, text: r.text, author: names.get(r.userId) || 'طالب', mine: r.userId === actorId, votes: r._count.votes, myVote: r.votes.length > 0,
    pinned: r.pinned, answered: r.answered, hidden: r.hidden, hiddenReason: staff || r.userId === actorId ? r.hiddenReason : null, createdAt: r.createdAt,
  }));
}

// ================================================================ read

/** Everything a participant needs to restore the activity panel after a refresh or reconnect. */
const SETTLE_EVERY_MS = 1500;
const lastSettle = new Map<string, number>();
/**
 * Closing expired polls/quizzes and auto-submitting overdue attempts is housekeeping for what is DISPLAYED:
 * every vote and answer is checked against the server clock inside its own transaction, so nothing late is
 * ever accepted. Reads therefore settle at most every 1.5 s per class instead of on every student's poll.
 */
async function settleSoon(liveId: string) {
  const t = Date.now();
  if (t - (lastSettle.get(liveId) ?? 0) < SETTLE_EVERY_MS) return;
  lastSettle.set(liveId, t);
  if (lastSettle.size > 2000) lastSettle.delete(lastSettle.keys().next().value as string);
  await Promise.all([closeExpiredPolls(liveId), settleQuizzes(liveId)]);
}

export async function readActivity(actor: Actor, liveId: string) {
  const { power, staff, session } = await access(actor, liveId);
  await settleSoon(liveId);
  const [polls, quizzes, questions] = await Promise.all([pollsView(liveId, actor.id, staff), quizzesView(liveId, actor.id, staff), questionsView(liveId, actor.id, staff)]);
  return { serverNow: new Date(), power, status: session.status, polls, quizzes, questions };
}
