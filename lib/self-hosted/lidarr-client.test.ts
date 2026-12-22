import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  cancelWait,
  fetchNeedsYou,
  fetchPlaylistTracks,
  fetchWaits,
  lookupReleases,
  resolveMissing,
  startWait,
  stopRequest,
  submitRequests,
  tryDifferentDownload,
  warmReview,
} from './lidarr-client';
import { ACCESS_CODE_HEADER } from './types';
import type { LidarrReleaseSummary, ListedWait, PlaylistTrackSummary, ReleaseRequestSummary, RequestItem, ResolvedTrack } from './sync/types';

const jsonResponse = (body: unknown, status: number = 200): Response =>
  new Response(JSON.stringify(body), { status });

const playlistTrack: PlaylistTrackSummary = {
  position: 0,
  trackKey: 'spotify:track:track-a',
  spotifyTrackId: 'track-a',
  title: 'Song A',
  artists: ['Artist A'],
  album: 'Album A',
  state: 'not-found',
  releaseRequestId: null,
  lastMatchedAt: '2026-12-18T10:00:00.000Z',
};

const resolvedTrack: ResolvedTrack = {
  position: 0,
  release: null,
  foundBy: null,
  fellBackToAlbum: false,
  error: 'No release found',
};

const requestItem: RequestItem = {
  position: 0,
  foreignAlbumId: 'album-a',
  albumTitle: 'Album A',
  artistName: 'Artist A',
  mode: 'full-release',
};

const requestSummary: ReleaseRequestSummary = {
  id: 7,
  foreignAlbumId: 'album-a',
  albumTitle: 'Album A',
  artistName: 'Artist A',
  mode: 'full-release',
  state: 'searching',
  attempts: 2,
  lastSearchAt: '2026-12-18T10:00:00.000Z',
  nextCheckAt: '2026-12-18T10:01:00.000Z',
  lastError: null,
  trackCount: 1,
  playlistCount: 1,
};

const listedWait: ListedWait = {
  trackKey: 'spotify:track:abc',
  mode: 'single',
  startedAt: '2026-12-18T10:00:00.000Z',
  nextCheckAt: '2026-12-18T11:00:00.000Z',
  checks: 0,
  lastError: null,
  tracks: [{ spotifyPlaylistId: 'playlist-1', position: 0, title: 'Song A', artists: ['Artist A'], spotifyTrackId: 'abc' }],
};

describe('lidarr-client', () => {
  const fetchMock = vi.fn();
  const signal = new AbortController().signal;

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
  });

  it('fetches a playlist\'s tracks with the access code', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ tracks: [playlistTrack] }));

    const tracks = await fetchPlaylistTracks('playlist/1', 'secret-code', signal);

    expect(tracks).toEqual([playlistTrack]);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/sync/playlists/playlist%2F1/tracks',
      expect.objectContaining({ method: 'GET', signal, headers: expect.objectContaining({ [ACCESS_CODE_HEADER]: 'secret-code' }) }),
    );
  });

  it('posts positions to resolve and returns the results', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [resolvedTrack] }));

    const results = await resolveMissing({ spotifyPlaylistId: 'playlist-1', positions: [0], mode: 'single' }, 'secret-code', signal);

    expect(results).toEqual([resolvedTrack]);
    const [url, init] = fetchMock.mock.calls[0];
    expect([url, init.method, JSON.parse(init.body)]).toEqual([
      '/api/sync/resolve',
      'POST',
      { spotifyPlaylistId: 'playlist-1', positions: [0], mode: 'single' },
    ]);
  });

  it('explains a locked-out access code with how long it lasts', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Too many attempts; try again later' }), { status: 429, headers: { 'Retry-After': '120' } }));

    await expect(fetchNeedsYou('secret-code', signal)).rejects.toThrow('Too many wrong access codes. Try again in 2 minutes.');
  });

  it('explains a refused access code and points to Settings', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Access code required' }, 401));

    await expect(resolveMissing({ spotifyPlaylistId: 'playlist-1', positions: [0], mode: 'single' }, 'secret-code', signal)).rejects.toThrow(
      'The server no longer accepts your access code. Enter it again in Settings → Self-hosted.',
    );
  });

  it('sends the chosen release with the positions to resolve', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [resolvedTrack] }));

    await resolveMissing({ spotifyPlaylistId: 'playlist-1', positions: [0], mode: 'full-release', foreignAlbumId: 'chosen-album' }, 'secret-code', signal);

    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      spotifyPlaylistId: 'playlist-1',
      positions: [0],
      mode: 'full-release',
      foreignAlbumId: 'chosen-album',
    });
  });

  it('searches for releases by artist and release with the access code', async () => {
    const release: LidarrReleaseSummary = {
      foreignAlbumId: 'album-a',
      albumTitle: '11:34',
      artistName: 'Irate',
      artistDisambiguation: 'US hardcore band, NYC',
      releaseType: 'Album',
      year: 2019,
      inLidarr: false,
    };
    const found = { matches: [release], otherReleases: [], musicBrainzUnavailable: false };
    fetchMock.mockResolvedValueOnce(jsonResponse(found));

    const lookup = await lookupReleases({ artist: 'Irate', release: '1134' }, 'secret-code', signal);

    const [url, init] = fetchMock.mock.calls[0];
    expect({ lookup, url, method: init.method, code: init.headers[ACCESS_CODE_HEADER], body: JSON.parse(init.body), signal: init.signal }).toEqual({
      lookup: found,
      url: '/api/sync/lookup',
      method: 'POST',
      code: 'secret-code',
      body: { artist: 'Irate', release: '1134' },
      signal,
    });
  });

  it('rejects a refused search with the server\'s message', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Lidarr search failed: Lidarr could not be reached' }, 502));

    await expect(lookupReleases({ artist: 'Irate', release: '1134' }, 'secret-code', signal)).rejects.toThrow('Lidarr search failed: Lidarr could not be reached');
  });

  it('asks the server to warm up a playlist\'s review with the access code', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 202 }));

    await warmReview('playlist-1', 'secret-code');

    const [url, init] = fetchMock.mock.calls[0];
    expect([url, init.method, init.headers[ACCESS_CODE_HEADER], JSON.parse(init.body)]).toEqual([
      '/api/sync/warm',
      'POST',
      'secret-code',
      { spotifyPlaylistId: 'playlist-1' },
    ]);
  });

  it('rejects a refused warm-up with the server\'s message', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Playlist not found' }, 404));

    await expect(warmReview('playlist-1', 'secret-code')).rejects.toThrow('Playlist not found');
  });

  it('posts request items and returns the created request ids', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ requestIds: [7], linkedTracks: 1 }, 202));

    const created = await submitRequests({ spotifyPlaylistId: 'playlist-1', items: [requestItem] }, 'secret-code', signal);

    expect(created).toEqual({ requestIds: [7], linkedTracks: 1 });
    const [url, init] = fetchMock.mock.calls[0];
    expect([url, init.headers[ACCESS_CODE_HEADER], JSON.parse(init.body)]).toEqual([
      '/api/sync/requests',
      'secret-code',
      { spotifyPlaylistId: 'playlist-1', items: [requestItem] },
    ]);
  });

  it('throws the server\'s error message on a non-2xx answer', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Lidarr is not configured' }, 409));

    await expect(submitRequests({ spotifyPlaylistId: 'playlist-1', items: [requestItem] }, 'secret-code', signal))
      .rejects.toThrow('Lidarr is not configured');
  });

  it.each([
    { action: tryDifferentDownload, path: 'different-download' },
    { action: stopRequest, path: 'stop' },
  ])('posts the $path action with the access code and returns the request', async ({ action, path }) => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ request: requestSummary }));

    const request = await action(7, 'secret-code');

    expect(request).toEqual(requestSummary);
    const [url, init] = fetchMock.mock.calls[0];
    expect([url, init.method, init.headers[ACCESS_CODE_HEADER]]).toEqual([`/api/sync/requests/7/${path}`, 'POST', 'secret-code']);
  });

  it('throws the server\'s error when Lidarr fails to try a different download', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Lidarr could not find this release' }, 502));

    await expect(tryDifferentDownload(7, 'secret-code')).rejects.toThrow('Lidarr could not find this release');
  });

  it('throws a status message when the error body is not JSON', async () => {
    fetchMock.mockResolvedValueOnce(new Response('gateway down', { status: 502 }));

    await expect(fetchPlaylistTracks('playlist-1', 'secret-code', signal)).rejects.toThrow('Sync request failed: 502');
  });

  it('fetches the waits with the access code', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ waits: [listedWait] }));

    const waits = await fetchWaits('secret-code', signal);

    expect(waits).toEqual([listedWait]);
    const [url, init] = fetchMock.mock.calls[0];
    expect([url, init.method, init.headers[ACCESS_CODE_HEADER]]).toEqual(['/api/sync/waits', 'GET', 'secret-code']);
  });

  it('fetches what needs the user with the access code', async () => {
    const summary = {
      waits: [listedWait],
      requests: [
        {
          id: 7,
          albumTitle: 'Album A',
          artistName: 'Artist A',
          attentionReason: 'Has missing tracks',
          actions: ['different-download', 'import-by-hand'],
          lastError: null,
          spotifyPlaylistIds: ['playlist-1'],
          spotifyTrackId: 'abc',
        },
      ],
    };
    fetchMock.mockResolvedValueOnce(jsonResponse(summary));

    const needsYou = await fetchNeedsYou('secret-code', signal);

    expect(needsYou).toEqual(summary);
    const [url, init] = fetchMock.mock.calls[0];
    expect([url, init.method, init.headers[ACCESS_CODE_HEADER]]).toEqual(['/api/sync/attention', 'GET', 'secret-code']);
  });

  it('posts a song to wait for and returns the wait', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ wait: listedWait }, 201));
    const body = { spotifyPlaylistId: 'playlist-1', position: 0, mode: 'single' as const };

    const wait = await startWait(body, 'secret-code', signal);

    expect(wait).toEqual(listedWait);
    const [url, init] = fetchMock.mock.calls[0];
    expect([url, init.method, JSON.parse(init.body)]).toEqual(['/api/sync/waits', 'POST', body]);
  });

  it('deletes a wait by sending its track key unchanged in the body', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));

    await cancelWait('local:100%|it%27s|album', 'secret-code');

    const [url, init] = fetchMock.mock.calls[0];
    expect([url, init.method, init.headers[ACCESS_CODE_HEADER], JSON.parse(init.body)]).toEqual([
      '/api/sync/waits',
      'DELETE',
      'secret-code',
      { trackKey: 'local:100%|it%27s|album' },
    ]);
  });

  it('throws the server\'s error when the wait to cancel is not found', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: 'Wait not found' }, 404));

    await expect(cancelWait('spotify:track:abc', 'secret-code')).rejects.toThrow('Wait not found');
  });
});
