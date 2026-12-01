'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { RoomAudioRenderer, useRoomContext } from '@livekit/components-react';
import { AnnouncementBanner, BreakoutHostPanel, BreakoutStudentRoom, BreakoutVisit, useBreakoutMe, type MyBreakout } from '@/components/live/breakout/Breakout';
import '@livekit/components-styles';
import { Loader2, PanelLeft, Radio } from 'lucide-react';
import { ChatBox, LiveNotice, useLiveChat } from '@/components/live/LiveRoomParts';
import { Reactions, ShareClassButton, useClassEvents } from '@/components/live/ClassroomInteractions';
import { BrowserSupportNotice, ConnectionScreen } from '@/components/live/LiveConnectionHelp';
import { LiveRoomProvider, fetchLiveToken, useLiveConnection } from '@/components/live/useLiveConnection';
import type { Failure } from '@/lib/live-connection';
import { RecordingNotice, useRecordingNotice } from '@/components/live/recording/ClassroomRecording';
import { HostActivityPanel, QaPanel, StudentActivityOverlay, StudentActivityTab, useActivity } from '@/components/live/activity/ClassroomActivity';
import { ClassroomMainStage, StageModeSwitch, useClassroomBoard, useStageMode } from '@/components/live/whiteboard/ClassroomBoard';
import { BoardPermissions } from '@/components/live/whiteboard/Whiteboard';
import {
  ClassroomPreJoin, ClassroomStage, ClassroomStatus, DeviceSettings, HandButton, KQC_CSS, LeaveButton, MediaToggles,
  ParticipantsPanel, ReconnectingBanner, SidePanel, ViewSwitcher, roomOptionsFor, useClassroomPanel, useClassroomSettings,
  useClassroomShortcuts, type ClassroomSettings, type JoinChoices, type StageView,
} from '@/components/live/ClassroomPro';

const WAIT_POLL_MS = 10_000;

function AssistantTab({ liveId, board, onVisit }: { liveId: string; board: ReturnType<typeof useClassroomBoard>; onVisit: (roomId: string, s: { endsAt: string | null; closingAt: string | null; offset: number }) => void }) {
  const panel = useClassroomPanel(liveId);
  return <><ParticipantsPanel panel={panel} /><BreakoutHostPanel liveId={liveId} onVisit={onVisit} /><h3 className="kqc-note" style={{ fontWeight: 700 }}>الرسم على السبورة</h3><BoardPermissions sync={board.sync} seats={panel.state?.participants ?? []} /></>;
}

function ViewerRoom({ liveId, initialSettings, assistant, onLeave, breakout }: { liveId: string; initialSettings: ClassroomSettings | null; assistant: boolean; onLeave: () => void; breakout: MyBreakout | null }) {
  const room = useRoomContext();
  const [visiting, setVisiting] = useState<{ roomId: string; endsAt: string | null; closingAt: string | null; offset: number } | null>(null);
  const visit = (roomId: string, s: { endsAt: string | null; closingAt: string | null; offset: number }) => {
    void room.localParticipant.setMicrophoneEnabled(false).catch(() => undefined);
    void room.localParticipant.setCameraEnabled(false).catch(() => undefined);
    setVisiting({ roomId, ...s });
  };
  const [view, setView] = useState<StageView>('speaker');
  const [panelOpen, setPanelOpen] = useState(true);
  const [deviceError, setDeviceError] = useState('');
  const chat = useLiveChat(liveId);
  const { send, reaction } = useClassEvents(liveId);
  const settings = useClassroomSettings(initialSettings);
  const board = useClassroomBoard(liveId);
  const activity = useActivity(liveId);
  const notice = useRecordingNotice(liveId);
  const [mode, setMode] = useStageMode(board.sync);
  useClassroomShortcuts({ p: () => setPanelOpen(v => !v) });
  const chatOn = settings?.chatEnabled !== false || assistant;
  // Chat, reactions and polls are independent switches; polls are never affected by either.
  const reactionsOn = settings?.reactionsEnabled !== false;
  const tabs = [
    { id: 'chat', label: 'الدردشة', content: <ChatBox chat={chat} disabled={!chatOn} /> },
    // Polls, quizzes and Q&A are independent of the chat and reaction switches.
    { id: 'activity', label: 'التفاعل', content: assistant ? <HostActivityPanel api={activity} /> : <StudentActivityTab api={activity} /> },
    { id: 'qa', label: 'الأسئلة', content: <QaPanel api={activity} /> },
    ...(assistant ? [{ id: 'assist', label: 'إدارة (مساعد)', content: <AssistantTab liveId={liveId} board={board} onVisit={visit} /> }] : []),
    { id: 'devices', label: 'الأجهزة', content: <DeviceSettings /> },
  ];
  return (
    <div dir="rtl" className="kqc">
      <style>{KQC_CSS}</style>
      <header className="kqc-top">
        <div className="kqc-row">
          <span className="kqc-chip live"><Radio size={13} /> مباشر</span>
          <ClassroomStatus />
          {assistant && <span className="kqc-chip gold">أنت مساعد المدرّب</span>}
          {reaction && reactionsOn && <span className="kqc-chip gold" role="status">{reaction}</span>}
        </div>
        <div className="kqc-row">
          <StageModeSwitch mode={mode} setMode={setMode} />
          {mode === 'video' && <ViewSwitcher view={view} setView={setView} />}
          <LeaveButton onLeave={onLeave} />
        </div>
      </header>
      <ReconnectingBanner />
      <RecordingNotice notice={notice} />
      {breakout && <AnnouncementBanner items={breakout.announcements} now={breakout.serverNow} />}
      {breakout?.canRejoin && <p className="kqc-alert" role="status">مجموعتك ما زالت مفتوحة. <button type="button" className="kqc-btn" onClick={() => void fetch(`/api/live/${encodeURIComponent(liveId)}/breakout`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'rejoin' }) })}>العودة إلى المجموعة</button></p>}
      {deviceError && <p className="kqc-alert err" role="alert">{deviceError}</p>}
      <div className="kqc-body">
        {/* Hidden (not unmounted) while visiting a group: adaptive stream pauses the class video, the board keeps its state. */}
        <main className="kqc-stage" aria-label="المسرح الرئيسي" style={{ position: 'relative', ...(visiting ? { display: 'none' } : {}) }}>
          <ClassroomMainStage liveId={liveId} board={board} mode={mode} video={<ClassroomStage view={view} />} />
          {!assistant && <StudentActivityOverlay api={activity} />}
        </main>
        <SidePanel open={panelOpen} tabs={tabs} />
      </div>
      <RoomAudioRenderer muted={!!visiting} />
      {visiting && <BreakoutVisit liveId={liveId} roomId={visiting.roomId} offset={visiting.offset} endsAt={visiting.endsAt} closingAt={visiting.closingAt} onLeave={() => setVisiting(null)} />}
      <nav className="kqc-bar" aria-label="أدوات الحصة">
        <HandButton liveId={liveId} />
        {/* Shown only once the host grants a source on the LiveKit server; state comes from LiveKit itself. */}
        {/* While recording, media controls appear only after the student confirmed the recording notice. */}
        {notice.acknowledged && <MediaToggles screenAllowed={settings?.screenShareAllowed !== false} onError={setDeviceError} />}
        {reactionsOn && <Reactions send={send} />}
        <ShareClassButton liveId={liveId} />
        <button type="button" className="kqc-btn" aria-pressed={panelOpen} onClick={() => setPanelOpen(v => !v)} title="اللوحة الجانبية (Alt+P)">
          <PanelLeft size={17} /><span className="kqc-label">اللوحة</span>
        </button>
      </nav>
    </div>
  );
}

type Gate = { title: string; message: string; poll: boolean } | null;
const TOKEN_REUSE_MS = 60_000;

export default function LiveRoomPage() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const [settings, setSettings] = useState<ClassroomSettings | null>(null);
  const [assistant, setAssistant] = useState(false);
  const [error, setError] = useState('');
  const [gate, setGate] = useState<Gate>(null);
  const [ended, setEnded] = useState<{ title: string; message: string; rejoin: boolean } | null>(null);
  const [choices, setChoices] = useState<JoinChoices | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const alive = useRef(true);
  const loadRef = useRef<() => void>(() => undefined);
  /** The admission check's token is reused only while fresh (tokens live 5 minutes; pre-join can take longer). */
  const prefetched = useRef<{ token: string; serverUrl: string; at: number } | null>(null);
  const tokenUrl = `/api/live/token?id=${encodeURIComponent(id)}`;

  // Admission: host not connected yet (425) and the waiting room (202) are polled; nothing connects meanwhile.
  const load = useCallback(() => {
    clearTimeout(timer.current);
    fetch(tokenUrl, { cache: 'no-store' })
      .then(r => r.json().then(d => ({ status: r.status, d })))
      .then(({ status, d }) => {
        if (!alive.current) return;
        if (status === 425 || status === 202) {
          setReady(false);
          setGate(status === 425 ? { title: 'لم يبدأ البث بعد', message: 'ستنضم تلقائياً فور اتصال المدرّب. يمكنك إبقاء هذه الصفحة مفتوحة.', poll: true }
            : { title: 'غرفة الانتظار', message: d.error || 'سيسمح لك المدرّب بالدخول قريباً.', poll: true });
          timer.current = setTimeout(() => loadRef.current(), status === 202 ? 5000 : WAIT_POLL_MS);
          return;
        }
        setGate(null);
        if (status !== 200 || !d.token) { setError(d.error || 'تعذّر الانضمام للبث'); return; }
        prefetched.current = { token: d.token, serverUrl: d.serverUrl, at: Date.now() };
        setSettings(d.settings ?? null); setAssistant(d.seatRole === 'assistant'); setReady(true);
      })
      .catch(() => { if (alive.current) setError('تعذّر الاتصال بموقع الأكاديمية'); });
  }, [tokenUrl]);
  useEffect(() => { loadRef.current = load; }, [load]);
  useEffect(() => { alive.current = true; const first = setTimeout(load, 0); return () => { clearTimeout(first); alive.current = false; clearTimeout(timer.current); }; }, [load]);

  // Where the server says this student is. In a group, the class connection is closed on purpose (not retried);
  // back in the class, a new connection with a fresh token is opened.
  const breakout = useBreakoutMe(id);
  const inGroup = breakout.me?.mode === 'room' && !!breakout.me.room;

  const fetchToken = useCallback(async (signal: AbortSignal) => {
    const fresh = prefetched.current;
    prefetched.current = null;
    if (fresh && Date.now() - fresh.at < TOKEN_REUSE_MS) return fresh;
    const r = await fetchLiveToken(tokenUrl, signal);
    setAssistant(r.data.seatRole === 'assistant');
    return r;
  }, [tokenUrl]);

  const onFailed = useCallback((f: Failure) => {
    if (f.kind === 'token-denied' && (f.status === 425 || f.status === 202)) { setReady(false); loadRef.current(); return; }
    if (f.kind === 'token-denied') { setError(f.message); return; }
    if (f.kind === 'ended') { setEnded({ title: 'انتهت الحصة', message: 'أنهى المدرّب هذه الحصة.', rejoin: false }); return; }
    if (f.kind === 'removed') { setEnded({ title: 'خرجت من الحصة', message: 'أزالك المدرّب من هذه الحصة.', rejoin: false }); return; }
    if (f.kind === 'duplicate') setEnded({ title: 'الحصة مفتوحة في مكان آخر', message: 'دخلت بحسابك من نافذة أو جهاز آخر.', rejoin: true });
  }, []);

  const options = useMemo(() => (choices ? roomOptionsFor(choices) : undefined), [choices]);
  const conn = useLiveConnection({ sessionKey: `room:${id}`, enabled: ready && !!choices && !inGroup && !ended && !error,
    fetchToken, roomOptions: options, onFailed });
  const { room, status, leave } = conn;
  const back = <button type="button" className="btn btn-solid" onClick={() => router.push('/live')}>العودة للبثوث</button>;

  if (ended) return <LiveNotice title={ended.title} message={ended.message}
    action={ended.rejoin ? <div style={{ display: 'flex', gap: 10 }}><button type="button" className="btn btn-solid" onClick={() => setEnded(null)}>إعادة الدخول</button>{back}</div> : back} />;
  if (error) return <LiveNotice title="لا يمكن الانضمام للبث" message={error} action={back} />;
  if (gate) return <LiveNotice title={gate.title} message={gate.message} action={<Loader2 size={40} color="var(--primary)" className="kq-spin" />} />;
  if (!ready) return <LiveNotice title="جاري الاتصال بالبث" message="نتحقق من اشتراكك في الكورس…" action={<Loader2 size={40} color="var(--primary)" className="kq-spin" />} />;
  if (!choices) return <BrowserSupportNotice role="student"><ClassroomPreJoin title="الاستعداد لدخول الحصة" role="student" onJoin={setChoices} /></BrowserSupportNotice>;

  // In a group: the class connection is not open at all (one LiveKit connection, one audio source).
  if (inGroup && breakout.me) {
    return <BreakoutStudentRoom liveId={id} me={breakout.me} offset={breakout.offset} choices={choices} reload={breakout.reload} />;
  }

  if (!room || (status !== 'connected' && status !== 'reconnecting')) {
    return <ConnectionScreen status={status} failure={conn.failure} retry={conn.retry} maxRetries={conn.maxRetries} nextRetryAt={conn.nextRetryAt}
      paused={conn.paused} role="student" onRetry={conn.retryNow} />;
  }
  return (
    // Students join without publishing; the host grants sources on the LiveKit server when needed.
    <LiveRoomProvider key={conn.roomSeq} room={room}>
      <ViewerRoom liveId={id} initialSettings={settings} assistant={assistant} breakout={breakout.me}
        onLeave={() => { leave(); setEnded({ title: 'غادرت الحصة', message: 'يمكنك العودة ما دامت الحصة قائمة.', rejoin: true }); }} />
    </LiveRoomProvider>
  );
}
