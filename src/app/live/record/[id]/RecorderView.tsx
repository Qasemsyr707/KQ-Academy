'use client';

/**
 * KQ Classroom Pro — recording template. LiveKit Egress opens this page headless as a hidden participant
 * (it appends ?url=&token= for its own recorder identity); `rt` is the class-scoped, read-only token this
 * app put in the template URL. The page shows exactly what is recorded:
 *  - the board (pages, PDF, drawings, page changes) whenever the host puts it on the stage, with the host's
 *    camera small; otherwise a shared screen, otherwise the host's camera;
 *  - the audio of everyone who publishes audio (students only when the host granted the microphone).
 * Chat, Q&A, polls, participant lists and names of students are never rendered.
 * It signals START_RECORDING once connected and the board is loaded, and END_RECORDING when the room ends.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { LiveKitRoom, RoomAudioRenderer, VideoTrack, useTracks, type TrackReference } from '@livekit/components-react';
import { Track } from 'livekit-client';
import { BoardReplica, pageElements, type BoardOp, type BoardState } from '@/lib/whiteboard-model';
import { ElementShape, PdfBackground } from '@/components/live/whiteboard/Whiteboard';
import { THEMES, type Theme } from '@/components/live/whiteboard/render';
import type { BoardPage } from '@/components/live/whiteboard/useBoardSync';

type Feed = { seq: number; theme: 'light' | 'dark'; stage: 'video' | 'board'; activePageId: string | null; pages: BoardPage[]; ops?: BoardOp[]; state?: BoardState };

function useBoardFeed(liveId: string, rt: string) {
  const replica = useRef(new BoardReplica());
  const [view, setView] = useState<{ meta: Omit<Feed, 'ops' | 'state'>; state: BoardState } | null>(null);
  const loaded = useRef(false);
  useEffect(() => {
    let alive = true;
    const tick = async () => {
      try {
        const after = loaded.current ? `?after=${replica.current.seq}` : '';
        const r = await fetch(`/api/live/${encodeURIComponent(liveId)}/recording/feed${after}`, { cache: 'no-store', headers: { 'x-kq-recorder': rt } });
        if (!r.ok) return;
        const d = await r.json() as Feed;
        const { ops, state, ...meta } = d;
        if (state) replica.current.reset(meta.seq, state);
        for (const op of ops ?? []) replica.current.receive(op);
        loaded.current = true;
        if (alive) setView({ meta, state: replica.current.state });
      } catch { /* next tick */ }
    };
    void tick();
    const t = setInterval(() => void tick(), 1000);
    return () => { alive = false; clearInterval(t); };
  }, [liveId, rt]);
  return view;
}

function BoardStage({ liveId, rt, feed }: { liveId: string; rt: string; feed: NonNullable<ReturnType<typeof useBoardFeed>> }) {
  const page = feed.meta.pages.find(p => p.id === feed.meta.activePageId) ?? feed.meta.pages[0];
  if (!page) return null;
  const theme: Theme = feed.meta.theme === 'dark' && page.kind !== 'pdf' ? 'dark' : 'light';
  const fileUrl = (fileId: string) => `/api/live/${encodeURIComponent(liveId)}/recording/feed/files/${encodeURIComponent(fileId)}?rt=${encodeURIComponent(rt)}`;
  return (
    <svg viewBox={`0 0 ${page.width} ${page.height}`} preserveAspectRatio="xMidYMid meet" style={{ width: '100%', height: '100%', display: 'block' }}>
      <rect x={0} y={0} width={page.width} height={page.height} fill={page.kind === 'pdf' ? '#fff' : THEMES[theme].board} />
      {page.kind === 'pdf' && page.fileId && <PdfBackground page={page} url={fileUrl(page.fileId)} />}
      {pageElements(feed.state, page.id).map(e => <ElementShape key={e.id} e={e} theme={theme} selected={false} />)}
    </svg>
  );
}

function Stage({ liveId, rt, feed }: { liveId: string; rt: string; feed: ReturnType<typeof useBoardFeed> }) {
  const tracks = useTracks([Track.Source.Camera, Track.Source.ScreenShare], { onlySubscribed: true }) as TrackReference[];
  const hostCamera = tracks.find(t => t.source === Track.Source.Camera && t.participant.metadata === 'kq-role:host');
  const screen = tracks.find(t => t.source === Track.Source.ScreenShare);
  const board = feed?.meta.stage === 'board';
  const main = board ? null : screen ?? hostCamera;
  const pip = board || (screen && hostCamera) ? hostCamera : undefined;
  return (
    <div style={{ position: 'relative', width: '100%', height: '100%', background: '#1c1e21' }}>
      {board && feed ? <BoardStage liveId={liveId} rt={rt} feed={feed} />
        : main ? <VideoTrack trackRef={main} style={{ width: '100%', height: '100%', objectFit: 'contain' }} />
          : <div style={{ display: 'grid', placeItems: 'center', height: '100%', color: '#bdb5a6', fontFamily: 'Cairo, sans-serif', fontSize: 28 }}>KQ Academy</div>}
      {pip && pip !== main && (
        <div style={{ position: 'absolute', insetInlineEnd: 24, bottom: 24, width: '22%', aspectRatio: '16/9', borderRadius: 12, overflow: 'hidden', border: '2px solid rgba(201,164,92,.6)' }}>
          <VideoTrack trackRef={pip} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
        </div>
      )}
      <div style={{ position: 'absolute', insetInlineStart: 20, top: 16, color: 'rgba(245,239,227,.55)', fontFamily: 'Cairo, sans-serif', fontSize: 15, letterSpacing: 0.5 }}>KQ Academy</div>
    </div>
  );
}

export default function RecorderView({ liveId }: { liveId: string }) {
  const [params] = useState(() => (typeof window === 'undefined' ? null : new URLSearchParams(window.location.search)));
  const serverUrl = params?.get('url') ?? '';
  const token = params?.get('token') ?? '';
  const rt = params?.get('rt') ?? '';
  const feed = useBoardFeed(liveId, rt);
  const [connected, setConnected] = useState(false);
  const signalled = useRef(false);
  useEffect(() => {
    // Remove credentials from the address bar so nothing on the page can read or leak them later.
    if (params) window.history.replaceState(null, '', window.location.pathname);
  }, [params]);
  useEffect(() => {
    if (connected && feed && !signalled.current) { signalled.current = true; console.log('START_RECORDING'); }
  }, [connected, feed]);
  const ready = useMemo(() => !!serverUrl && !!token && !!rt, [serverUrl, token, rt]);
  if (!ready) return <div style={{ position: 'fixed', inset: 0, background: '#1c1e21' }} />;
  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 2147483000, background: '#1c1e21' }}>
      <LiveKitRoom serverUrl={serverUrl} token={token} connect audio={false} video={false}
        onConnected={() => setConnected(true)} onDisconnected={() => console.log('END_RECORDING')}>
        <Stage liveId={liveId} rt={rt} feed={feed} />
        <RoomAudioRenderer />
      </LiveKitRoom>
    </div>
  );
}
