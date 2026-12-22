import 'server-only';
import type { DatabaseSync } from 'node:sqlite';
import { ACCESS_CODE_HEADER, hasValidAccessCode } from './access-guard';
import {
  ACCESS_CODE_MAX_FAILURES,
  ACCESS_CODE_WINDOW_MS,
  createAttemptLimiter,
  type AttemptLimiter,
} from './attempt-limiter';
import type { SelfHostedConfig } from './config';
import type { SelfHostedRuntime } from './runtime';

export interface AuthorisedSelfHosted {
  runtime: SelfHostedRuntime;
  database: DatabaseSync;
}

export type AccessCodeVerdict = 'valid' | 'invalid' | 'locked';

export type AccessCodeSettings = Pick<Extract<SelfHostedConfig, { enabled: true }>, 'accessCode' | 'trustProxy'>;

const LIMITER_KEY: unique symbol = Symbol.for('navispot.accessCodeLimiter') as never;

type LimiterHolder = typeof globalThis & { [LIMITER_KEY]?: AttemptLimiter };

const limiterHolder = globalThis as LimiterHolder;

const accessCodeLimiter = (): AttemptLimiter =>
  (limiterHolder[LIMITER_KEY] ??= createAttemptLimiter({
    maxFailures: ACCESS_CODE_MAX_FAILURES,
    windowMs: ACCESS_CODE_WINDOW_MS,
  }));

const DIRECT_CLIENT_KEY = 'direct';

/**
 * Returns the limiter key for the request's client.
 *
 * Without a trusted proxy every request shares the key `direct`: Next only sets `X-Forwarded-For` when the
 * header is absent and never appends the socket address, so the header is whatever the client sent. With a
 * trusted proxy the key is the last non-empty `X-Forwarded-For` entry (the address the proxy appended), else
 * `X-Real-IP`, else `direct`. Earlier entries are supplied by the client and are never used.
 */
const clientKey = (request: Request, trustProxy: boolean): string =>
  (trustProxy &&
    (request.headers
      .get('x-forwarded-for')
      ?.split(',')
      .map((entry) => entry.trim())
      .findLast((entry) => entry !== '') ||
      request.headers.get('x-real-ip')?.trim())) ||
  DIRECT_CLIENT_KEY;

/**
 * Checks the request's access code against the configured code, limiting failed attempts per client.
 *
 * Returns `locked` while the client has too many recent failures, without checking the code. Otherwise a
 * missing code returns `invalid`, a wrong code counts as a failure and returns `invalid`, and a right code
 * clears the client's failures and returns `valid`. A missing code is not counted, so pages that ask before
 * the user has entered a code do not lock the client out. Clients are told apart only behind a trusted proxy.
 */
export const verifyAccessCode = (
  request: Request,
  { accessCode, trustProxy }: AccessCodeSettings,
): AccessCodeVerdict => {
  const limiter = accessCodeLimiter();
  const key = clientKey(request, trustProxy);

  if (limiter.isLocked(key)) return 'locked';
  if (!request.headers.has(ACCESS_CODE_HEADER)) return 'invalid';

  if (!hasValidAccessCode(request, accessCode)) {
    limiter.recordFailure(key);
    return 'invalid';
  }

  limiter.reset(key);
  return 'valid';
};

/** Returns how many whole seconds, at least 1, until the request's client may try access codes again. */
export const secondsUntilAccessCodeUnlock = (request: Request, trustProxy: boolean): number =>
  Math.max(1, Math.ceil(accessCodeLimiter().millisecondsUntilUnlock(clientKey(request, trustProxy)) / 1000));

const tooManyAttempts = (request: Request, trustProxy: boolean): Response =>
  Response.json(
    { error: 'Too many attempts; try again later' },
    { status: 429, headers: { 'Retry-After': String(secondsUntilAccessCodeUnlock(request, trustProxy)) } },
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

  const verdict = verifyAccessCode(request, runtime.config);
  if (verdict === 'locked') return tooManyAttempts(request, runtime.config.trustProxy);
  if (verdict === 'invalid') return Response.json({ error: 'Access code required' }, { status: 401 });

  return runtime.database
    ? { runtime, database: runtime.database }
    : Response.json({ error: 'The NaviSpot store is unavailable', detail: runtime.storeError }, { status: 503 });
};
