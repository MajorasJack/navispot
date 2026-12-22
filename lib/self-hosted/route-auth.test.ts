// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCESS_CODE_WINDOW_MS } from './attempt-limiter';
import type { SelfHostedRuntime } from './runtime';
import { ACCESS_CODE_HEADER } from './types';

vi.mock('@/lib/self-hosted/runtime', () => ({ getSelfHostedRuntime: vi.fn() }));

const { getSelfHostedRuntime } = await import('@/lib/self-hosted/runtime');
const { authoriseSelfHostedRequest } = await import('./route-auth');

const LIMITER_KEY = Symbol.for('navispot.accessCodeLimiter');

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const fakeDatabase = { isOpen: true } as unknown as DatabaseSync;

const buildRuntime = (overrides: Partial<SelfHostedRuntime> = {}): SelfHostedRuntime => ({
  config: {
    enabled: true,
    navidrome: { url: 'http://navidrome.test', username: randomText('user'), password: randomText('password') },
    lidarr: null,
    harmonyUrl: 'https://harmony.test',
    accessCode: randomText('access-code'),
    dataDir: '/tmp/navispot-data',
    trustProxy: true,
  },
  database: fakeDatabase,
  storeError: null,
  reconciler: null,
  navidrome: null,
  lidarr: null,
  ...overrides,
});

const syncRequest = (accessCode: string, clientAddress: string = randomText('client')): Request =>
  new Request('http://localhost/api/self-hosted/sync', {
    headers: { [ACCESS_CODE_HEADER]: accessCode, 'x-forwarded-for': `${randomText('spoofed')}, ${clientAddress}` },
  });

const forwardedRequest = (accessCode: string, forwardedFor: string): Request =>
  new Request('http://localhost/api/self-hosted/sync', {
    headers: { [ACCESS_CODE_HEADER]: accessCode, 'x-forwarded-for': forwardedFor },
  });

const asResponse = (result: Awaited<ReturnType<typeof authoriseSelfHostedRequest>>): Response => {
  if (!(result instanceof Response)) throw new Error('Expected a response');
  return result;
};

const failRepeatedly = async (clientAddress: string, count: number): Promise<void> => {
  for (let attempt = 0; attempt < count; attempt += 1) {
    await authoriseSelfHostedRequest(syncRequest(randomText('wrong-code'), clientAddress));
  }
};

describe('authoriseSelfHostedRequest', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
    delete (globalThis as Record<symbol, unknown>)[LIMITER_KEY];
  });

  it('returns 404 when self-hosted mode is not running', async () => {
    vi.mocked(getSelfHostedRuntime).mockReturnValue(null);

    const response = asResponse(await authoriseSelfHostedRequest(syncRequest(randomText('code'))));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Not found' });
  });

  it('returns 401 for a wrong access code', async () => {
    vi.mocked(getSelfHostedRuntime).mockReturnValue(buildRuntime());

    const response = asResponse(await authoriseSelfHostedRequest(syncRequest(randomText('wrong-code'))));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Access code required' });
  });

  it('returns 429 with Retry-After for the eleventh wrong code from one client', async () => {
    vi.mocked(getSelfHostedRuntime).mockReturnValue(buildRuntime());
    const clientAddress = randomText('client');
    await failRepeatedly(clientAddress, 10);

    const response = asResponse(await authoriseSelfHostedRequest(syncRequest(randomText('wrong-code'), clientAddress)));

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'Too many attempts; try again later' });
    expect(Number.isInteger(Number(response.headers.get('Retry-After')))).toBe(true);
    expect(Number(response.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
  });

  it('does not count requests without an access code towards the lockout', async () => {
    const runtime = buildRuntime();
    vi.mocked(getSelfHostedRuntime).mockReturnValue(runtime);
    const clientAddress = randomText('client');
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await authoriseSelfHostedRequest(
        new Request('http://localhost/api/self-hosted/sync', { headers: { 'x-forwarded-for': clientAddress } }),
      );
    }

    const result = await authoriseSelfHostedRequest(syncRequest(runtime.config.accessCode, clientAddress));

    expect(result).toEqual({ runtime, database: fakeDatabase });
  });

  it('counts failures per client address', async () => {
    const runtime = buildRuntime();
    vi.mocked(getSelfHostedRuntime).mockReturnValue(runtime);
    await failRepeatedly(randomText('client'), 10);

    const result = await authoriseSelfHostedRequest(syncRequest(runtime.config.accessCode, randomText('client')));

    expect(result).toEqual({ runtime, database: fakeDatabase });
  });

  it('keys clients by the last X-Forwarded-For entry', async () => {
    vi.mocked(getSelfHostedRuntime).mockReturnValue(buildRuntime());
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await authoriseSelfHostedRequest(forwardedRequest(randomText('wrong-code'), '1.1.1.1, 2.2.2.2'));
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await authoriseSelfHostedRequest(forwardedRequest(randomText('wrong-code'), '9.9.9.9, 2.2.2.2'));
    }

    const response = asResponse(
      await authoriseSelfHostedRequest(forwardedRequest(randomText('wrong-code'), '5.5.5.5, 2.2.2.2')),
    );

    expect(response.status).toBe(429);
  });

  it('does not let a spoofed first X-Forwarded-For entry escape a lockout', async () => {
    vi.mocked(getSelfHostedRuntime).mockReturnValue(buildRuntime());
    const clientAddress = randomText('client');
    await failRepeatedly(clientAddress, 10);

    const response = asResponse(
      await authoriseSelfHostedRequest(
        forwardedRequest(randomText('wrong-code'), `${randomText('spoofed')}, ${clientAddress}`),
      ),
    );

    expect(response.status).toBe(429);
  });

  it('shares one lockout across forwarded addresses when the proxy is not trusted', async () => {
    const trustedRuntime = buildRuntime();
    const runtime = buildRuntime({ config: { ...trustedRuntime.config, trustProxy: false } });
    vi.mocked(getSelfHostedRuntime).mockReturnValue(runtime);
    await failRepeatedly(randomText('client'), 10);

    const response = asResponse(
      await authoriseSelfHostedRequest(syncRequest(randomText('wrong-code'), randomText('client'))),
    );

    expect(response.status).toBe(429);
  });

  it('accepts the right code while the shared client key is locked', async () => {
    const trustedRuntime = buildRuntime();
    const runtime = buildRuntime({ config: { ...trustedRuntime.config, trustProxy: false } });
    vi.mocked(getSelfHostedRuntime).mockReturnValue(runtime);
    await failRepeatedly(randomText('client'), 10);

    const result = await authoriseSelfHostedRequest(syncRequest(runtime.config.accessCode, randomText('client')));

    expect(result).toEqual({ runtime, database: fakeDatabase });
  });

  it('clears the lockout when the right code is accepted', async () => {
    const runtime = buildRuntime();
    vi.mocked(getSelfHostedRuntime).mockReturnValue(runtime);
    const clientAddress = randomText('client');
    await failRepeatedly(clientAddress, 10);
    await authoriseSelfHostedRequest(syncRequest(runtime.config.accessCode, clientAddress));

    const response = asResponse(await authoriseSelfHostedRequest(syncRequest(randomText('wrong-code'), clientAddress)));

    expect(response.status).toBe(401);
  });

  it('keys clients by X-Real-IP when a trusted proxy sends no X-Forwarded-For', async () => {
    const runtime = buildRuntime();
    vi.mocked(getSelfHostedRuntime).mockReturnValue(runtime);
    const realIp = randomText('real-ip');
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await authoriseSelfHostedRequest(
        new Request('http://localhost/api/self-hosted/sync', {
          headers: { [ACCESS_CODE_HEADER]: randomText('wrong-code'), 'x-real-ip': realIp },
        }),
      );
    }

    const response = asResponse(
      await authoriseSelfHostedRequest(
        new Request('http://localhost/api/self-hosted/sync', {
          headers: { [ACCESS_CODE_HEADER]: randomText('wrong-code'), 'x-real-ip': realIp },
        }),
      ),
    );
    const otherClient = await authoriseSelfHostedRequest(syncRequest(runtime.config.accessCode, randomText('client')));

    expect(response.status).toBe(429);
    expect(otherClient).toEqual({ runtime, database: fakeDatabase });
  });

  it('keeps refusing wrong codes after lockout until the window passes', async () => {
    vi.useFakeTimers();
    vi.mocked(getSelfHostedRuntime).mockReturnValue(buildRuntime());
    const clientAddress = randomText('client');
    await failRepeatedly(clientAddress, 10);

    const lockedResponse = asResponse(
      await authoriseSelfHostedRequest(syncRequest(randomText('wrong-code'), clientAddress)),
    );
    vi.advanceTimersByTime(ACCESS_CODE_WINDOW_MS);
    const unlockedResponse = asResponse(
      await authoriseSelfHostedRequest(syncRequest(randomText('wrong-code'), clientAddress)),
    );

    expect(lockedResponse.status).toBe(429);
    expect(unlockedResponse.status).toBe(401);
  });

  it('returns 503 with the store error when the store is unavailable', async () => {
    const storeError = randomText('disk full');
    const runtime = buildRuntime({ database: null, storeError });
    vi.mocked(getSelfHostedRuntime).mockReturnValue(runtime);

    const response = asResponse(await authoriseSelfHostedRequest(syncRequest(runtime.config.accessCode)));

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'The NaviSpot store is unavailable', detail: storeError });
  });

  it('returns the runtime and database for a right code', async () => {
    const runtime = buildRuntime();
    vi.mocked(getSelfHostedRuntime).mockReturnValue(runtime);

    const result = await authoriseSelfHostedRequest(syncRequest(runtime.config.accessCode));

    expect(result).toEqual({ runtime, database: fakeDatabase });
  });
});
