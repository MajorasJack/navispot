import { parseRequestId } from '@/lib/self-hosted/lidarr/request-validation';
import { authoriseSelfHostedRequest } from '@/lib/self-hosted/route-auth';
import { nowTimestamp } from '@/lib/self-hosted/store/time';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface StopRouteContext {
  params: Promise<{ id: string }>;
}

/**
 * Stops a release request that needs attention: it gives up and its songs become unavailable. The retry
 * route starts it again.
 *
 * Answers 200 with `{ request }`, 400 when the id is not a positive whole number, 404 for an unknown request,
 * and 409 when Lidarr is not configured or the request does not need attention. The store modules are
 * loaded only once the request is authorised.
 */
export const POST = async (request: Request, { params }: StopRouteContext): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;

  const { runtime: selfHostedRuntime, database } = authorised;
  if (!selfHostedRuntime.lidarr) return Response.json({ error: 'Lidarr is not configured' }, { status: 409 });

  const requestId = parseRequestId((await params).id);
  if (requestId === null) return Response.json({ error: 'Invalid request id' }, { status: 400 });

  const [{ stopRequest }, { findRequestSummary }] = await Promise.all([
    import('@/lib/self-hosted/lidarr/attention-actions'),
    import('@/lib/self-hosted/lidarr/request-store'),
  ]);

  if (findRequestSummary(database, requestId) === null) {
    return Response.json({ error: 'Request not found' }, { status: 404 });
  }
  if (!stopRequest(database, requestId, nowTimestamp())) {
    return Response.json({ error: 'Only a request that needs attention can be stopped' }, { status: 409 });
  }

  return Response.json({ request: findRequestSummary(database, requestId) });
};
