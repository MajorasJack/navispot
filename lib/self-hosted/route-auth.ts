import 'server-only';
import type { DatabaseSync } from 'node:sqlite';
import { ACCESS_CODE_HEADER, hasValidAccessCode } from './access-guard';
import {
  ACCESS_CODE_MAX_FAILURES,
  ACCESS_CODE_WINDOW_MS,
  createAttemptLimiter,
  type AttemptLimiter,
} from './attempt-limiter';
import type { SelfHostedRuntime } from './runtime';

export interface AuthorisedSelfHosted {
  runtime: SelfHostedRuntime;
  database: DatabaseSync;
}

export type AccessCodeVerdict = 'valid' | 'invalid' | 'locked';

const LIMITER_KEY: unique symbol = Symbol.for('navispot.accessCodeLimiter') as never;

type LimiterHolder = typeof globalThis & { [LIMITER_KEY]?: AttemptLimiter };

const limiterHolder = globalThis as LimiterHolder;

const accessCodeLimiter = (): AttemptLimiter =>
  (limiterHolder[LIMITER_KEY] ??= createAttemptLimiter({
    maxFailures: ACCESS_CODE_MAX_FAILURES,
    windowMs: ACCESS_CODE_WINDOW_MS,
  }));

/**
 * Returns the limiter key for the request's client: the last non-empty `X-Forwarded-For` entry, else
 * `X-Real-IP`, else `local`. Earlier entries are supplied by the client and cannot be trusted. Behind an
 * appending reverse proxy (or Next itself, which appends the socket address), the last entry is the client
 * address that proxy saw.
 */
const clientKey = (request: Request): string =>
  request.headers
    .get('x-forwarded-for')
    ?.split(',')
    .map((entry) => entry.trim())
    .findLast((entry) => entry !== '') ||
  request.headers.get('x-real-ip')?.trim() ||
  'local';

/**
 * Checks the request's access code against the configured code, limiting failed attempts per client.
 *
 * Returns `locked` while the client has too many recent failures, without checking the code. Otherwise a
 * missing code returns `invalid`, a wrong code counts as a failure and returns `invalid`, and a right code
 * clears the client's failures and returns `valid`. A missing code is not counted, so pages that ask before
 * the user has entered a code do not lock the client out.
 */
export const verifyAccessCode = (request: Request, accessCode: string): AccessCodeVerdict => {
  const limiter = accessCodeLimiter();
  const key = clientKey(request);

  if (limiter.isLocked(key)) return 'locked';
  if (!request.headers.has(ACCESS_CODE_HEADER)) return 'invalid';

  if (!hasValidAccessCode(request, accessCode)) {
    limiter.recordFailure(key);
    return 'invalid';
  }

  limiter.reset(key);
  return 'valid';
};

const tooManyAttempts = (request: Request): Response =>
  Response.json(
    { error: 'Too many attempts; try again later' },
    {
      status: 429,
      headers: {
        'Retry-After': String(Math.max(1, Math.ceil(accessCodeLimiter().millisecondsUntilUnlock(clientKey(request)) / 1000))),
      },
    },
  );

/**
 * Authorises a request to a self-hosted route that needs the store.
 *
 * Answers 404 when self-hosted mode is not running, 429 with `Retry-After` while the client is locked out
 * after too many wrong access codes, 401 when the access code is missing or wrong, and 503 when the store
 * could not be opened. Otherwise returns the runtime and its database. The runtime module is loaded only
 * when this runs, so importing a route does not open the store.
 */
export const authoriseSelfHostedRequest = async (request: Request): Promise<AuthorisedSelfHosted | Response> => {
  const { getSelfHostedRuntime } = await import('@/lib/self-hosted/runtime');
  const runtime = getSelfHostedRuntime();

  if (!runtime) return Response.json({ error: 'Not found' }, { status: 404 });

  const verdict = verifyAccessCode(request, runtime.config.accessCode);
  if (verdict === 'locked') return tooManyAttempts(request);
  if (verdict === 'invalid') return Response.json({ error: 'Access code required' }, { status: 401 });

  return runtime.database
    ? { runtime, database: runtime.database }
    : Response.json({ error: 'The NaviSpot store is unavailable', detail: runtime.storeError }, { status: 503 });
};
