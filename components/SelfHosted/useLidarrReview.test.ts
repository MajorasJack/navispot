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

  it('resolves 45 not-found songs in sequential batches of 20 as full releases', async () => {
    fetchTracksMock.mockResolvedValue([...Array.from({ length: 45 }, (_, index) => playlistTrack(index)), playlistTrack(45, 'matched')]);
    resolveMock.mockImplementation(resolveEachOn((position) => `album-${position}`));

    const { result } = renderReview();

    await waitFor(() => expect(result.current.phase).toBe('ready'));
    expect(resolveMock.mock.calls.map(([body]) => [body.positions.length, body.mode])).toEqual([
      [20, 'full-release'],
      [20, 'full-release'],
      [5, 'full-release'],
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
