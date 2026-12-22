import { describe, it, expect, afterEach, beforeEach, vi, type Mock } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useLidarrReview, type HarmonyTab } from './useLidarrReview';
import { cancelWait, fetchPlaylistTracks, fetchWaits, resolveMissing, startWait, submitRequests } from '@/lib/self-hosted/lidarr-client';
import type { ListedWait, PlaylistTrackSummary, ReleaseMode, ResolvedTrack, TrackState } from '@/lib/self-hosted/sync/types';
import { SyncRequestError } from '@/lib/self-hosted/sync-client';
import type { SpotifyTrack } from '@/types/spotify';

vi.mock('@/lib/self-hosted/lidarr-client', () => ({
  fetchPlaylistTracks: vi.fn(),
  resolveMissing: vi.fn(),
  submitRequests: vi.fn(),
  fetchWaits: vi.fn(),
  startWait: vi.fn(),
  cancelWait: vi.fn(),
}));

const fetchTracksMock = vi.mocked(fetchPlaylistTracks);
const resolveMock = vi.mocked(resolveMissing);
const submitMock = vi.mocked(submitRequests);
const fetchWaitsMock = vi.mocked(fetchWaits);
const startWaitMock = vi.mocked(startWait);
const cancelWaitMock = vi.mocked(cancelWait);
const getTrack = vi.fn();

const HARMONY_URL = 'https://harmony.example.test';

const playlistTrack = (
  position: number,
  state: TrackState = 'not-found',
  lastMatchedAt: string | null = '2026-12-18T10:00:00.000Z',
): PlaylistTrackSummary => ({
  position,
  trackKey: `spotify:track:track-${position}`,
  spotifyTrackId: `track-${position}`,
  title: `Song ${position}`,
  artists: [`Artist ${position}`],
  album: `Album ${position}`,
  state,
  releaseRequestId: null,
  lastMatchedAt,
});

const resolvedOn = (
  position: number,
  foreignAlbumId: string,
  overrides: Partial<NonNullable<ResolvedTrack['release']>> = {},
): ResolvedTrack => ({
  position,
  release: {
    foreignAlbumId,
    albumTitle: `Title ${foreignAlbumId}`,
    artistName: 'Artist',
    releaseType: 'Album',
    year: 2020,
    inLidarr: false,
    complete: false,
    waitingForImport: false,
    ...overrides,
  },
  foundBy: 'isrc',
  fellBackToAlbum: false,
  error: null,
});

const busyOn = (position: number): ResolvedTrack => ({
  position,
  release: null,
  foundBy: null,
  fellBackToAlbum: false,
  error: 'MusicBrainz is busy — try again',
  errorKind: 'temporary',
});

const notFoundOn = (position: number): ResolvedTrack => ({ position, release: null, foundBy: null, fellBackToAlbum: false, error: null });

const resolveEachOn = (albumForPosition: (position: number, mode: ReleaseMode) => string) =>
  async ({ positions, mode }: { positions: number[]; mode: ReleaseMode }): Promise<ResolvedTrack[]> =>
    positions.map((position) => resolvedOn(position, albumForPosition(position, mode)));

const waitOn = (track: PlaylistTrackSummary, mode: ReleaseMode = 'full-release'): ListedWait => ({
  trackKey: track.trackKey,
  mode,
  startedAt: '2026-12-21T10:00:00.000Z',
  nextCheckAt: '2026-12-21T11:00:00.000Z',
  checks: 0,
  lastError: null,
  tracks: [{ spotifyPlaylistId: 'playlist-1', position: track.position, title: track.title, artists: track.artists, spotifyTrackId: track.spotifyTrackId }],
});

const spotifyTrackOn = (albumId: string | null): SpotifyTrack => ({
  id: `track-${Math.random().toString(36).slice(2)}`,
  name: 'Song',
  artists: [],
  album: { id: albumId, name: 'Album' },
  duration_ms: 1000,
  external_ids: {},
});

const fakeTab = (): HarmonyTab & { close: Mock<() => void> } => ({ close: vi.fn<() => void>(), opener: {}, location: { href: 'about:blank' } });

const renderReview = () =>
  renderHook(() =>
    useLidarrReview({ spotifyPlaylistId: 'playlist-1', accessCode: 'secret-code', spotify: { getTrack }, harmonyUrl: HARMONY_URL }),
  );

const renderNotFoundReview = async (tracks: PlaylistTrackSummary[]) => {
  fetchTracksMock.mockResolvedValue(tracks);
  resolveMock.mockResolvedValue(tracks.map((track) => notFoundOn(track.position)));
  const rendered = renderReview();
  await waitFor(() => expect(rendered.result.current.phase).toBe('ready'));
  return rendered;
};

describe('useLidarrReview', () => {
  beforeEach(() => {
    fetchTracksMock.mockReset();
    resolveMock.mockReset();
    submitMock.mockReset();
    fetchWaitsMock.mockReset().mockResolvedValue([]);
    startWaitMock.mockReset();
    cancelWaitMock.mockReset();
    getTrack.mockReset();
  });

  it('resolves 12 not-found songs in sequential batches of 5 as full releases', async () => {
    fetchTracksMock.mockResolvedValue([...Array.from({ length: 12 }, (_, index) => playlistTrack(index)), playlistTrack(12, 'matched')]);
    resolveMock.mockImplementation(resolveEachOn((position) => `album-${position}`));

    const { result } = renderReview();

    await waitFor(() => expect(result.current.phase).toBe('ready'));
    expect(resolveMock.mock.calls.map(([body]) => [body.positions.length, body.mode])).toEqual([
      [5, 'full-release'],
      [5, 'full-release'],
      [2, 'full-release'],
    ]);
  });

  it('leaves out not-found songs the server has not matched yet', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1, 'not-found', null), playlistTrack(2, 'unavailable')]);
    resolveMock.mockImplementation(resolveEachOn((position) => `album-${position}`));

    const { result } = renderReview();

    await waitFor(() => expect(result.current.phase).toBe('ready'));
    expect(resolveMock.mock.calls.map(([body]) => body.positions)).toEqual([[0]]);
  });

  it('groups two songs on one album into one row', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1)]);
    resolveMock.mockImplementation(resolveEachOn(() => 'shared-album'));

    const { result } = renderReview();

    await waitFor(() => expect(result.current.phase).toBe('ready'));
    expect(result.current.rows.map((row) => [row.foreignAlbumId, row.songs.map((song) => song.title)])).toEqual([
      ['shared-album', ['Song 0', 'Song 1']],
    ]);
  });

  it('re-resolves only the switched row\'s positions as singles and regroups them', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1), playlistTrack(2)]);
    resolveMock.mockImplementation(
      resolveEachOn((position, mode) => (mode === 'single' ? `single-${position}` : position < 2 ? 'shared-album' : 'other-album')),
    );
    const { result } = renderReview();
    await waitFor(() => expect(result.current.phase).toBe('ready'));

    await act(() => result.current.switchMode('shared-album', 'single'));

    expect(resolveMock.mock.calls.at(-1)?.[0]).toEqual({ spotifyPlaylistId: 'playlist-1', positions: [0, 1], mode: 'single' });
    expect(result.current.rows.map((row) => [row.foreignAlbumId, row.mode])).toEqual([
      ['single-0', 'single'],
      ['single-1', 'single'],
      ['other-album', 'full-release'],
    ]);
  });

  it('submits only the ticked rows', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1), playlistTrack(2)]);
    resolveMock.mockResolvedValue([
      resolvedOn(0, 'wanted-album'),
      resolvedOn(1, 'downloaded-album', { complete: true }),
      resolvedOn(2, 'unticked-album'),
    ]);
    submitMock.mockResolvedValue({ requestIds: [11], linkedTracks: 1 });
    const { result } = renderReview();
    await waitFor(() => expect(result.current.phase).toBe('ready'));
    act(() => result.current.toggleRow('unticked-album'));

    await act(async () => {
      await result.current.submit();
    });

    expect(submitMock).toHaveBeenCalledWith(
      {
        spotifyPlaylistId: 'playlist-1',
        items: [{ position: 0, foreignAlbumId: 'wanted-album', albumTitle: 'Title wanted-album', artistName: 'Artist', mode: 'full-release' }],
      },
      'secret-code',
      expect.any(AbortSignal),
    );
  });

  it('resolves with the request ids and how many songs were linked', async () => {
    fetchTracksMock.mockResolvedValue(Array.from({ length: 3 }, (_, index) => playlistTrack(index)));
    resolveMock.mockResolvedValue([resolvedOn(0, 'first-album'), resolvedOn(1, 'first-album'), resolvedOn(2, 'second-album')]);
    submitMock.mockResolvedValue({ requestIds: [21, 22], linkedTracks: 2 });
    const { result } = renderReview();
    await waitFor(() => expect(result.current.phase).toBe('ready'));

    let submitted: Awaited<ReturnType<typeof result.current.submit>> = null;
    await act(async () => {
      submitted = await result.current.submit();
    });

    expect(submitted).toEqual({ requestIds: [21, 22], linkedTracks: 2 });
  });

  describe('picking a release by hand', () => {
    it('asks the server for the chosen release for the given songs', async () => {
      const { result } = await renderNotFoundReview([playlistTrack(0), playlistTrack(1)]);
      resolveMock.mockResolvedValue([resolvedOn(0, 'chosen-album'), resolvedOn(1, 'chosen-album')]);

      await act(async () => {
        await result.current.pickRelease([0, 1], 'chosen-album');
      });

      expect(resolveMock.mock.calls.at(-1)?.[0]).toEqual({
        spotifyPlaylistId: 'playlist-1',
        positions: [0, 1],
        mode: 'full-release',
        foreignAlbumId: 'chosen-album',
      });
    });

    it('turns not-found songs into one ticked row for the chosen release', async () => {
      const { result } = await renderNotFoundReview([playlistTrack(0), playlistTrack(1)]);
      resolveMock.mockResolvedValue([resolvedOn(0, 'chosen-album'), resolvedOn(1, 'chosen-album')]);

      await act(async () => {
        await result.current.pickRelease([0, 1], 'chosen-album');
      });

      expect({
        rows: result.current.rows.map((row) => [row.foreignAlbumId, row.isTicked, row.songs.map((song) => song.position)]),
        notFound: result.current.notFound.length,
      }).toEqual({ rows: [['chosen-album', true, [0, 1]]], notFound: 0 });
    });

    it('moves the songs of a found row to the chosen release', async () => {
      fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1)]);
      resolveMock.mockResolvedValue([resolvedOn(0, 'wrong-album'), resolvedOn(1, 'other-album')]);
      const { result } = renderReview();
      await waitFor(() => expect(result.current.phase).toBe('ready'));
      resolveMock.mockResolvedValue([resolvedOn(0, 'right-album')]);

      await act(async () => {
        await result.current.pickRelease([0], 'right-album');
      });

      expect(result.current.rows.map((row) => row.foreignAlbumId)).toEqual(['right-album', 'other-album']);
    });

    it('shows a chosen release that clashes with a library artist as blocked and unticked', async () => {
      const blockedReason = 'Lidarr already has a different artist called "Irate"; adding another would block its imports';
      const { result } = await renderNotFoundReview([playlistTrack(0)]);
      resolveMock.mockResolvedValue([resolvedOn(0, 'clashing-album', { blockedReason })]);

      await act(async () => {
        await result.current.pickRelease([0], 'clashing-album');
      });

      expect(result.current.rows.map((row) => [row.blockedReason, row.isTicked])).toEqual([[blockedReason, false]]);
    });

    it('keeps the songs as they were and resolves with the reason when the release is refused', async () => {
      const { result } = await renderNotFoundReview([playlistTrack(0)]);
      resolveMock.mockResolvedValue([
        { position: 0, release: null, foundBy: null, fellBackToAlbum: false, error: 'Lidarr could not find this release', errorKind: 'permanent' },
      ]);

      let reason: string | null = null;
      await act(async () => {
        reason = await result.current.pickRelease([0], 'made-up');
      });

      expect({ reason, notFound: result.current.notFound.map((song) => [song.position, song.error]), error: result.current.error }).toEqual({
        reason: 'Lidarr could not find this release',
        notFound: [[0, null]],
        error: null,
      });
    });

    it('resolves with the message when the request fails', async () => {
      const { result } = await renderNotFoundReview([playlistTrack(0)]);
      resolveMock.mockRejectedValue(new SyncRequestError('Lidarr is not configured', 409));

      let reason: string | null = null;
      await act(async () => {
        reason = await result.current.pickRelease([0], 'chosen-album');
      });

      expect(reason).toBe('Lidarr is not configured');
    });
  });

  it('lists temporary failures apart from songs that were not found', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1)]);
    resolveMock.mockResolvedValue([busyOn(0), notFoundOn(1)]);

    const { result } = renderReview();

    await waitFor(() => expect(result.current.phase).toBe('ready'));
    expect({
      busy: result.current.busy.map((song) => song.position),
      notFound: result.current.notFound.map((song) => song.position),
    }).toEqual({ busy: [0], notFound: [1] });
  });

  describe('when a batch of the first look-up fails', () => {
    const sevenTracks = (): PlaylistTrackSummary[] => Array.from({ length: 7 }, (_, index) => playlistTrack(index));

    it('carries on with the later batches', async () => {
      fetchTracksMock.mockResolvedValue(sevenTracks());
      resolveMock
        .mockRejectedValueOnce(new SyncRequestError('Lidarr could not be reached', 502))
        .mockImplementationOnce(resolveEachOn((position) => `album-${position}`));

      const { result } = renderReview();

      await waitFor(() => expect(result.current.phase).toBe('ready'));
      expect(result.current.rows.map((row) => row.foreignAlbumId)).toEqual(['album-5', 'album-6']);
    });

    it('lists the songs of a batch that failed temporarily as busy', async () => {
      fetchTracksMock.mockResolvedValue(sevenTracks());
      resolveMock
        .mockRejectedValueOnce(new SyncRequestError('Lidarr could not be reached', 502))
        .mockImplementationOnce(resolveEachOn((position) => `album-${position}`));

      const { result } = renderReview();

      await waitFor(() => expect(result.current.phase).toBe('ready'));
      expect(result.current.busy.map((song) => [song.position, song.error])).toEqual([
        [0, 'Lidarr could not be reached'],
        [1, 'Lidarr could not be reached'],
        [2, 'Lidarr could not be reached'],
        [3, 'Lidarr could not be reached'],
        [4, 'Lidarr could not be reached'],
      ]);
    });

    it('lists the songs of a batch the network dropped as busy', async () => {
      fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
      resolveMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

      const { result } = renderReview();

      await waitFor(() => expect(result.current.phase).toBe('ready'));
      expect(result.current.busy.map((song) => song.position)).toEqual([0]);
    });

    it('lists the songs of a batch the server refused with their error', async () => {
      fetchTracksMock.mockResolvedValue(sevenTracks());
      resolveMock
        .mockImplementationOnce(resolveEachOn((position) => `album-${position}`))
        .mockRejectedValueOnce(new SyncRequestError('Invalid positions', 400));

      const { result } = renderReview();

      await waitFor(() => expect(result.current.phase).toBe('ready'));
      expect(result.current.notFound.map((song) => [song.position, song.error])).toEqual([
        [5, 'Invalid positions'],
        [6, 'Invalid positions'],
      ]);
    });

    it('stops looking up and shows the error when the access code is refused', async () => {
      fetchTracksMock.mockResolvedValue(sevenTracks());
      resolveMock.mockRejectedValue(new SyncRequestError('Access code required', 401));

      const { result } = renderReview();

      await waitFor(() => expect(result.current.phase).toBe('ready'));
      expect({ calls: resolveMock.mock.calls.length, error: result.current.error, notFound: result.current.notFound.length }).toEqual({
        calls: 1,
        error: 'Access code required',
        notFound: 7,
      });
    });

    it('counts the failed batch towards the progress', async () => {
      fetchTracksMock.mockResolvedValue(sevenTracks());
      resolveMock
        .mockRejectedValueOnce(new SyncRequestError('Lidarr could not be reached', 502))
        .mockImplementationOnce(resolveEachOn((position) => `album-${position}`));

      const { result } = renderReview();

      await waitFor(() => expect(result.current.phase).toBe('ready'));
      expect(result.current.progress).toEqual({ done: 7, total: 7 });
    });
  });

  it('carries on trying the busy songs again after one batch fails', async () => {
    fetchTracksMock.mockResolvedValue(Array.from({ length: 7 }, (_, index) => playlistTrack(index)));
    resolveMock
      .mockResolvedValueOnce(Array.from({ length: 5 }, (_, index) => busyOn(index)))
      .mockResolvedValueOnce([busyOn(5), busyOn(6)])
      .mockRejectedValueOnce(new SyncRequestError('Lidarr could not be reached', 502))
      .mockImplementationOnce(resolveEachOn((position) => `album-${position}`));
    const { result } = renderReview();
    await waitFor(() => expect(result.current.phase).toBe('ready'));

    await act(() => result.current.retryBusy());

    expect({
      rows: result.current.rows.map((row) => row.foreignAlbumId),
      busy: result.current.busy.map((song) => song.position),
      error: result.current.error,
    }).toEqual({ rows: ['album-5', 'album-6'], busy: [0, 1, 2, 3, 4], error: 'Lidarr could not be reached' });
  });

  it('tries again only the songs that failed temporarily and merges what it finds', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1), playlistTrack(2)]);
    resolveMock.mockResolvedValueOnce([busyOn(0), notFoundOn(1), resolvedOn(2, 'found-album')]).mockResolvedValueOnce([resolvedOn(0, 'retried-album')]);
    const { result } = renderReview();
    await waitFor(() => expect(result.current.phase).toBe('ready'));

    await act(() => result.current.retryBusy());

    expect(resolveMock.mock.calls.at(-1)?.[0]).toEqual({ spotifyPlaylistId: 'playlist-1', positions: [0], mode: 'full-release' });
    expect({
      rows: result.current.rows.map((row) => row.foreignAlbumId),
      busy: result.current.busy.length,
    }).toEqual({ rows: ['retried-album', 'found-album'], busy: 0 });
  });

  it('keeps a song that is still busy after trying again in the busy list', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([busyOn(0)]);
    const { result } = renderReview();
    await waitFor(() => expect(result.current.phase).toBe('ready'));

    await act(() => result.current.retryBusy());

    expect(result.current.busy.map((song) => song.position)).toEqual([0]);
  });

  it('drops a song from the review when trying again finds it is no longer missing', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1)]);
    resolveMock
      .mockResolvedValueOnce([busyOn(0), notFoundOn(1)])
      .mockResolvedValueOnce([{ position: 0, release: null, foundBy: null, fellBackToAlbum: false, error: 'Song is not missing', errorKind: 'not-missing' }]);
    const { result } = renderReview();
    await waitFor(() => expect(result.current.phase).toBe('ready'));

    await act(() => result.current.retryBusy());

    expect({
      busy: result.current.busy.map((song) => song.position),
      notFound: result.current.notFound.map((song) => song.position),
    }).toEqual({ busy: [], notFound: [1] });
  });

  it('leaves a blocked release unticked with its reason and ignores toggling it', async () => {
    const blockedReason = `Lidarr already has a different artist called "${Math.random().toString(36).slice(2)}"`;
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([resolvedOn(0, 'blocked-album', { blockedReason })]);
    const { result } = renderReview();
    await waitFor(() => expect(result.current.phase).toBe('ready'));

    act(() => result.current.toggleRow('blocked-album'));

    expect(result.current.rows.map((row) => [row.isTicked, row.blockedReason])).toEqual([[false, blockedReason]]);
  });

  it('leaves a release waiting for import in Lidarr unticked and ignores toggling it', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([resolvedOn(0, 'held-album', { inLidarr: true, waitingForImport: true })]);
    const { result } = renderReview();
    await waitFor(() => expect(result.current.phase).toBe('ready'));

    act(() => result.current.toggleRow('held-album'));

    expect(result.current.rows.map((row) => [row.isTicked, row.waitingForImport])).toEqual([[false, true]]);
  });

  it('lists songs already waiting for MusicBrainz apart from songs that were not found', async () => {
    const tracks = [playlistTrack(0), playlistTrack(1)];
    fetchWaitsMock.mockResolvedValue([waitOn(tracks[1])]);

    const { result } = await renderNotFoundReview(tracks);

    expect({
      waiting: result.current.waiting.map((song) => song.position),
      notFound: result.current.notFound.map((song) => song.position),
    }).toEqual({ waiting: [1], notFound: [0] });
  });

  it('still reviews the songs when the waits cannot be loaded', async () => {
    fetchWaitsMock.mockRejectedValue(new Error('Lidarr is not configured'));

    const { result } = await renderNotFoundReview([playlistTrack(0)]);

    expect({ notFound: result.current.notFound.map((song) => song.position), error: result.current.error }).toEqual({ notFound: [0], error: null });
  });

  it("opens the Harmony link for the song's Spotify album in the tab", async () => {
    const albumId = `album-${Math.random().toString(36).slice(2)}`;
    getTrack.mockResolvedValue(spotifyTrackOn(albumId));
    startWaitMock.mockResolvedValue(waitOn(playlistTrack(0)));
    const { result } = await renderNotFoundReview([playlistTrack(0)]);
    const tab = fakeTab();

    await act(() => result.current.addToMusicBrainz([0], tab));

    expect({ href: tab.location.href, opener: tab.opener, trackId: getTrack.mock.calls[0][0] }).toEqual({
      href: `${HARMONY_URL}/release?url=${encodeURIComponent(`https://open.spotify.com/album/${albumId}`)}`,
      opener: null,
      trackId: 'track-0',
    });
  });

  it('starts waiting for a not-found song as a full release', async () => {
    getTrack.mockResolvedValue(spotifyTrackOn('album-1'));
    startWaitMock.mockResolvedValue(waitOn(playlistTrack(0)));
    const { result } = await renderNotFoundReview([playlistTrack(0)]);

    await act(() => result.current.addToMusicBrainz([0], fakeTab()));

    expect(startWaitMock).toHaveBeenCalledWith({ spotifyPlaylistId: 'playlist-1', position: 0, mode: 'full-release' }, 'secret-code', expect.any(AbortSignal));
  });

  it('starts waiting as a full release for a song found missing only after trying again', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValueOnce([busyOn(0)]).mockResolvedValueOnce([notFoundOn(0)]);
    getTrack.mockResolvedValue(spotifyTrackOn('album-1'));
    startWaitMock.mockResolvedValue(waitOn(playlistTrack(0)));
    const { result } = renderReview();
    await waitFor(() => expect(result.current.phase).toBe('ready'));
    await act(() => result.current.retryBusy());

    await act(() => result.current.addToMusicBrainz([0], fakeTab()));

    expect(startWaitMock.mock.calls[0][0]).toEqual({ spotifyPlaylistId: 'playlist-1', position: 0, mode: 'full-release' });
  });

  it('moves the song to the waiting songs once the wait has started', async () => {
    getTrack.mockResolvedValue(spotifyTrackOn('album-1'));
    startWaitMock.mockResolvedValue(waitOn(playlistTrack(0)));
    const { result } = await renderNotFoundReview([playlistTrack(0)]);

    await act(() => result.current.addToMusicBrainz([0], fakeTab()));

    expect({ waiting: result.current.waiting.map((song) => song.position), notFound: result.current.notFound }).toEqual({ waiting: [0], notFound: [] });
  });

  it('closes the tab and marks the song as having no Spotify album when its track has none', async () => {
    getTrack.mockResolvedValue(spotifyTrackOn(null));
    const { result } = await renderNotFoundReview([playlistTrack(0)]);
    const tab = fakeTab();

    await act(() => result.current.addToMusicBrainz([0], tab));

    expect({ closed: tab.close.mock.calls.length, hasNoSpotifyAlbum: result.current.notFound[0].hasNoSpotifyAlbum, waits: startWaitMock.mock.calls.length }).toEqual({
      closed: 1,
      hasNoSpotifyAlbum: true,
      waits: 0,
    });
  });

  it('marks a song without a Spotify track id as having no Spotify album', async () => {
    const { result } = await renderNotFoundReview([{ ...playlistTrack(0), trackKey: 'local:fingerprint', spotifyTrackId: null }]);

    expect(result.current.notFound[0].hasNoSpotifyAlbum).toBe(true);
  });

  it('closes the tab and shows the error when Spotify cannot be read', async () => {
    getTrack.mockRejectedValue(new Error('Spotify API error: 503'));
    const { result } = await renderNotFoundReview([playlistTrack(0)]);
    const tab = fakeTab();

    await act(() => result.current.addToMusicBrainz([0], tab));

    expect({ closed: tab.close.mock.calls.length, error: result.current.error }).toEqual({ closed: 1, error: 'Spotify API error: 503' });
  });

  it('asks for pop-ups to be allowed when the tab could not be opened', async () => {
    const { result } = await renderNotFoundReview([playlistTrack(0)]);

    await act(() => result.current.addToMusicBrainz([0], null));

    expect({ error: result.current.error, lookups: getTrack.mock.calls.length }).toEqual({
      error: 'Your browser blocked the Harmony tab: allow pop-ups for this site and try again',
      lookups: 0,
    });
  });

  it("keeps the song with the not-found songs and shows the error on its album when the wait cannot be started", async () => {
    getTrack.mockResolvedValue(spotifyTrackOn('album-1'));
    startWaitMock.mockRejectedValue(new Error('Song is not missing'));
    const { result } = await renderNotFoundReview([playlistTrack(0)]);

    await act(() => result.current.addToMusicBrainz([0], fakeTab()));

    expect({
      notFound: result.current.notFound.map((song) => song.position),
      albumError: result.current.notFoundAlbums[0].error,
      error: result.current.error,
    }).toEqual({ notFound: [0], albumError: 'Song 0: Song is not missing', error: null });
  });

  it("cancels the song's wait on undo", async () => {
    const tracks = [playlistTrack(0)];
    fetchWaitsMock.mockResolvedValue([waitOn(tracks[0])]);
    cancelWaitMock.mockResolvedValue();
    const { result } = await renderNotFoundReview(tracks);

    await act(() => result.current.undoWait(0));

    expect(cancelWaitMock).toHaveBeenCalledWith(tracks[0].trackKey, 'secret-code');
  });

  it('puts the song back with the not-found songs once its wait is cancelled', async () => {
    const tracks = [playlistTrack(0)];
    fetchWaitsMock.mockResolvedValue([waitOn(tracks[0])]);
    cancelWaitMock.mockResolvedValue();
    const { result } = await renderNotFoundReview(tracks);

    await act(() => result.current.undoWait(0));

    expect({ waiting: result.current.waiting, notFound: result.current.notFound.map((song) => song.position) }).toEqual({ waiting: [], notFound: [0] });
  });

  it('does not cancel any wait on undo for a song without a track key', async () => {
    const { result } = await renderNotFoundReview([playlistTrack(0)]);

    await act(() => result.current.undoWait(99));

    expect(cancelWaitMock).not.toHaveBeenCalled();
  });

  it('keeps the song waiting and shows the error when undo fails', async () => {
    const tracks = [playlistTrack(0)];
    fetchWaitsMock.mockResolvedValue([waitOn(tracks[0])]);
    cancelWaitMock.mockRejectedValue(new Error('Song is not waiting'));
    const { result } = await renderNotFoundReview(tracks);

    await act(() => result.current.undoWait(0));

    expect({ waiting: result.current.waiting.map((song) => song.position), error: result.current.error }).toEqual({ waiting: [0], error: 'Song is not waiting' });
  });

  it('aborts in-flight requests when it closes', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockReturnValue(new Promise(() => {}));
    const { result, unmount } = renderReview();
    await waitFor(() => expect(resolveMock).toHaveBeenCalled());

    unmount();

    expect(resolveMock.mock.calls[0][2].aborted).toBe(true);
    expect(result.current.error).toBeNull();
  });

  describe('grouping songs not found by album', () => {
    const onAlbum = (position: number, album: string, artist: string, overrides: Partial<PlaylistTrackSummary> = {}): PlaylistTrackSummary => ({
      ...playlistTrack(position),
      album,
      artists: [artist, `Guest ${position}`],
      ...overrides,
    });

    const groupedPositions = (albums: { songs: { position: number }[] }[]): number[][] =>
      albums.map((album) => album.songs.map((song) => song.position));

    it('groups songs with the same album and first artist, ignoring case and surrounding spaces', async () => {
      const { result } = await renderNotFoundReview([
        onAlbum(0, 'Night Drive', 'The Artist'),
        onAlbum(1, 'Other Album', 'The Artist'),
        onAlbum(2, '  night drive ', 'the ARTIST  '),
      ]);

      expect(groupedPositions(result.current.notFoundAlbums)).toEqual([[0, 2], [1]]);
    });

    it('keeps albums of the same name by different artists apart', async () => {
      const { result } = await renderNotFoundReview([onAlbum(0, 'Greatest Hits', 'First Artist'), onAlbum(1, 'Greatest Hits', 'Second Artist')]);

      expect(groupedPositions(result.current.notFoundAlbums)).toEqual([[0], [1]]);
    });

    it('keeps songs without an album name apart', async () => {
      const { result } = await renderNotFoundReview([onAlbum(0, '', 'The Artist'), onAlbum(1, ' ', 'The Artist')]);

      expect(groupedPositions(result.current.notFoundAlbums)).toEqual([[0], [1]]);
    });

    it("names each album by its first song's album and first artist", async () => {
      const { result } = await renderNotFoundReview([onAlbum(0, 'Night Drive', 'The Artist'), onAlbum(1, 'NIGHT DRIVE', 'the artist')]);

      expect(result.current.notFoundAlbums.map(({ album, artist }) => ({ album, artist }))).toEqual([{ album: 'Night Drive', artist: 'The Artist' }]);
    });

    it("opens one Harmony link from the album's first song with a Spotify id and waits for every song", async () => {
      getTrack.mockResolvedValue(spotifyTrackOn('album-x'));
      startWaitMock.mockImplementation(async ({ position }) => waitOn(playlistTrack(position)));
      const tracks = [
        onAlbum(0, 'Night Drive', 'The Artist', { spotifyTrackId: null, trackKey: 'local:zero' }),
        onAlbum(1, 'Night Drive', 'The Artist'),
        onAlbum(2, 'Night Drive', 'The Artist'),
      ];
      const { result } = await renderNotFoundReview(tracks);
      const tab = fakeTab();

      await act(() => result.current.addToMusicBrainz([0, 1, 2], tab));

      expect({
        lookups: getTrack.mock.calls.map(([trackId]) => trackId),
        href: tab.location.href,
        waits: startWaitMock.mock.calls.map(([body]) => body),
      }).toEqual({
        lookups: ['track-1'],
        href: `${HARMONY_URL}/release?url=${encodeURIComponent('https://open.spotify.com/album/album-x')}`,
        waits: [0, 1, 2].map((position) => ({ spotifyPlaylistId: 'playlist-1', position, mode: 'full-release' })),
      });
    });

    it('moves the songs whose wait started and keeps the ones that failed in the album with the error', async () => {
      getTrack.mockResolvedValue(spotifyTrackOn('album-x'));
      startWaitMock.mockImplementation(async ({ position }) => {
        if (position === 1) throw new Error('Song is not missing');
        return waitOn(playlistTrack(position));
      });
      const { result } = await renderNotFoundReview([onAlbum(0, 'Night Drive', 'The Artist'), onAlbum(1, 'Night Drive', 'The Artist'), onAlbum(2, 'Night Drive', 'The Artist')]);

      await act(() => result.current.addToMusicBrainz([0, 1, 2], fakeTab()));

      expect({
        waiting: result.current.waiting.map((song) => song.position),
        albums: result.current.notFoundAlbums.map((album) => ({ positions: album.songs.map((song) => song.position), error: album.error })),
      }).toEqual({ waiting: [0, 2], albums: [{ positions: [1], error: 'Song 1: Song is not missing' }] });
    });

    it('marks an album with no Spotify track ids as having no Spotify album', async () => {
      const { result } = await renderNotFoundReview([
        onAlbum(0, 'Night Drive', 'The Artist', { spotifyTrackId: null, trackKey: 'local:zero' }),
        onAlbum(1, 'Night Drive', 'The Artist', { spotifyTrackId: null, trackKey: 'local:one' }),
      ]);

      expect(result.current.notFoundAlbums.map((album) => album.hasNoSpotifyAlbum)).toEqual([true]);
    });

    it('keeps the album addable while one of its songs has a Spotify id', async () => {
      const { result } = await renderNotFoundReview([
        onAlbum(0, 'Night Drive', 'The Artist', { spotifyTrackId: null, trackKey: 'local:zero' }),
        onAlbum(1, 'Night Drive', 'The Artist'),
      ]);

      expect(result.current.notFoundAlbums.map((album) => album.hasNoSpotifyAlbum)).toEqual([false]);
    });

    it('marks the whole album as updating while its songs start waiting', async () => {
      getTrack.mockResolvedValue(spotifyTrackOn('album-x'));
      startWaitMock.mockReturnValue(new Promise(() => {}));
      const { result } = await renderNotFoundReview([onAlbum(0, 'Night Drive', 'The Artist'), onAlbum(1, 'Night Drive', 'The Artist')]);

      act(() => void result.current.addToMusicBrainz([0, 1], fakeTab()));

      await waitFor(() => expect(result.current.notFoundAlbums[0].isUpdatingWait).toBe(true));
    });
  });

  describe('trying busy songs again by itself', () => {
    const settle = async (): Promise<void> => {
      for (let round = 0; round < 10; round += 1) await act(() => vi.advanceTimersByTimeAsync(0));
    };

    const passTime = async (milliseconds: number): Promise<void> => {
      await act(() => vi.advanceTimersByTimeAsync(milliseconds));
    };

    beforeEach(() => {
      vi.useFakeTimers();
      fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1)]);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('tries the busy songs again 3 seconds after the review is looked up', async () => {
      resolveMock.mockResolvedValueOnce([busyOn(0), notFoundOn(1)]).mockResolvedValueOnce([resolvedOn(0, 'retried-album')]);
      renderReview();
      await settle();
      await passTime(2999);
      const callsBeforeThreeSeconds = resolveMock.mock.calls.length;

      await passTime(1);

      expect({ callsBeforeThreeSeconds, retried: resolveMock.mock.calls[1]?.[0] }).toEqual({
        callsBeforeThreeSeconds: 1,
        retried: { spotifyPlaylistId: 'playlist-1', positions: [0], mode: 'full-release' },
      });
    });

    it('shows the releases the automatic retry finds', async () => {
      resolveMock.mockResolvedValueOnce([busyOn(0), notFoundOn(1)]).mockResolvedValueOnce([resolvedOn(0, 'retried-album')]);
      const { result } = renderReview();
      await settle();

      await passTime(3000);
      await settle();

      expect({ rows: result.current.rows.map((row) => row.foreignAlbumId), busy: result.current.busy }).toEqual({ rows: ['retried-album'], busy: [] });
    });

    it('says it is trying the busy songs again while it waits and while it retries', async () => {
      resolveMock.mockResolvedValueOnce([busyOn(0), notFoundOn(1)]).mockReturnValueOnce(new Promise(() => {}));
      const { result } = renderReview();
      await settle();
      const whileWaiting = result.current.isRetryingAutomatically;

      await passTime(3000);

      expect({ whileWaiting, whileRetrying: result.current.isRetryingAutomatically }).toEqual({ whileWaiting: true, whileRetrying: true });
    });

    it('does not try again when no song was busy', async () => {
      resolveMock.mockResolvedValue([notFoundOn(0), notFoundOn(1)]);
      const { result } = renderReview();
      await settle();

      await passTime(10_000);

      expect({ calls: resolveMock.mock.calls.length, isRetryingAutomatically: result.current.isRetryingAutomatically }).toEqual({
        calls: 1,
        isRetryingAutomatically: false,
      });
    });

    it('tries again by itself only once', async () => {
      resolveMock.mockResolvedValue([busyOn(0), busyOn(1)]);
      renderReview();
      await settle();

      await passTime(3000);
      await settle();
      await passTime(30_000);

      expect(resolveMock).toHaveBeenCalledTimes(2);
    });

    it('keeps songs still busy after the automatic retry in the busy list', async () => {
      resolveMock.mockResolvedValueOnce([busyOn(0), notFoundOn(1)]).mockResolvedValueOnce([busyOn(0)]);
      const { result } = renderReview();
      await settle();

      await passTime(3000);
      await settle();

      expect({ busy: result.current.busy.map((song) => song.position), isRetryingAutomatically: result.current.isRetryingAutomatically }).toEqual({
        busy: [0],
        isRetryingAutomatically: false,
      });
    });

    it.each([
      ['refused', new SyncRequestError('The server no longer accepts your access code.', 401)],
      ['locked out', new SyncRequestError('Too many wrong access codes. Try again in 12 minutes.', 429, 720)],
    ])('does not try the busy songs again by itself once a later batch finds the code %s', async (_, refusal) => {
      fetchTracksMock.mockResolvedValue(Array.from({ length: 7 }, (_, index) => playlistTrack(index)));
      resolveMock.mockResolvedValueOnce(Array.from({ length: 5 }, (_, index) => busyOn(index))).mockRejectedValue(refusal);
      const { result } = renderReview();
      await settle();

      await passTime(10_000);
      await settle();

      expect({
        calls: resolveMock.mock.calls.length,
        error: result.current.error,
        isRetryingAutomatically: result.current.isRetryingAutomatically,
      }).toEqual({ calls: 2, error: refusal.message, isRetryingAutomatically: false });
    });

    it.each([
      ['refused', new SyncRequestError('The server no longer accepts your access code.', 401)],
      ['locked out', new SyncRequestError('Too many wrong access codes. Try again in 12 minutes.', 429, 720)],
    ])('does not try the busy songs again on request once the code is %s', async (_, refusal) => {
      fetchTracksMock.mockResolvedValue(Array.from({ length: 7 }, (_, index) => playlistTrack(index)));
      resolveMock.mockResolvedValueOnce(Array.from({ length: 5 }, (_, index) => busyOn(index))).mockRejectedValue(refusal);
      const { result } = renderReview();
      await settle();

      await act(() => result.current.retryBusy());

      expect({ calls: resolveMock.mock.calls.length, error: result.current.error, isCodeRefused: result.current.isCodeRefused }).toEqual({
        calls: 2,
        error: refusal.message,
        isCodeRefused: true,
      });
    });

    it('stops trying the busy songs again once the automatic retry finds the code refused', async () => {
      resolveMock
        .mockResolvedValueOnce([busyOn(0), busyOn(1)])
        .mockRejectedValue(new SyncRequestError('The server no longer accepts your access code.', 401));
      const { result } = renderReview();
      await settle();
      await passTime(3000);
      await settle();

      await act(() => result.current.retryBusy());

      expect({ calls: resolveMock.mock.calls.length, isCodeRefused: result.current.isCodeRefused }).toEqual({ calls: 2, isCodeRefused: true });
    });

    it('reports the code as accepted while nothing refused it', async () => {
      resolveMock.mockResolvedValue([busyOn(0), notFoundOn(1)]);
      const { result } = renderReview();
      await settle();

      expect(result.current.isCodeRefused).toBe(false);
    });

    it('does not try again once the review is closed', async () => {
      resolveMock.mockResolvedValue([busyOn(0), notFoundOn(1)]);
      const { unmount } = renderReview();
      await settle();

      unmount();
      await passTime(10_000);

      expect(resolveMock).toHaveBeenCalledTimes(1);
    });

    it('does not try again by itself after the user pressed Try again during the pause', async () => {
      resolveMock.mockResolvedValue([busyOn(0), notFoundOn(1)]);
      const { result } = renderReview();
      await settle();
      await passTime(1000);

      await act(() => result.current.retryBusy());
      await passTime(10_000);

      expect({ calls: resolveMock.mock.calls.length, isRetryingAutomatically: result.current.isRetryingAutomatically }).toEqual({
        calls: 2,
        isRetryingAutomatically: false,
      });
    });

    it('tries again by itself only once when a row switches mode during the pause', async () => {
      fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1)]);
      resolveMock.mockImplementation(async ({ positions, mode }) =>
        positions.map((position) => (position === 0 ? busyOn(0) : resolvedOn(1, `album-${mode}`))),
      );
      const { result } = renderReview();
      await settle();
      await passTime(1000);

      await act(() => result.current.switchMode('album-full-release', 'single'));
      await passTime(10_000);
      await settle();

      expect(resolveMock.mock.calls.filter(([body]) => body.positions.includes(0))).toHaveLength(2);
    });
  });
});
