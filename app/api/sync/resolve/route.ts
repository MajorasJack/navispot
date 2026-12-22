import { parseResolveBody } from '@/lib/self-hosted/lidarr/request-validation';
import { redactSecrets, selfHostedSecrets } from '@/lib/self-hosted/redact';
import { readJsonBody } from '@/lib/self-hosted/request-body';
import { authoriseSelfHostedRequest } from '@/lib/self-hosted/route-auth';
import type { ResolvedTrack } from '@/lib/self-hosted/sync/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const CLIENT_CLOSED_REQUEST = 499;

const unresolved = (position: number, error: string): ResolvedTrack => ({
  position,
  release: null,
  foundBy: null,
  fellBackToAlbum: false,
  error,
  errorKind: 'not-missing',
});

/**
 * Resolves a synced playlist's missing songs to the Lidarr releases they would be requested as.
 *
 * Only songs that were matched at least once and are `not-found` or `unavailable` are resolved; other
 * positions come back with an error saying the song is not missing or not in the playlist. Answers 200 with `{ results }` in the order
 * the positions were given, 400 for an invalid body or more than 20 positions, 404 when the playlist is not
 * synced, and 409 when Lidarr is not configured. A Lidarr failure is a per-song error, redacted, whose
 * `errorKind` says whether it is `temporary` (a busy or unreachable service), `permanent`, or `not-missing` (the
 * song is no longer missing or not in the playlist, so the review drops it). A release Lidarr has downloaded and
 * is waiting to import, or failed to import, is `waitingForImport` and cannot be requested. The request's signal
 * reaches every Lidarr and MusicBrainz call, so a caller that goes away stops the work; it is answered 499. A busy
 * MusicBrainz is retried for ten seconds, not the usual thirty, before a song comes back busy. Lidarr's artist list,
 * read for the name-clash check, is shared between resolves for two minutes so a review reads it once. Once the
 * batch is resolved, the ISRCs of the playlist's other missing songs are looked up in the background, 25 per
 * MusicBrainz request, so later batches find them cached. One such warm runs per playlist and later batches add
 * to it; it outlives the request, stopping when everything is cached, at its first failure, or two minutes after
 * the playlist's last batch. The answer does not wait for it and a failure there is ignored. The store
 * and resolver modules are loaded only once the request is authorised.
 *
 * With `foreignAlbumId`, the release the user chose in the review, every missing song is resolved to that release
 * instead of being looked up, and nothing is warmed. The release must be one Lidarr's lookup returns for that id,
 * otherwise the songs come back with an error and no release; a found one gets the same checks as any other
 * (name clash, already downloaded, waiting for import), so the review shows it like a release it found itself.
 */
export const POST = async (request: Request): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;

  const { runtime: selfHostedRuntime, database } = authorised;
  if (!selfHostedRuntime.lidarr) return Response.json({ error: 'Lidarr is not configured' }, { status: 409 });

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return Response.json({ error: 'Request body must be JSON' }, { status: 400 });

  const parsedRequest = parseResolveBody(parsedBody.body);
  if (!parsedRequest.ok) return Response.json({ error: parsedRequest.error }, { status: 400 });

  const { spotifyPlaylistId, positions, mode, foreignAlbumId } = parsedRequest;
  const [
    { loadPlaylistForReconcile },
    { resolveTracks, resolveTracksAsRelease, warmIsrcCache, isMissingTrack, REVIEW_RETRY_BUDGET_MS },
    { withSharedArtistList },
  ] = await Promise.all([
    import('@/lib/self-hosted/sync/playlist-store'),
    import('@/lib/self-hosted/lidarr/resolve-tracks'),
    import('@/lib/self-hosted/lidarr/artist-list-cache'),
  ]);

  const playlist = loadPlaylistForReconcile(database, spotifyPlaylistId);
  if (!playlist) return Response.json({ error: 'Playlist not found' }, { status: 404 });

  const tracksByPosition = new Map(playlist.tracks.map((track) => [track.position, track]));
  const missingTracks = positions.flatMap((position) => {
    const track = tracksByPosition.get(position);
    return track && isMissingTrack(track) ? [track] : [];
  });
  const lidarr = withSharedArtistList(selfHostedRuntime.lidarr);
  let resolvedTracks: ResolvedTrack[];
  try {
    resolvedTracks =
      foreignAlbumId === undefined
        ? await resolveTracks({ lidarr, retryBudgetMs: REVIEW_RETRY_BUDGET_MS }, missingTracks, mode, request.signal)
        : await resolveTracksAsRelease({ lidarr }, missingTracks, foreignAlbumId, mode, request.signal);
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: CLIENT_CLOSED_REQUEST });
    throw error;
  }
  if (foreignAlbumId === undefined) {
    const requestedPositions = new Set(positions);
    warmIsrcCache(
      spotifyPlaylistId,
      playlist.tracks.filter((track) => isMissingTrack(track) && !requestedPositions.has(track.position)),
      REVIEW_RETRY_BUDGET_MS
    ).catch((): void => undefined);
  }

  const resolvedByPosition = new Map(resolvedTracks.map((result) => [result.position, result]));
  const secrets = selfHostedSecrets(selfHostedRuntime.config);

  const results = positions.map((position): ResolvedTrack => {
    const resolved = resolvedByPosition.get(position);
    if (resolved) return { ...resolved, error: resolved.error === null ? null : redactSecrets(resolved.error, secrets) };

    return unresolved(position, tracksByPosition.has(position) ? 'Song is not missing' : 'Song is not in this playlist');
  });

  return Response.json({ results });
};
