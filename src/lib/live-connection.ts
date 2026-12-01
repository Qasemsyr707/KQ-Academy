/**
 * KQ Classroom Pro — one owner for a LiveKit connection's whole life (framework-agnostic, unit-tested).
 *
 * Why this exists (root cause of "Client initiated disconnect" in production, see docs/live-connection-fix-20261201.md):
 * `DisconnectReason.CLIENT_INITIATED` does NOT mean "the person clicked leave". livekit-client emits it when
 *   - its own page-leave handlers run (`pagehide`, `beforeunload`, and `freeze` — Android Chrome freezes
 *     backgrounded tabs), or
 *   - a pending connection attempt is aborted (the Room is torn down while connecting): the connect promise
 *     then rejects with ConnectionError("Client initiated disconnect", Cancelled).
 * The pages used to ignore every CLIENT_INITIATED (so a frozen/backgrounded studio stayed dead with no retry)
 * and showed the rejection of an aborted, stale attempt as a live connection error.
 *
 * Here every disconnect we cause is recorded *before* it happens (per Room), so:
 *   - an intentional close (leave, unmount, switching rooms, ending the class) is never retried and its
 *     "Client initiated disconnect" rejection is never shown;
 *   - any other disconnect (including an unrequested CLIENT_INITIATED) is retried with a NEW token,
 *     exponential backoff with jitter, one attempt at a time, paused while the page is hidden or offline.
 * Every async continuation checks the attempt generation, so a late event from an old Room can never
 * change the state of the current one.
 */
import { ConnectionError, ConnectionErrorReason, DisconnectReason, RoomEvent } from 'livekit-client';

export type FailureKind =
  | 'token'          // the Academy token endpoint could not be reached / failed (retryable)
  | 'token-denied'   // the Academy refused a token (auth, ended, waiting room…) — not retried
  | 'signal'         // WebSocket signalling to LiveKit failed or closed
  | 'webrtc'         // signalling worked but the media path (ICE/DTLS/PeerConnection) did not
  | 'page-lifecycle' // the browser closed the connection (page hidden/frozen/pagehide), not the person
  | 'unsupported'    // no WebRTC in this browser
  | 'offline'        // the device reports no network
  | 'duplicate'      // the same account joined from another tab/device
  | 'removed'        // removed by the host
  | 'ended'          // room deleted / class ended
  | 'unknown';

export type Failure = { kind: FailureKind; retryable: boolean; message: string; detail: string; status?: number };
export type ConnStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'waiting' | 'failed' | 'closed';
export type CloseIntent = 'leave' | 'unmount' | 'switch-room' | 'end-class';

export type Snapshot<R> = {
  status: ConnStatus;
  room: R | null;
  /** Increments for every new Room instance; use as a React key so a fresh Room gets fresh UI state. */
  roomSeq: number;
  /** Automatic retries used since the last successful connection. */
  retry: number;
  maxRetries: number;
  nextRetryAt: number | null;
  paused: null | 'hidden' | 'offline';
  /** Current terminal failure, or the last failure while retrying. */
  failure: Failure | null;
  everConnected: boolean;
  closedBy: CloseIntent | null;
};

export class LiveTokenError extends Error {
  constructor(public readonly status: number, message: string) { super(message); this.name = 'LiveTokenError'; }
}

export type TokenResult = { token: string; serverUrl: string };

/** The part of livekit-client's Room this controller uses (a fake implements it in tests). */
export interface RoomLike {
  connect(url: string, token: string, opts?: Record<string, unknown>): Promise<void>;
  disconnect(stopTracks?: boolean): Promise<void>;
  on(event: string, fn: (...args: never[]) => void): unknown;
  off(event: string, fn: (...args: never[]) => void): unknown;
}

export type DiagEvent = { type: string; detail?: Record<string, string | number | boolean | null | undefined> };

export type ControllerDeps<R extends RoomLike> = {
  fetchToken: (signal: AbortSignal) => Promise<TokenResult>;
  createRoom: () => R;
  connectOptions?: Record<string, unknown>;
  isHidden?: () => boolean;
  isOnline?: () => boolean;
  onConnected?: (room: R, info: { first: boolean }) => void;
  log?: (e: DiagEvent) => void;
  policy?: Partial<RetryPolicy>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  random?: () => number;
  now?: () => number;
};

export type RetryPolicy = { baseMs: number; maxMs: number; maxRetries: number };
export const DEFAULT_POLICY: RetryPolicy = { baseMs: 1000, maxMs: 15_000, maxRetries: 6 };

/** Delay before automatic retry number `n` (1-based): base·2^(n-1), capped, ±25 % jitter so clients do not stampede. */
export function backoffDelay(n: number, policy: RetryPolicy, random: () => number = Math.random): number {
  const raw = Math.min(policy.maxMs, policy.baseMs * 2 ** Math.max(0, n - 1));
  return Math.round(raw * (0.75 + random() * 0.5));
}

const MESSAGES: Record<FailureKind, string> = {
  token: 'تعذّر الحصول على إذن الدخول من موقع الأكاديمية (انقطع الاتصال بالموقع نفسه).',
  'token-denied': 'رفضت المنصة إصدار إذن الدخول لهذه الحصة.',
  signal: 'تعذّر فتح قناة الاتصال (WebSocket) بخادم البث من هذا الجهاز أو هذه الشبكة.',
  webrtc: 'وصل المتصفح إلى خادم البث، لكن تعذّر إنشاء مسار الصوت والصورة (WebRTC/ICE) عبر هذه الشبكة أو هذا المتصفح.',
  'page-lifecycle': 'أغلق المتصفح الاتصال لأن الصفحة انتقلت إلى الخلفية أو جُمّدت، وليس لأنك طلبت الخروج. نعيد الاتصال تلقائياً.',
  unsupported: 'هذا المتصفح لا يدعم البث المباشر (WebRTC). افتح الصفحة في Chrome أو Safari.',
  offline: 'الجهاز غير متصل بالإنترنت حالياً. سنعيد الاتصال تلقائياً عند عودة الشبكة.',
  duplicate: 'فُتحت هذه الحصة بحسابك في نافذة أو جهاز آخر، فأُغلق الاتصال هنا.',
  removed: 'أزالك المدرّب من هذه الحصة.',
  ended: 'انتهت الحصة أو أُغلقت غرفة البث.',
  unknown: 'انقطع الاتصال بخادم البث لسبب غير معروف.',
};

const TERMINAL: ReadonlySet<FailureKind> = new Set(['token-denied', 'unsupported', 'duplicate', 'removed', 'ended']);

export function failure(kind: FailureKind, detail: string, status?: number, message?: string): Failure {
  return { kind, retryable: !TERMINAL.has(kind), message: message || MESSAGES[kind], detail: redact(detail).slice(0, 300), ...(status !== undefined ? { status } : {}) };
}

/** Never let a token, JWT or key-like value reach the UI, logs or a report. */
export function redact(text: string): string {
  return String(text ?? '')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[jwt]')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/-]+=*/gi, '$1 [redacted]') // before the key rule, which would consume "Bearer"
    .replace(/((?:access_)?token|secret|api[_-]?key|authorization|password)(["']?\s*[:=]\s*["']?)[^\s&"',;]+/gi, '$1$2[redacted]');
}

const reasonName = (r: number | undefined) => (r === undefined ? 'none' : (DisconnectReason as unknown as Record<number, string>)[r] ?? String(r));

/** Why an established connection ended, when we did not end it. */
export function failureFromDisconnect(reason: number | undefined): Failure {
  const name = reasonName(reason);
  switch (reason) {
    case DisconnectReason.CLIENT_INITIATED:
      // Not requested by this app: livekit-client closed it on pagehide/beforeunload/freeze or aborted internally.
      return failure('page-lifecycle', `disconnect reason ${name} without an app close`);
    case DisconnectReason.DUPLICATE_IDENTITY: return failure('duplicate', name);
    case DisconnectReason.PARTICIPANT_REMOVED: return failure('removed', name);
    case DisconnectReason.ROOM_DELETED:
    case DisconnectReason.ROOM_CLOSED: return failure('ended', name);
    case DisconnectReason.MEDIA_FAILURE: return failure('webrtc', name);
    case DisconnectReason.SIGNAL_CLOSE:
    case DisconnectReason.CONNECTION_TIMEOUT:
    case DisconnectReason.JOIN_FAILURE:
    case DisconnectReason.SERVER_SHUTDOWN:
    case DisconnectReason.MIGRATION:
    case DisconnectReason.STATE_MISMATCH: return failure('signal', name);
    default: return failure('unknown', name);
  }
}

/** Why a connection attempt (token + room.connect) failed. */
export function classifyConnectError(error: unknown): Failure {
  if (error instanceof LiveTokenError || (error as { name?: string })?.name === 'LiveTokenError') {
    const { status, message } = error as LiveTokenError;
    if (status === 0 || status === 408 || status === 429 || status >= 500) return failure('token', `token endpoint HTTP ${status || 'network'}`, status);
    return failure('token-denied', `token endpoint HTTP ${status}`, status, message || undefined);
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/doesn't seem to be supported|WebRTC isn't detected/i.test(message)) return failure('unsupported', message);
  const isConn = error instanceof ConnectionError || (error as { name?: string })?.name === 'ConnectionError';
  if (isConn) {
    const e = error as ConnectionError;
    const tag = `${e.reasonName ?? e.reason}${e.status ? ` HTTP ${e.status}` : ''}: ${message}`;
    switch (e.reason) {
      case ConnectionErrorReason.Cancelled: return failure('page-lifecycle', tag);
      case ConnectionErrorReason.LeaveRequest: return failureFromDisconnect(e.context as number | undefined);
      case ConnectionErrorReason.NotAllowed: return failure('signal', tag, e.status); // e.g. token rejected/expired: a new token is fetched
      case ConnectionErrorReason.InternalError:
        return /pc connection|peer ?connection|ice|dtls|transport/i.test(message) ? failure('webrtc', tag) : failure('signal', tag);
      default: return failure('signal', tag, e.status); // ServerUnreachable, WebSocket, Timeout, ServiceNotFound
    }
  }
  if (/pc connection|ice|peerconnection/i.test(message)) return failure('webrtc', message);
  if (/websocket|signal/i.test(message)) return failure('signal', message);
  return failure('unknown', message);
}

type RoomRecord = { gen: number; connected: boolean; closing: CloseIntent | null; detach: () => void };

export class LiveConnectionController<R extends RoomLike> {
  private readonly deps: ControllerDeps<R>;
  private readonly policy: RetryPolicy;
  private readonly rooms = new Map<R, RoomRecord>();
  private listeners = new Set<(s: Snapshot<R>) => void>();
  private gen = 0;
  private timer: unknown = null;
  private abort: AbortController | null = null;
  private ending = false;
  private hidden = false;
  private online = true;
  private snap: Snapshot<R>;

  constructor(deps: ControllerDeps<R>) {
    this.deps = deps;
    this.policy = { ...DEFAULT_POLICY, ...deps.policy };
    this.hidden = deps.isHidden?.() ?? false;
    this.online = deps.isOnline?.() ?? true;
    this.snap = { status: 'idle', room: null, roomSeq: 0, retry: 0, maxRetries: this.policy.maxRetries, nextRetryAt: null, paused: null,
      failure: null, everConnected: false, closedBy: null };
  }

  get snapshot(): Snapshot<R> { return this.snap; }

  subscribe(fn: (s: Snapshot<R>) => void): () => void {
    this.listeners.add(fn);
    fn(this.snap);
    return () => { this.listeners.delete(fn); };
  }

  /** Begin connecting. A no-op while an attempt is in flight or a connection is up (single flight). */
  start(): void {
    const s = this.snap.status;
    if (s === 'connecting' || s === 'connected' || s === 'reconnecting') return;
    this.ending = false;
    this.set({ retry: 0, failure: null, closedBy: null });
    void this.attempt('start');
  }

  /** Manual "retry now": resets the automatic budget; ignored while connecting or connected. */
  retryNow(): void {
    const s = this.snap.status;
    if (s === 'connecting' || s === 'connected' || s === 'reconnecting') return;
    this.set({ retry: 0, closedBy: null });
    void this.attempt('manual');
  }

  /** Close on purpose. Marks the Room as intentionally closed BEFORE disconnecting, so nothing retries. */
  stop(intent: CloseIntent): void {
    this.gen += 1;
    this.clearTimer();
    this.abort?.abort();
    this.abort = null;
    const room = this.snap.room;
    if (room) this.closeRoom(room, intent);
    this.log('close', { intent });
    this.set({ status: 'closed', room: null, nextRetryAt: null, paused: null, closedBy: intent });
  }

  /** The host is ending the class: any disconnect that follows is expected and never retried. */
  markEnding(on: boolean): void { this.ending = on; }

  setHidden(hidden: boolean): void {
    if (this.hidden === hidden) return;
    this.hidden = hidden;
    this.log(hidden ? 'page-hidden' : 'page-visible');
    if (hidden && this.snap.status === 'waiting' && this.timer !== null) {
      // Background tabs get throttled timers and frozen networking: wait for the person to come back.
      this.clearTimer();
      this.set({ paused: 'hidden', nextRetryAt: null });
    } else if (!hidden) this.resumeIfPaused('visible');
  }

  setOnline(online: boolean): void {
    if (this.online === online) return;
    this.online = online;
    this.log(online ? 'network-online' : 'network-offline');
    if (!online && this.snap.status === 'waiting' && this.timer !== null) {
      this.clearTimer();
      this.set({ paused: 'offline', nextRetryAt: null });
    } else if (online) this.resumeIfPaused('online');
  }

  dispose(): void { this.stop('unmount'); this.listeners.clear(); }

  // ------------------------------------------------------------------------------------------- internals

  private resumeIfPaused(why: string) {
    const s = this.snap;
    if (s.status === 'waiting' && s.paused && !this.hidden && this.online) { void this.attempt(why); return; }
    // A connection that failed only because the page was frozen or offline is tried again when it returns.
    if (s.status === 'failed' && s.failure && (s.failure.kind === 'offline' || s.failure.kind === 'page-lifecycle') && !this.hidden && this.online) {
      this.set({ retry: 0 });
      void this.attempt(why);
    }
  }

  private async attempt(trigger: string): Promise<void> {
    const gen = ++this.gen;
    this.clearTimer();
    this.abort?.abort();
    if (!this.online) { this.set({ status: 'waiting', paused: 'offline', nextRetryAt: null, failure: failure('offline', 'navigator.onLine=false') }); return; }
    if (this.hidden && this.snap.everConnected) { this.set({ status: 'waiting', paused: 'hidden', nextRetryAt: null }); return; }
    const abort = new AbortController();
    this.abort = abort;
    this.set({ status: 'connecting', paused: null, nextRetryAt: null });
    this.log('token-request', { trigger, retry: this.snap.retry });

    let token: TokenResult;
    try {
      token = await this.deps.fetchToken(abort.signal);
    } catch (error) {
      if (gen !== this.gen) return; // superseded or closed meanwhile
      const f = abort.signal.aborted ? failure('unknown', 'token request aborted') : classifyConnectError(error instanceof LiveTokenError ? error : new LiveTokenError(0, ''));
      this.log('token-failed', { kind: f.kind, status: f.status ?? null });
      this.lost(f);
      return;
    }
    if (gen !== this.gen) return;
    this.log('token-ok');

    const room = this.deps.createRoom();
    const record: RoomRecord = { gen, connected: false, closing: null, detach: () => undefined };
    this.attach(room, record);
    this.set({ room, roomSeq: this.snap.roomSeq + 1 });
    this.log('signal-connecting');

    try {
      await room.connect(token.serverUrl, token.token, this.deps.connectOptions);
    } catch (error) {
      if (record.closing || gen !== this.gen) {
        // The rejection of an attempt we closed ourselves ("Client initiated disconnect"): expected, never shown.
        this.log('stale-attempt-ignored', { closedBy: record.closing ?? 'superseded', error: errorText(error) });
        return;
      }
      const f = classifyConnectError(error);
      this.log('connect-failed', { kind: f.kind, detail: f.detail });
      this.forget(room);
      this.lost(f);
      return;
    }
    if (record.closing || gen !== this.gen) {
      // Connected after being superseded/closed: make sure it does not linger.
      if (!record.closing) this.closeRoom(room, 'unmount');
      return;
    }
    record.connected = true;
    const first = !this.snap.everConnected;
    this.set({ status: 'connected', retry: 0, failure: null, everConnected: true });
    this.log('connected', { first });
    try { this.deps.onConnected?.(room, { first }); } catch { /* a UI callback never breaks the connection */ }
  }

  private attach(room: R, record: RoomRecord) {
    const onDisconnected = (reason?: number) => this.onDisconnected(room, record, reason);
    const onReconnecting = () => { if (this.current(room, record)) { this.log('sdk-reconnecting'); this.set({ status: 'reconnecting' }); } };
    const onSignalReconnecting = () => { if (this.current(room, record)) { this.log('sdk-signal-reconnecting'); this.set({ status: 'reconnecting' }); } };
    const onReconnected = () => { if (this.current(room, record)) { this.log('sdk-reconnected'); this.set({ status: 'connected', failure: null }); } };
    const onMediaError = (e?: unknown) => this.log('media-error', { name: (e as Error | undefined)?.name ?? 'Error' });
    room.on(RoomEvent.Disconnected, onDisconnected as never);
    room.on(RoomEvent.Reconnecting, onReconnecting);
    room.on(RoomEvent.SignalReconnecting, onSignalReconnecting);
    room.on(RoomEvent.Reconnected, onReconnected);
    room.on(RoomEvent.MediaDevicesError, onMediaError as never);
    record.detach = () => {
      room.off(RoomEvent.Disconnected, onDisconnected as never);
      room.off(RoomEvent.Reconnecting, onReconnecting);
      room.off(RoomEvent.SignalReconnecting, onSignalReconnecting);
      room.off(RoomEvent.Reconnected, onReconnected);
      room.off(RoomEvent.MediaDevicesError, onMediaError as never);
    };
    this.rooms.set(room, record);
  }

  private current(room: R, record: RoomRecord) {
    return !record.closing && record.gen === this.gen && this.snap.room === room;
  }

  private onDisconnected(room: R, record: RoomRecord, reason?: number) {
    this.log('disconnected', { reason: reasonName(reason), intentional: record.closing ?? null, stale: record.gen !== this.gen });
    if (record.closing) { this.forget(room); return; }     // we closed it: never a failure
    if (!this.current(room, record)) { this.forget(room); return; } // an old Room: cannot touch the current one
    if (!record.connected) return; // still connecting: the connect() rejection carries the real error and decides
    this.forget(room);
    if (this.ending) { this.set({ status: 'closed', room: null, closedBy: 'end-class', failure: failure('ended', reasonName(reason)) }); return; }
    this.lost(failureFromDisconnect(reason));
  }

  private lost(f: Failure) {
    this.set({ room: null });
    if (!f.retryable) { this.set({ status: 'failed', failure: f, nextRetryAt: null, paused: null }); return; }
    if (this.snap.retry >= this.policy.maxRetries) {
      this.log('retries-exhausted', { kind: f.kind });
      this.set({ status: 'failed', failure: f, nextRetryAt: null, paused: null });
      return;
    }
    const retry = this.snap.retry + 1;
    if (!this.online || this.hidden) {
      this.set({ status: 'waiting', retry, failure: f, paused: this.online ? 'hidden' : 'offline', nextRetryAt: null });
      return;
    }
    const delay = backoffDelay(retry, this.policy, this.deps.random);
    const now = this.deps.now?.() ?? Date.now();
    this.set({ status: 'waiting', retry, failure: f, paused: null, nextRetryAt: now + delay });
    this.log('retry-scheduled', { retry, delayMs: delay, kind: f.kind });
    const gen = this.gen;
    this.timer = (this.deps.setTimer ?? setTimeout)(() => {
      this.timer = null;
      if (gen === this.gen && this.snap.status === 'waiting') void this.attempt('auto');
    }, delay);
  }

  private closeRoom(room: R, intent: CloseIntent) {
    const record = this.rooms.get(room);
    if (record) record.closing = intent;
    void room.disconnect().catch(() => undefined);
  }

  private forget(room: R) {
    const record = this.rooms.get(room);
    if (!record) return;
    record.detach();
    this.rooms.delete(room);
  }

  private clearTimer() {
    if (this.timer !== null) (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = null;
  }

  private set(patch: Partial<Snapshot<R>>) {
    this.snap = { ...this.snap, ...patch };
    for (const fn of this.listeners) fn(this.snap);
  }

  private log(type: string, detail?: DiagEvent['detail']) {
    try { this.deps.log?.({ type, detail }); } catch { /* diagnostics never break the connection */ }
  }
}

function errorText(error: unknown) {
  return redact(error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 200);
}
