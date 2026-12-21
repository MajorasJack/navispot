import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { NEEDS_YOU_POLL_MS, useNeedsYou } from './useNeedsYou';
import { fetchNeedsYou } from '@/lib/self-hosted/lidarr-client';
import type { AttentionRequest, ListedWait, NeedsYouSummary } from '@/lib/self-hosted/sync/types';

vi.mock('@/lib/self-hosted/lidarr-client', () => ({ fetchNeedsYou: vi.fn() }));

const fetchNeedsYouMock = vi.mocked(fetchNeedsYou);

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const buildWait = (spotifyPlaylistIds: string[]): ListedWait => ({
  trackKey: `spotify:track:${randomText('track')}`,
  mode: 'full-release',
  startedAt: '2026-12-18T10:00:00.000Z',
  nextCheckAt: '2026-12-18T11:00:00.000Z',
  checks: 0,
  lastError: null,
  tracks: spotifyPlaylistIds.map((spotifyPlaylistId, position) => ({
    spotifyPlaylistId,
    position,
    title: randomText('title'),
    artists: [randomText('artist')],
    spotifyTrackId: randomText('track'),
  })),
});

const buildRequest = (spotifyPlaylistIds: string[]): AttentionRequest => ({
  id: Math.floor(Math.random() * 10_000) + 1,
  albumTitle: randomText('album'),
  artistName: randomText('artist'),
  attentionReason: randomText('reason'),
  actions: ['different-download', 'import-by-hand'],
  lastError: null,
  spotifyPlaylistIds,
  spotifyTrackId: randomText('track'),
});

const summaryOf = (waits: ListedWait[], requests: AttentionRequest[]): NeedsYouSummary => ({ waits, requests });

describe('useNeedsYou', () => {
  let accessCode: string;

  beforeEach(() => {
    fetchNeedsYouMock.mockReset();
    accessCode = randomText('code');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('loads what needs the user with the access code', async () => {
    const summary = summaryOf([buildWait([randomText('playlist')])], [buildRequest([randomText('playlist')])]);
    fetchNeedsYouMock.mockResolvedValue(summary);

    const { result } = renderHook(() => useNeedsYou(true, accessCode));

    await waitFor(() => expect(result.current.requests).toEqual(summary.requests));
    expect(result.current.waits).toEqual(summary.waits);
    expect(fetchNeedsYouMock).toHaveBeenCalledWith(accessCode, expect.any(AbortSignal));
  });

  it('fetches nothing and lists nothing while disabled', () => {
    const { result } = renderHook(() => useNeedsYou(false, accessCode));

    expect(fetchNeedsYouMock).not.toHaveBeenCalled();
    expect([result.current.waits, result.current.requests]).toEqual([[], []]);
  });

  it('counts both the waits and the requests of a playlist', async () => {
    const spotifyPlaylistId = randomText('playlist');
    const otherPlaylistId = randomText('playlist');
    fetchNeedsYouMock.mockResolvedValue(
      summaryOf(
        [buildWait([spotifyPlaylistId]), buildWait([otherPlaylistId])],
        [buildRequest([spotifyPlaylistId, otherPlaylistId]), buildRequest([otherPlaylistId])],
      ),
    );

    const { result } = renderHook(() => useNeedsYou(true, accessCode));

    await waitFor(() => expect(result.current.requests).toHaveLength(2));
    expect([result.current.countFor(spotifyPlaylistId), result.current.countFor(otherPlaylistId)]).toEqual([2, 3]);
  });

  it('counts a wait once when its song sits in a playlist twice', async () => {
    const spotifyPlaylistId = randomText('playlist');
    fetchNeedsYouMock.mockResolvedValue(summaryOf([buildWait([spotifyPlaylistId, spotifyPlaylistId])], []));

    const { result } = renderHook(() => useNeedsYou(true, accessCode));

    await waitFor(() => expect(result.current.waits).toHaveLength(1));
    expect(result.current.countFor(spotifyPlaylistId)).toBe(1);
  });

  it('polls every minute while enabled', async () => {
    vi.useFakeTimers();
    fetchNeedsYouMock.mockResolvedValue(summaryOf([], []));
    renderHook(() => useNeedsYou(true, accessCode));
    await act(async () => {});

    await act(async () => {
      await vi.advanceTimersByTimeAsync(NEEDS_YOU_POLL_MS);
    });

    expect(fetchNeedsYouMock).toHaveBeenCalledTimes(2);
  });

  it('stops polling once disabled', async () => {
    vi.useFakeTimers();
    fetchNeedsYouMock.mockResolvedValue(summaryOf([], []));
    const { rerender } = renderHook(({ isEnabled }) => useNeedsYou(isEnabled, accessCode), {
      initialProps: { isEnabled: true },
    });
    await act(async () => {});
    rerender({ isEnabled: false });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(NEEDS_YOU_POLL_MS * 3);
    });

    expect(fetchNeedsYouMock).toHaveBeenCalledTimes(1);
  });

  it('loads again on refresh', async () => {
    const refreshed = summaryOf([], [buildRequest([randomText('playlist')])]);
    fetchNeedsYouMock.mockResolvedValueOnce(summaryOf([], [])).mockResolvedValueOnce(refreshed);
    const { result } = renderHook(() => useNeedsYou(true, accessCode));
    await waitFor(() => expect(fetchNeedsYouMock).toHaveBeenCalledTimes(1));

    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.requests).toEqual(refreshed.requests);
  });

  it('keeps the last known list when a load fails', async () => {
    const summary = summaryOf([], [buildRequest([randomText('playlist')])]);
    fetchNeedsYouMock.mockResolvedValueOnce(summary).mockRejectedValueOnce(new Error(randomText('error')));
    const { result } = renderHook(() => useNeedsYou(true, accessCode));
    await waitFor(() => expect(result.current.requests).toHaveLength(1));

    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.requests).toEqual(summary.requests);
  });
});
