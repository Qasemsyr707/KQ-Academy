/**
 * Which connection notice the classroom shows (pure, unit-tested). Four distinct situations:
 * - reconnecting: LiveKit lost the media/signal link and is retrying (the class goes on);
 * - disconnected: the connection ended (the page offers to rejoin; not shown as a banner here);
 * - reconnected: the link came back; shown briefly while the page re-fetches its state
 *   (board, activities, group) — those hooks reload on LiveKit's Reconnected event;
 * - poor: connected, but THIS device's network is weak or lost for a while — the server is fine.
 *   Video may drop in quality (adaptive stream / dynacast), audio keeps priority.
 * Short quality dips are ignored (POOR_AFTER_MS) so the notice does not flicker.
 */
export type ConnState = 'connected' | 'connecting' | 'reconnecting' | 'signalReconnecting' | 'disconnected';
export type Quality = 'excellent' | 'good' | 'poor' | 'lost' | 'unknown';
export type Notice = null | 'reconnecting' | 'reconnected' | 'poor';

export const POOR_AFTER_MS = 5000;
export const RECONNECTED_FOR_MS = 4000;

export function connectionNotice(s: { state: ConnState; quality: Quality; poorSince: number | null; reconnectedAt: number | null; now: number }): Notice {
  if (s.state === 'reconnecting' || s.state === 'signalReconnecting') return 'reconnecting';
  if (s.state !== 'connected') return null;
  if (s.reconnectedAt !== null && s.now - s.reconnectedAt < RECONNECTED_FOR_MS) return 'reconnected';
  if ((s.quality === 'poor' || s.quality === 'lost') && s.poorSince !== null && s.now - s.poorSince >= POOR_AFTER_MS) return 'poor';
  return null;
}

export const NOTICE_TEXT: Record<Exclude<Notice, null>, string> = {
  reconnecting: 'انقطع الاتصال مؤقتاً. نعيد الاتصال تلقائياً ولن تنتهي الحصة بسبب ذلك…',
  reconnected: 'عاد الاتصال. نستعيد حالة الحصة (السبورة والأنشطة والمجموعة)…',
  poor: 'اتصال الإنترنت لديك ضعيف: قد تنخفض جودة الفيديو، والصوت له الأولوية. الخادم يعمل بشكل طبيعي.',
};
