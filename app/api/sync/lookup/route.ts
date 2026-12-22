import { readJsonBody } from '@/lib/self-hosted/request-body';
import { authoriseSelfHostedRequest } from '@/lib/self-hosted/route-auth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const CLIENT_CLOSED_REQUEST = 499;

/**
 * Searches Lidarr for releases by a free-text term, so the user can find a missing song's release themselves.
 *
 * The body is `{ term }`, trimmed and 1 to 200 characters. Answers 200 with `{ releases }`, at most 20, each with
 * its album title, artist, the artist's MusicBrainz disambiguation, year, type and whether Lidarr already has it;
 * 400 for a body that is not JSON or a bad term, 409 when Lidarr is not configured, 502 with the redacted error
 * when Lidarr fails, and 499 when the caller goes away. Nothing is requested: a release picked from these is
 * checked again by `/api/sync/resolve`. The search modules are loaded only once the request is authorised.
 */
export const POST = async (request: Request): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;

  const { runtime: selfHostedRuntime } = authorised;
  const { lidarr } = selfHostedRuntime;
  if (!lidarr) return Response.json({ error: 'Lidarr is not configured' }, { status: 409 });

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return Response.json({ error: 'Request body must be JSON' }, { status: 400 });

  const [{ parseLookupBody }, { searchReleases }, { redactSecrets, selfHostedSecrets }] = await Promise.all([
    import('@/lib/self-hosted/lidarr/request-validation'),
    import('@/lib/self-hosted/lidarr/release-search'),
    import('@/lib/self-hosted/redact'),
  ]);

  const parsedLookup = parseLookupBody(parsedBody.body);
  if (!parsedLookup.ok) return Response.json({ error: parsedLookup.error }, { status: 400 });

  try {
    return Response.json({ releases: await searchReleases(lidarr, parsedLookup.term, request.signal) });
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: CLIENT_CLOSED_REQUEST });
    const message = error instanceof Error ? error.message : String(error);
    return Response.json(
      { error: redactSecrets(`Lidarr search failed: ${message}`, selfHostedSecrets(selfHostedRuntime.config)) },
      { status: 502 },
    );
  }
};
