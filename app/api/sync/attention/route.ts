import { authoriseSelfHostedRequest } from '@/lib/self-hosted/route-auth';
import type { NeedsYouSummary } from '@/lib/self-hosted/sync/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Lists what needs the user: every song waiting for MusicBrainz, and every release request in `needs-attention`
 * with Lidarr's reason, the actions it offers, the playlists of its linked tracks and the first linked track with
 * a Spotify id.
 *
 * Answers 200 with `{ waits, requests }`, 409 when Lidarr is not configured, or the authorisation response when
 * the request is refused. The store modules are loaded only once the request is authorised.
 */
export const GET = async (request: Request): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;
  if (!authorised.runtime.lidarr) return Response.json({ error: 'Lidarr is not configured' }, { status: 409 });

  const [{ listWaits }, { listAttentionRequests }, { attentionActionsFor }] = await Promise.all([
    import('@/lib/self-hosted/lidarr/wait-store'),
    import('@/lib/self-hosted/lidarr/request-store'),
    import('@/lib/self-hosted/lidarr/advance-request'),
  ]);

  const { database } = authorised;
  const summary: NeedsYouSummary = {
    waits: listWaits(database),
    requests: listAttentionRequests(database).map((attentionRequest) => ({
      ...attentionRequest,
      actions: attentionActionsFor(attentionRequest.attentionReason ?? ''),
    })),
  };
  return Response.json(summary);
};
