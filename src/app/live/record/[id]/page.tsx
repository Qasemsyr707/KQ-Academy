import type { Metadata } from 'next';
import RecorderView from './RecorderView';

// Opened only by LiveKit Egress. Never indexed, never cached, no referrer.
export const metadata: Metadata = { title: 'KQ Recorder', robots: { index: false, follow: false }, referrer: 'no-referrer' };
export const dynamic = 'force-dynamic';

export default async function RecorderPage(props: { params: Promise<{ id: string }> }) {
  const { id } = await props.params;
  return <RecorderView liveId={id} />;
}
