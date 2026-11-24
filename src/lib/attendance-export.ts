import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { PDFDocument } from 'pdf-lib';
import { STATUS_LABEL, formatAt, formatDuration, toCsv, type AttendanceStatus } from '@/lib/attendance-model';
import {
  AttendanceError, breakoutAnalytics, classAttendance, courseAttendance, studentInCourse,
} from '@/lib/live-attendance';

/**
 * Attendance reports as tables → CSV (formula-safe, UTF-8 BOM for Arabic in Excel) or PDF.
 * The PDF reuses the certificate approach: text is shaped by the system text engine (Arabic joining and
 * right-to-left order) with the bundled Amiri font, drawn on page images and wrapped by pdf-lib — no new
 * dependency. Times are stored in UTC and printed in the time zone the viewer asked for.
 */

type Actor = { id: string; role?: string | null };
export type Table = { title: string; subtitle: string; head: string[]; rows: (string | number)[][] };
const label = (s: string) => STATUS_LABEL[s as AttendanceStatus] ?? s;
const EVENT_LABEL: Record<string, string> = {
  opened: 'فتح المجموعات', closing: 'بدء الإغلاق', closed: 'إغلاق', timer: 'تعديل المؤقت', timer_expired: 'انتهاء الوقت', assign: 'نقل', returned: 'عودة للفصل',
  rejoined: 'عودة للمجموعة', evicted: 'إخراج', help: 'طلب مساعدة', enforce_removal: 'رفض دخول', redistribute: 'إعادة توزيع', open_failed: 'تعذّر الفتح', room_retry: 'إعادة محاولة', settings: 'إعدادات',
};

export async function buildTable(actor: Actor, type: string, id: string, userId: string | null, tz: string): Promise<Table> {
  const at = (v: Date | string | null | undefined) => formatAt(v ? new Date(v).getTime() : null, tz);
  if (type === 'class' || type === 'activity') {
    const r = await classAttendance(actor, id);
    const sub = `${r.liveClass.courseTitle} — ${at(r.liveClass.startedAt)} — المدة ${formatDuration(r.durationSec)} — ${tz}`;
    if (type === 'activity') return { title: `التفاعل والاختبارات: ${r.liveClass.title}`, subtitle: sub,
      head: ['الطالب', 'استطلاعات', 'اختبارات', 'النتائج', 'أسئلة', 'تصويت Q&A', 'طلبات مساعدة'],
      rows: r.rows.map(x => [x.name, x.polls, x.quizzes.length, x.quizzes.map(q => `${q.title}: ${q.score ?? '-'}/${q.total ?? '-'}`).join(' | '), x.questions, x.qaVotes, x.help]) };
    return { title: `تقرير حضور: ${r.liveClass.title}`, subtitle: sub,
      head: ['الطالب', 'الحالة', 'النسبة %', 'أول دخول', 'آخر خروج', 'مدة الحضور', 'الفصل', 'المجموعات', 'انقطاع', 'تقديري', 'غير مثبت'],
      rows: r.rows.map(x => [x.name, `${label(x.status)}${x.provisional ? ' (مؤقت)' : ''}${x.corrected ? ' (معدّل)' : ''}`, x.percent, at(x.firstJoinAt), x.connected ? 'متصل' : at(x.lastLeaveAt),
        formatDuration(x.totalSec), formatDuration(x.mainSec), formatDuration(x.breakoutSec), x.disconnects, x.estimatedSec ? formatDuration(x.estimatedSec) : '', x.unknownSec ? formatDuration(x.unknownSec) : '']) };
  }
  if (type === 'groups') {
    const r = await classAttendance(actor, id); // host check + title
    const sessions = await breakoutAnalytics(id);
    const rows: (string | number)[][] = [];
    sessions.forEach((s, i) => {
      for (const room of s.rooms) for (const m of room.members) rows.push([`نشاط ${i + 1}`, room.name, m.name, m.assigned ? 'نعم' : 'لا', formatDuration(m.sec), room.help, s.completed ? 'اكتمل' : s.earlyClose ? 'أُغلق مبكراً' : s.status]);
      for (const e of s.events) rows.push([`نشاط ${i + 1}`, e.to ?? e.from ?? '', e.user ?? '', EVENT_LABEL[e.type] ?? e.type, at(e.at), '', '']);
    });
    return { title: `مشاركة المجموعات: ${r.liveClass.title}`, subtitle: `${r.liveClass.courseTitle} — ${tz}`, head: ['النشاط', 'المجموعة', 'الطالب', 'معيّن / حدث', 'المدة / الوقت', 'طلبات مساعدة', 'الحالة'], rows };
  }
  if (type === 'course') {
    const r = await courseAttendance(actor, id);
    return { title: `تقرير الكورس: ${r.course.title}`, subtitle: `${r.classes.length} حصة — ${tz}`,
      head: ['الطالب', 'الحصص', 'حضر', 'مجموع المدة', 'متوسط النسبة %', ...Object.values(STATUS_LABEL)],
      rows: r.students.map(s => [s.name, s.classes, s.attended, formatDuration(s.totalSec), s.averagePercent, ...Object.keys(STATUS_LABEL).map(k => s.statuses[k] ?? 0)]) };
  }
  if (type === 'student') {
    if (!userId) throw new AttendanceError(400, 'الطالب غير محدد');
    const r = await studentInCourse(actor, id, userId);
    return { title: 'تقرير الطالب', subtitle: tz, head: ['الحصة', 'التاريخ', 'الحالة', 'النسبة %', 'المدة', 'استطلاعات', 'اختبارات', 'أسئلة', 'مساعدة'],
      rows: r.classes.map(c => [c.title, at(c.date), label(c.attendance.status), c.attendance.percent, formatDuration(c.attendance.totalSec), c.participation.polls, c.participation.quizzes, c.participation.questions, c.participation.help]) };
  }
  throw new AttendanceError(400, 'نوع التقرير غير معروف');
}

export const tableCsv = (t: Table) => toCsv([[t.title], [t.subtitle], [], t.head, ...t.rows]);

// ---------- PDF ----------
const FONT = path.join(process.cwd(), 'public', 'fonts', 'Amiri-Bold.ttf');
const W = 1684; const H = 1190; const M = 60; // A4 landscape at 144 dpi
const ROW = 40; const PER_PAGE = 24;
const esc = (s: string) => s.replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c] as string));

async function text(value: string, size: number, color: string, maxWidth: number) {
  const clean = value.replace(/\s+/g, ' ').trim().slice(0, 90);
  // Dates/times/numbers inside right-to-left text keep their own left-to-right order (as on certificates).
  const marked = clean.replace(/\d[\d\-:./ ]*\d/g, run => `\u200E${run}\u200E`);
  if (!clean) return null;
  const { data, info } = await sharp({ text: { text: `<span foreground="${color}">${esc(marked)}</span>`, font: `Amiri Bold ${size}`, fontfile: FONT, rgba: true, dpi: 72, width: maxWidth, align: 'right' } })
    .png().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

export async function tablePdf(t: Table) {
  if (!fs.existsSync(FONT)) throw new Error('report font missing');
  const pdf = await PDFDocument.create();
  pdf.setTitle(t.title);
  const cols = t.head.length;
  const colW = Math.floor((W - 2 * M) / cols);
  const pages = Math.max(1, Math.ceil(t.rows.length / PER_PAGE));
  for (let p = 0; p < pages; p++) {
    const layers: { input: Buffer; left: number; top: number }[] = [];
    const put = async (value: string, size: number, color: string, right: number, top: number, width: number) => {
      const img = await text(value, size, color, width);
      if (img) layers.push({ input: img.data, left: Math.max(0, right - img.width), top });
    };
    await put(t.title, 34, '#2B2B2B', W - M, M, W - 2 * M);
    await put(`${t.subtitle} — صفحة ${p + 1} من ${pages}`, 20, '#8A6D2F', W - M, M + 52, W - 2 * M);
    const top = M + 110;
    layers.push({ input: Buffer.from(`<svg width="${W - 2 * M}" height="${ROW}"><rect width="100%" height="100%" fill="#2B2B2B"/></svg>`), left: M, top });
    // Right-to-left columns: the first column is the rightmost.
    for (let c = 0; c < cols; c++) await put(t.head[c], 20, '#F7F3EA', W - M - c * colW - 8, top + 6, colW - 16);
    const slice = t.rows.slice(p * PER_PAGE, (p + 1) * PER_PAGE);
    for (let r = 0; r < slice.length; r++) {
      const y = top + ROW * (r + 1);
      if (r % 2) layers.push({ input: Buffer.from(`<svg width="${W - 2 * M}" height="${ROW}"><rect width="100%" height="100%" fill="#F3ECDD"/></svg>`), left: M, top: y });
      for (let c = 0; c < cols; c++) await put(String(slice[r][c] ?? ''), 18, '#2B2B2B', W - M - c * colW - 8, y + 8, colW - 16);
    }
    const png = await sharp({ create: { width: W, height: H, channels: 3, background: '#FFFFFF' } }).composite(layers).png().toBuffer();
    const image = await pdf.embedPng(png);
    const page = pdf.addPage([842, 595]);
    page.drawImage(image, { x: 0, y: 0, width: 842, height: 595 });
  }
  return Buffer.from(await pdf.save());
}
