import { describe, it, expect, afterEach, beforeEach, vi, type Mock } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useLidarrReview, type HarmonyTab } from './useLidarrReview';
import { cancelWait, fetchPlaylistTracks, fetchWaits, resolveMissing, startWait, submitRequests } from '@/lib/self-hosted/lidarr-client';
import type { ListedWait, PlaylistTrackSummary, ReleaseMode, ResolvedTrack, TrackState } from '@/lib/self-hosted/sync/types';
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

    await act(() => result.current.submit());

    expect(submitMock).toHaveBeenCalledWith(
      {
        spotifyPlaylistId: 'playlist-1',
        items: [{ position: 0, foreignAlbumId: 'wanted-album', albumTitle: 'Title wanted-album', artistName: 'Artist', mode: 'full-release' }],
      },
      'secret-code',
      expect.any(AbortSignal),
    );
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

    await act(() => result.current.addToMusicBrainz(0, tab));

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

    await act(() => result.current.addToMusicBrainz(0, fakeTab()));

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

    await act(() => result.current.addToMusicBrainz(0, fakeTab()));

    expect(startWaitMock.mock.calls[0][0]).toEqual({ spotifyPlaylistId: 'playlist-1', position: 0, mode: 'full-release' });
  });

  it('moves the song to the waiting songs once the wait has started', async () => {
    getTrack.mockResolvedValue(spotifyTrackOn('album-1'));
    startWaitMock.mockResolvedValue(waitOn(playlistTrack(0)));
    const { result } = await renderNotFoundReview([playlistTrack(0)]);

    await act(() => result.current.addToMusicBrainz(0, fakeTab()));

    expect({ waiting: result.current.waiting.map((song) => song.position), notFound: result.current.notFound }).toEqual({ waiting: [0], notFound: [] });
  });

  it('closes the tab and marks the song as having no Spotify album when its track has none', async () => {
    getTrack.mockResolvedValue(spotifyTrackOn(null));
    const { result } = await renderNotFoundReview([playlistTrack(0)]);
    const tab = fakeTab();

    await act(() => result.current.addToMusicBrainz(0, tab));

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

    await act(() => result.current.addToMusicBrainz(0, tab));

    expect({ closed: tab.close.mock.calls.length, error: result.current.error }).toEqual({ closed: 1, error: 'Spotify API error: 503' });
  });

  it('asks for pop-ups to be allowed when the tab could not be opened', async () => {
    const { result } = await renderNotFoundReview([playlistTrack(0)]);

    await act(() => result.current.addToMusicBrainz(0, null));

    expect({ error: result.current.error, lookups: getTrack.mock.calls.length }).toEqual({
      error: 'Your browser blocked the Harmony tab: allow pop-ups for this site and try again',
      lookups: 0,
    });
  });

  it('keeps the song with the not-found songs and shows the error when the wait cannot be started', async () => {
    getTrack.mockResolvedValue(spotifyTrackOn('album-1'));
    startWaitMock.mockRejectedValue(new Error('Song is not missing'));
    const { result } = await renderNotFoundReview([playlistTrack(0)]);

    await act(() => result.current.addToMusicBrainz(0, fakeTab()));

    expect({ notFound: result.current.notFound.map((song) => song.position), error: result.current.error }).toEqual({ notFound: [0], error: 'Song is not missing' });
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
