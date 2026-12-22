// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as resolveTracksModule from '@/lib/self-hosted/lidarr/resolve-tracks';
import type { LidarrAlbum } from '@/lib/self-hosted/lidarr/types';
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
  isrc: null,
});

const albumFor = (track: SnapshotTrack): LidarrAlbum => ({
  title: track.album,
  foreignAlbumId: randomText('release-group'),
  albumType: 'Album',
  monitored: false,
  artist: { artistName: track.artists[0], foreignArtistId: randomText('artist-id') },
});

const postResolve = (body: unknown): Request =>
  new Request('http://localhost/api/sync/resolve', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const apiKey = randomText('api-key');

let database: DatabaseSync;
let lookupAlbums: ReturnType<typeof vi.fn>;

const authorise = (lidarr: unknown): void => {
  const runtime = {
    config: {
      enabled: true,
      navidrome: { url: 'http://navidrome.test', username: randomText('user'), password: randomText('password') },
      lidarr: { url: 'http://lidarr.test', apiKey },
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

describe('/api/sync/resolve', () => {
  beforeEach(() => {
    database = openDatabase(':memory:');
    lookupAlbums = vi.fn().mockResolvedValue([]);
    authorise({ lookupAlbums });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    authoriseSelfHostedRequest.mockReset();
    database.close();
  });

  it('returns the authorisation response unchanged', async () => {
    const refusal = Response.json({ error: 'Access code required' }, { status: 401 });
    authoriseSelfHostedRequest.mockResolvedValue(refusal);

    expect(await POST(postResolve({}))).toBe(refusal);
  });

  it('answers 409 when Lidarr is not configured', async () => {
    authorise(null);

    const response = await POST(postResolve({ spotifyPlaylistId: randomText('playlist'), positions: [0], mode: 'single' }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Lidarr is not configured' });
  });

  it('answers 400 when the body is not JSON', async () => {
    const response = await POST(postResolve('{nope'));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Request body must be JSON' });
  });

  it('answers 400 for more than 20 positions', async () => {
    const positions = Array.from({ length: 21 }, (_, index) => index);

    const response = await POST(postResolve({ spotifyPlaylistId: randomText('playlist'), positions, mode: 'full-release' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Resolve at most 20 songs at a time' });
  });

  it('answers 400 for an unknown mode', async () => {
    const response = await POST(postResolve({ spotifyPlaylistId: randomText('playlist'), positions: [0], mode: 'album' }));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'mode must be full-release or single' });
  });

  it('answers 404 for a playlist that is not synced', async () => {
    const response = await POST(postResolve({ spotifyPlaylistId: randomText('playlist'), positions: [0], mode: 'single' }));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Playlist not found' });
  });

  it('resolves only the missing songs and explains the others', async () => {
    const tracks = [buildTrack(), buildTrack(), buildTrack()];
    const spotifyPlaylistId = savePlaylist(tracks, ['not-found', 'matched', 'unavailable']);
    const notFoundAlbum = albumFor(tracks[0]);
    const unavailableAlbum = albumFor(tracks[2]);
    lookupAlbums.mockImplementation((term: string) =>
      Promise.resolve(
        [notFoundAlbum, unavailableAlbum].filter(({ artist }) => term.includes(artist.artistName))
      )
    );

    const response = await POST(postResolve({ spotifyPlaylistId, positions: [2, 1, 9, 0], mode: 'full-release' }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [
        expect.objectContaining({ position: 2, release: expect.objectContaining({ foreignAlbumId: unavailableAlbum.foreignAlbumId }), error: null }),
        { position: 1, release: null, foundBy: null, fellBackToAlbum: false, error: 'Song is not missing', errorKind: 'not-missing' },
        { position: 9, release: null, foundBy: null, fellBackToAlbum: false, error: 'Song is not in this playlist', errorKind: 'not-missing' },
        expect.objectContaining({ position: 0, release: expect.objectContaining({ foreignAlbumId: notFoundAlbum.foreignAlbumId }), error: null }),
      ],
    });
  });

  it('treats a song that was never matched as not missing', async () => {
    const spotifyPlaylistId = randomText('playlist');
    saveSnapshot(
      database,
      { spotifyPlaylistId, name: randomText('name'), spotifySnapshotId: randomText('snapshot'), isPublic: false, tracks: [buildTrack()] },
      SAVED_AT
    );

    const response = await POST(postResolve({ spotifyPlaylistId, positions: [0], mode: 'single' }));

    expect(await response.json()).toEqual({
      results: [{ position: 0, release: null, foundBy: null, fellBackToAlbum: false, error: 'Song is not missing', errorKind: 'not-missing' }],
    });
    expect(lookupAlbums).not.toHaveBeenCalled();
  });

  it('redacts secrets from per-song errors', async () => {
    const spotifyPlaylistId = savePlaylist([buildTrack()], ['not-found']);
    vi.spyOn(resolveTracksModule, 'resolveTracks').mockResolvedValue([
      { position: 0, release: null, foundBy: null, fellBackToAlbum: false, error: `Lidarr refused key ${apiKey}` },
    ]);

    const response = await POST(postResolve({ spotifyPlaylistId, positions: [0], mode: 'single' }));

    const { results } = await response.json();
    expect(results[0].error).toContain('Lidarr refused key');
    expect(results[0].error).not.toContain(apiKey);
  });

  it('answers a Lidarr outage as a per-song error rather than a failure', async () => {
    const spotifyPlaylistId = savePlaylist([buildTrack()], ['not-found']);
    const { LidarrError } = await import('@/lib/self-hosted/lidarr/types');
    lookupAlbums.mockRejectedValue(new LidarrError('unreachable', 'Lidarr could not be reached'));

    const response = await POST(postResolve({ spotifyPlaylistId, positions: [0], mode: 'single' }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      results: [
        { position: 0, release: null, foundBy: null, fellBackToAlbum: false, error: 'Lidarr could not be reached', errorKind: 'temporary' },
      ],
    });
  });

  it('marks a release Lidarr has downloaded and is waiting to import', async () => {
    const tracks = [buildTrack()];
    const spotifyPlaylistId = savePlaylist(tracks, ['not-found']);
    const lidarrAlbumId = Math.floor(Math.random() * 1000) + 1;
    lookupAlbums.mockResolvedValue([{ ...albumFor(tracks[0]), id: lidarrAlbumId }]);
    const getQueue = vi.fn().mockResolvedValue([
      { id: Math.floor(Math.random() * 1000) + 1, albumId: lidarrAlbumId, trackedDownloadState: 'importPending', statusMessage: null, added: null },
    ]);
    authorise({ lookupAlbums, getQueue });

    const response = await POST(postResolve({ spotifyPlaylistId, positions: [0], mode: 'full-release' }));

    expect((await response.json()).results[0].release).toMatchObject({ inLidarr: true, waitingForImport: true });
  });

  it("resolves a song Lidarr's text search misses through a MusicBrainz recording search", async () => {
    const track = buildTrack();
    const spotifyPlaylistId = savePlaylist([track], ['not-found']);
    const album = { ...albumFor(track), albumType: 'EP' };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          recordings: [
            {
              title: track.title,
              'artist-credit': [{ name: track.artists[0], joinphrase: '' }],
              releases: [{ 'release-group': { id: album.foreignAlbumId, title: album.title, 'primary-type': 'EP' } }],
            },
          ],
        })
      )
    );
    lookupAlbums.mockImplementation((term: string) =>
      Promise.resolve(term === `lidarr:${album.foreignAlbumId}` ? [album] : [])
    );

    const response = await POST(postResolve({ spotifyPlaylistId, positions: [0], mode: 'full-release' }));

    expect(await response.json()).toEqual({
      results: [
        expect.objectContaining({ position: 0, foundBy: 'text', release: expect.objectContaining({ foreignAlbumId: album.foreignAlbumId }) }),
      ],
    });
  });

  it('passes the request signal to the resolver', async () => {
    const spotifyPlaylistId = savePlaylist([buildTrack()], ['not-found']);
    const resolveSpy = vi.spyOn(resolveTracksModule, 'resolveTracks').mockResolvedValue([]);
    const request = postResolve({ spotifyPlaylistId, positions: [0], mode: 'single' });

    await POST(request);

    expect(resolveSpy.mock.calls[0][3]).toBe(request.signal);
  });

  describe('with a chosen release', () => {
    it('resolves the missing songs to the chosen release Lidarr knows', async () => {
      const tracks = [buildTrack(), buildTrack()];
      const spotifyPlaylistId = savePlaylist(tracks, ['not-found', 'not-found']);
      const chosen = albumFor(tracks[0]);
      lookupAlbums.mockImplementation(async (term: string) => (term === `lidarr:${chosen.foreignAlbumId}` ? [chosen] : []));

      const response = await POST(
        postResolve({ spotifyPlaylistId, positions: [0, 1], mode: 'full-release', foreignAlbumId: chosen.foreignAlbumId }),
      );

      const { results } = await response.json();
      expect(results.map((result: { position: number; release: { foreignAlbumId: string } | null }) => [result.position, result.release?.foreignAlbumId])).toEqual([
        [0, chosen.foreignAlbumId],
        [1, chosen.foreignAlbumId],
      ]);
    });

    it('offers no release Lidarr does not know', async () => {
      const spotifyPlaylistId = savePlaylist([buildTrack()], ['not-found']);

      const response = await POST(
        postResolve({ spotifyPlaylistId, positions: [0], mode: 'full-release', foreignAlbumId: randomText('made-up') }),
      );

      expect((await response.json()).results).toEqual([
        { position: 0, release: null, foundBy: null, fellBackToAlbum: false, error: "Lidarr doesn't have this release yet — try again later, or it may still be syncing from MusicBrainz", errorKind: 'permanent' },
      ]);
    });

    it('still explains a song that is not missing', async () => {
      const spotifyPlaylistId = savePlaylist([buildTrack()], ['matched']);

      const response = await POST(
        postResolve({ spotifyPlaylistId, positions: [0], mode: 'full-release', foreignAlbumId: randomText('release') }),
      );

      expect((await response.json()).results[0]).toMatchObject({ error: 'Song is not missing', errorKind: 'not-missing' });
      expect(lookupAlbums).not.toHaveBeenCalled();
    });

    it('does not warm the MusicBrainz cache', async () => {
      const spotifyPlaylistId = savePlaylist([buildTrack(), buildTrack()], ['not-found', 'not-found']);
      vi.spyOn(resolveTracksModule, 'resolveTracksAsRelease').mockResolvedValue([]);
      const warmSpy = vi.spyOn(resolveTracksModule, 'warmIsrcCache').mockResolvedValue(undefined);

      await POST(postResolve({ spotifyPlaylistId, positions: [0], mode: 'full-release', foreignAlbumId: randomText('release') }));

      expect(warmSpy).not.toHaveBeenCalled();
    });

    it('answers 400 for an empty chosen release', async () => {
      const response = await POST(postResolve({ spotifyPlaylistId: randomText('playlist'), positions: [0], mode: 'single', foreignAlbumId: '' }));

      expect(response.status).toBe(400);
    });
  });

  describe('warming the MusicBrainz cache', () => {
    const randomIsrc = (): string =>
      `GB${Math.random().toString(36).slice(2, 5).toUpperCase()}${String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0')}`;

    const savePlaylistWithIsrcs = (states: TrackState[]): { spotifyPlaylistId: string; isrcs: string[] } => {
      const tracks = states.map(() => ({ ...buildTrack(), isrc: randomIsrc() }));
      return { spotifyPlaylistId: savePlaylist(tracks, states), isrcs: tracks.map(({ isrc }) => isrc) };
    };

    it("warms the ISRCs of the playlist's other missing songs once the batch is resolved", async () => {
      const { spotifyPlaylistId } = savePlaylistWithIsrcs(['not-found', 'matched', 'unavailable', 'not-found', 'not-found']);
      const resolveSpy = vi.spyOn(resolveTracksModule, 'resolveTracks').mockResolvedValue([]);
      const warmSpy = vi.spyOn(resolveTracksModule, 'warmIsrcCache').mockResolvedValue(undefined);
      const request = postResolve({ spotifyPlaylistId, positions: [0, 4], mode: 'full-release' });

      await POST(request);

      expect({
        playlist: warmSpy.mock.calls[0][0],
        warmed: warmSpy.mock.calls[0][1].map(({ position }) => position),
        retryBudgetMs: warmSpy.mock.calls[0][2],
        afterTheBatch: warmSpy.mock.invocationCallOrder[0] > resolveSpy.mock.invocationCallOrder[0],
      }).toEqual({ playlist: spotifyPlaylistId, warmed: [2, 3], retryBudgetMs: 10_000, afterTheBatch: true });
    });

    it("looks up the batch's ISRCs in the first MusicBrainz call and the others after", async () => {
      const { spotifyPlaylistId, isrcs } = savePlaylistWithIsrcs(['not-found', 'not-found']);
      const fetchMock = vi.fn<(url: string) => Promise<Response>>(async () => Response.json({ count: 0, recordings: [] }));
      vi.stubGlobal('fetch', fetchMock);
      const isrcQueries = (): string[][] =>
        fetchMock.mock.calls
          .map(([url]) => new URL(String(url)).searchParams.get('query') ?? '')
          .filter((query) => query.startsWith('isrc:'))
          .map((query) => query.split(' OR ').map((term) => term.replace('isrc:', '')));

      await POST(postResolve({ spotifyPlaylistId, positions: [0], mode: 'full-release' }));
      await vi.waitFor(() => expect(isrcQueries()).toHaveLength(2), { timeout: 5000 });

      expect(isrcQueries()).toEqual([[isrcs[0]], [isrcs[1]]]);
    });

    it('answers the batch without waiting for the warm', async () => {
      const { spotifyPlaylistId } = savePlaylistWithIsrcs(['not-found', 'not-found']);
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ count: 0, recordings: [] })));
      vi.spyOn(resolveTracksModule, 'warmIsrcCache').mockReturnValue(new Promise(() => undefined));

      const response = await POST(postResolve({ spotifyPlaylistId, positions: [0], mode: 'full-release' }));

      expect(response.status).toBe(200);
    });

    it('resolves a later batch whose song was in a warm request that failed', async () => {
      const tracks = [0, 1, 2].map(() => ({ ...buildTrack(), isrc: randomIsrc() }));
      const spotifyPlaylistId = savePlaylist(tracks, ['not-found', 'not-found', 'not-found']);
      const album = albumFor(tracks[1]);
      lookupAlbums.mockImplementation((term: string) => Promise.resolve(term === `lidarr:${album.foreignAlbumId}` ? [album] : []));
      const warmAnswer = Promise.withResolvers<Response>();
      const fetchMock = vi.fn<(url: string) => Promise<Response>>(async (url) => {
        const query = new URL(url).searchParams.get('query') ?? '';
        if (query.includes(' OR ')) return warmAnswer.promise;
        if (query !== `isrc:${tracks[1].isrc}`) return Response.json({ count: 0, recordings: [] });
        return Response.json({
          count: 1,
          recordings: [
            {
              title: tracks[1].title,
              isrcs: [tracks[1].isrc],
              releases: [{ 'release-group': { id: album.foreignAlbumId, title: album.title, 'primary-type': 'Album' } }],
            },
          ],
        });
      });
      vi.stubGlobal('fetch', fetchMock);
      await POST(postResolve({ spotifyPlaylistId, positions: [0], mode: 'full-release' }));
      await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url.includes('%20OR%20'))).toBe(true), { timeout: 5000 });

      const laterBatch = POST(postResolve({ spotifyPlaylistId, positions: [1], mode: 'full-release' }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      warmAnswer.resolve(new Response('', { status: 400 }));
      const response = await laterBatch;

      expect(await response.json()).toEqual({
        results: [expect.objectContaining({ position: 1, error: null, release: expect.objectContaining({ foreignAlbumId: album.foreignAlbumId }) })],
      });
    });

    it('does not warm when the caller aborts while resolving', async () => {
      const { spotifyPlaylistId } = savePlaylistWithIsrcs(['not-found', 'not-found']);
      const controller = new AbortController();
      vi.spyOn(resolveTracksModule, 'resolveTracks').mockImplementation(async () => {
        controller.abort();
        throw new DOMException('The operation was aborted.', 'AbortError');
      });
      const warmSpy = vi.spyOn(resolveTracksModule, 'warmIsrcCache');
      const request = new Request(postResolve({ spotifyPlaylistId, positions: [0], mode: 'single' }), { signal: controller.signal });

      await POST(request);

      expect(warmSpy).not.toHaveBeenCalled();
    });
  });

  it("reads Lidarr's artist list once for two resolves in a row", async () => {
    const tracks = [buildTrack(), buildTrack()];
    const spotifyPlaylistId = savePlaylist(tracks, ['not-found', 'not-found']);
    const listArtists = vi.fn().mockResolvedValue([]);
    lookupAlbums.mockImplementation((term: string) =>
      Promise.resolve(tracks.filter(({ artists }) => term.includes(artists[0])).map(albumFor))
    );
    authorise({ lookupAlbums, listArtists });

    await POST(postResolve({ spotifyPlaylistId, positions: [0], mode: 'full-release' }));
    await POST(postResolve({ spotifyPlaylistId, positions: [1], mode: 'full-release' }));

    expect(listArtists).toHaveBeenCalledTimes(1);
  });

  it('gives up on a busy MusicBrainz after ten seconds', async () => {
    const spotifyPlaylistId = savePlaylist([buildTrack()], ['not-found']);
    const resolveSpy = vi.spyOn(resolveTracksModule, 'resolveTracks').mockResolvedValue([]);

    await POST(postResolve({ spotifyPlaylistId, positions: [0], mode: 'single' }));

    expect(resolveSpy.mock.calls[0][0]).toMatchObject({ retryBudgetMs: 10_000 });
  });

  it('answers without results when the caller aborts while resolving', async () => {
    const spotifyPlaylistId = savePlaylist([buildTrack()], ['not-found']);
    const controller = new AbortController();
    vi.spyOn(resolveTracksModule, 'resolveTracks').mockImplementation(async () => {
      controller.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    });
    const request = new Request(postResolve({ spotifyPlaylistId, positions: [0], mode: 'single' }), { signal: controller.signal });

    const response = await POST(request);

    expect(response.status).toBe(499);
  });
});
