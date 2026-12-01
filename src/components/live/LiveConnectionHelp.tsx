'use client';

/**
 * What the person sees when the live connection is not up: which stage failed (Academy token, WebSocket
 * signalling, ICE/WebRTC, camera/mic permission, browser support, the browser closing a backgrounded page),
 * a retry, a diagnosis from THEIR browser, and — only for an in-app browser — a way out to a real browser.
 * It never blames a VPN and never shows a token: every technical string is redacted in live-connection.ts.
 */
import { useCallback, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Activity, Copy, ExternalLink, Loader2, RefreshCw, Server, Stethoscope } from 'lucide-react';
import type { ConnStatus, Failure, FailureKind } from '@/lib/live-connection';
import { externalOpenUrl, summarizeStage, supportVerdict, type ClientReport, type SupportVerdict } from '@/lib/live-client-diagnostics';
import { browserInfo, buildClientReport, sendClientReport, supportEnv } from '@/components/live/live-diagnostics-store';
import { KQC_CSS } from '@/components/live/ClassroomPro';

const TITLES: Record<FailureKind, string> = {
  token: 'تعذّر الوصول إلى موقع الأكاديمية',
  'token-denied': 'لا يمكن الدخول إلى البث',
  signal: 'تعذّر الاتصال بخادم البث (WebSocket)',
  webrtc: 'تعذّر إنشاء مسار الصوت والصورة (WebRTC)',
  'page-lifecycle': 'أُغلق الاتصال لأن الصفحة انتقلت للخلفية',
  unsupported: 'المتصفح لا يدعم البث المباشر',
  offline: 'لا يوجد اتصال بالإنترنت',
  duplicate: 'الحصة مفتوحة في مكان آخر',
  removed: 'خرجت من الحصة',
  ended: 'انتهت الحصة',
  unknown: 'انقطع الاتصال بخادم البث',
};

type ServerDiagnosis = { ok?: boolean; hostname?: string; missing?: string[]; error?: string;
  probe?: { reachable: boolean; elapsedMs: number }; credentials?: string; next?: string };

const PERM: Record<string, string> = { granted: 'مسموح', denied: 'مرفوض', prompt: 'لم يُطلب بعد', unknown: 'غير معروف' };

const noSubscribe = () => () => undefined;
let cachedSupport: { host: SupportVerdict; student: SupportVerdict; openUrl: string | null; ios: boolean } | null = null;
function clientSupport() {
  if (!cachedSupport) {
    const info = browserInfo();
    const env = supportEnv();
    cachedSupport = { host: supportVerdict(info, env, 'host'), student: supportVerdict(info, env, 'student'),
      openUrl: externalOpenUrl(window.location.href, info), ios: info.os === 'ios' };
  }
  return cachedSupport;
}
/** Client-only (null during server rendering), computed once per page load. */
export function useClientSupport() {
  return useSyncExternalStore(noSubscribe, clientSupport, () => null);
}

function OpenExternally({ openUrl, ios }: { openUrl: string | null; ios: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(window.location.href); setCopied(true); }
    catch { window.prompt('انسخ الرابط وافتحه في المتصفح:', window.location.href); }
  };
  return <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
    {openUrl && <a className="kqc-btn" href={openUrl} rel="noopener"><ExternalLink size={16} /> فتح الصفحة في Chrome</a>}
    <button type="button" className="kqc-btn" onClick={() => void copy()}><Copy size={16} /> {copied ? 'نُسخ الرابط' : 'نسخ رابط الصفحة'}</button>
    {ios && <span className="kqc-note">على iPhone: اضغط زر المشاركة أو ⋯ ثم «فتح في Safari».</span>}
  </div>;
}

/** Around the pre-join screen: blocks a browser that cannot do the job, warns inside in-app browsers. */
export function BrowserSupportNotice({ role, children }: { role: 'host' | 'student'; children: ReactNode }) {
  const support = useClientSupport();
  if (!support) return <>{children}</>;
  const verdict = support[role];
  if (verdict.level === 'blocked') {
    return <div dir="rtl" className="kqc" style={{ display: 'grid', placeItems: 'center', padding: 16 }}>
      <style>{KQC_CSS}</style>
      <div className="kqc-card" role="alert" style={{ maxWidth: 520, width: '100%' }}>
        <strong>لا يمكن {role === 'host' ? 'بدء البث' : 'متابعة البث'} من هذا المتصفح</strong>
        <p className="kqc-note">{verdict.reason}</p>
        <OpenExternally openUrl={support.openUrl} ios={support.ios} />
      </div>
    </div>;
  }
  return <>
    {verdict.level === 'warn' && <div dir="rtl" className="kqc-alert" role="status" style={{ display: 'grid', gap: 8 }}>
      <span>{verdict.reason}</span>
      <OpenExternally openUrl={support.openUrl} ios={support.ios} />
    </div>}
    {children}
  </>;
}

function ReportView({ report }: { report: ClientReport }) {
  return <ul style={{ margin: 0, paddingInlineStart: 18, fontSize: 13, lineHeight: 1.9 }}>
    <li>{summarizeStage(report.events)}</li>
    <li>المتصفح: {report.browser.family}{report.browser.inApp ? ` داخل تطبيق ${report.browser.inApp}` : report.browser.webview ? ' (متصفح مدمج داخل تطبيق)' : ''}</li>
    <li>WebRTC: {report.support.hasPeerConnection ? 'مدعوم' : 'غير مدعوم'} — الكاميرا/الميكروفون: {report.support.hasGetUserMedia ? 'متاحة للمتصفح' : 'غير متاحة'}</li>
    <li>إذن الكاميرا: {PERM[report.camera]} — إذن الميكروفون: {PERM[report.microphone]}</li>
    <li>الإنترنت على الجهاز: {report.online ? 'متصل' : 'غير متصل'}</li>
    {report.lastFailure && <li dir="auto">آخر خطأ تقني: {report.lastFailure.kind}{report.lastFailure.status ? ` (${report.lastFailure.status})` : ''} — {report.lastFailure.detail}</li>}
  </ul>;
}

export default function LiveConnectionHelp({ failure, message, role, onRetry, busy }: {
  failure?: Failure | null; message?: string; role: 'host' | 'student'; onRetry?: () => void; busy?: boolean;
}) {
  const support = useClientSupport();
  const [report, setReport] = useState<ClientReport | null>(null);
  const [sent, setSent] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(false);
  const [server, setServer] = useState<ServerDiagnosis | null>(null);
  const [serverBusy, setServerBusy] = useState(false);
  const title = failure ? TITLES[failure.kind] : 'تعذّر الاتصال بخادم البث';
  const text = message || failure?.message || '';
  const external = support && support[role].level !== 'ok' ? support : null;

  const diagnose = async () => {
    setChecking(true);
    try { const r = await buildClientReport(role, failure ?? null); setReport(r); setSent(await sendClientReport(r)); }
    finally { setChecking(false); }
  };
  const diagnoseServer = async () => {
    setServerBusy(true);
    try { const res = await fetch('/api/live/diagnostics', { cache: 'no-store', credentials: 'same-origin' }); setServer(await res.json()); }
    catch { setServer({ error: 'تعذّر الوصول إلى صفحة تشخيص الخادم' }); }
    finally { setServerBusy(false); }
  };

  return <section dir="rtl" role="alert" style={{ padding: '12px 18px', background: '#422c2f', color: '#fff', display: 'grid', gap: 8, border: '1px solid #a34a4d', borderRadius: 10, textAlign: 'start' }}>
    <strong>{title}</strong>
    {text && <span style={{ overflowWrap: 'anywhere', fontSize: 13, lineHeight: 1.8 }}>{text}</span>}
    {external && <OpenExternally openUrl={external.openUrl} ios={external.ios} />}
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      {onRetry && <button type="button" className="btn btn-solid" onClick={onRetry} disabled={busy} style={{ display: 'flex', gap: 7, alignItems: 'center' }}>
        {busy ? <Loader2 size={15} className="kq-spin" /> : <RefreshCw size={15} />} إعادة الاتصال</button>}
      <button className="btn" type="button" onClick={() => void diagnose()} disabled={checking} style={{ display: 'flex', gap: 7, alignItems: 'center' }}>
        {checking ? <Loader2 size={15} className="kq-spin" /> : <Stethoscope size={15} />} تشخيص الاتصال من جهازي</button>
      {role === 'host' && <button className="btn" type="button" onClick={() => void diagnoseServer()} disabled={serverBusy} style={{ display: 'flex', gap: 7, alignItems: 'center' }}>
        {serverBusy ? <Activity size={15} className="kq-spin" /> : <Server size={15} />} تشخيص الخادم</button>}
    </div>
    {report && <><ReportView report={report} />
      <span style={{ fontSize: 12, opacity: .8 }}>{sent ? 'أُرسل ملخص آمن (بدون أي مفاتيح أو رموز دخول) إلى سجلات المنصة لمساعدة الدعم الفني.' : 'تعذّر إرسال الملخص للدعم؛ يمكنك تصوير هذه الشاشة.'}</span></>}
    {server && <div style={{ fontSize: 13, display: 'grid', gap: 5 }}>
      {server.error && <span>{server.error}</span>}
      {server.hostname && <span dir="ltr">LiveKit host: {server.hostname}</span>}
      {server.missing?.length ? <span>متغيرات ناقصة: {server.missing.join(', ')}</span> : null}
      {server.probe && <span>وصول خادم المنصة إلى LiveKit: {server.probe.reachable ? 'متاح' : 'فشل'} ({server.probe.elapsedMs}ms)</span>}
      {server.credentials && <span>التحقق من المفاتيح: {server.credentials === 'valid' ? 'ناجح' : server.credentials === 'not-checked' ? 'لم يُنفذ' : 'لم ينجح'}</span>}
      {server.ok && <span style={{ color: '#86efac' }}>الخادم يعمل ومفاتيحه صحيحة؛ نتيجة «التشخيص من جهازي» تحدد مرحلة الفشل في هذا المتصفح.</span>}
    </div>}
  </section>;
}

/** Full-screen state while there is no usable connection (connecting, waiting to retry, failed). */
export function ConnectionScreen({ status, failure, retry, maxRetries, nextRetryAt, paused, role, onRetry, extra }: {
  status: ConnStatus; failure: Failure | null; retry: number; maxRetries: number; nextRetryAt: number | null; paused: null | 'hidden' | 'offline';
  role: 'host' | 'student'; onRetry: () => void; extra?: ReactNode;
}) {
  const now = useNow(nextRetryAt !== null);
  const seconds = nextRetryAt ? Math.max(0, Math.ceil((nextRetryAt - now) / 1000)) : null;
  let body: ReactNode;
  if (status === 'failed' && failure) {
    body = <LiveConnectionHelp failure={failure} role={role} onRetry={onRetry} />;
  } else if (status === 'waiting') {
    body = <>
      {failure && <p className="kqc-note" role="status">{failure.message}</p>}
      <p style={{ margin: 0 }}>{paused === 'hidden' ? 'متوقف مؤقتاً؛ نعيد الاتصال فور عودتك إلى هذه الصفحة.'
        : paused === 'offline' ? 'بانتظار عودة الإنترنت إلى الجهاز…'
          : `نعيد الاتصال تلقائياً خلال ${seconds ?? 0} ث (المحاولة ${retry} من ${maxRetries}).`}</p>
      <button type="button" className="kqc-btn" onClick={onRetry} style={{ justifySelf: 'center' }}><RefreshCw size={16} /> إعادة المحاولة الآن</button>
    </>;
  } else {
    body = <>
      <span className="kq-spin" style={{ display: 'inline-block', margin: '0 auto', width: 36, height: 36, borderRadius: '50%', border: '3px solid rgba(201,164,92,.25)', borderTopColor: '#c9a45c' }} />
      <p style={{ margin: 0 }}>جاري الاتصال بخادم البث…</p>
      {retry > 0 && <p className="kqc-note">المحاولة {retry} من {maxRetries}{failure ? ` — آخر سبب: ${failure.message}` : ''}</p>}
    </>;
  }
  return <div dir="rtl" className="kqc" style={{ display: 'grid', placeItems: 'center', padding: 16 }}>
    <style>{KQC_CSS}</style>
    <div style={{ maxWidth: 560, width: '100%', display: 'grid', gap: 12, textAlign: 'center' }}>{body}{extra}</div>
  </div>;
}

function useNow(active: boolean) {
  const subscribe = useCallback((cb: () => void) => {
    if (!active) return () => undefined;
    const i = setInterval(cb, 500);
    return () => clearInterval(i);
  }, [active]);
  return useSyncExternalStore(subscribe, () => Math.floor(Date.now() / 500) * 500, () => 0);
}
