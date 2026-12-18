import { redactSecrets, selfHostedSecrets } from '@/lib/self-hosted/redact';
import { authoriseSelfHostedRequest } from '@/lib/self-hosted/route-auth';
import { parsePlaylistSnapshot } from '@/lib/self-hosted/sync/snapshot-validation';
import { nowTimestamp } from '@/lib/self-hosted/store/time';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const readJsonBody = async (request: Request): Promise<{ ok: true; body: unknown } | { ok: false }> => {
  try {
    return { ok: true, body: await request.json() };
  } catch {
    return { ok: false };
  }
};

/**
 * Lists every synced playlist with its track counts.
 *
 * Answers 200 with `{ playlists }`, or the authorisation response when the request is refused. The store
 * module is loaded only once the request is authorised, so importing the route does not load `node:sqlite`.
 */
export const GET = async (request: Request): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;

  const { listSyncedPlaylists } = await import('@/lib/self-hosted/sync/playlist-store');
  return Response.json({ playlists: listSyncedPlaylists(authorised.database) });
};

/**
 * Saves a Spotify playlist snapshot for the server to export, and wakes the reconciler.
 *
 * Answers 202 with `{ playlist }` once the snapshot is stored, 400 for a body that is not JSON or not a
 * valid snapshot, and 500 when the store fails. The save waits for any reconcile of the same playlist. The
 * store and lock modules are loaded only once the request is authorised.
 */
export const POST = async (request: Request): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return Response.json({ error: 'Request body must be JSON' }, { status: 400 });

  const parsedSnapshot = parsePlaylistSnapshot(parsedBody.body);
  if (!parsedSnapshot.ok) return Response.json({ error: parsedSnapshot.error }, { status: 400 });

  const { runtime: selfHostedRuntime, database } = authorised;
  const { snapshot } = parsedSnapshot;
  const [{ withPlaylistLock }, { getSyncedPlaylist, saveSnapshot }] = await Promise.all([
    import('@/lib/self-hosted/sync/playlist-lock'),
    import('@/lib/self-hosted/sync/playlist-store'),
  ]);

  try {
    const playlist = await withPlaylistLock(snapshot.spotifyPlaylistId, async () => {
      saveSnapshot(database, snapshot, nowTimestamp());
      return getSyncedPlaylist(database, snapshot.spotifyPlaylistId);
    });

    selfHostedRuntime.reconciler?.wake();
    return Response.json({ playlist }, { status: 202 });
  } catch (error) {
    console.error(
      `NaviSpot could not save a playlist snapshot: ${redactSecrets(describeError(error), selfHostedSecrets(selfHostedRuntime.config))}`
    );
    return Response.json({ error: 'Could not save the playlist' }, { status: 500 });
  }
};
