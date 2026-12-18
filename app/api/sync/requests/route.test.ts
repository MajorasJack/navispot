// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as requestStore from '@/lib/self-hosted/lidarr/request-store';
import { openDatabase } from '@/lib/self-hosted/store/database';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';
import { recordTrackOutcomes, saveSnapshot } from '@/lib/self-hosted/sync/playlist-store';
import type { RequestItem, SnapshotTrack } from '@/lib/self-hosted/sync/types';

const { authoriseSelfHostedRequest } = vi.hoisted(() => ({ authoriseSelfHostedRequest: vi.fn() }));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));

const { GET, POST } = await import('./route');

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const SAVED_AT = '2026-12-01T10:00:00.000Z';
const MATCHED_AT = '2026-12-01T11:00:00.000Z';

const buildTrack = (): SnapshotTrack => ({
  trackKey: randomText('key'),
  spotifyTrackId: randomText('track'),
  title: randomText('title'),
  artists: [randomText('artist')],
  album: randomText('album'),
  durationMs: Math.floor(Math.random() * 400_000),
  isrc: null,
});

const buildItem = (position: number, overrides: Partial<RequestItem> = {}): RequestItem => ({
  position,
  foreignAlbumId: randomText('release-group'),
  albumTitle: randomText('album'),
  artistName: randomText('artist'),
  mode: 'full-release',
  ...overrides,
});

const postRequests = (body: unknown): Request =>
  new Request('http://localhost/api/sync/requests', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const getRequests = (): Request => new Request('http://localhost/api/sync/requests');

const password = randomText('password');

let database: DatabaseSync;
let wake: ReturnType<typeof vi.fn>;

const authorise = (lidarr: unknown): void => {
  wake = vi.fn();
  const runtime = {
    config: {
      enabled: true,
      navidrome: { url: 'http://navidrome.test', username: randomText('user'), password },
      lidarr: { url: 'http://lidarr.test', apiKey: randomText('api-key') },
      accessCode: randomText('code'),
    },
    database,
    lidarr,
    reconciler: { wake },
  } as unknown as SelfHostedRuntime;
  authoriseSelfHostedRequest.mockResolvedValue({ runtime, database });
};

const savePlaylist = (trackCount: number): string => {
  const spotifyPlaylistId = randomText('playlist');
  saveSnapshot(
    database,
    {
      spotifyPlaylistId,
      name: randomText('name'),
      spotifySnapshotId: randomText('snapshot'),
      isPublic: false,
      tracks: Array.from({ length: trackCount }, buildTrack),
    },
    SAVED_AT
  );
  recordTrackOutcomes(
    database,
    spotifyPlaylistId,
    SAVED_AT,
    Array.from({ length: trackCount }, (_, position) => ({ position, state: 'not-found' as const, navidromeSongId: null })),
    MATCHED_AT
  );
  return spotifyPlaylistId;
};

describe('/api/sync/requests', () => {
  beforeEach(() => {
    database = openDatabase(':memory:');
    authorise({ lookupAlbums: vi.fn() });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    authoriseSelfHostedRequest.mockReset();
    database.close();
  });

  it('returns the authorisation response unchanged', async () => {
    const refusal = Response.json({ error: 'Access code required' }, { status: 401 });
    authoriseSelfHostedRequest.mockResolvedValue(refusal);

    expect(await POST(postRequests({}))).toBe(refusal);
    expect(await GET(getRequests())).toBe(refusal);
  });

  it('answers 409 to both methods when Lidarr is not configured', async () => {
    authorise(null);

    const responses = [await POST(postRequests({ spotifyPlaylistId: randomText('playlist'), items: [] })), await GET(getRequests())];

    expect(responses.map(({ status }) => status)).toEqual([409, 409]);
    expect(await Promise.all(responses.map((response) => response.json()))).toEqual([
      { error: 'Lidarr is not configured' },
      { error: 'Lidarr is not configured' },
    ]);
  });

  it('answers 400 when the body is not JSON', async () => {
    const response = await POST(postRequests('{nope'));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Request body must be JSON' });
  });

  it('answers 400 with the validation error for an invalid item', async () => {
    const response = await POST(
      postRequests({ spotifyPlaylistId: randomText('playlist'), items: [buildItem(0, { mode: 'album' as never })] })
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Item 0 is invalid' });
  });

  it('answers 400 for more than 200 items', async () => {
    const items = Array.from({ length: 201 }, (_, position) => buildItem(position));

    const response = await POST(postRequests({ spotifyPlaylistId: randomText('playlist'), items }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Request at most 200 releases at a time' });
  });

  it('answers 404 for a playlist that is not synced', async () => {
    const response = await POST(postRequests({ spotifyPlaylistId: randomText('playlist'), items: [buildItem(0)] }));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Playlist not found' });
    expect(wake).not.toHaveBeenCalled();
  });

  it('answers 202 with the requests and linked tracks, and wakes the reconciler', async () => {
    const spotifyPlaylistId = savePlaylist(3);
    const sharedRelease = buildItem(0);
    const items = [sharedRelease, { ...sharedRelease, position: 1 }, buildItem(2)];

    const response = await POST(postRequests({ spotifyPlaylistId, items }));

    expect(response.status).toBe(202);
    const body = await response.json();
    expect(body.requestIds).toHaveLength(2);
    expect(body.linkedTracks).toBe(3);
    expect(wake).toHaveBeenCalledOnce();
  });

  it('answers 500 without the error detail, and logs it redacted, when the store fails', async () => {
    const spotifyPlaylistId = savePlaylist(1);
    vi.spyOn(requestStore, 'createRequests').mockImplementation(() => {
      throw new Error(`disk failure for ${password}`);
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const response = await POST(postRequests({ spotifyPlaylistId, items: [buildItem(0)] }));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Could not save the requests' });
    expect(wake).not.toHaveBeenCalled();
    expect(String(consoleError.mock.calls[0][0])).toContain('disk failure');
    expect(String(consoleError.mock.calls[0][0])).not.toContain(password);
  });

  it('lists the release requests', async () => {
    const spotifyPlaylistId = savePlaylist(1);
    const item = buildItem(0);
    await POST(postRequests({ spotifyPlaylistId, items: [item] }));

    const response = await GET(getRequests());

    expect(response.status).toBe(200);
    const { requests } = await response.json();
    expect(requests).toEqual([
      expect.objectContaining({ foreignAlbumId: item.foreignAlbumId, state: 'queued', trackCount: 1, playlistCount: 1 }),
    ]);
  });
});
