import { readJsonBody } from '@/lib/self-hosted/request-body';
import { authoriseSelfHostedRequest } from '@/lib/self-hosted/route-auth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const CLIENT_CLOSED_REQUEST = 499;

/**
 * Searches for a release by artist and release title, so the user can find a missing song's release themselves.
 *
 * The body is `{ artist, release }`, each trimmed: the artist is required, 1 to 200 characters, and the release
 * is optional, at most 200 characters, where none lists only the artist's releases. Answers 200 with
 * `{ matches, otherReleases, musicBrainzUnavailable }`: releases by the artist with that title from Lidarr and
 * MusicBrainz, the artist's other MusicBrainz releases, and whether MusicBrainz could not be searched (then only
 * Lidarr's matches are listed). Each release has its album title, artist, the artist's MusicBrainz
 * disambiguation, year, type and whether Lidarr already has it. Answers 400 for a body that is not JSON or a bad
 * field, 409 when Lidarr is not configured, 502 with the redacted error when Lidarr fails, and 499 when the
 * caller goes away. Nothing is requested: a release picked from these is checked again by `/api/sync/resolve`.
 * The search modules are loaded only once the request is authorised.
 */
export const POST = async (request: Request): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;

  const { runtime: selfHostedRuntime } = authorised;
  const { lidarr } = selfHostedRuntime;
  if (!lidarr) return Response.json({ error: 'Lidarr is not configured' }, { status: 409 });

  const parsedBody = await readJsonBody(request);
  if (!parsedBody.ok) return Response.json({ error: 'Request body must be JSON' }, { status: 400 });

  const [{ parseLookupBody }, { findReleases }, { REVIEW_RETRY_BUDGET_MS }, { redactSecrets, selfHostedSecrets }] = await Promise.all([
    import('@/lib/self-hosted/lidarr/request-validation'),
    import('@/lib/self-hosted/lidarr/release-search'),
    import('@/lib/self-hosted/lidarr/resolve-tracks'),
    import('@/lib/self-hosted/redact'),
  ]);

  const parsedLookup = parseLookupBody(parsedBody.body);
  if (!parsedLookup.ok) return Response.json({ error: parsedLookup.error }, { status: 400 });

  try {
    return Response.json(
      await findReleases(lidarr, { artist: parsedLookup.artist, release: parsedLookup.release }, request.signal, REVIEW_RETRY_BUDGET_MS),
    );
  } catch (error) {
    if (request.signal.aborted) return new Response(null, { status: CLIENT_CLOSED_REQUEST });
    const message = error instanceof Error ? error.message : String(error);
    return Response.json(
      { error: redactSecrets(`Lidarr search failed: ${message}`, selfHostedSecrets(selfHostedRuntime.config)) },
      { status: 502 },
    );
  }
};
