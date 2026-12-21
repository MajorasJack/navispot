import { parseTrackKey } from '@/lib/self-hosted/lidarr/request-validation';
import { authoriseSelfHostedRequest } from '@/lib/self-hosted/route-auth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface WaitRouteContext {
  params: Promise<{ trackKey: string }>;
}

/**
 * Stops waiting for MusicBrainz to know a song, in every playlist it sits in. The track key is read
 * URL-decoded from the path.
 *
 * Answers 204, 400 when the track key is empty or not valid URL encoding, 404 when the song is not waiting,
 * and 409 when Lidarr is not configured. The store module is loaded only once the request is authorised.
 */
export const DELETE = async (request: Request, { params }: WaitRouteContext): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;

  const { runtime: selfHostedRuntime, database } = authorised;
  if (!selfHostedRuntime.lidarr) return Response.json({ error: 'Lidarr is not configured' }, { status: 409 });

  const trackKey = parseTrackKey((await params).trackKey);
  if (trackKey === null) return Response.json({ error: 'Invalid track key' }, { status: 400 });

  const { cancelWait } = await import('@/lib/self-hosted/lidarr/wait-store');
  if (!cancelWait(database, trackKey)) return Response.json({ error: 'Wait not found' }, { status: 404 });

  return new Response(null, { status: 204 });
};
