// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';
import { ACCESS_CODE_HEADER, type LidarrCheck, type NavidromeCheck } from '@/lib/self-hosted/types';

vi.mock('@/lib/self-hosted/runtime', () => ({ getSelfHostedRuntime: vi.fn() }));
vi.mock('@/lib/self-hosted/connection-checks', () => ({ checkNavidrome: vi.fn(), checkLidarr: vi.fn() }));

const { getSelfHostedRuntime } = await import('@/lib/self-hosted/runtime');
const { checkLidarr, checkNavidrome } = await import('@/lib/self-hosted/connection-checks');
const { GET } = await import('./route');

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const navidromeCheck: NavidromeCheck = { reachable: true, authenticated: true, admin: true };
const lidarrCheck: LidarrCheck = { reachable: true, authorised: true, version: '2.9.6.4552' };

const buildRuntime = (overrides: Partial<SelfHostedRuntime> = {}): SelfHostedRuntime => ({
  config: {
    enabled: true,
    navidrome: { url: 'http://navidrome.test', username: randomText('user'), password: randomText('password') },
    lidarr: { url: 'http://lidarr.test', apiKey: randomText('api-key') },
    accessCode: randomText('access-code'),
    dataDir: '/tmp/navispot-data',
  },
  database: null,
  storeError: null,
  reconciler: null,
  ...overrides,
});

const statusRequest = (accessCode?: string): Request =>
  new Request('http://localhost/api/self-hosted/status', {
    headers: accessCode === undefined ? {} : { [ACCESS_CODE_HEADER]: accessCode },
  });

describe('GET /api/self-hosted/status', () => {
  beforeEach(() => {
    vi.mocked(checkNavidrome).mockResolvedValue(navidromeCheck);
    vi.mocked(checkLidarr).mockResolvedValue(lidarrCheck);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  it('returns enabled false with the problem when the mode is off', async () => {
    vi.mocked(getSelfHostedRuntime).mockReturnValue(null);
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
    vi.mocked(getSelfHostedRuntime).mockReturnValue(null);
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
    vi.mocked(getSelfHostedRuntime).mockReturnValue(buildRuntime());

    const response = await GET(statusRequest(randomText('wrong-code')));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: true });
    expect(checkNavidrome).not.toHaveBeenCalled();
    expect(checkLidarr).not.toHaveBeenCalled();
  });

  it('returns enabled true without checks when no access code is sent', async () => {
    vi.mocked(getSelfHostedRuntime).mockReturnValue(buildRuntime());

    const response = await GET(statusRequest());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: true });
    expect(checkNavidrome).not.toHaveBeenCalled();
    expect(checkLidarr).not.toHaveBeenCalled();
  });

  it('returns checks when the access code is valid', async () => {
    const runtime = buildRuntime();
    vi.mocked(getSelfHostedRuntime).mockReturnValue(runtime);

    const response = await GET(statusRequest(runtime.config.accessCode));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      enabled: true,
      checks: { navidrome: navidromeCheck, lidarr: lidarrCheck, store: { ok: true } },
    });
    expect(checkNavidrome).toHaveBeenCalledWith(runtime.config.navidrome);
    expect(checkLidarr).toHaveBeenCalledWith(runtime.config.lidarr);
  });

  it('returns lidarr null when Lidarr is not configured', async () => {
    const runtime = buildRuntime();
    runtime.config.lidarr = null;
    vi.mocked(getSelfHostedRuntime).mockReturnValue(runtime);

    const response = await GET(statusRequest(runtime.config.accessCode));

    expect((await response.json()).checks.lidarr).toBeNull();
    expect(checkLidarr).not.toHaveBeenCalled();
  });

  it('reports the store error', async () => {
    const storeError = randomText('disk full');
    const runtime = buildRuntime({ storeError });
    vi.mocked(getSelfHostedRuntime).mockReturnValue(runtime);

    const response = await GET(statusRequest(runtime.config.accessCode));

    expect((await response.json()).checks.store).toEqual({ ok: false, error: storeError });
  });

  it('never includes secrets in the response body', async () => {
    const runtime = buildRuntime();
    vi.mocked(getSelfHostedRuntime).mockReturnValue(runtime);

    const responseBody = await (await GET(statusRequest(runtime.config.accessCode))).text();

    expect(responseBody).not.toContain(runtime.config.navidrome.password);
    expect(responseBody).not.toContain(runtime.config.lidarr?.apiKey);
    expect(responseBody).not.toContain(runtime.config.accessCode);
  });
});
