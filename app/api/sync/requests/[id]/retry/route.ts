import { parseRequestId } from '@/lib/self-hosted/lidarr/request-validation';
import { authoriseSelfHostedRequest } from '@/lib/self-hosted/route-auth';
import { nowTimestamp } from '@/lib/self-hosted/store/time';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

interface RetryRouteContext {
  params: Promise<{ id: string }>;
}

/**
 * Retries a release request that failed or gave up, and wakes the reconciler so it starts again.
 *
 * Answers 200 with `{ retried: true }`, 400 when the id is not a positive whole number, and 409 when Lidarr
 * is not configured or the request is not failed or given up. The store module is loaded only once the
 * request is authorised.
 */
export const POST = async (request: Request, { params }: RetryRouteContext): Promise<Response> => {
  const authorised = await authoriseSelfHostedRequest(request);
  if (authorised instanceof Response) return authorised;

  const { runtime: selfHostedRuntime, database } = authorised;
  if (!selfHostedRuntime.lidarr) return Response.json({ error: 'Lidarr is not configured' }, { status: 409 });

  const requestId = parseRequestId((await params).id);
  if (requestId === null) return Response.json({ error: 'Invalid request id' }, { status: 400 });

  const { retryRequest } = await import('@/lib/self-hosted/lidarr/request-store');
  if (!retryRequest(database, requestId, nowTimestamp())) {
    return Response.json({ error: 'Only failed or given-up requests can be retried' }, { status: 409 });
  }

  selfHostedRuntime.reconciler?.wake();
  return Response.json({ retried: true });
};
