import { parseWaitBody } from '@/lib/self-hosted/lidarr/request-validation';
import { readJsonBody } from '@/lib/self-hosted/request-body';
import { authoriseSelfHostedRequest } from '@/lib/self-hosted/route-auth';
import { nowTimestamp } from '@/lib/self-hosted/store/time';
import type { TrackState } from '@/lib/self-hosted/sync/types';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const WAITING_STATES: readonly TrackState[] = ['not-found', 'unavailable'];

const lidarrNotConfigured = (): Response => Response.json({ error: 'Lidarr is not configured' }, { status: 409 });

/**
 * Lists every song waiting for MusicBrainz, earliest check first, with the playlist tracks still waiting on it.
 *
 * Answers 200 with `{ waits }`, 409 when Lidarr is not configured, or the authorisation response when the
 * request is refused. The store module is loaded only once the request is authorised.
 */
export const GET = async (request: Request): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;
  if (!authorised.runtime.lidarr) return lidarrNotConfigured();

  const { listWaits } = await import('@/lib/self-hosted/lidarr/wait-store');
  return Response.json({ waits: listWaits(authorised.database) });
};

/**
 * Starts waiting for MusicBrainz to know a synced playlist's missing song, so the reconciler requests it
 * once Lidarr can find it. The wait is keyed by the song's track key, so it covers the song in every
 * playlist; starting it again restarts it.
 *
 * Answers 201 with `{ wait }`, 400 for a body that is not JSON or not valid, 404 when the playlist or the
 * song is unknown, and 409 when Lidarr is not configured or the song is not `not-found` or `unavailable`
 * after being matched at least once. The store modules are loaded only once the request is authorised.
 */
export const POST = async (request: Request): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;

  const { runtime: selfHostedRuntime, database } = authorised;
  if (!selfHostedRuntime.lidarr) return lidarrNotConfigured();

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return Response.json({ error: 'Request body must be JSON' }, { status: 400 });

  const parsedWait = parseWaitBody(parsedBody.body);
  if (!parsedWait.ok) return Response.json({ error: parsedWait.error }, { status: 400 });

  const { spotifyPlaylistId, position, mode } = parsedWait;
  const [{ loadPlaylistForReconcile }, { listWaits, startWait }] = await Promise.all([
    import('@/lib/self-hosted/sync/playlist-store'),
    import('@/lib/self-hosted/lidarr/wait-store'),
  ]);

  const track = loadPlaylistForReconcile(database, spotifyPlaylistId)?.tracks.find(
    (candidate) => candidate.position === position
  );
  if (!track) return Response.json({ error: 'Song not found' }, { status: 404 });
  if (!WAITING_STATES.includes(track.state) || track.lastMatchedAt === null || track.trackKey === '') {
    return Response.json({ error: 'Only a missing song can wait for MusicBrainz' }, { status: 409 });
  }

  startWait(database, track.trackKey, mode, nowTimestamp());
  return Response.json(
    { wait: listWaits(database).find(({ trackKey }) => trackKey === track.trackKey) },
    { status: 201 }
  );
};
