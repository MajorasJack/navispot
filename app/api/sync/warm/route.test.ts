// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { forgetListedArtists } from '@/lib/self-hosted/lidarr/artist-list-cache';
import * as resolveTracksModule from '@/lib/self-hosted/lidarr/resolve-tracks';
import { openDatabase } from '@/lib/self-hosted/store/database';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';
import { recordTrackOutcomes, saveSnapshot } from '@/lib/self-hosted/sync/playlist-store';
import type { SnapshotTrack, TrackState } from '@/lib/self-hosted/sync/types';

const { authoriseSelfHostedRequest } = vi.hoisted(() => ({ authoriseSelfHostedRequest: vi.fn() }));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));

const { POST } = await import('./route');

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
  isrc: `GB${String(Math.floor(Math.random() * 10_000_000_000)).padStart(10, '0')}`,
});

const postWarm = (body: unknown): Request =>
  new Request('http://localhost/api/sync/warm', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

let database: DatabaseSync;
let listArtists: ReturnType<typeof vi.fn>;

const authorise = (lidarr: unknown): void => {
  const runtime = {
    config: {
      enabled: true,
      navidrome: { url: 'http://navidrome.test', username: randomText('user'), password: randomText('password') },
      lidarr: { url: 'http://lidarr.test', apiKey: randomText('api-key') },
      accessCode: randomText('code'),
    },
    database,
    lidarr,
    reconciler: { wake: vi.fn() },
  } as unknown as SelfHostedRuntime;
  authoriseSelfHostedRequest.mockResolvedValue({ runtime, database });
};

const savePlaylist = (states: TrackState[]): string => {
  const spotifyPlaylistId = randomText('playlist');
  saveSnapshot(
    database,
    { spotifyPlaylistId, name: randomText('name'), spotifySnapshotId: randomText('snapshot'), isPublic: false, tracks: states.map(buildTrack) },
    SAVED_AT
  );
  recordTrackOutcomes(
    database,
    spotifyPlaylistId,
    SAVED_AT,
    states.map((state, position) => ({ position, state, navidromeSongId: state === 'matched' ? randomText('song') : null })),
    MATCHED_AT
  );
  return spotifyPlaylistId;
};

describe('/api/sync/warm', () => {
  beforeEach(() => {
    database = openDatabase(':memory:');
    listArtists = vi.fn().mockReturnValue(new Promise(() => undefined));
    authorise({ lookupAlbums: vi.fn(), listArtists });
    forgetListedArtists();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    authoriseSelfHostedRequest.mockReset();
    forgetListedArtists();
    database.close();
  });

  it('returns the authorisation response unchanged', async () => {
    const refusal = Response.json({ error: 'Access code required' }, { status: 401 });
    authoriseSelfHostedRequest.mockResolvedValue(refusal);

    expect(await POST(postWarm({}))).toBe(refusal);
  });

  it('answers 409 when Lidarr is not configured', async () => {
    authorise(null);

    const response = await POST(postWarm({ spotifyPlaylistId: randomText('playlist') }));

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 409, body: { error: 'Lidarr is not configured' } });
  });

  it('answers 400 when the body is not JSON', async () => {
    const response = await POST(postWarm('{nope'));

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 400, body: { error: 'Request body must be JSON' } });
  });

  it('answers 400 without a playlist id', async () => {
    const response = await POST(postWarm({}));

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 400, body: { error: 'spotifyPlaylistId is required' } });
  });

  it('answers 404 for a playlist that is not synced', async () => {
    const response = await POST(postWarm({ spotifyPlaylistId: randomText('playlist') }));

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 404, body: { error: 'Playlist not found' } });
  });

  it('answers 202 at once while both warms are still running', async () => {
    const spotifyPlaylistId = savePlaylist(['not-found']);
    vi.spyOn(resolveTracksModule, 'warmIsrcCache').mockReturnValue(new Promise(() => undefined));

    const response = await POST(postWarm({ spotifyPlaylistId }));

    expect(response.status).toBe(202);
  });

  it("reads Lidarr's artist list", async () => {
    const spotifyPlaylistId = savePlaylist(['not-found']);
    vi.spyOn(resolveTracksModule, 'warmIsrcCache').mockResolvedValue(undefined);

    await POST(postWarm({ spotifyPlaylistId }));

    expect(listArtists).toHaveBeenCalledTimes(1);
  });

  it("warms the ISRCs of the playlist's missing songs under the playlist id", async () => {
    const spotifyPlaylistId = savePlaylist(['not-found', 'matched', 'unavailable', 'wanted', 'not-found']);
    const warmSpy = vi.spyOn(resolveTracksModule, 'warmIsrcCache').mockResolvedValue(undefined);

    await POST(postWarm({ spotifyPlaylistId }));

    expect({
      warmKey: warmSpy.mock.calls[0][0],
      positions: warmSpy.mock.calls[0][1].map(({ position }) => position),
      retryBudgetMs: warmSpy.mock.calls[0][2],
    }).toEqual({ warmKey: spotifyPlaylistId, positions: [0, 2, 4], retryBudgetMs: 10_000 });
  });

  it('leaves out songs that were never matched', async () => {
    const spotifyPlaylistId = randomText('playlist');
    saveSnapshot(
      database,
      { spotifyPlaylistId, name: randomText('name'), spotifySnapshotId: randomText('snapshot'), isPublic: false, tracks: [buildTrack()] },
      SAVED_AT
    );
    const warmSpy = vi.spyOn(resolveTracksModule, 'warmIsrcCache').mockResolvedValue(undefined);

    await POST(postWarm({ spotifyPlaylistId }));

    expect(warmSpy.mock.calls[0][1]).toEqual([]);
  });

  it('answers 202 when reading the artist list fails', async () => {
    const spotifyPlaylistId = savePlaylist(['not-found']);
    listArtists.mockRejectedValue(new Error('Lidarr could not be reached'));
    vi.spyOn(resolveTracksModule, 'warmIsrcCache').mockResolvedValue(undefined);

    const response = await POST(postWarm({ spotifyPlaylistId }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(response.status).toBe(202);
  });

  it('answers 202 for a Lidarr client without an artist list', async () => {
    const spotifyPlaylistId = savePlaylist(['not-found']);
    authorise({ lookupAlbums: vi.fn() });
    vi.spyOn(resolveTracksModule, 'warmIsrcCache').mockResolvedValue(undefined);

    const response = await POST(postWarm({ spotifyPlaylistId }));

    expect(response.status).toBe(202);
  });
});
