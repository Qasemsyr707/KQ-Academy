'use client';

/**
 * React binding for LiveConnectionController. One controller per (sessionKey, enabled) lifetime:
 *   - enabled false / unmount / sessionKey change => stop('unmount'): an intentional close, never retried;
 *   - page visibility, bfcache restore (pageshow) and online/offline are forwarded so retries pause while
 *     the page is in the background and resume when the person returns.
 * The Room is provided through RoomContext (same context <LiveKitRoom> uses), but connect/disconnect are
 * owned by the controller — not by React effects whose dependencies change on every render.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { RoomContext } from '@livekit/components-react';
import { Room, type RoomOptions } from 'livekit-client';
import { DEFAULT_POLICY, LiveConnectionController, LiveTokenError, type Failure, type Snapshot, type TokenResult } from '@/lib/live-connection';
import { liveDiagnostics } from '@/components/live/live-diagnostics-store';

export type LiveConnection = Snapshot<Room> & {
  retryNow: () => void;
  leave: () => void;
  markEnding: (on: boolean) => void;
};

const IDLE: Snapshot<Room> = { status: 'idle', room: null, roomSeq: 0, retry: 0, maxRetries: DEFAULT_POLICY.maxRetries, nextRetryAt: null,
  paused: null, failure: null, everConnected: false, closedBy: null };

export function useLiveConnection({ sessionKey, enabled, fetchToken, roomOptions, onConnected, onFailed }: {
  sessionKey: string;
  enabled: boolean;
  fetchToken: (signal: AbortSignal) => Promise<TokenResult>;
  roomOptions?: RoomOptions;
  onConnected?: (room: Room, info: { first: boolean }) => void;
  /** Called once per terminal failure (or exhausted retries): an event, so pages need no state-setting effects. */
  onFailed?: (failure: Failure) => void;
}): LiveConnection {
  const [snap, setSnap] = useState<Snapshot<Room>>(IDLE);
  const controller = useRef<LiveConnectionController<Room> | null>(null);
  const latest = useRef({ fetchToken, roomOptions, onConnected, onFailed });
  useEffect(() => { latest.current = { fetchToken, roomOptions, onConnected, onFailed }; });

  useEffect(() => {
    if (!enabled) return;
    const c = new LiveConnectionController<Room>({
      fetchToken: signal => latest.current.fetchToken(signal),
      createRoom: () => new Room(latest.current.roomOptions),
      isHidden: () => document.visibilityState === 'hidden',
      isOnline: () => navigator.onLine !== false,
      onConnected: (room, info) => latest.current.onConnected?.(room, info),
      log: e => liveDiagnostics.add(e),
    });
    controller.current = c;
    let reported: Failure | null = null;
    const unsubscribe = c.subscribe(s => {
      setSnap(s);
      if (s.status === 'failed' && s.failure && s.failure !== reported) { reported = s.failure; latest.current.onFailed?.(s.failure); }
    });
    const onVisibility = () => c.setHidden(document.visibilityState === 'hidden');
    const onShow = () => c.setHidden(document.visibilityState === 'hidden'); // bfcache restore / Android "resume"
    const onOnline = () => c.setOnline(true);
    const onOffline = () => c.setOnline(false);
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('resume', onShow);
    window.addEventListener('pageshow', onShow);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    c.start();
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('resume', onShow);
      window.removeEventListener('pageshow', onShow);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      c.stop('unmount');
      unsubscribe();
      if (controller.current === c) controller.current = null;
    };
  }, [enabled, sessionKey]);

  const actions = useMemo(() => ({
    retryNow: () => controller.current?.retryNow(),
    leave: () => controller.current?.stop('leave'),
    markEnding: (on: boolean) => controller.current?.markEnding(on),
  }), []);
  return { ...(enabled ? snap : IDLE), ...actions };
}

/** Provides the Room to LiveKit components (what <LiveKitRoom> renders, without owning the connection). */
export function LiveRoomProvider({ room, children }: { room: Room; children: ReactNode }) {
  return <div className="lk-room-container"><RoomContext.Provider value={room}>{children}</RoomContext.Provider></div>;
}

/** Fetches a fresh LiveKit token; an HTTP failure becomes a LiveTokenError so the controller can classify it. */
export async function fetchLiveToken(url: string, signal: AbortSignal, check?: (data: Record<string, unknown>, status: number) => void): Promise<TokenResult & { data: Record<string, unknown> }> {
  let res: Response;
  try { res = await fetch(url, { cache: 'no-store', signal, credentials: 'same-origin' }); }
  catch { throw new LiveTokenError(0, 'تعذّر الوصول إلى موقع الأكاديمية'); }
  const data = await res.json().catch(() => ({})) as Record<string, unknown>;
  check?.(data, res.status);
  if (res.status !== 200 || typeof data.token !== 'string' || typeof data.serverUrl !== 'string') {
    throw new LiveTokenError(res.status === 200 ? 502 : res.status, typeof data.error === 'string' ? data.error : '');
  }
  return { token: data.token, serverUrl: data.serverUrl, data };
}
