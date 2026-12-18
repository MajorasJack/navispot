import { parseRequestBody } from '@/lib/self-hosted/lidarr/request-validation';
import { redactSecrets, selfHostedSecrets } from '@/lib/self-hosted/redact';
import { readJsonBody } from '@/lib/self-hosted/request-body';
import { authoriseSelfHostedRequest } from '@/lib/self-hosted/route-auth';
import { nowTimestamp } from '@/lib/self-hosted/store/time';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const lidarrNotConfigured = (): Response => Response.json({ error: 'Lidarr is not configured' }, { status: 409 });

/**
 * Lists every release request with how many tracks and playlists want it.
 *
 * Answers 200 with `{ requests }`, 409 when Lidarr is not configured, or the authorisation response when the
 * request is refused. The store module is loaded only once the request is authorised.
 */
export const GET = async (request: Request): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;
  if (!authorised.runtime.lidarr) return lidarrNotConfigured();

  const { listRequests } = await import('@/lib/self-hosted/lidarr/request-store');
  return Response.json({ requests: listRequests(authorised.database) });
};

/**
 * Stores the release requests the user confirmed for a synced playlist's missing songs, and wakes the
 * reconciler so they start.
 *
 * Answers 202 with `{ requestIds, linkedTracks }`, 400 for a body that is not JSON or not valid (at most 200
 * items), 404 when the playlist is not synced, 409 when Lidarr is not configured, and 500 when the store
 * fails. The store modules are loaded only once the request is authorised.
 */
export const POST = async (request: Request): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;

  const { runtime: selfHostedRuntime, database } = authorised;
  if (!selfHostedRuntime.lidarr) return lidarrNotConfigured();

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return Response.json({ error: 'Request body must be JSON' }, { status: 400 });

  const parsedRequest = parseRequestBody(parsedBody.body);
  if (!parsedRequest.ok) return Response.json({ error: parsedRequest.error }, { status: 400 });

  const { spotifyPlaylistId, items } = parsedRequest;
  const [{ createRequests }, { getSyncedPlaylist }] = await Promise.all([
    import('@/lib/self-hosted/lidarr/request-store'),
    import('@/lib/self-hosted/sync/playlist-store'),
  ]);

  if (!getSyncedPlaylist(database, spotifyPlaylistId)) {
    return Response.json({ error: 'Playlist not found' }, { status: 404 });
  }

  try {
    const { requestIds, linkedTracks } = createRequests(database, spotifyPlaylistId, items, nowTimestamp());
    selfHostedRuntime.reconciler?.wake();
    return Response.json({ requestIds, linkedTracks }, { status: 202 });
  } catch (error) {
    console.error(
      `NaviSpot could not save release requests: ${redactSecrets(describeError(error), selfHostedSecrets(selfHostedRuntime.config))}`
    );
    return Response.json({ error: 'Could not save the requests' }, { status: 500 });
  }
};
