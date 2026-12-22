// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';

const { authoriseSelfHostedRequest } = vi.hoisted(() => ({ authoriseSelfHostedRequest: vi.fn() }));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));

const LAZY_MODULES = [
  '@/lib/self-hosted/sync/playlist-store',
  '@/lib/self-hosted/lidarr/resolve-tracks',
  '@/lib/self-hosted/lidarr/artist-list-cache',
  '@/lib/self-hosted/store/database',
];

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const warmRequest = (spotifyPlaylistId: string): Request =>
  new Request('http://localhost/api/sync/warm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ spotifyPlaylistId }),
  });

describe('/api/sync/warm module loading', () => {
  let database: DatabaseSync;
  let spotifyPlaylistId: string;

  beforeEach(async () => {
    vi.resetModules();
    const { openDatabase } = await import('@/lib/self-hosted/store/database');
    const { saveSnapshot } = await import('@/lib/self-hosted/sync/playlist-store');
    database = openDatabase(':memory:');
    spotifyPlaylistId = randomText('playlist');
    saveSnapshot(
      database,
      { spotifyPlaylistId, name: randomText('name'), spotifySnapshotId: randomText('snapshot'), isPublic: false, tracks: [] },
      new Date().toISOString()
    );
    vi.resetModules();
  });

  afterEach(() => {
    LAZY_MODULES.forEach((modulePath) => vi.doUnmock(modulePath));
    authoriseSelfHostedRequest.mockReset();
    database.close();
  });

  it('loads the store, the resolver, the artist list and node:sqlite only once a request is authorised', async () => {
    const moduleFactory = vi.fn((importOriginal: () => Promise<unknown>) => importOriginal());
    LAZY_MODULES.forEach((modulePath) => vi.doMock(modulePath, moduleFactory as never));
    const route = await import('./route');
    const loadsAfterImport = moduleFactory.mock.calls.length;
    authoriseSelfHostedRequest.mockResolvedValue(Response.json({ error: 'Access code required' }, { status: 401 }));
    await route.POST(warmRequest(spotifyPlaylistId));
    const loadsAfterRefusal = moduleFactory.mock.calls.length;
    const runtime = {
      config: { enabled: true, navidrome: { password: randomText('password') }, lidarr: null, accessCode: randomText('code') },
      lidarr: { lookupAlbums: vi.fn(), listArtists: vi.fn().mockResolvedValue([]) },
      reconciler: { wake: vi.fn() },
    } as unknown as SelfHostedRuntime;
    authoriseSelfHostedRequest.mockResolvedValue({ runtime, database });

    const response = await route.POST(warmRequest(spotifyPlaylistId));

    expect(loadsAfterImport).toBe(0);
    expect(loadsAfterRefusal).toBe(0);
    expect(response.status).toBe(202);
    expect(moduleFactory).toHaveBeenCalledTimes(LAZY_MODULES.length);
  });
});
