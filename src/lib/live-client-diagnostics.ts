/**
 * Browser-side live diagnostics (pure, unit-tested). Tells apart, from the person's own browser:
 * token (Academy) failures, WebSocket signalling, ICE/WebRTC, camera/microphone permissions, browser
 * support (in-app browsers) and connections the app closed on purpose. Nothing sensitive is kept:
 * every string goes through `redact` (JWTs, token=…, secrets) and the token itself is never logged.
 */
import { redact, type DiagEvent } from '@/lib/live-connection';

export type BrowserInfo = {
  os: 'android' | 'ios' | 'other';
  /** Name of a known in-app browser (Facebook, Instagram, …), or null. */
  inApp: string | null;
  /** Generic Android WebView ("; wv)") — an app's embedded browser, not Chrome itself. */
  webview: boolean;
  family: string;
};

const IN_APP: [RegExp, string][] = [
  [/FBAN|FBAV|FB_IAB|FBIOS|FB4A/i, 'Facebook'],
  [/Instagram/i, 'Instagram'],
  [/Messenger/i, 'Messenger'],
  [/musical_ly|BytedanceWebview|TikTok|trill/i, 'TikTok'],
  [/Snapchat/i, 'Snapchat'],
  [/\bLine\//i, 'LINE'],
  [/Twitter|TwitterAndroid/i, 'X/Twitter'],
  [/Telegram/i, 'Telegram'],
  [/WhatsApp/i, 'WhatsApp'],
  [/\bGSA\//i, 'Google app'],
];

export function detectBrowser(ua: string): BrowserInfo {
  const os = /Android/i.test(ua) ? 'android' : /iPhone|iPad|iPod/i.test(ua) ? 'ios' : 'other';
  const inApp = IN_APP.find(([re]) => re.test(ua))?.[1] ?? null;
  const webview = os === 'android' && /;\s*wv\)/.test(ua);
  const family = /SamsungBrowser/i.test(ua) ? 'Samsung Internet' : /EdgA?\//.test(ua) ? 'Edge' : /OPR\/|Opera/i.test(ua) ? 'Opera'
    : /Firefox|FxiOS/i.test(ua) ? 'Firefox' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /Safari/i.test(ua) ? 'Safari' : 'other';
  return { os, inApp, webview, family };
}

export type SupportEnv = { hasPeerConnection: boolean; hasGetUserMedia: boolean; secureContext: boolean };
export type SupportVerdict = { level: 'ok' | 'warn' | 'blocked'; reason: string };

/**
 * Hosts must publish (camera/mic) so they need getUserMedia; students need WebRTC to watch.
 * An in-app browser that does have the APIs is only warned about (many work; some deny the camera silently).
 */
export function supportVerdict(info: BrowserInfo, env: SupportEnv, role: 'host' | 'student'): SupportVerdict {
  const where = info.inApp ? `المتصفح المدمج داخل تطبيق ${info.inApp}` : info.webview ? 'المتصفح المدمج داخل هذا التطبيق' : 'هذا المتصفح';
  if (!env.secureContext) return { level: 'blocked', reason: 'الصفحة لم تُفتح عبر اتصال آمن (HTTPS)، فلا يسمح المتصفح بالبث.' };
  if (!env.hasPeerConnection) return { level: 'blocked', reason: `${where} لا يدعم تقنية البث المباشر (WebRTC).` };
  if (role === 'host' && !env.hasGetUserMedia) return { level: 'blocked', reason: `${where} لا يسمح باستخدام الكاميرا والميكروفون.` };
  if (info.inApp || info.webview) {
    return { level: 'warn', reason: `أنت تستخدم ${where}. هذه المتصفحات قد تمنع الكاميرا والميكروفون أو تُغلق الاتصال عند تصغير التطبيق. للحصول على اتصال ثابت افتح الصفحة في ${info.os === 'ios' ? 'Safari' : 'Chrome'}.` };
  }
  return { level: 'ok', reason: '' };
}

/** Android: an intent link opens the same page in Chrome (falling back to the page itself). iOS has no reliable equivalent. */
export function externalOpenUrl(href: string, info: BrowserInfo): string | null {
  if (info.os !== 'android') return null;
  let url: URL;
  try { url = new URL(href); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  return `intent://${url.host}${url.pathname}${url.search}#Intent;scheme=https;package=com.android.chrome;S.browser_fallback_url=${encodeURIComponent(url.toString())};end`;
}

export type LoggedEvent = { at: number; type: string; detail?: Record<string, string | number | boolean | null> };

/** Small ring buffer of connection events; values are redacted and truncated on the way in. */
export class DiagnosticsLog {
  private events: LoggedEvent[] = [];
  constructor(private readonly max = 60, private readonly now: () => number = Date.now) {}

  add(e: DiagEvent): void {
    const detail: Record<string, string | number | boolean | null> = {};
    for (const [k, v] of Object.entries(e.detail ?? {})) {
      if (v === undefined) continue;
      detail[k] = typeof v === 'string' ? redact(v).slice(0, 200) : v;
    }
    this.events.push({ at: this.now(), type: e.type.slice(0, 40), ...(Object.keys(detail).length ? { detail } : {}) });
    if (this.events.length > this.max) this.events.splice(0, this.events.length - this.max);
  }

  list(): LoggedEvent[] { return [...this.events]; }

  /** Load from / save to sessionStorage-like storage (per tab), ignoring anything malformed. */
  restore(raw: string | null): void {
    try {
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) this.events = parsed.filter(x => x && typeof x.type === 'string' && typeof x.at === 'number').slice(-this.max);
    } catch { /* ignore */ }
  }
  serialize(): string { return JSON.stringify(this.events); }
}

export type MediaPermission = 'granted' | 'denied' | 'prompt' | 'unknown';

export type ClientReport = {
  page: string; role: 'host' | 'student'; browser: BrowserInfo; support: SupportEnv; verdict: SupportVerdict['level'];
  online: boolean; visibility: string; camera: MediaPermission; microphone: MediaPermission;
  lastFailure: { kind: string; detail: string; status?: number } | null;
  events: LoggedEvent[];
};

/** Human-readable (Arabic) summary of what the last events say, by stage. */
export function summarizeStage(events: LoggedEvent[]): string {
  const last = [...events].reverse();
  const find = (t: string) => last.find(e => e.type === t);
  const failed = find('connect-failed') ?? find('token-failed');
  if (failed?.type === 'token-failed') return 'المرحلة الأولى (إذن الدخول من موقع الأكاديمية) هي التي فشلت.';
  const kind = failed?.detail?.kind;
  if (kind === 'signal') return 'وصل الإذن، لكن فشل اتصال WebSocket بخادم البث.';
  if (kind === 'webrtc') return 'نجح اتصال WebSocket، لكن فشل مسار الصوت والصورة (ICE/WebRTC).';
  if (kind === 'unsupported') return 'المتصفح لا يدعم WebRTC.';
  const disc = find('disconnected');
  if (disc?.detail?.reason === 'CLIENT_INITIATED' && !disc.detail.intentional) return 'أغلق المتصفح الاتصال (انتقال الصفحة للخلفية أو تجميدها)، وليس التطبيق ولا الخادم.';
  if (disc?.detail?.intentional) return 'أُغلق الاتصال عمداً من التطبيق (مغادرة أو تبديل غرفة)، وهذا ليس عطلاً.';
  if (find('media-error')) return 'الاتصال سليم؛ المشكلة في إذن الكاميرا أو الميكروفون.';
  if (find('connected')) return 'نجح الاتصال بخادم البث.';
  return 'لا توجد محاولة اتصال مسجلة بعد.';
}
