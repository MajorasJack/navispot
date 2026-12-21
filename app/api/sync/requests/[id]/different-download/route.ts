import { parseRequestId } from '@/lib/self-hosted/lidarr/request-validation';
import { selfHostedSecrets } from '@/lib/self-hosted/redact';
import { authoriseSelfHostedRequest } from '@/lib/self-hosted/route-auth';
import { nowTimestamp } from '@/lib/self-hosted/store/time';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface DifferentDownloadRouteContext {
  params: Promise<{ id: string }>;
}

/**
 * Tries a different download for a release request that needs attention: removes the download Lidarr will
 * not import, which blocklists it, and searches for the album again.
 *
 * Answers 200 with `{ request }`, 400 when the id is not a positive whole number, 404 for an unknown request,
 * 409 when Lidarr is not configured or the request does not need attention, has no download to remove or
 * changed meanwhile, and 502 with the redacted error when Lidarr fails. The request's signal reaches every
 * Lidarr call. The store modules are loaded only once the request is authorised.
 */
export const POST = async (request: Request, { params }: DifferentDownloadRouteContext): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;

  const { runtime: selfHostedRuntime, database } = authorised;
  const { lidarr } = selfHostedRuntime;
  const lidarrConnection = selfHostedRuntime.config.lidarr;
  if (!lidarr || !lidarrConnection) return Response.json({ error: 'Lidarr is not configured' }, { status: 409 });

  const requestId = parseRequestId((await params).id);
  if (requestId === null) return Response.json({ error: 'Invalid request id' }, { status: 400 });

  const [{ tryDifferentDownload }, { findRequestSummary }] = await Promise.all([
    import('@/lib/self-hosted/lidarr/attention-actions'),
    import('@/lib/self-hosted/lidarr/request-store'),
  ]);

  const result = await tryDifferentDownload(
    database,
    lidarr,
    lidarrConnection.preferences,
    requestId,
    nowTimestamp(),
    request.signal,
    selfHostedSecrets(selfHostedRuntime.config),
  );
  if (!result.ok) return Response.json({ error: result.error }, { status: result.status });

  return Response.json({ request: findRequestSummary(database, requestId) });
};
