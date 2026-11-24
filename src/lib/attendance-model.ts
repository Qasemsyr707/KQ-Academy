/**
 * KQ Classroom Pro — attendance arithmetic (pure, no I/O; unit-tested).
 *
 * Input: connection facts recorded by the server (LiveKit webhooks, reconciliation, class end), each with
 * a server-side timestamp. The student's device clock is never used.
 * Output: per-room presence intervals, a summary (union of intervals, so a move between rooms or a second
 * window never counts twice) and a status under the instructor's policy.
 */

export type AttendanceKind = 'join' | 'leave' | 'abort' | 'room_finished' | 'class_ended' | 'seen' | 'missing';
export type AttendanceFact = { kind: AttendanceKind; scope: string; sid?: string | null; at: number };
export type Interval = { scope: string; start: number; end: number | null; endReason: string | null; certainty: Certainty };
/** confirmed: proven by join/leave; estimated: proven only by reconciliation; unknown: no proof either way. */
export type Certainty = 'confirmed' | 'estimated' | 'unknown';

export const STATUSES = ['present', 'late', 'partial', 'absent', 'left_early', 'needs_review'] as const;
export type AttendanceStatus = (typeof STATUSES)[number];
export const STATUS_LABEL: Record<AttendanceStatus, string> = {
  present: 'حاضر', late: 'متأخر', partial: 'حضور جزئي', absent: 'غائب', left_early: 'خرج مبكراً', needs_review: 'يحتاج مراجعة',
};

export type Policy = {
  minPercent: number | null; absentBelowPercent: number | null; lateAfterSec: number | null; earlyLeaveSec: number | null; graceSec: number;
};
/** No thresholds: only "attended" vs "absent" are decided; nothing is assumed for the instructor. */
export const NO_POLICY: Policy = { minPercent: null, absentBelowPercent: null, lateAfterSec: null, earlyLeaveSec: null, graceSec: 20 };
export const MAX_GRACE_SEC = 120;

// Same instant: closings first, then openings, then evidence; the class end always last.
const ORDER: Record<AttendanceKind, number> = { missing: 0, leave: 1, abort: 1, room_finished: 2, join: 3, seen: 4, class_ended: 5 };

/**
 * Replays the facts in server-time order. Rules:
 * - join opens an interval in its room; a join with another participant sid in the same room (second
 *   window / reconnect) closes the older one at that instant ("replaced") — never two open at once;
 * - a duplicate join (same sid, already open) is ignored, so redelivered webhooks change nothing;
 * - leave/abort close only the interval of the same sid, so a late "left" from an old window cannot end
 *   the new one; a leave with nothing open is ignored;
 * - reconciliation: "seen" proves presence at that instant (opens an ESTIMATED interval from there if the
 *   join was lost);
 * - only leave / abort / a replacing join prove when a connection ended. room_finished, class_ended and
 *   reconciliation's "missing" close an interval WITHOUT proof: presence is kept up to the last proven
 *   instant (the join or the last "seen") and the rest becomes an UNKNOWN interval — never attendance.
 *   The class ending is not evidence that the student stayed until the end.
 */
export function buildIntervals(facts: AttendanceFact[]): Interval[] {
  const sorted = [...facts].sort((a, b) => a.at - b.at || ORDER[a.kind] - ORDER[b.kind]);
  const open = new Map<string, Interval & { sid: string | null; evidence: number }>();
  const done: Interval[] = [];
  const close = (scope: string, at: number, reason: string) => {
    const cur = open.get(scope);
    if (!cur) return;
    open.delete(scope);
    done.push({ scope, start: cur.start, end: Math.max(cur.start, at), endReason: reason, certainty: cur.certainty });
  };
  /** Closes without proof of the end: proven part up to the last evidence, the remainder unknown. */
  const closeUnproven = (scope: string, at: number, reason: string) => {
    const cur = open.get(scope);
    if (!cur) return;
    open.delete(scope);
    const proven = Math.max(cur.start, Math.min(cur.evidence, at));
    if (proven > cur.start) done.push({ scope, start: cur.start, end: proven, endReason: 'last_proof', certainty: cur.certainty });
    if (at > proven) done.push({ scope, start: proven, end: at, endReason: reason, certainty: 'unknown' });
  };
  let ended = false;
  for (const f of sorted) {
    if (ended) break; // nothing after the class end counts
    const cur = open.get(f.scope);
    switch (f.kind) {
      case 'join':
        if (cur && (cur.sid === (f.sid ?? null) || !f.sid)) { cur.evidence = Math.max(cur.evidence, f.at); break; }
        if (cur) close(f.scope, f.at, 'replaced');
        open.set(f.scope, { scope: f.scope, start: f.at, end: null, endReason: null, certainty: 'confirmed', sid: f.sid ?? null, evidence: f.at });
        break;
      case 'leave': case 'abort':
        if (cur && (!f.sid || !cur.sid || cur.sid === f.sid)) close(f.scope, f.at, f.kind);
        break;
      case 'room_finished': closeUnproven(f.scope, f.at, 'room_finished'); break;
      case 'seen':
        if (cur) cur.evidence = Math.max(cur.evidence, f.at);
        else open.set(f.scope, { scope: f.scope, start: f.at, end: null, endReason: null, certainty: 'estimated', sid: f.sid ?? null, evidence: f.at });
        break;
      case 'missing':
        closeUnproven(f.scope, f.at, 'missing');
        break;
      case 'class_ended':
        for (const scope of [...open.keys()]) closeUnproven(scope, f.at, 'class_ended');
        ended = true;
        break;
    }
  }
  for (const cur of open.values()) done.push({ scope: cur.scope, start: cur.start, end: null, endReason: null, certainty: cur.certainty });
  return done.sort((a, b) => a.start - b.start);
}

type Seg = { start: number; end: number; firstScope: string; lastScope: string };

/** Union of [start, end) ranges; returns non-overlapping segments in order. */
function union(ranges: { start: number; end: number; scope: string }[]): Seg[] {
  const sorted = ranges.filter(r => r.end > r.start).sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Seg[] = [];
  for (const r of sorted) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end) {
      if (r.end >= last.end) { last.end = r.end; last.lastScope = r.scope; }
    } else out.push({ start: r.start, end: r.end, firstScope: r.scope, lastScope: r.scope });
  }
  return out;
}
const total = (segs: Seg[]) => segs.reduce((s, x) => s + (x.end - x.start), 0);

export type Window = { start: number | null; end: number | null };
export type Summary = {
  firstJoinAt: number | null; lastLeaveAt: number | null; connected: boolean;
  totalSec: number; mainSec: number; breakoutSec: number; bridgedSec: number; estimatedSec: number; unknownSec: number;
  disconnects: number; reconnects: number; rooms: { scope: string; sec: number }[];
};

/**
 * Attendance time = union of all intervals clipped to the class window (started → ended, or now while
 * live). Gaps between connections up to `graceSec` are bridged (counted, and reported as bridged):
 * a gap where the room changed is a move, any other gap is a disconnect + reconnect.
 */
export function summarize(intervals: Interval[], window: Window, graceSec: number, now: number): Summary {
  const grace = Math.max(0, Math.min(MAX_GRACE_SEC, graceSec)) * 1000;
  const lo = window.start ?? -Infinity;
  const hi = window.end ?? now;
  const clip = (iv: Interval) => ({ start: Math.max(iv.start, lo), end: Math.min(iv.end ?? hi, hi), scope: iv.scope });
  // Unknown time is reported separately and is never attendance.
  const unknownIv = intervals.filter(i => i.certainty === 'unknown');
  intervals = intervals.filter(i => i.certainty !== 'unknown');
  const all = intervals.map(clip);
  const segs = union(all);
  let bridged = 0; let disconnects = 0; let reconnects = 0;
  for (let i = 1; i < segs.length; i++) {
    const gap = segs[i].start - segs[i - 1].end;
    const move = gap <= grace && segs[i].firstScope !== segs[i - 1].lastScope;
    if (gap <= grace) bridged += gap;
    if (!move) { disconnects++; reconnects++; }
  }
  const last = [...intervals].sort((a, b) => (a.end ?? Infinity) - (b.end ?? Infinity)).pop();
  if (last && last.end !== null && last.endReason === 'abort') disconnects++; // dropped and never came back
  const confirmed = total(union(intervals.filter(i => i.certainty === 'confirmed').map(clip)));
  const sum = total(segs);
  const byScope = new Map<string, number>();
  for (const scope of new Set(intervals.map(i => i.scope))) byScope.set(scope, total(union(all.filter(r => r.scope === scope))));
  const connected = window.end === null && intervals.some(i => i.end === null);
  // The last PROVEN leave or proof of presence; an unproven end is never shown as an exit time.
  const ends = intervals.map(i => i.end).filter((e): e is number => e !== null);
  const sec = (ms: number) => Math.round(ms / 1000);
  const unknown = Math.max(0, total(union([...all, ...unknownIv.map(clip)])) - sum);
  return {
    firstJoinAt: intervals.length ? Math.min(...intervals.map(i => i.start)) : null,
    lastLeaveAt: connected || !ends.length ? null : Math.max(...ends),
    connected,
    totalSec: sec(sum + bridged), mainSec: sec(byScope.get('main') ?? 0),
    breakoutSec: sec(total(union(all.filter(r => r.scope !== 'main')))), bridgedSec: sec(bridged),
    estimatedSec: sec(Math.max(0, sum - confirmed)), unknownSec: sec(unknown), disconnects, reconnects,
    rooms: [...byScope].map(([scope, ms]) => ({ scope, sec: sec(ms) })),
  };
}

export function durationSec(window: Window, now: number) {
  if (window.start === null) return 0;
  return Math.max(0, Math.round(((window.end ?? now) - window.start) / 1000));
}

function decide(attended: number, s: Pick<Summary, 'firstJoinAt' | 'lastLeaveAt'>, p: Policy, window: Window, now: number): AttendanceStatus {
  if (attended <= 0) return 'absent';
  const d = durationSec(window, now);
  const pct = d > 0 ? (attended / d) * 100 : 100;
  if (p.absentBelowPercent !== null && pct < p.absentBelowPercent) return 'absent';
  if (p.minPercent !== null && pct < p.minPercent) return 'partial';
  if (p.lateAfterSec !== null && window.start !== null && s.firstJoinAt !== null && (s.firstJoinAt - window.start) / 1000 > p.lateAfterSec) return 'late';
  if (p.earlyLeaveSec !== null && window.end !== null && s.lastLeaveAt !== null && (window.end - s.lastLeaveAt) / 1000 > p.earlyLeaveSec) return 'left_early';
  return 'present';
}

/**
 * Status under a policy. When estimated time (reconciliation only) or unknown time (an end that was never
 * proven) could change the outcome, the result is "needs_review" instead of a guess.
 */
export function classify(s: Summary, p: Policy, window: Window, now: number): { status: AttendanceStatus; percent: number } {
  const d = durationSec(window, now);
  const percent = d > 0 ? Math.min(100, Math.round((s.totalSec / d) * 1000) / 10) : 0;
  const withAll = decide(s.totalSec, s, p, window, now);
  const confirmedOnly = decide(s.totalSec - s.estimatedSec, s, p, window, now);
  const ifStayed = decide(s.totalSec + (s.unknownSec ?? 0), s, p, window, now);
  return { status: withAll === confirmedOnly && withAll === ifStayed ? withAll : 'needs_review', percent };
}

/** Validates an instructor's policy input; null fields mean "not used". */
export function parsePolicy(raw: unknown): Policy | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const opt = (v: unknown, min: number, max: number) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
  };
  const p = {
    minPercent: opt(r.minPercent, 1, 100), absentBelowPercent: opt(r.absentBelowPercent, 1, 100),
    lateAfterSec: opt(r.lateAfterSec, 0, 6 * 3600), earlyLeaveSec: opt(r.earlyLeaveSec, 0, 6 * 3600),
    graceSec: opt(r.graceSec ?? 20, 0, MAX_GRACE_SEC),
  };
  if (Object.values(p).some(v => v === undefined) || p.graceSec === null) return null;
  if (p.minPercent != null && p.absentBelowPercent != null && p.absentBelowPercent > p.minPercent) return null;
  return p as Policy;
}

/** CSV cell: quoted, and text a spreadsheet would run as a formula is neutralised. */
export function csvCell(value: unknown) {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}
export const toCsv = (rows: unknown[][]) => `﻿${rows.map(r => r.map(csvCell).join(',')).join('\r\n')}\r\n`;

/** A time zone the runtime knows, or UTC. */
export function safeZone(tz: unknown) {
  if (typeof tz !== 'string' || tz.length > 64) return 'UTC';
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return tz; } catch { return 'UTC'; }
}
/** "YYYY-MM-DD HH:mm" (24 h, Latin digits) in the given zone; stored values are always UTC. */
export function formatAt(ms: number | Date | null | undefined, tz: string) {
  if (ms === null || ms === undefined) return '';
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: safeZone(tz), year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms));
  const g = (t: string) => parts.find(p => p.type === t)?.value ?? '';
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}`;
}
export function formatDuration(sec: number) {
  const h = Math.floor(sec / 3600); const m = Math.floor((sec % 3600) / 60); const s = sec % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}
