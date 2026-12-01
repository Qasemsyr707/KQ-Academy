'use client';

/**
 * The tab's live-connection event log and the report built from the person's own browser.
 * Kept in sessionStorage (this tab only) so the events that led to a failure survive a reload.
 */
import type { DiagEvent, Failure } from '@/lib/live-connection';
import { DiagnosticsLog, detectBrowser, supportVerdict, type BrowserInfo, type ClientReport, type MediaPermission, type SupportEnv } from '@/lib/live-client-diagnostics';

const KEY = 'kq-live-diag';
const log = new DiagnosticsLog();
let restored = false;

function ensureRestored() {
  if (restored || typeof window === 'undefined') return;
  restored = true;
  try { log.restore(window.sessionStorage.getItem(KEY)); } catch { /* storage blocked (some in-app browsers) */ }
}

export const liveDiagnostics = {
  add(e: DiagEvent) {
    ensureRestored();
    log.add(e);
    try { window.sessionStorage.setItem(KEY, log.serialize()); } catch { /* ignore */ }
  },
  list() { ensureRestored(); return log.list(); },
};

export function browserInfo(): BrowserInfo {
  return detectBrowser(typeof navigator === 'undefined' ? '' : navigator.userAgent);
}

export function supportEnv(): SupportEnv {
  if (typeof window === 'undefined') return { hasPeerConnection: true, hasGetUserMedia: true, secureContext: true };
  return {
    hasPeerConnection: typeof window.RTCPeerConnection !== 'undefined',
    hasGetUserMedia: !!navigator.mediaDevices && typeof navigator.mediaDevices.getUserMedia === 'function',
    secureContext: window.isSecureContext !== false,
  };
}

async function permission(name: 'camera' | 'microphone'): Promise<MediaPermission> {
  try {
    const status = await navigator.permissions?.query({ name: name as PermissionName });
    return (status?.state as MediaPermission) ?? 'unknown';
  } catch { return 'unknown'; }
}

export async function buildClientReport(role: 'host' | 'student', lastFailure: Failure | null): Promise<ClientReport> {
  const browser = browserInfo();
  const support = supportEnv();
  const [camera, microphone] = await Promise.all([permission('camera'), permission('microphone')]);
  return {
    page: typeof location === 'undefined' ? '' : location.pathname,
    role, browser, support, verdict: supportVerdict(browser, support, role).level,
    online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    visibility: typeof document === 'undefined' ? 'unknown' : document.visibilityState,
    camera, microphone,
    lastFailure: lastFailure ? { kind: lastFailure.kind, detail: lastFailure.detail, ...(lastFailure.status !== undefined ? { status: lastFailure.status } : {}) } : null,
    events: liveDiagnostics.list(),
  };
}

/** Best effort: the report is only logged on the server (no storage); failures are ignored. */
export async function sendClientReport(report: ClientReport): Promise<boolean> {
  try {
    const res = await fetch('/api/live/diagnostics/client', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(report), keepalive: true,
    });
    return res.ok;
  } catch { return false; }
}
