'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { RoomAudioRenderer, useRoomContext } from '@livekit/components-react';
import '@livekit/components-styles';
import { ConnectionState, RoomEvent, type Participant, type Room } from 'livekit-client';
import { Loader2, PanelLeft, Radio, StopCircle } from 'lucide-react';
import { ChatBox, LiveNotice, useLiveChat } from '@/components/live/LiveRoomParts';
import { Reactions, ShareClassButton, useClassEvents } from '@/components/live/ClassroomInteractions';
import { BreakoutHostPanel, BreakoutVisit } from '@/components/live/breakout/Breakout';
import { AttendanceLivePanel } from '@/components/live/attendance/Attendance';
import { RecordingControl, RecordingList, useRecording } from '@/components/live/recording/ClassroomRecording';
import { HostActivityPanel, QaPanel, useActivity } from '@/components/live/activity/ClassroomActivity';
import { BrowserSupportNotice, ConnectionScreen } from '@/components/live/LiveConnectionHelp';
import { LiveRoomProvider, fetchLiveToken, useLiveConnection } from '@/components/live/useLiveConnection';
import { liveDiagnostics } from '@/components/live/live-diagnostics-store';
import { LiveTokenError } from '@/lib/live-connection';
import { ClassroomMainStage, StageModeSwitch, useClassroomBoard, useStageMode } from '@/components/live/whiteboard/ClassroomBoard';
import { BoardPermissions } from '@/components/live/whiteboard/Whiteboard';
import {
  ClassSettingsPanel, ClassroomPreJoin, ClassroomStage, ClassroomStatus, DeviceSettings, KQC_CSS, MediaToggles,
  ParticipantsPanel, ReconnectingBanner, SidePanel, ViewSwitcher, roomOptionsFor, useClassroomPanel, useClassroomSettings,
  useClassroomShortcuts, type ClassroomSettings, type JoinChoices, type StageView,
} from '@/components/live/ClassroomPro';

type Phase = 'connecting' | 'live' | 'start-failed';

async function setStatus(id: string, action: 'start' | 'end'): Promise<{ roomClosed?: boolean }> {
  const res = await fetch(`/api/live/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'تعذّر تحديث حالة الجلسة');
  return data;
}

function StudioRoom({ liveId, phase, startError, mediaError, initialSettings, onEnd }: {
  liveId: string; phase: Phase; startError: string; mediaError: string; initialSettings: ClassroomSettings | null; onEnd: () => Promise<void>;
}) {
  const [view, setView] = useState<StageView>('speaker');
  const [panelOpen, setPanelOpen] = useState(true);
  const [deviceError, setDeviceError] = useState('');
  const [ending, setEnding] = useState(false);
  const chat = useLiveChat(liveId);
  const { send, reaction } = useClassEvents(liveId);
  const panel = useClassroomPanel(liveId);
  const settings = useClassroomSettings(initialSettings);
  const board = useClassroomBoard(liveId);
  const activity = useActivity(liveId);
  const recording = useRecording(liveId);
  const mainRoom = useRoomContext();
  const [visiting, setVisiting] = useState<{ roomId: string; endsAt: string | null; closingAt: string | null; offset: number } | null>(null);
  // Visiting a group: the host stays connected to the class (so it never empties and its recording goes on)
  // but with microphone, camera and screen off there, and the lecture audio muted locally.
  const visit = (roomId: string, s: { endsAt: string | null; closingAt: string | null; offset: number }) => {
    void mainRoom.localParticipant.setMicrophoneEnabled(false).catch(() => undefined);
    void mainRoom.localParticipant.setCameraEnabled(false).catch(() => undefined);
    void mainRoom.localParticipant.setScreenShareEnabled(false).catch(() => undefined);
    setVisiting({ roomId, ...s });
  };
  const [mode, setMode] = useStageMode(board.sync);
  useClassroomShortcuts({ p: () => setPanelOpen(v => !v) });
  const pending = panel.state?.participants.filter(p => p.status === 'pending').length ?? 0;
  const openQuestions = activity.data?.questions.filter(q => !q.hidden && !q.answered).length ?? 0;
  const hands = panel.state?.participants.filter(p => p.status === 'admitted' && p.handRaisedAt).length ?? 0;
  const end = async () => {
    if (!confirm('إنهاء الحصة للجميع؟ سيُغلق البث وتخرج جميع الحسابات من الغرفة.')) return;
    setEnding(true);
    await onEnd();
    setEnding(false);
  };
  return (
    <div dir="rtl" className="kqc">
      <style>{KQC_CSS}</style>
      <header className="kqc-top">
        <div className="kqc-row">
          <span className={`kqc-chip ${phase === 'live' ? 'live' : ''}`}><Radio size={13} /> {phase === 'live' ? 'مباشر الآن' : phase === 'start-failed' ? 'لم يبدأ البث' : 'جاري بدء البث…'}</span>
          <ClassroomStatus />
          {settings?.locked && <span className="kqc-chip">الحصة مقفلة</span>}
          {reaction && settings?.reactionsEnabled !== false && <span className="kqc-chip gold" role="status">{reaction}</span>}
        </div>
        <div className="kqc-row">
          {phase === 'live' && <RecordingControl rec={recording} />}
          <StageModeSwitch mode={mode} setMode={setMode} />
          {mode === 'video' && <ViewSwitcher view={view} setView={setView} />}
          <button type="button" onClick={() => void end()} disabled={ending} className="kqc-btn danger">
            {ending ? <Loader2 size={17} className="kq-spin" /> : <StopCircle size={17} />}<span className="kqc-label">إنهاء الحصة</span>
          </button>
        </div>
      </header>
      {/* Start/end failures come from the Academy API, not from LiveKit: shown as such, never as a stream failure. */}
      {startError && <p className="kqc-alert err" role="alert">{startError}</p>}
      {mediaError && !deviceError && <p className="kqc-alert err" role="alert">{mediaError}</p>}
      <ReconnectingBanner />
      {deviceError && <p className="kqc-alert err" role="alert">{deviceError}</p>}
      <div className="kqc-body">
        <main className="kqc-stage" aria-label="المسرح الرئيسي" style={visiting ? { display: 'none' } : undefined}><ClassroomMainStage liveId={liveId} board={board} mode={mode} video={<ClassroomStage view={view} />} /></main>
        <SidePanel open={panelOpen} tabs={[
          { id: 'people', label: `المشاركون${pending ? ` • ${pending} ينتظر` : ''}${hands ? ` • ✋${hands}` : ''}`, content: <ParticipantsPanel panel={panel} /> },
          { id: 'chat', label: 'الدردشة', content: <ChatBox chat={chat} /> },
          { id: 'activity', label: 'التفاعل', content: <HostActivityPanel api={activity} /> },
          { id: 'breakout', label: 'الغرف الفرعية', content: <BreakoutHostPanel liveId={liveId} onVisit={visit} /> },
          { id: 'attendance', label: 'الحضور', content: <AttendanceLivePanel liveId={liveId} /> },
          { id: 'qa', label: `الأسئلة${openQuestions ? ` • ${openQuestions}` : ''}`, content: <QaPanel api={activity} /> },
          { id: 'board', label: 'السبورة', content: <BoardPermissions sync={board.sync} seats={panel.state?.participants ?? []} /> },
          { id: 'settings', label: 'الإعدادات', content: <><ClassSettingsPanel panel={panel} /><RecordingList rec={recording} /><DeviceSettings /></> },
        ]} />
      </div>
      {/* The only audio renderer for the class: muted while the host visits a group, so two rooms are never heard at once. */}
      <RoomAudioRenderer muted={!!visiting} />
      {visiting && <BreakoutVisit liveId={liveId} roomId={visiting.roomId} offset={visiting.offset} endsAt={visiting.endsAt} closingAt={visiting.closingAt} onLeave={() => setVisiting(null)} />}
      <nav className="kqc-bar" aria-label="أدوات البث">
        <MediaToggles onError={setDeviceError} />
        <Reactions send={send} />
        <ShareClassButton liveId={liveId} />
        <button type="button" className="kqc-btn" aria-pressed={panelOpen} onClick={() => setPanelOpen(v => !v)} title="اللوحة الجانبية (Alt+P)">
          <PanelLeft size={17} /><span className="kqc-label">اللوحة</span>
        </button>
      </nav>
    </div>
  );
}

const TOKEN_REUSE_MS = 60_000;

function mediaErrorText(e: unknown) {
  const name = e instanceof Error ? e.name : '';
  return name === 'NotAllowedError' ? 'البث متصل، لكن المتصفح رفض الكاميرا أو الميكروفون؛ اسمح بهما من إعدادات الموقع ثم شغّلهما من شريط الأدوات.'
    : name === 'NotFoundError' ? 'البث متصل، لكن لم يُعثر على كاميرا أو ميكروفون.'
      : name === 'NotReadableError' ? 'البث متصل، لكن الكاميرا أو الميكروفون مستخدمان من تطبيق آخر.'
        : 'البث متصل، لكن تعذّر تشغيل الكاميرا أو الميكروفون.';
}

export default function StudioPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const [settings, setSettings] = useState<ClassroomSettings | null>(null);
  const [error, setError] = useState('');
  const [choices, setChoices] = useState<JoinChoices | null>(null);
  const [phase, setPhase] = useState<Phase>('connecting');
  const [startError, setStartError] = useState('');
  const [mediaError, setMediaError] = useState('');
  const started = useRef(false);
  /** The preflight token is reused only if still fresh (tokens live 5 minutes; the pre-join screen can take longer). */
  const prefetched = useRef<{ token: string; serverUrl: string; at: number } | null>(null);
  /** What the host last had on (mic/camera), restored after a full reconnect instead of re-enabling everything. */
  const media = useRef<{ mic: boolean; cam: boolean } | null>(null);
  const tokenUrl = `/api/live/token?id=${encodeURIComponent(id)}`;

  // Preflight: who may host, and the class settings. Only a host gets a publishing token.
  useEffect(() => {
    const abort = new AbortController();
    fetchLiveToken(tokenUrl, abort.signal).then(({ token, serverUrl, data }) => {
      if (!data.canPublish) { router.replace(`/live/room/${encodeURIComponent(id)}`); return; }
      prefetched.current = { token, serverUrl, at: Date.now() };
      setSettings((data.settings as ClassroomSettings | null) ?? null);
      setReady(true);
    }).catch(e => {
      if (abort.signal.aborted) return;
      setError(e instanceof LiveTokenError && e.status !== 0 && e.message ? e.message : 'تعذّر الاتصال بموقع الأكاديمية للحصول على إذن الدخول.');
    });
    return () => abort.abort();
  }, [id, router, tokenUrl]);

  const fetchToken = useCallback(async (signal: AbortSignal) => {
    const fresh = prefetched.current;
    prefetched.current = null;
    if (fresh && Date.now() - fresh.at < TOKEN_REUSE_MS) return fresh;
    const r = await fetchLiveToken(tokenUrl, signal);
    if (!r.data.canPublish) throw new LiveTokenError(403, 'لم تعد تملك صلاحية تقديم هذه الحصة');
    return r;
  }, [tokenUrl]);

  const onConnected = useCallback((room: Room, { first }: { first: boolean }) => {
    if (!choices) return;
    if (first || !media.current) media.current = { mic: choices.audioEnabled, cam: choices.videoEnabled };
    const want = media.current;
    setMediaError('');
    // Camera/mic failures are reported as media problems: the connection itself is up.
    Promise.all([room.localParticipant.setMicrophoneEnabled(want.mic), room.localParticipant.setCameraEnabled(want.cam)])
      .catch(e => { liveDiagnostics.add({ type: 'media-error', detail: { name: e instanceof Error ? e.name : 'Error' } }); setMediaError(mediaErrorText(e)); });
    // LIVE is recorded only after the host really connected to LiveKit; a reconnect never restarts it.
    if (started.current) return;
    started.current = true;
    setStatus(id, 'start').then(() => { setPhase('live'); setStartError(''); })
      .catch(e => { setPhase('start-failed'); setStartError(e instanceof Error ? e.message : 'تعذّر بدء البث'); started.current = false; });
  }, [choices, id]);

  const options = useMemo(() => (choices ? roomOptionsFor(choices) : undefined), [choices]);
  const conn = useLiveConnection({ sessionKey: `studio:${id}`, enabled: ready && !!choices, fetchToken, roomOptions: options, onConnected });
  const { room, status, failure, markEnding, leave } = conn;

  // Remember the host's own mic/camera choices while connected (mute/unmute and newly published tracks).
  useEffect(() => {
    if (!room) return;
    const sync = (_pub?: unknown, participant?: Participant) => {
      if (participant && participant !== room.localParticipant) return;
      if (room.state !== ConnectionState.Connected) return;
      media.current = { mic: room.localParticipant.isMicrophoneEnabled, cam: room.localParticipant.isCameraEnabled };
    };
    room.on(RoomEvent.LocalTrackPublished, sync).on(RoomEvent.TrackMuted, sync).on(RoomEvent.TrackUnmuted, sync);
    return () => { room.off(RoomEvent.LocalTrackPublished, sync).off(RoomEvent.TrackMuted, sync).off(RoomEvent.TrackUnmuted, sync); };
  }, [room]);

  // The class was ended (room deleted on the server): back to the host's list.
  useEffect(() => {
    if (status === 'failed' && failure?.kind === 'ended') router.push('/instructor/live');
  }, [status, failure, router]);

  const handleEnd = useCallback(async () => {
    // From here, a disconnect is the expected result of ending the class: never retried.
    markEnding(true);
    try {
      const result = await setStatus(id, 'end');
      // The class is ended in the database either way. If LiveKit could not close the room, say so and let
      // the host retry (PATCH end is idempotent and only ever targets this session's own room).
      if (result.roomClosed === false) {
        setStartError('أُنهيت الحصة في المنصة، لكن تعذّر إغلاق غرفة البث على خادم LiveKit. اضغط «إنهاء الحصة» مرة أخرى لإعادة المحاولة.');
        return;
      }
      leave();
      router.push('/instructor/live');
    } catch (e) { markEnding(false); setStartError(e instanceof Error ? e.message : 'تعذّر إنهاء البث'); }
  }, [id, router, markEnding, leave]);

  if (error) return <LiveNotice title="لا يمكن فتح الاستوديو" message={error}
    action={<button type="button" className="btn btn-solid" onClick={() => router.push('/instructor/live')}>بثوثي المباشرة</button>} />;
  if (!ready) return <LiveNotice title="جاري تجهيز الاستوديو" message="نتحقق من صلاحيتك ونجهّز اتصال البث…" action={<Loader2 size={40} color="var(--primary)" className="kq-spin" />} />;
  if (!choices) return <BrowserSupportNotice role="host"><ClassroomPreJoin title="الاستعداد لبدء البث" role="host" onJoin={setChoices} /></BrowserSupportNotice>;

  if (!room || (status !== 'connected' && status !== 'reconnecting')) {
    return <ConnectionScreen status={status} failure={failure} retry={conn.retry} maxRetries={conn.maxRetries} nextRetryAt={conn.nextRetryAt}
      paused={conn.paused} role="host" onRetry={conn.retryNow}
      extra={startError ? <p className="kqc-alert err" role="alert">{startError}</p> : null} />;
  }
  return (
    // A new Room (full reconnect) gets a fresh classroom UI, exactly as a new <LiveKitRoom key> did.
    <LiveRoomProvider key={conn.roomSeq} room={room}>
      <StudioRoom liveId={id} phase={phase} startError={startError} mediaError={mediaError} initialSettings={settings} onEnd={handleEnd} />
    </LiveRoomProvider>
  );
}
