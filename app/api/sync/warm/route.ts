import { parseWarmBody } from '@/lib/self-hosted/lidarr/request-validation';
import { readJsonBody } from '@/lib/self-hosted/request-body';
import { authoriseSelfHostedRequest } from '@/lib/self-hosted/route-auth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/**
 * Warms up the review of a synced playlist's missing songs, so the review the user is about to open starts
 * from warm caches. The browser calls it when the user reaches a playlist's "Find N missing songs" button.
 *
 * Starts, without waiting for either, a read of Lidarr's artist list through the list shared with the review
 * for two minutes, and a warm of the MusicBrainz ISRC cache for the playlist's missing songs (matched at least
 * once and `not-found` or `unavailable`), keyed by the playlist id so the review's own batches join it rather
 * than starting another. Answers 202 at once, 400 for an invalid body, 404 when the playlist is not synced
 * and 409 when Lidarr is not configured. A failure in either warm is ignored: the review then does the work
 * itself. The store and resolver modules are loaded only once the request is authorised.
 */
export const POST = async (request: Request): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;

  const { runtime: selfHostedRuntime, database } = authorised;
  const { lidarr } = selfHostedRuntime;
  if (!lidarr) return Response.json({ error: 'Lidarr is not configured' }, { status: 409 });

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return Response.json({ error: 'Request body must be JSON' }, { status: 400 });

  const parsedRequest = parseWarmBody(parsedBody.body);
  if (!parsedRequest.ok) return Response.json({ error: parsedRequest.error }, { status: 400 });

  const { spotifyPlaylistId } = parsedRequest;
  const [{ loadPlaylistForReconcile }, { warmIsrcCache, isMissingTrack, REVIEW_RETRY_BUDGET_MS }, { listArtistsShared }] =
    await Promise.all([
      import('@/lib/self-hosted/sync/playlist-store'),
      import('@/lib/self-hosted/lidarr/resolve-tracks'),
      import('@/lib/self-hosted/lidarr/artist-list-cache'),
    ]);

  const playlist = loadPlaylistForReconcile(database, spotifyPlaylistId);
  if (!playlist) return Response.json({ error: 'Playlist not found' }, { status: 404 });

  Promise.resolve()
    .then(() => listArtistsShared(lidarr))
    .catch((): void => undefined);
  warmIsrcCache(spotifyPlaylistId, playlist.tracks.filter(isMissingTrack), REVIEW_RETRY_BUDGET_MS).catch((): void => undefined);

  return new Response(null, { status: 202 });
};
