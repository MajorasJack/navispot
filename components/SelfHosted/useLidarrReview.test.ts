import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useLidarrReview } from './useLidarrReview';
import { fetchPlaylistTracks, resolveMissing, submitRequests } from '@/lib/self-hosted/lidarr-client';
import type { PlaylistTrackSummary, ReleaseMode, ResolvedTrack, TrackState } from '@/lib/self-hosted/sync/types';

vi.mock('@/lib/self-hosted/lidarr-client', () => ({
  fetchPlaylistTracks: vi.fn(),
  resolveMissing: vi.fn(),
  submitRequests: vi.fn(),
}));

const fetchTracksMock = vi.mocked(fetchPlaylistTracks);
const resolveMock = vi.mocked(resolveMissing);
const submitMock = vi.mocked(submitRequests);

const playlistTrack = (
  position: number,
  state: TrackState = 'not-found',
  lastMatchedAt: string | null = '2026-12-18T10:00:00.000Z',
): PlaylistTrackSummary => ({
  position,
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

const renderReview = () => renderHook(() => useLidarrReview({ spotifyPlaylistId: 'playlist-1', accessCode: 'secret-code' }));

describe('useLidarrReview', () => {
  beforeEach(() => {
    fetchTracksMock.mockReset();
    resolveMock.mockReset();
    submitMock.mockReset();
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

  it('aborts in-flight requests when it closes', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockReturnValue(new Promise(() => {}));
    const { result, unmount } = renderReview();
    await waitFor(() => expect(resolveMock).toHaveBeenCalled());

    unmount();

    expect(resolveMock.mock.calls[0][2].aborted).toBe(true);
    expect(result.current.error).toBeNull();
  });
});
