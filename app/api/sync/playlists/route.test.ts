// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '@/lib/self-hosted/store/database';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';
import { withPlaylistLock } from '@/lib/self-hosted/sync/playlist-lock';
import * as playlistStore from '@/lib/self-hosted/sync/playlist-store';

const { authoriseSelfHostedRequest } = vi.hoisted(() => ({ authoriseSelfHostedRequest: vi.fn() }));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));

const { GET, POST } = await import('./route');

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const buildTrack = (): Record<string, unknown> => ({
  trackKey: randomText('key'),
  spotifyTrackId: randomText('track'),
  title: randomText('title'),
  artists: [randomText('artist')],
  album: randomText('album'),
  durationMs: Math.floor(Math.random() * 400_000),
  isrc: null,
});

const buildBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  spotifyPlaylistId: randomText('playlist'),
  name: randomText('name'),
  spotifySnapshotId: randomText('snapshot'),
  isPublic: false,
  tracks: [buildTrack(), buildTrack(), buildTrack()],
  ...overrides,
});

const postRequest = (body: unknown): Request =>
  new Request('http://localhost/api/sync/playlists', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const getRequest = (): Request => new Request('http://localhost/api/sync/playlists');

const secrets = { password: randomText('password'), apiKey: randomText('api-key'), accessCode: randomText('code') };

let database: DatabaseSync;
let wake: ReturnType<typeof vi.fn>;

const authorise = (): void => {
  wake = vi.fn();
  const runtime = {
    config: {
      enabled: true,
      navidrome: { url: 'http://navidrome.test', username: randomText('user'), password: secrets.password },
      lidarr: { url: 'http://lidarr.test', apiKey: secrets.apiKey },
      accessCode: secrets.accessCode,
      dataDir: '/tmp/navispot-data',
      trustProxy: false,
    },
    database,
    storeError: null,
    reconciler: { wake },
    navidrome: null,
  } as unknown as SelfHostedRuntime;
  authoriseSelfHostedRequest.mockResolvedValue({ runtime, database });
};

describe('/api/sync/playlists', () => {
  beforeEach(() => {
    database = openDatabase(':memory:');
    authorise();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    authoriseSelfHostedRequest.mockReset();
    database.close();
  });

  it('returns the authorisation response unchanged', async () => {
    const refusal = Response.json({ error: 'Access code required' }, { status: 401 });
    authoriseSelfHostedRequest.mockResolvedValue(refusal);

    expect(await POST(postRequest(buildBody()))).toBe(refusal);
    expect(await GET(getRequest())).toBe(refusal);
  });

  it('answers 400 when the body is not JSON', async () => {
    const response = await POST(postRequest('{nope'));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Request body must be JSON' });
  });

  it('answers 400 with the validation error for an invalid snapshot', async () => {
    const response = await POST(postRequest(buildBody({ name: '' })));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'name is required' });
  });

  it('answers 202 with the stored summary and wakes the reconciler once', async () => {
    const body = buildBody();

    const response = await POST(postRequest(body));

    expect(response.status).toBe(202);
    const { playlist } = await response.json();
    expect(playlist).toMatchObject({ spotifyPlaylistId: body.spotifyPlaylistId, name: body.name, total: 3 });
    expect(playlist.counts.pending).toBe(3);
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it('lists the saved playlists', async () => {
    const firstBody = buildBody();
    const secondBody = buildBody();
    await POST(postRequest(firstBody));
    await POST(postRequest(secondBody));

    const response = await GET(getRequest());

    expect(response.status).toBe(200);
    const { playlists } = await response.json();
    expect(playlists.map((playlist: { spotifyPlaylistId: string }) => playlist.spotifyPlaylistId).sort()).toEqual(
      [firstBody.spotifyPlaylistId, secondBody.spotifyPlaylistId].sort()
    );
  });

  it('answers 500 without the error detail, and logs it redacted, when the save fails', async () => {
    vi.spyOn(playlistStore, 'saveSnapshot').mockImplementation(() => {
      throw new Error(`disk failure for ${secrets.password}`);
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await POST(postRequest(buildBody()));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Could not save the playlist' });
    expect(wake).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledOnce();
    expect(String(consoleError.mock.calls[0][0])).toContain('disk failure');
    expect(String(consoleError.mock.calls[0][0])).not.toContain(secrets.password);
  });

  it('does not save while the playlist lock is held', async () => {
    const body = buildBody();
    const saveSnapshot = vi.spyOn(playlistStore, 'saveSnapshot');
    let releaseLock: () => void = () => undefined;
    const heldLock = withPlaylistLock(
      body.spotifyPlaylistId as string,
      () => new Promise<void>((resolve) => (releaseLock = resolve))
    );

    const pendingResponse = POST(postRequest(body));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(saveSnapshot).not.toHaveBeenCalled();

    releaseLock();
    await heldLock;
    const response = await pendingResponse;

    expect(response.status).toBe(202);
    expect(saveSnapshot).toHaveBeenCalledOnce();
  });
});
