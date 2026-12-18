// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';

const { authoriseSelfHostedRequest } = vi.hoisted(() => ({ authoriseSelfHostedRequest: vi.fn() }));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));

const LAZY_MODULES = ['@/lib/self-hosted/sync/playlist-store', '@/lib/self-hosted/store/database'];

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const tracksRequest = (spotifyPlaylistId: string): [Request, { params: Promise<{ spotifyPlaylistId: string }> }] => [
  new Request(`http://localhost/api/sync/playlists/${spotifyPlaylistId}/tracks`),
  { params: Promise.resolve({ spotifyPlaylistId }) },
];

describe('/api/sync/playlists/[spotifyPlaylistId]/tracks module loading', () => {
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

  it('loads the store and node:sqlite only once a request is authorised', async () => {
    const moduleFactory = vi.fn((importOriginal: () => Promise<unknown>) => importOriginal());
    LAZY_MODULES.forEach((modulePath) => vi.doMock(modulePath, moduleFactory as never));
    const route = await import('./route');
    const loadsAfterImport = moduleFactory.mock.calls.length;
    authoriseSelfHostedRequest.mockResolvedValue(Response.json({ error: 'Access code required' }, { status: 401 }));
    await route.GET(...tracksRequest(randomText('playlist')));
    const loadsAfterRefusal = moduleFactory.mock.calls.length;
    const runtime = { config: { enabled: true }, lidarr: null, reconciler: null } as unknown as SelfHostedRuntime;
    authoriseSelfHostedRequest.mockResolvedValue({ runtime, database });

    const response = await route.GET(...tracksRequest(randomText('playlist')));

    expect(loadsAfterImport).toBe(0);
    expect(loadsAfterRefusal).toBe(0);
    expect(response.status).toBe(404);
    expect(moduleFactory).toHaveBeenCalledTimes(LAZY_MODULES.length);
  });
});
