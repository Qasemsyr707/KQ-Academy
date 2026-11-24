/**
 * KQ Classroom Pro — lecture text processing (pure, no I/O; unit-tested).
 * Arabic normalisation for search, merging of overlapping transcription chunks, transcript validation,
 * index chunks, subtitle export, and the citation checks that every generated item must pass:
 * a claim survives only if it points at segments that really exist in the transcript it came from.
 */

export type Segment = { position: number; startMs: number; endMs: number; text: string };
export type RawSegment = { startMs: number; endMs: number; text: string };

// ---------- Arabic normalisation ----------
const DIACRITICS = /[ؐ-ًؚ-ٰٟۖ-ۭ]/g;
/**
 * For search only (the displayed text is never changed): strips diacritics and tatweel, unifies alef,
 * ya and ta-marbuta forms, lower-cases Latin. Latin technical terms (Next.js, API, LiveKit) keep their
 * characters, so "next.js" still matches "Next.js".
 */
export function normalizeArabic(s: string) {
  return s.normalize('NFKC').replace(DIACRITICS, '').replace(/ـ/g, '')
    .replace(/[آأإٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/[ؤ]/g, 'و').replace(/[ئ]/g, 'ي')
    .toLowerCase().replace(/[«»"'“”()[\]{}؟?!،,؛;:]/g, ' ').replace(/\s+/g, ' ').trim()
    // Arabic definite article / "and the" on longer words, so «المكون» and «مكون» meet (Latin untouched);
    // a sentence-final dot is dropped but "next.js" keeps its inner dot.
    .split(' ').map(w => w.replace(/\.+$/, '')).filter(Boolean).map(w => (/^(وال|بال|فال|كال)[ء-ي]{3,}$/.test(w) ? w.slice(3) : /^ال[ء-ي]{3,}$/.test(w) ? w.slice(2) : w)).join(' ');
}

/** Query words for PostgreSQL websearch_to_tsquery (OR-ed); quotes and operators are removed. */
export function searchTerms(q: string) {
  const words = normalizeArabic(q).replace(/["'()|&!:<>*\\-]/g, ' ').split(' ').filter(w => w.length >= 2).slice(0, 12);
  return [...new Set(words)];
}

// ---------- transcription chunks ----------
const key = (s: string) => normalizeArabic(s).replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Joins chunk results (each relative to its chunk) into one ordered, non-overlapping list on the original
 * timeline. Chunks overlap by a few seconds so no word is cut; a sentence heard twice at a boundary is
 * kept once (same normalised text within the overlap window).
 */
export function mergeChunks(chunks: { offsetMs: number; segments: RawSegment[] }[], overlapMs = 10_000): RawSegment[] {
  const out: RawSegment[] = [];
  for (const chunk of [...chunks].sort((a, b) => a.offsetMs - b.offsetMs)) {
    for (const s of [...chunk.segments].sort((a, b) => a.startMs - b.startMs)) {
      const seg = { startMs: Math.round(chunk.offsetMs + s.startMs), endMs: Math.round(chunk.offsetMs + s.endMs), text: s.text.replace(/\s+/g, ' ').trim() };
      if (!seg.text || seg.endMs <= seg.startMs) continue;
      const k = key(seg.text);
      const near = out.filter(o => o.endMs >= seg.startMs - overlapMs);
      if (near.some(o => { const ok = key(o.text); return ok === k || (k.length > 8 && (ok.includes(k) || k.includes(ok))); })) continue; // boundary duplicate
      const last = out[out.length - 1];
      if (last && seg.startMs < last.endMs) seg.startMs = last.endMs; // never overlap
      if (seg.endMs <= seg.startMs) continue;
      out.push(seg);
    }
  }
  return out;
}

/** Keeps the timeline honest: inside the recording, increasing, non-empty. Reports what was fixed. */
export function validateTranscript(segments: RawSegment[], durationMs: number) {
  const problems: string[] = [];
  const kept: Segment[] = [];
  let last = 0;
  for (const s of segments) {
    if (!s.text.trim()) { problems.push('empty'); continue; }
    if (s.startMs < 0 || s.startMs >= durationMs + 1000) { problems.push('outside'); continue; }
    const startMs = Math.max(s.startMs, last);
    const endMs = Math.min(Math.max(s.endMs, startMs + 1), durationMs + 1000);
    if (endMs <= startMs) { problems.push('order'); continue; }
    kept.push({ position: kept.length, startMs, endMs, text: s.text.trim().slice(0, 4000) });
    last = endMs;
  }
  return { segments: kept, problems };
}

/** Index chunks of roughly 45 s / 700 characters, keeping segment boundaries and times. */
export function chunkSegments(segments: Segment[], maxMs = 45_000, maxChars = 700) {
  const out: { segFrom: number; segTo: number; startMs: number; endMs: number; text: string }[] = [];
  let cur: Segment[] = [];
  const flush = () => {
    if (!cur.length) return;
    out.push({ segFrom: cur[0].position, segTo: cur[cur.length - 1].position, startMs: cur[0].startMs, endMs: cur[cur.length - 1].endMs, text: cur.map(s => s.text).join(' ') });
    cur = [];
  };
  for (const s of segments) {
    if (cur.length && (s.endMs - cur[0].startMs > maxMs || cur.reduce((n, x) => n + x.text.length, 0) + s.text.length > maxChars)) flush();
    cur.push(s);
  }
  flush();
  return out;
}

// ---------- export ----------
const pad = (n: number, w = 2) => String(n).padStart(w, '0');
export function clock(ms: number, sep = ',') {
  const t = Math.max(0, Math.round(ms));
  return `${pad(Math.floor(t / 3600000))}:${pad(Math.floor(t / 60000) % 60)}:${pad(Math.floor(t / 1000) % 60)}${sep}${pad(t % 1000, 3)}`;
}
export function mmss(ms: number) {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 3600) ? `${Math.floor(s / 3600)}:` : ''}${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
}
export const toTxt = (segs: Segment[]) => segs.map(s => `[${mmss(s.startMs)}] ${s.text}`).join('\n') + '\n';
export const toSrt = (segs: Segment[]) => segs.map((s, i) => `${i + 1}\n${clock(s.startMs)} --> ${clock(s.endMs)}\n${s.text}\n`).join('\n');
export const toVtt = (segs: Segment[]) => `WEBVTT\n\n${segs.map(s => `${clock(s.startMs, '.')} --> ${clock(s.endMs, '.')}\n${s.text.replace(/-->/g, '→')}\n`).join('\n')}`;

// ---------- sources given to a model ----------
/** Sources are DATA. They are passed as a JSON array inside the user turn, never in the system turn. */
export const sourceRef = (position: number) => `S${position}`;
export function sourcesBlock(segs: Segment[]) {
  return segs.map(s => ({ ref: sourceRef(s.position), time: mmss(s.startMs), text: s.text }));
}
const refPositions = (refs: unknown, valid: Map<number, Segment>) =>
  [...new Set((Array.isArray(refs) ? refs : []).map(r => (typeof r === 'string' ? Number(r.replace(/^S/i, '')) : Number(r))).filter(n => Number.isInteger(n) && valid.has(n)))];

const str = (v: unknown, max = 600) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
type Item = { text: string; refs: number[] };

/** Keeps only items whose refs point at real segments; returns null if nothing verifiable is left. */
function items(list: unknown, valid: Map<number, Segment>, max = 20): Item[] {
  return (Array.isArray(list) ? list : []).slice(0, max)
    .map(x => ({ text: str((x as { text?: unknown })?.text), refs: refPositions((x as { refs?: unknown })?.refs, valid) }))
    .filter(x => x.text && x.refs.length);
}

export type SummaryContent = {
  title: string; description: string; mainIdeas: Item[]; keyPoints: Item[]; terms: { term: string; meaning: string; refs: number[] }[];
  examples: Item[]; review: Item[]; selfCheck: Item[]; dropped: number;
};
export function validateSummary(json: unknown, segs: Segment[]): SummaryContent | null {
  if (!json || typeof json !== 'object') return null;
  const valid = new Map(segs.map(s => [s.position, s]));
  const j = json as Record<string, unknown>;
  const count = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  const terms = (Array.isArray(j.terms) ? j.terms : []).slice(0, 30)
    .map(t => ({ term: str((t as { term?: unknown })?.term, 120), meaning: str((t as { meaning?: unknown })?.meaning), refs: refPositions((t as { refs?: unknown })?.refs, valid) }))
    .filter(t => t.term && t.meaning && t.refs.length);
  const c = { title: str(j.title, 160), description: str(j.description, 800), mainIdeas: items(j.mainIdeas, valid), keyPoints: items(j.keyPoints, valid),
    terms, examples: items(j.examples, valid), review: items(j.review, valid), selfCheck: items(j.selfCheck, valid) };
  const kept = c.mainIdeas.length + c.keyPoints.length + c.terms.length + c.examples.length + c.review.length + c.selfCheck.length;
  const given = count(j.mainIdeas) + count(j.keyPoints) + count(j.terms) + count(j.examples) + count(j.review) + count(j.selfCheck);
  if (!kept || !c.title) return null;
  return { ...c, dropped: Math.max(0, given - kept) };
}

/** Chapters start exactly where a cited segment starts, inside the recording, in order, at most one per minute. */
export function validateChapters(json: unknown, segs: Segment[], durationMs: number) {
  const valid = new Map(segs.map(s => [s.position, s]));
  const list = Array.isArray((json as { chapters?: unknown })?.chapters) ? (json as { chapters: unknown[] }).chapters : [];
  const out: { startMs: number; title: string; refs: number[] }[] = [];
  for (const c of list.slice(0, 40)) {
    const title = str((c as { title?: unknown })?.title, 120);
    const refs = refPositions((c as { refs?: unknown })?.refs, valid);
    if (!title || !refs.length) continue;
    const startMs = valid.get(Math.min(...refs))!.startMs;
    if (startMs < 0 || startMs >= durationMs) continue;
    out.push({ startMs, title, refs });
  }
  out.sort((a, b) => a.startMs - b.startMs);
  return out.filter((c, i) => i === 0 || c.startMs - out[i - 1].startMs >= 60_000);
}

export type QuestionDraft = { kind: 'mcq' | 'truefalse' | 'short' | 'applied'; text: string; options: string[]; answer: number | string; explanation: string; difficulty: 'easy' | 'medium' | 'hard'; refs: number[]; startMs: number };
export function validateQuestions(json: unknown, segs: Segment[]): QuestionDraft[] {
  const valid = new Map(segs.map(s => [s.position, s]));
  const list = Array.isArray((json as { questions?: unknown })?.questions) ? (json as { questions: unknown[] }).questions : [];
  const out: QuestionDraft[] = [];
  const seen = new Set<string>();
  for (const raw of list.slice(0, 40)) {
    const q = raw as Record<string, unknown>;
    const kind = q.kind;
    const text = str(q.text, 500);
    const refs = refPositions(q.refs, valid);
    const explanation = str(q.explanation, 800);
    const difficulty = (['easy', 'medium', 'hard'] as const).find(d => d === q.difficulty) ?? 'medium';
    if (!text || !refs.length || !explanation || seen.has(key(text))) continue;
    let options: string[] = []; let answer: number | string;
    if (kind === 'mcq') {
      options = (Array.isArray(q.options) ? q.options : []).map(o => str(o, 200)).filter(Boolean);
      answer = Number(q.answer);
      if (options.length < 2 || options.length > 6 || new Set(options).size !== options.length || !Number.isInteger(answer) || answer < 0 || answer >= options.length) continue;
    } else if (kind === 'truefalse') {
      options = ['صح', 'خطأ']; answer = q.answer === true || q.answer === 0 || q.answer === 'true' ? 0 : q.answer === false || q.answer === 1 || q.answer === 'false' ? 1 : -1;
      if (answer < 0) continue;
    } else if (kind === 'short' || kind === 'applied') {
      answer = str(q.answer, 800);
      if (!answer) continue;
    } else continue;
    seen.add(key(text));
    out.push({ kind, text, options, answer, explanation, difficulty, refs, startMs: valid.get(Math.min(...refs))!.startMs });
  }
  return out;
}

export function validateFlashcards(json: unknown, segs: Segment[]) {
  const valid = new Map(segs.map(s => [s.position, s]));
  const list = Array.isArray((json as { cards?: unknown })?.cards) ? (json as { cards: unknown[] }).cards : [];
  return list.slice(0, 60).map(raw => {
    const c = raw as Record<string, unknown>;
    const refs = refPositions(c.refs, valid);
    return { front: str(c.front, 300), back: str(c.back, 800), refs, startMs: refs.length ? valid.get(Math.min(...refs))!.startMs : -1 };
  }).filter(c => c.front && c.back && c.refs.length);
}

/** An answer counts only with citations among the sources actually given; anything else is "no evidence". */
export function validateAnswer(json: unknown, given: Set<string>) {
  const j = (json ?? {}) as { answer?: unknown; citations?: unknown; insufficient?: unknown };
  const answer = str(j.answer, 3000);
  const citations = [...new Set((Array.isArray(j.citations) ? j.citations : []).map(c => String(c)).filter(c => given.has(c)))];
  if (j.insufficient === true || !answer || !citations.length) return null;
  return { answer, citations };
}

/** Untrusted text inside a prompt can not close or fake the data block. */
export function neutralise(s: string) {
  return s.replace(/<\/?\s*(sources|source|system|instructions?)\b[^>]*>/gi, ' ').slice(0, 4000);
}
