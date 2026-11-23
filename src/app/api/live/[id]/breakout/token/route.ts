import { serveBreakoutToken } from '@/lib/livekit-access';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET ?visit=<roomId> (staff only). Students never choose: the server resolves their group. */
export async function GET(req: Request, props: { params: Promise<{ id: string }> }) {
  const visit = new URL(req.url).searchParams.get('visit');
  return serveBreakoutToken(req, (await props.params).id, visit);
}
