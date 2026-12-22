// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelWait } from '@/lib/self-hosted/lidarr-client';
import { listWaits, startWait } from '@/lib/self-hosted/lidarr/wait-store';
import { openDatabase } from '@/lib/self-hosted/store/database';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';
import { recordTrackOutcomes, saveSnapshot } from '@/lib/self-hosted/sync/playlist-store';
import type { SnapshotTrack, TrackState } from '@/lib/self-hosted/sync/types';

const { authoriseSelfHostedRequest } = vi.hoisted(() => ({ authoriseSelfHostedRequest: vi.fn() }));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));

const { DELETE, GET, POST } = await import('./route');

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const SAVED_AT = '2026-12-01T10:00:00.000Z';
const MATCHED_AT = '2026-12-01T11:00:00.000Z';

const buildTrack = (): SnapshotTrack => ({
  trackKey: `spotify:track:${randomText('track')}`,
  spotifyTrackId: randomText('track'),
  title: randomText('title'),
  artists: [randomText('artist')],
  album: randomText('album'),
  durationMs: Math.floor(Math.random() * 400_000),
  isrc: null,
});

const postWait = (body: unknown): Request =>
  new Request('http://localhost/api/sync/waits', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const deleteWait = (body: unknown): Request =>
  new Request('http://localhost/api/sync/waits', {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const getWaits = (): Request => new Request('http://localhost/api/sync/waits');

let database: DatabaseSync;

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

const savePlaylist = (tracks: SnapshotTrack[], states: TrackState[]): string => {
  const spotifyPlaylistId = randomText('playlist');
  saveSnapshot(
    database,
    { spotifyPlaylistId, name: randomText('name'), spotifySnapshotId: randomText('snapshot'), isPublic: false, tracks },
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

describe('/api/sync/waits', () => {
  beforeEach(() => {
    database = openDatabase(':memory:');
    authorise({ lookupAlbums: vi.fn() });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    authoriseSelfHostedRequest.mockReset();
    database.close();
  });

  it('returns the authorisation response unchanged', async () => {
    const refusal = Response.json({ error: 'Access code required' }, { status: 401 });
    authoriseSelfHostedRequest.mockResolvedValue(refusal);

    expect(await POST(postWait({}))).toBe(refusal);
    expect(await GET(getWaits())).toBe(refusal);
    expect(await DELETE(deleteWait({}))).toBe(refusal);
  });

  it('answers 409 to every method when Lidarr is not configured', async () => {
    authorise(null);

    const responses = [
      await POST(postWait({ spotifyPlaylistId: randomText('playlist'), position: 0, mode: 'single' })),
      await GET(getWaits()),
      await DELETE(deleteWait({ trackKey: randomText('key') })),
    ];

    expect(responses.map(({ status }) => status)).toEqual([409, 409, 409]);
    expect(await Promise.all(responses.map((response) => response.json()))).toEqual([
      { error: 'Lidarr is not configured' },
      { error: 'Lidarr is not configured' },
      { error: 'Lidarr is not configured' },
    ]);
  });

  it('answers 400 when the body is not JSON', async () => {
    const response = await POST(postWait('{nope'));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Request body must be JSON' });
  });

  it('answers 400 when the position is not a whole number', async () => {
    const response = await POST(postWait({ spotifyPlaylistId: randomText('playlist'), position: 1.5, mode: 'single' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'position must be a track position' });
  });

  it('answers 400 when the mode is not a release mode', async () => {
    const response = await POST(postWait({ spotifyPlaylistId: randomText('playlist'), position: 0, mode: 'album' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'mode must be full-release or single' });
  });

  it('answers 404 for a playlist that is not synced', async () => {
    const response = await POST(postWait({ spotifyPlaylistId: randomText('playlist'), position: 0, mode: 'single' }));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Song not found' });
  });

  it('answers 404 for a position the playlist does not have', async () => {
    const spotifyPlaylistId = savePlaylist([buildTrack()], ['not-found']);

    const response = await POST(postWait({ spotifyPlaylistId, position: 1, mode: 'single' }));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Song not found' });
  });

  it.each<TrackState>(['matched', 'wanted'])('answers 409 without waiting for a %s song', async (state) => {
    const spotifyPlaylistId = savePlaylist([buildTrack()], [state]);

    const response = await POST(postWait({ spotifyPlaylistId, position: 0, mode: 'single' }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Only a missing song can wait for MusicBrainz' });
    expect(listWaits(database)).toEqual([]);
  });

  it('answers 409 for a song that was never matched', async () => {
    const spotifyPlaylistId = savePlaylist([buildTrack()], ['not-found']);
    database.prepare('UPDATE playlist_tracks SET last_matched_at = NULL').run();

    const response = await POST(postWait({ spotifyPlaylistId, position: 0, mode: 'single' }));

    expect(response.status).toBe(409);
  });

  it.each<TrackState>(['not-found', 'unavailable'])('answers 201 with the wait for a %s song', async (state) => {
    const track = buildTrack();
    const spotifyPlaylistId = savePlaylist([track], [state]);

    const response = await POST(postWait({ spotifyPlaylistId, position: 0, mode: 'single' }));

    expect(response.status).toBe(201);
    expect((await response.json()).wait).toMatchObject({
      trackKey: track.trackKey,
      mode: 'single',
      checks: 0,
      tracks: [expect.objectContaining({ spotifyPlaylistId, position: 0 })],
    });
  });

  it('waits on the song in every playlist it sits in', async () => {
    const track = buildTrack();
    const firstPlaylistId = savePlaylist([track], ['not-found']);
    const secondPlaylistId = savePlaylist([buildTrack(), track], ['not-found', 'unavailable']);

    const response = await POST(postWait({ spotifyPlaylistId: firstPlaylistId, position: 0, mode: 'full-release' }));

    const { wait } = await response.json();
    expect(wait.tracks.map(({ spotifyPlaylistId, position }: { spotifyPlaylistId: string; position: number }) => [spotifyPlaylistId, position]).sort()).toEqual(
      [
        [firstPlaylistId, 0],
        [secondPlaylistId, 1],
      ].sort()
    );
  });

  it('lists the waits', async () => {
    const track = buildTrack();
    savePlaylist([track], ['not-found']);
    startWait(database, track.trackKey, 'single', SAVED_AT);

    const response = await GET(getWaits());

    expect(response.status).toBe(200);
    expect((await response.json()).waits).toEqual([expect.objectContaining({ trackKey: track.trackKey, mode: 'single' })]);
  });

  it('answers 400 to a cancel whose body is not JSON', async () => {
    const response = await DELETE(deleteWait('{nope'));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Request body must be JSON' });
  });

  it('answers 400 to a cancel without a track key', async () => {
    const response = await DELETE(deleteWait({ trackKey: '' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'trackKey is required' });
  });

  it('answers 404 to a cancel for a song that is not waiting', async () => {
    const response = await DELETE(deleteWait({ trackKey: randomText('key') }));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Wait not found' });
  });

  it('answers 204 to a cancel and removes only that wait', async () => {
    const [cancelledKey, keptKey] = [randomText('key'), randomText('key')];
    startWait(database, cancelledKey, 'single', SAVED_AT);
    startWait(database, keptKey, 'single', SAVED_AT);

    const response = await DELETE(deleteWait({ trackKey: cancelledKey }));

    expect(response.status).toBe(204);
    expect(listWaits(database).map(({ trackKey }) => trackKey)).toEqual([keptKey]);
  });

  it.each([`spotify:local:${randomText('artist')}:it%27s:100`, `local:${randomText('title')} 100%|${randomText('artist')}`])(
    'cancels the wait for %j through the browser helper',
    async (trackKey) => {
      startWait(database, trackKey, 'single', SAVED_AT);
      vi.stubGlobal('fetch', (url: string, init: RequestInit) => DELETE(new Request(new URL(url, 'http://localhost'), init)));

      await cancelWait(trackKey, randomText('code'));

      expect(listWaits(database)).toEqual([]);
    }
  );
});
