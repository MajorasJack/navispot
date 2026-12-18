import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fetchPlaylistTracks, resolveMissing, submitRequests } from './lidarr-client';
import { ACCESS_CODE_HEADER } from './types';
import type { PlaylistTrackSummary, RequestItem, ResolvedTrack } from './sync/types';

const jsonResponse = (body: unknown, status: number = 200): Response =>
  new Response(JSON.stringify(body), { status });

const playlistTrack: PlaylistTrackSummary = {
  position: 0,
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

  it('throws a status message when the error body is not JSON', async () => {
    fetchMock.mockResolvedValueOnce(new Response('gateway down', { status: 502 }));

    await expect(fetchPlaylistTracks('playlist-1', 'secret-code', signal)).rejects.toThrow('Sync request failed: 502');
  });
});
