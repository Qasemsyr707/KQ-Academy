import { NextResponse } from 'next/server';
import { requireRequestUser, RequestUserError } from '@/lib/request-user';
import { consume, RATE_LIMIT_MESSAGE, RATE_RULES } from '@/lib/rate-limit';
import { redact } from '@/lib/live-connection';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const headers = { 'Cache-Control': 'private, no-store' };
const MAX_BODY = 24_000;

type Primitive = string | number | boolean | null;
const str = (v: unknown, max: number) => (typeof v === 'string' ? redact(v).slice(0, max) : null);
const prim = (v: unknown): Primitive => (typeof v === 'string' ? redact(v).slice(0, 200) : typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'boolean' ? v : null);

function flat(obj: unknown, maxKeys = 12): Record<string, Primitive> {
  const out: Record<string, Primitive> = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj).slice(0, maxKeys)) if (/^[A-Za-z][A-Za-z0-9_-]{0,30}$/.test(k)) out[k] = prim(v);
  return out;
}

/**
 * Receives a browser's live-connection report (stage of failure, browser family, in-app browser, permission
 * states, recent connection events) and writes ONE sanitised line to the server log, so an operator can see in
 * Coolify's logs why a given phone could not connect. Nothing is stored; tokens/JWTs are redacted again here.
 */
export async function POST(req: Request) {
  try {
    const user = await requireRequestUser(req);
    const limit = consume(RATE_RULES.liveClientDiagnostics, user.id);
    if (!limit.allowed) return NextResponse.json({ error: RATE_LIMIT_MESSAGE }, { status: 429, headers: { ...headers, 'Retry-After': String(limit.retryAfter) } });
    const text = await req.text();
    if (text.length > MAX_BODY) return NextResponse.json({ error: 'التقرير أكبر من المسموح' }, { status: 413, headers });
    let body: Record<string, unknown>;
    try { body = JSON.parse(text); } catch { return NextResponse.json({ error: 'تقرير غير صالح' }, { status: 400, headers }); }
    if (!body || typeof body !== 'object') return NextResponse.json({ error: 'تقرير غير صالح' }, { status: 400, headers });
    const events = Array.isArray(body.events) ? body.events.slice(-60).map(e => ({
      at: typeof (e as { at?: unknown })?.at === 'number' ? (e as { at: number }).at : null,
      type: str((e as { type?: unknown })?.type, 40),
      detail: flat((e as { detail?: unknown })?.detail),
    })).filter(e => e.type) : [];
    const line = {
      user: user.id,
      page: str(body.page, 120),
      role: body.role === 'host' ? 'host' : 'student',
      browser: flat(body.browser),
      support: flat(body.support),
      verdict: str(body.verdict, 10),
      online: body.online === true,
      visibility: str(body.visibility, 12),
      camera: str(body.camera, 10),
      microphone: str(body.microphone, 10),
      lastFailure: flat(body.lastFailure),
      events,
    };
    console.warn(`[live-client-diag] ${JSON.stringify(line)}`);
    return NextResponse.json({ ok: true }, { headers });
  } catch (error) {
    if (error instanceof RequestUserError) return NextResponse.json({ error: error.message }, { status: error.status, headers });
    return NextResponse.json({ error: 'تعذّر استلام التقرير' }, { status: 500, headers });
  }
}
