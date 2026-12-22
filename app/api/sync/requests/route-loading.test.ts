// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';

const { authoriseSelfHostedRequest } = vi.hoisted(() => ({ authoriseSelfHostedRequest: vi.fn() }));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));

const LAZY_MODULES = [
  '@/lib/self-hosted/lidarr/attention-actions',
  '@/lib/self-hosted/lidarr/request-store',
  '@/lib/self-hosted/sync/playlist-store',
  '@/lib/self-hosted/store/database',
];

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const requestsRequest = (): Request =>
  new Request('http://localhost/api/sync/requests', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ spotifyPlaylistId: randomText('playlist'), items: [] }),
  });

const actionRequest = (id: string, action: string): [Request, { params: Promise<{ id: string }> }] => [
  new Request(`http://localhost/api/sync/requests/${id}/${action}`, { method: 'POST' }),
  { params: Promise.resolve({ id }) },
];

describe('/api/sync/requests module loading', () => {
  let database: DatabaseSync;

  beforeEach(async () => {
    vi.resetModules();
    const { openDatabase } = await import('@/lib/self-hosted/store/database');
    database = openDatabase(':memory:');
    vi.resetModules();
  });

  afterEach(() => {
    LAZY_MODULES.forEach((modulePath) => vi.doUnmock(modulePath));
    authoriseSelfHostedRequest.mockReset();
    database.close();
  });

  it('loads the stores and node:sqlite only once a request is authorised', async () => {
    const moduleFactory = vi.fn((importOriginal: () => Promise<unknown>) => importOriginal());
    LAZY_MODULES.forEach((modulePath) => vi.doMock(modulePath, moduleFactory as never));
    const [requestsRoute, retryRoute, differentDownloadRoute, stopRoute] = await Promise.all([
      import('./route'),
      import('./[id]/retry/route'),
      import('./[id]/different-download/route'),
      import('./[id]/stop/route'),
    ]);
    const loadsAfterImport = moduleFactory.mock.calls.length;
    authoriseSelfHostedRequest.mockResolvedValue(Response.json({ error: 'Access code required' }, { status: 401 }));
    await requestsRoute.POST(requestsRequest());
    await requestsRoute.GET(new Request('http://localhost/api/sync/requests'));
    await retryRoute.POST(...actionRequest('1', 'retry'));
    await differentDownloadRoute.POST(...actionRequest('1', 'different-download'));
    await stopRoute.POST(...actionRequest('1', 'stop'));
    const loadsAfterRefusal = moduleFactory.mock.calls.length;
    const runtime = {
      config: { enabled: true, navidrome: { password: randomText('password') }, lidarr: null, accessCode: randomText('code') },
      lidarr: { lookupAlbums: vi.fn() },
      reconciler: { wake: vi.fn() },
    } as unknown as SelfHostedRuntime;
    authoriseSelfHostedRequest.mockResolvedValue({ runtime, database });

    const response = await requestsRoute.GET(new Request('http://localhost/api/sync/requests'));

    expect(loadsAfterImport).toBe(0);
    expect(loadsAfterRefusal).toBe(0);
    expect(response.status).toBe(200);
    expect(moduleFactory).toHaveBeenCalled();
  });
});
