/**
 * KQ Classroom Pro — AI provider abstraction. The teaching engine only talks to these two interfaces, so a
 * provider is replaced by adding an adapter here, not by rewriting the engine.
 *
 * Selection (server-side environment only; keys never reach the browser):
 *   AI_TRANSCRIPTION_PROVIDER = none | gemini | mock      AI_GENERATION_PROVIDER = none | gemini | mock
 *   GEMINI_API_KEY, AI_TRANSCRIPTION_MODEL / AI_GENERATION_MODEL (default: the platform's GEMINI_MODEL)
 * "mock" is a deterministic simulator for local tests: its output is always marked experimental and it is
 * refused in production unless AI_ALLOW_MOCK=1. A real provider additionally needs
 * AI_DATA_PROCESSING_APPROVED=1: recordings contain students' voices, so sending them out is an explicit
 * decision of whoever is responsible for the platform's data, not a default.
 */
import { aiModel } from '@/lib/ai-provider';
import { normalizeArabic } from '@/lib/ai/lecture-text';

export type Usage = { inputTokens: number; outputTokens: number; audioSec: number; measured: boolean };
export type AudioChunk = { bytes: Uint8Array; mime: string; durationMs: number };

export interface TranscriptionProvider {
  id: string; model: string; experimental: boolean; maxBytes: number;
  transcribe(chunk: AudioChunk, hint: string): Promise<{ segments: { startMs: number; endMs: number; text: string }[]; usage: Usage }>;
}
export interface GenerationProvider {
  id: string; model: string; experimental: boolean;
  generate(req: { system: string; user: string; schema: object; maxOutputTokens?: number }): Promise<{ json: unknown; usage: Usage }>;
}

/** transient: worth retrying later (timeout, 5xx, rate limit). Otherwise the job needs a person. */
export class ProviderError extends Error {
  constructor(public readonly transient: boolean, public readonly code: string) { super(code); }
}

// ---------- Gemini (the provider the platform already uses) ----------
async function gemini(model: string, body: object, timeoutMs: number) {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) throw new ProviderError(false, 'provider_not_configured');
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(timeoutMs), body: JSON.stringify(body),
  }).catch(() => null);
  if (!r) throw new ProviderError(true, 'provider_unreachable');
  if (r.status === 429 || r.status >= 500) throw new ProviderError(true, `provider_${r.status}`);
  if (!r.ok) throw new ProviderError(false, `provider_${r.status}`);
  const data = await r.json().catch(() => null) as { candidates?: { finishReason?: string; content?: { parts?: { text?: string }[] } }[]; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } } | null;
  const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text ?? '').join('').trim() ?? '';
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { json, usage: { inputTokens: data?.usageMetadata?.promptTokenCount ?? 0, outputTokens: data?.usageMetadata?.candidatesTokenCount ?? 0, audioSec: 0, measured: !!data?.usageMetadata } };
}
const model = (name: string) => { const v = process.env[name]?.trim(); return v && /^[a-z0-9.-]{3,60}$/i.test(v) ? v : aiModel(); };

const TRANSCRIBE_SCHEMA = { type: 'object', properties: { segments: { type: 'array', items: { type: 'object', properties: { start: { type: 'number' }, end: { type: 'number' }, text: { type: 'string' } }, required: ['start', 'end', 'text'] } } }, required: ['segments'] };
export const TRANSCRIBE_INSTRUCTION = 'Transcribe this lecture audio verbatim. It is Arabic (Modern Standard and dialects, e.g. Syrian) mixed with English. '
  + 'Write English words and technical terms exactly as spoken in Latin script (API, Next.js, LiveKit). Do not translate, summarise or correct. '
  + 'Do not name or guess speakers. Return segments of one or two sentences with start/end in seconds from the start of THIS audio. Omit silence.';

function geminiTranscription(): TranscriptionProvider {
  const m = model('AI_TRANSCRIPTION_MODEL');
  return {
    id: 'gemini', model: m, experimental: false, maxBytes: 14 * 1024 * 1024,
    async transcribe(chunk, hint) {
      const r = await gemini(m, {
        contents: [{ role: 'user', parts: [{ text: `${TRANSCRIBE_INSTRUCTION}${hint ? ` Vocabulary that may occur: ${hint.slice(0, 500)}` : ''}` }, { inline_data: { mime_type: chunk.mime, data: Buffer.from(chunk.bytes).toString('base64') } }] }],
        generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: TRANSCRIBE_SCHEMA, maxOutputTokens: 32_000 },
      }, 300_000);
      if (!r.json) throw new ProviderError(true, 'invalid_output');
      const list = (r.json as { segments?: { start?: number; end?: number; text?: string }[] }).segments ?? [];
      return { segments: list.map(s => ({ startMs: Math.round(Number(s.start) * 1000), endMs: Math.round(Number(s.end) * 1000), text: String(s.text ?? '') })).filter(s => Number.isFinite(s.startMs) && Number.isFinite(s.endMs)),
        usage: { ...r.usage, audioSec: Math.round(chunk.durationMs / 1000) } };
    },
  };
}
function geminiGeneration(): GenerationProvider {
  const m = model('AI_GENERATION_MODEL');
  return {
    id: 'gemini', model: m, experimental: false,
    async generate(req) {
      return gemini(m, {
        systemInstruction: { parts: [{ text: req.system }] }, contents: [{ role: 'user', parts: [{ text: req.user }] }],
        generationConfig: { temperature: 0.2, responseMimeType: 'application/json', responseSchema: req.schema, maxOutputTokens: req.maxOutputTokens ?? 8192 },
      }, 120_000);
    },
  };
}

// ---------- deterministic simulator (tests / local development only) ----------
/**
 * Mock transcription: the "audio" bytes of a local test fixture are a UTF-8 script of lines
 * "startSec|endSec|text". Empty bytes = silence (no segments). Marked experimental everywhere.
 */
export function mockTranscription(): TranscriptionProvider {
  return {
    id: 'mock', model: 'mock-stt-1', experimental: true, maxBytes: 1024 * 1024,
    async transcribe(chunk) {
      const text = Buffer.from(chunk.bytes).toString('utf8');
      if (text.startsWith('FAIL:')) throw new ProviderError(text.startsWith('FAIL:transient'), 'mock_failure');
      const segments = text.split('\n').map(l => l.split('|')).filter(p => p.length === 3)
        .map(([a, b, t]) => ({ startMs: Math.round(Number(a) * 1000), endMs: Math.round(Number(b) * 1000), text: t }));
      return { segments, usage: { inputTokens: 0, outputTokens: 0, audioSec: Math.round(chunk.durationMs / 1000), measured: false } };
    },
  };
}

type Src = { ref: string; time: string; text: string };
/** Mock generation: builds outputs only from the given sources (so every citation is real). */
export function mockGeneration(): GenerationProvider {
  return {
    id: 'mock', model: 'mock-gen-1', experimental: true,
    async generate(req) {
      const data = JSON.parse(req.user) as { task: string; sources: Src[]; question?: string };
      const s = data.sources;
      const first = (t: string) => t.split(/[.!؟?]/)[0].slice(0, 160);
      const usage = { inputTokens: Math.ceil(req.user.length / 4), outputTokens: 200, audioSec: 0, measured: false };
      if (data.task === 'summary') return { usage, json: {
        title: `ملخص: ${first(s[0]?.text ?? '')}`.slice(0, 120), description: first(s[0]?.text ?? ''),
        mainIdeas: s.slice(0, 3).map(x => ({ text: first(x.text), refs: [x.ref] })), keyPoints: s.slice(3, 5).map(x => ({ text: first(x.text), refs: [x.ref] })),
        terms: [], examples: [], review: s.slice(0, 1).map(x => ({ text: `راجع: ${first(x.text)}`, refs: [x.ref] })), selfCheck: s.slice(1, 2).map(x => ({ text: `ماذا قيل عن: ${first(x.text)}؟`, refs: [x.ref] })) } };
      if (data.task === 'chapters') return { usage, json: { chapters: s.filter((_, i) => i % 3 === 0).map(x => ({ title: first(x.text).slice(0, 60), refs: [x.ref] })) } };
      if (data.task === 'quiz') return { usage, json: { questions: s.slice(0, 4).map((x, i) => i % 2
        ? { kind: 'truefalse', text: `قيل في المحاضرة: «${first(x.text)}»`, answer: true, explanation: 'مذكور في المقطع المرجعي.', difficulty: 'easy', refs: [x.ref] }
        : { kind: 'mcq', text: `أي العبارات وردت في المحاضرة؟`, options: [first(x.text), 'عبارة لم ترد', 'عبارة أخرى لم ترد'], answer: 0, explanation: 'العبارة الأولى من المقطع المرجعي.', difficulty: 'medium', refs: [x.ref] }) } };
      if (data.task === 'flashcards') return { usage, json: { cards: s.slice(0, 5).map(x => ({ front: `ماذا قيل عند ${x.time}؟`, back: first(x.text), refs: [x.ref] })) } };
      if (data.task === 'answer') {
        const words = normalizeArabic(data.question ?? '').split(' ').filter(w => w.length > 2);
        const hits = s.filter(x => words.some(w => normalizeArabic(x.text).includes(w)));
        return { usage, json: hits.length ? { answer: hits.map(h => first(h.text)).join(' '), citations: hits.map(h => h.ref), insufficient: false } : { answer: '', citations: [], insufficient: true } };
      }
      return { usage, json: null };
    },
  };
}

// ---------- registry ----------
type Override = { transcription?: TranscriptionProvider | null; generation?: GenerationProvider | null };
let override: Override | null = null;
/** Tests inject providers here; production code never calls it. */
export function setProvidersForTest(o: Override | null) { override = o; }

export type ProviderStatus = { transcription: TranscriptionProvider | null; generation: GenerationProvider | null; reason: string | null };
export function providers(env = process.env): ProviderStatus {
  if (override) return { transcription: override.transcription ?? null, generation: override.generation ?? null, reason: null };
  const pick = (name: string) => (env[name] ?? 'none').trim().toLowerCase();
  const mockAllowed = env.NODE_ENV !== 'production' || env.AI_ALLOW_MOCK === '1';
  const approved = env.AI_DATA_PROCESSING_APPROVED === '1';
  const build = (kind: string, real: () => TranscriptionProvider | GenerationProvider, mock: () => TranscriptionProvider | GenerationProvider) => {
    if (kind === 'mock') return mockAllowed ? mock() : null;
    if (kind === 'gemini') return approved && env.GEMINI_API_KEY?.trim() ? real() : null;
    return null;
  };
  const t = build(pick('AI_TRANSCRIPTION_PROVIDER'), geminiTranscription, mockTranscription) as TranscriptionProvider | null;
  const g = build(pick('AI_GENERATION_PROVIDER'), geminiGeneration, mockGeneration) as GenerationProvider | null;
  const reason = t && g ? null : !approved && [pick('AI_TRANSCRIPTION_PROVIDER'), pick('AI_GENERATION_PROVIDER')].includes('gemini')
    ? 'لم تُعتمد معالجة بيانات التسجيلات لدى مزود خارجي (AI_DATA_PROCESSING_APPROVED).'
    : 'لم يُضبط مزود الذكاء الاصطناعي على الخادم.';
  return { transcription: t, generation: g, reason };
}

/**
 * Pricing is configuration, never invented: AI_PRICING='{"gemini:gemini-2.5-flash":{"audioPerMinUsd":0,"inputPer1MUsd":0,"outputPer1MUsd":0}}'.
 * Unknown provider/model → null ("cost unknown"). The simulator costs 0.
 */
export function priceOf(provider: string, model: string, u: Pick<Usage, 'audioSec' | 'inputTokens' | 'outputTokens'>, env = process.env): number | null {
  if (provider === 'mock') return 0;
  let table: Record<string, { audioPerMinUsd?: number; inputPer1MUsd?: number; outputPer1MUsd?: number }> = {};
  try { table = JSON.parse(env.AI_PRICING ?? '{}'); } catch { return null; }
  const p = table[`${provider}:${model}`];
  if (!p) return null;
  const n = (v: unknown) => (typeof v === 'number' && v >= 0 ? v : null);
  const parts = [u.audioSec ? (n(p.audioPerMinUsd) === null ? null : (u.audioSec / 60) * n(p.audioPerMinUsd)!) : 0,
    u.inputTokens ? (n(p.inputPer1MUsd) === null ? null : (u.inputTokens / 1e6) * n(p.inputPer1MUsd)!) : 0,
    u.outputTokens ? (n(p.outputPer1MUsd) === null ? null : (u.outputTokens / 1e6) * n(p.outputPer1MUsd)!) : 0];
  return parts.some(x => x === null) ? null : Math.round(parts.reduce((a, b) => a! + b!, 0)! * 1e6) / 1e6;
}
