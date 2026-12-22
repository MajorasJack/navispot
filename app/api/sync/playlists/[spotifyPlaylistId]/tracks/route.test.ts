// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '@/lib/self-hosted/store/database';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';
import { saveSnapshot } from '@/lib/self-hosted/sync/playlist-store';
import type { SnapshotTrack } from '@/lib/self-hosted/sync/types';

const { authoriseSelfHostedRequest } = vi.hoisted(() => ({ authoriseSelfHostedRequest: vi.fn() }));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));

const { GET } = await import('./route');

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const buildTrack = (): SnapshotTrack => ({
  trackKey: randomText('key'),
  spotifyTrackId: randomText('track'),
  title: randomText('title'),
  artists: [randomText('artist')],
  album: randomText('album'),
  durationMs: Math.floor(Math.random() * 400_000),
  isrc: null,
});

const getTracks = (spotifyPlaylistId: string): Promise<Response> =>
  GET(new Request(`http://localhost/api/sync/playlists/${spotifyPlaylistId}/tracks`), {
    params: Promise.resolve({ spotifyPlaylistId }),
  });

let database: DatabaseSync;

describe('/api/sync/playlists/[spotifyPlaylistId]/tracks', () => {
  beforeEach(() => {
    database = openDatabase(':memory:');
    const runtime = { config: { enabled: true }, database, lidarr: null, reconciler: null } as unknown as SelfHostedRuntime;
    authoriseSelfHostedRequest.mockResolvedValue({ runtime, database });
  });

  afterEach(() => {
    authoriseSelfHostedRequest.mockReset();
    database.close();
  });

  it('returns the authorisation response unchanged', async () => {
    const refusal = Response.json({ error: 'Access code required' }, { status: 401 });
    authoriseSelfHostedRequest.mockResolvedValue(refusal);

    expect(await getTracks(randomText('playlist'))).toBe(refusal);
  });

  it('answers 404 for a playlist that is not synced', async () => {
    const response = await getTracks(randomText('playlist'));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Playlist not found' });
  });

  it('answers 200 with the tracks of the playlist', async () => {
    const tracks = [buildTrack(), buildTrack()];
    const spotifyPlaylistId = randomText('playlist');
    saveSnapshot(
      database,
      { spotifyPlaylistId, name: randomText('name'), spotifySnapshotId: randomText('snapshot'), isPublic: false, tracks },
      new Date().toISOString()
    );

    const response = await getTracks(spotifyPlaylistId);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      tracks: tracks.map(({ trackKey, spotifyTrackId, title, artists, album }, position) => ({
        position,
        trackKey,
        spotifyTrackId,
        title,
        artists,
        album,
        state: 'not-found',
        releaseRequestId: null,
        lastMatchedAt: null,
      })),
    });
  });
});
