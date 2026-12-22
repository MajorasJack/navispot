// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';

const { authoriseSelfHostedRequest } = vi.hoisted(() => ({ authoriseSelfHostedRequest: vi.fn() }));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));

const LAZY_MODULES = [
  '@/lib/self-hosted/lidarr/wait-store',
  '@/lib/self-hosted/sync/playlist-store',
  '@/lib/self-hosted/store/database',
];

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

describe('/api/sync/waits module loading', () => {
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
    const waitsRoute = await import('./route');
    const loadsAfterImport = moduleFactory.mock.calls.length;
    authoriseSelfHostedRequest.mockResolvedValue(Response.json({ error: 'Access code required' }, { status: 401 }));
    await waitsRoute.GET(new Request('http://localhost/api/sync/waits'));
    await waitsRoute.POST(
      new Request('http://localhost/api/sync/waits', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ spotifyPlaylistId: randomText('playlist'), position: 0, mode: 'single' }),
      })
    );
    await waitsRoute.DELETE(
      new Request('http://localhost/api/sync/waits', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ trackKey: randomText('key') }),
      })
    );
    const loadsAfterRefusal = moduleFactory.mock.calls.length;
    const runtime = {
      config: { enabled: true, navidrome: { password: randomText('password') }, lidarr: null, accessCode: randomText('code') },
      lidarr: { lookupAlbums: vi.fn() },
    } as unknown as SelfHostedRuntime;
    authoriseSelfHostedRequest.mockResolvedValue({ runtime, database });

    const response = await waitsRoute.GET(new Request('http://localhost/api/sync/waits'));

    expect(loadsAfterImport).toBe(0);
    expect(loadsAfterRefusal).toBe(0);
    expect(response.status).toBe(200);
    expect(moduleFactory).toHaveBeenCalled();
  });
});
