import { handleBunnyWebhook } from '@/lib/bunny-upload-followup';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Bunny Stream "video status" webhook: a hint to re-check the upload operation at Bunny's API. */
export async function POST(req: Request) {
  try { return await handleBunnyWebhook(req); }
  catch { return Response.json({ ok: true }); } // never tell a caller anything about internal state
}
