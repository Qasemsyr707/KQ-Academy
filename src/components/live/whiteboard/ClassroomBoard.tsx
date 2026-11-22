'use client';

import { useState, type ReactNode } from 'react';
import { ParticipantTile, useLocalParticipant, useTracks } from '@livekit/components-react';
import { Track } from 'livekit-client';
import { PenLine, Video } from 'lucide-react';
import { Whiteboard } from './Whiteboard';
import { useBoardSync, type BoardSync } from './useBoardSync';

export type StageMode = 'video' | 'board';

/** The board for this class, bound to the signed-in participant (LiveKit identity = user id). */
export function useClassroomBoard(liveId: string) {
  const { localParticipant } = useLocalParticipant();
  return { sync: useBoardSync(liveId, localParticipant.identity), me: localParticipant.identity };
}

/**
 * What the main stage shows. It follows the host whenever the host switches the class to the board or
 * back to video, and anyone may switch back locally at any time. Both views stay mounted, so neither
 * the board (zoom, page, unsent text) nor the video layout is lost when switching.
 */
export function useStageMode(sync: BoardSync) {
  const hostStage = sync.meta?.stage ?? 'video';
  const [mode, setMode] = useState<StageMode>('video');
  const [followed, setFollowed] = useState<string>('video');
  if (hostStage !== followed) { setFollowed(hostStage); setMode(hostStage); }
  return [mode, setMode] as const;
}

/** The host's camera, small, while the board is on the stage (the host's audio is unaffected). */
function HostPip() {
  const tracks = useTracks([{ source: Track.Source.Camera, withPlaceholder: false }], { onlySubscribed: false });
  const host = tracks.find(t => t.participant.metadata === 'kq-role:host' && t.publication && !t.publication.isMuted);
  if (!host) return null;
  return <ParticipantTile trackRef={host} disableSpeakingIndicator />;
}

export function StageModeSwitch({ mode, setMode }: { mode: StageMode; setMode: (m: StageMode) => void }) {
  return (
    <div className="kqc-row" role="group" aria-label="محتوى المسرح">
      <button type="button" className="kqc-btn" aria-pressed={mode === 'video'} onClick={() => setMode('video')}><Video size={16} /><span className="kqc-label">الفيديو</span></button>
      <button type="button" className="kqc-btn" aria-pressed={mode === 'board'} onClick={() => setMode('board')}><PenLine size={16} /><span className="kqc-label">السبورة</span></button>
    </div>
  );
}

export function ClassroomMainStage({ liveId, board, mode, video }: { liveId: string; board: ReturnType<typeof useClassroomBoard>; mode: StageMode; video: ReactNode }) {
  return (
    <>
      <div style={{ flex: 1, minHeight: 0, display: mode === 'video' ? 'flex' : 'none', flexDirection: 'column' }}>{video}</div>
      <div style={{ flex: 1, minHeight: 0, display: mode === 'board' ? 'flex' : 'none', flexDirection: 'column' }}>
        <Whiteboard liveId={liveId} sync={board.sync} me={board.me} pip={mode === 'board' ? <HostPip /> : undefined} />
      </div>
    </>
  );
}
