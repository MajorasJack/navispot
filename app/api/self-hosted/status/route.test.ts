// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';
import { ACCESS_CODE_HEADER, type ConnectionCheck, type LidarrCheck, type NavidromeCheck } from '@/lib/self-hosted/types';

const { getSelfHostedRuntime, runtimeModuleFactory } = vi.hoisted(() => {
  const getSelfHostedRuntime = vi.fn();
  return { getSelfHostedRuntime, runtimeModuleFactory: vi.fn(() => ({ getSelfHostedRuntime })) };
});

vi.mock('@/lib/self-hosted/runtime', runtimeModuleFactory);
vi.mock('@/lib/self-hosted/connection-checks', () => ({ checkNavidrome: vi.fn(), checkLidarr: vi.fn(), checkHarmony: vi.fn() }));

const { checkHarmony, checkLidarr, checkNavidrome } = await import('@/lib/self-hosted/connection-checks');
const { GET } = await import('./route');

const LIMITER_KEY = Symbol.for('navispot.accessCodeLimiter');

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const navidromeCheck: NavidromeCheck = { reachable: true, authenticated: true, admin: true };
const lidarrCheck: LidarrCheck = { reachable: true, authorised: true, version: '2.9.6.4552' };
const harmonyCheck: ConnectionCheck = { reachable: true };

const buildRuntime = (overrides: Partial<SelfHostedRuntime> = {}): SelfHostedRuntime => ({
  config: {
    enabled: true,
    navidrome: { url: 'http://navidrome.test', username: randomText('user'), password: randomText('password') },
    lidarr: { url: 'http://lidarr.test', apiKey: randomText('api-key'), preferences: { rootFolder: null, qualityProfile: null, metadataProfile: null } },
    harmonyUrl: 'https://harmony.test',
    accessCode: randomText('access-code'),
    dataDir: '/tmp/navispot-data',
    trustProxy: false,
  },
  database: null,
  storeError: null,
  reconciler: null,
  navidrome: null,
  lidarr: null,
  ...overrides,
});

const statusRequest = (accessCode?: string, clientAddress: string = randomText('client')): Request =>
  new Request('http://localhost/api/self-hosted/status', {
    headers: {
      'x-forwarded-for': clientAddress,
      ...(accessCode === undefined ? {} : { [ACCESS_CODE_HEADER]: accessCode }),
    },
  });

describe('GET /api/self-hosted/status', () => {
  beforeEach(() => {
    vi.mocked(checkNavidrome).mockResolvedValue(navidromeCheck);
    vi.mocked(checkLidarr).mockResolvedValue(lidarrCheck);
    vi.mocked(checkHarmony).mockResolvedValue(harmonyCheck);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    delete (globalThis as Record<symbol, unknown>)[LIMITER_KEY];
  });

  it('loads the runtime module only when GET runs', async () => {
    const callsAfterImport = runtimeModuleFactory.mock.calls.length;
    getSelfHostedRuntime.mockReturnValue(buildRuntime());

    await GET(statusRequest());

    expect(callsAfterImport).toBe(0);
    expect(runtimeModuleFactory).toHaveBeenCalledTimes(1);
  });

  it('returns enabled false with the problem when the mode is off', async () => {
    getSelfHostedRuntime.mockReturnValue(null);
    vi.stubEnv('NAVIDROME_URL', 'http://navidrome.test');
    vi.stubEnv('NAVIDROME_USERNAME', randomText('user'));
    vi.stubEnv('NAVIDROME_PASSWORD', '');

    const response = await GET(statusRequest());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      enabled: false,
      problem:
        'Self-hosted mode needs all of NAVIDROME_URL, NAVIDROME_USERNAME and NAVIDROME_PASSWORD. Missing: NAVIDROME_PASSWORD.',
    });
  });

  it('reports that the server did not start self-hosted mode when it is configured but has no runtime', async () => {
    getSelfHostedRuntime.mockReturnValue(null);
    vi.stubEnv('NAVIDROME_URL', 'http://navidrome.test');
    vi.stubEnv('NAVIDROME_USERNAME', randomText('user'));
    vi.stubEnv('NAVIDROME_PASSWORD', randomText('password'));
    vi.stubEnv('NAVISPOT_ACCESS_CODE', randomText('access-code'));

    const response = await GET(statusRequest());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      enabled: false,
      problem: 'Self-hosted mode is configured but was not started by the server; check the server logs.',
    });
  });

  it('returns enabled true without checks when the access code is wrong', async () => {
    getSelfHostedRuntime.mockReturnValue(buildRuntime());

    const response = await GET(statusRequest(randomText('wrong-code')));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: true });
    expect(checkNavidrome).not.toHaveBeenCalled();
    expect(checkLidarr).not.toHaveBeenCalled();
  });

  it('returns enabled true without checks when no access code is sent', async () => {
    getSelfHostedRuntime.mockReturnValue(buildRuntime());

    const response = await GET(statusRequest());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: true });
    expect(checkNavidrome).not.toHaveBeenCalled();
    expect(checkLidarr).not.toHaveBeenCalled();
  });

  it('returns checks when the access code is valid', async () => {
    const runtime = buildRuntime();
    getSelfHostedRuntime.mockReturnValue(runtime);

    const response = await GET(statusRequest(runtime.config.accessCode));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      enabled: true,
      checks: { navidrome: navidromeCheck, lidarr: lidarrCheck, harmony: harmonyCheck, store: { ok: true } },
      lidarrUrl: 'http://lidarr.test',
      harmonyUrl: 'https://harmony.test',
    });
    expect(checkNavidrome).toHaveBeenCalledWith(runtime.config.navidrome);
    expect(checkLidarr).toHaveBeenCalledWith(runtime.config.lidarr);
    expect(checkHarmony).toHaveBeenCalledWith('https://harmony.test');
  });

  it('returns lidarrUrl null when Lidarr is not configured', async () => {
    const runtime = buildRuntime();
    runtime.config.lidarr = null;
    getSelfHostedRuntime.mockReturnValue(runtime);

    const response = await GET(statusRequest(runtime.config.accessCode));

    expect((await response.json()).lidarrUrl).toBeNull();
  });

  it('returns lidarr null when Lidarr is not configured', async () => {
    const runtime = buildRuntime();
    runtime.config.lidarr = null;
    getSelfHostedRuntime.mockReturnValue(runtime);

    const response = await GET(statusRequest(runtime.config.accessCode));

    expect((await response.json()).checks.lidarr).toBeNull();
    expect(checkLidarr).not.toHaveBeenCalled();
  });

  it('reports the store error', async () => {
    const storeError = randomText('disk full');
    const runtime = buildRuntime({ storeError });
    getSelfHostedRuntime.mockReturnValue(runtime);

    const response = await GET(statusRequest(runtime.config.accessCode));

    expect((await response.json()).checks.store).toEqual({ ok: false, error: storeError });
  });

  it('reports the lockout without checks for a right code from a locked client', async () => {
    const runtime = buildRuntime();
    getSelfHostedRuntime.mockReturnValue(runtime);
    const clientAddress = randomText('client');
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await GET(statusRequest(randomText('wrong-code'), clientAddress));
    }

    const response = await GET(statusRequest(runtime.config.accessCode, clientAddress));

    expect(await response.json()).toEqual({ enabled: true, locked: true, retryAfterSeconds: 900 });
    expect(checkNavidrome).not.toHaveBeenCalled();
  });

  it('reports the lockout to a locked client that sends no code', async () => {
    getSelfHostedRuntime.mockReturnValue(buildRuntime());
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await GET(statusRequest(randomText('wrong-code')));
    }

    const response = await GET(statusRequest());

    expect(await response.json()).toEqual({ enabled: true, locked: true, retryAfterSeconds: 900 });
  });

  it('does not report a lockout after fewer wrong codes than the limit', async () => {
    getSelfHostedRuntime.mockReturnValue(buildRuntime());
    for (let attempt = 0; attempt < 9; attempt += 1) {
      await GET(statusRequest(randomText('wrong-code')));
    }

    const response = await GET(statusRequest(randomText('wrong-code')));

    expect(await response.json()).toEqual({ enabled: true });
  });

  it('never includes secrets in the response body', async () => {
    const runtime = buildRuntime();
    getSelfHostedRuntime.mockReturnValue(runtime);

    const responseBody = await (await GET(statusRequest(runtime.config.accessCode))).text();

    expect(responseBody).not.toContain(runtime.config.navidrome.password);
    expect(responseBody).not.toContain(runtime.config.lidarr?.apiKey);
    expect(responseBody).toContain('http://lidarr.test');
    expect(responseBody).not.toContain(runtime.config.accessCode);
  });
});
