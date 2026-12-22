import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { NEEDS_YOU_POLL_MS, useNeedsYou } from './useNeedsYou';
import { useSelfHostedStatus } from './useSelfHostedStatus';
import { fetchNeedsYou } from '@/lib/self-hosted/lidarr-client';
import { ACCESS_CODE_REFUSED_MESSAGE, SyncRequestError, accessCodeLockedMessage } from '@/lib/self-hosted/sync-client';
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

  it('reports no refusal while the code is accepted', async () => {
    fetchNeedsYouMock.mockResolvedValue(summaryOf([], []));

    const { result } = renderHook(() => useNeedsYou(true, accessCode));

    await waitFor(() => expect(fetchNeedsYouMock).toHaveBeenCalledTimes(1));
    expect(result.current.codeRefusal).toBeNull();
  });

  it('reports a refused code when the server answers 401', async () => {
    fetchNeedsYouMock.mockRejectedValue(new SyncRequestError(ACCESS_CODE_REFUSED_MESSAGE, 401));

    const { result } = renderHook(() => useNeedsYou(true, accessCode));

    await waitFor(() => expect(result.current.codeRefusal).toBe(ACCESS_CODE_REFUSED_MESSAGE));
  });

  it('reports the lockout and how long it lasts when the server answers 429', async () => {
    fetchNeedsYouMock.mockRejectedValue(new SyncRequestError(accessCodeLockedMessage(720), 429, 720));

    const { result } = renderHook(() => useNeedsYou(true, accessCode));

    await waitFor(() => expect(result.current.codeRefusal).toBe('Too many wrong access codes. Try again in 12 minutes.'));
  });

  it('stops polling once the code is refused', async () => {
    vi.useFakeTimers();
    fetchNeedsYouMock.mockRejectedValue(new SyncRequestError(randomText('error'), 401));
    renderHook(() => useNeedsYou(true, accessCode));
    await act(async () => {});

    await act(async () => {
      await vi.advanceTimersByTimeAsync(NEEDS_YOU_POLL_MS * 3);
    });

    expect(fetchNeedsYouMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry a refused code on refresh', async () => {
    fetchNeedsYouMock.mockRejectedValue(new SyncRequestError(randomText('error'), 401));
    const { result } = renderHook(() => useNeedsYou(true, accessCode));
    await waitFor(() => expect(result.current.codeRefusal).not.toBeNull());

    await act(async () => {
      await result.current.refresh();
    });

    expect(fetchNeedsYouMock).toHaveBeenCalledTimes(1);
  });

  it('loads again with a new access code after a refusal', async () => {
    const summary = summaryOf([], [buildRequest([randomText('playlist')])]);
    fetchNeedsYouMock.mockRejectedValueOnce(new SyncRequestError(randomText('error'), 401)).mockResolvedValue(summary);
    const { result, rerender } = renderHook(({ code }) => useNeedsYou(true, code), { initialProps: { code: accessCode } });
    await waitFor(() => expect(result.current.codeRefusal).not.toBeNull());

    rerender({ code: randomText('code') });

    await waitFor(() => expect(result.current.requests).toEqual(summary.requests));
    expect(result.current.codeRefusal).toBeNull();
  });

  it('keeps polling after a failure that is not about the code', async () => {
    vi.useFakeTimers();
    fetchNeedsYouMock.mockRejectedValue(new SyncRequestError(randomText('error'), 502));
    renderHook(() => useNeedsYou(true, accessCode));
    await act(async () => {});

    await act(async () => {
      await vi.advanceTimersByTimeAsync(NEEDS_YOU_POLL_MS);
    });

    expect(fetchNeedsYouMock).toHaveBeenCalledTimes(2);
  });

  it('tries once more when the lockout has passed', async () => {
    vi.useFakeTimers();
    fetchNeedsYouMock
      .mockRejectedValueOnce(new SyncRequestError(accessCodeLockedMessage(120), 429, 120))
      .mockResolvedValue(summaryOf([], []));
    renderHook(() => useNeedsYou(true, accessCode));
    await act(async () => {});

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });

    expect(fetchNeedsYouMock).toHaveBeenCalledTimes(2);
  });

  it('does not try again before the lockout has passed', async () => {
    vi.useFakeTimers();
    fetchNeedsYouMock.mockRejectedValue(new SyncRequestError(accessCodeLockedMessage(120), 429, 120));
    renderHook(() => useNeedsYou(true, accessCode));
    await act(async () => {});

    await act(async () => {
      await vi.advanceTimersByTimeAsync(119_000);
    });

    expect(fetchNeedsYouMock).toHaveBeenCalledTimes(1);
  });

  it('clears the lockout and polls again once the retry after it succeeds', async () => {
    vi.useFakeTimers();
    fetchNeedsYouMock
      .mockRejectedValueOnce(new SyncRequestError(accessCodeLockedMessage(120), 429, 120))
      .mockResolvedValue(summaryOf([], []));
    const { result } = renderHook(() => useNeedsYou(true, accessCode));
    await act(async () => {});

    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000 + NEEDS_YOU_POLL_MS);
    });

    expect([result.current.codeRefusal, fetchNeedsYouMock.mock.calls.length]).toEqual([null, 3]);
  });

  it('never tries a code refused with 401 again by itself', async () => {
    vi.useFakeTimers();
    fetchNeedsYouMock.mockRejectedValue(new SyncRequestError(ACCESS_CODE_REFUSED_MESSAGE, 401));
    renderHook(() => useNeedsYou(true, accessCode));
    await act(async () => {});

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60 * 60_000);
    });

    expect(fetchNeedsYouMock).toHaveBeenCalledTimes(1);
  });

  it('loads again when the same code is saved after a refusal', async () => {
    const summary = summaryOf([], [buildRequest([randomText('playlist')])]);
    fetchNeedsYouMock.mockRejectedValueOnce(new SyncRequestError(ACCESS_CODE_REFUSED_MESSAGE, 401)).mockResolvedValue(summary);
    const { result } = renderHook(() => useNeedsYou(true, accessCode));
    const { result: settings } = renderHook(() => useSelfHostedStatus(false));
    await waitFor(() => expect(result.current.codeRefusal).not.toBeNull());

    act(() => settings.current.saveAccessCode(accessCode));

    await waitFor(() => expect(result.current.requests).toEqual(summary.requests));
    expect(result.current.codeRefusal).toBeNull();
  });
});
