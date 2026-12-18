import { authoriseSelfHostedRequest } from '@/lib/self-hosted/route-auth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface TracksRouteContext {
  params: Promise<{ spotifyPlaylistId: string }>;
}

/**
 * Lists a synced playlist's tracks with each track's state and release request.
 *
 * Answers 200 with `{ tracks }`, 404 when the playlist is not synced, or the authorisation response when the
 * request is refused. The store module is loaded only once the request is authorised.
 */
export const GET = async (request: Request, { params }: TracksRouteContext): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;

  const { spotifyPlaylistId } = await params;
  const { listPlaylistTracks } = await import('@/lib/self-hosted/sync/playlist-store');
  const tracks = listPlaylistTracks(authorised.database, spotifyPlaylistId);

  return tracks ? Response.json({ tracks }) : Response.json({ error: 'Playlist not found' }, { status: 404 });
};
