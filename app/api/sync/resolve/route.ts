import { parseResolveBody } from '@/lib/self-hosted/lidarr/request-validation';
import { redactSecrets, selfHostedSecrets } from '@/lib/self-hosted/redact';
import { readJsonBody } from '@/lib/self-hosted/request-body';
import { authoriseSelfHostedRequest } from '@/lib/self-hosted/route-auth';
import type { ResolvedTrack, TrackState } from '@/lib/self-hosted/sync/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MISSING_STATES: readonly TrackState[] = ['not-found', 'unavailable'];

const unresolved = (position: number, error: string): ResolvedTrack => ({
  position,
  release: null,
  foundBy: null,
  fellBackToAlbum: false,
  error,
  errorKind: 'permanent',
});

/**
 * Resolves a synced playlist's missing songs to the Lidarr releases they would be requested as.
 *
 * Only songs that were matched at least once and are `not-found` or `unavailable` are resolved; other
 * positions come back with an error saying the song is not missing or not in the playlist. Answers 200 with `{ results }` in the order
 * the positions were given, 400 for an invalid body or more than 20 positions, 404 when the playlist is not
 * synced, and 409 when Lidarr is not configured. A Lidarr failure is a per-song error, redacted, whose
 * `errorKind` says whether it is `temporary` (a busy or unreachable service) or `permanent`. The store
 * and resolver modules are loaded only once the request is authorised.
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

  const { spotifyPlaylistId, positions, mode } = parsedRequest;
  const [{ loadPlaylistForReconcile }, { resolveTracks }] = await Promise.all([
    import('@/lib/self-hosted/sync/playlist-store'),
    import('@/lib/self-hosted/lidarr/resolve-tracks'),
  ]);

  const playlist = loadPlaylistForReconcile(database, spotifyPlaylistId);
  if (!playlist) return Response.json({ error: 'Playlist not found' }, { status: 404 });

  const tracksByPosition = new Map(playlist.tracks.map((track) => [track.position, track]));
  const missingTracks = positions.flatMap((position) => {
    const track = tracksByPosition.get(position);
    return track && track.lastMatchedAt !== null && MISSING_STATES.includes(track.state) ? [track] : [];
  });
  const resolvedByPosition = new Map(
    (await resolveTracks({ lidarr: selfHostedRuntime.lidarr }, missingTracks, mode)).map((result) => [result.position, result])
  );
  const secrets = selfHostedSecrets(selfHostedRuntime.config);

  const results = positions.map((position): ResolvedTrack => {
    const resolved = resolvedByPosition.get(position);
    if (resolved) return { ...resolved, error: resolved.error === null ? null : redactSecrets(resolved.error, secrets) };

    return unresolved(position, tracksByPosition.has(position) ? 'Song is not missing' : 'Song is not in this playlist');
  });

  return Response.json({ results });
};
