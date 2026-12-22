import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { SelectedPlaylistsPanel, type SelectedPlaylist } from './SelectedPlaylistsPanel';
import type { ServerSyncAvailability } from '@/components/SelfHosted/useServerSync';
import { useSelfHostedStatus } from '@/components/SelfHosted/useSelfHostedStatus';
import type { AttentionRequest, NeedsYouSummary, SyncedPlaylistSummary } from '@/lib/self-hosted/sync/types';
import type { LidarrCheck } from '@/lib/self-hosted/types';

const reviewOutcome = vi.hoisted(() => ({ requestedSongCount: 0 }));

vi.mock('@/components/SelfHosted/LidarrReviewDialog', () => ({
  LidarrReviewDialog: ({
    playlistName,
    harmonyUrl,
    lidarrUrl,
    onRequested,
    onClose,
  }: {
    playlistName: string;
    harmonyUrl?: string | null;
    lidarrUrl?: string | null;
    onRequested: (requestedSongCount: number) => void;
    onClose: () => void;
  }) => (
    <div role="dialog" aria-label={`Review ${playlistName}`} data-harmony-url={harmonyUrl ?? ''} data-lidarr-url={lidarrUrl ?? ''}>
      <button
        onClick={() => {
          onRequested(reviewOutcome.requestedSongCount);
          onClose();
        }}
      >
        Confirm review
      </button>
    </div>
  ),
}));

const noop = (): void => {};

const exportedRow = (overrides: Partial<SelectedPlaylist> = {}): SelectedPlaylist => ({
  id: 'playlist-1',
  name: 'Road Trip',
  matched: 7,
  unmatched: 3,
  exported: 7,
  failed: 0,
  total: 10,
  status: 'exported',
  progress: 100,
  isServerExport: true,
  ...overrides,
});

const selfHosted = (lidarr: LidarrCheck | null): ServerSyncAvailability => ({
  accessCode: 'secret-code',
  isAvailable: true,
  status: {
    enabled: true,
    checks: { navidrome: { reachable: true, authenticated: true, admin: true }, lidarr, harmony: { reachable: true }, store: { ok: true } },
  },
});

const authorisedLidarr: LidarrCheck = { reachable: true, authorised: true };

const syncedSummary = (notFound: number): SyncedPlaylistSummary => ({
  spotifyPlaylistId: 'playlist-1',
  name: 'Road Trip',
  navidromePlaylistId: 'navidrome-1',
  snapshotAt: '2026-12-18T10:00:00.000Z',
  lastReconciledAt: '2026-12-18T10:00:03.000Z',
  lastAttemptedAt: '2026-12-18T10:00:03.000Z',
  lastError: null,
  total: 10,
  counts: { matched: 10 - notFound, wanted: 0, 'not-found': notFound, unavailable: 0, skipped: 0, pending: 0 },
});

const renderPanel = (rows: SelectedPlaylist[], serverSync: ServerSyncAvailability) =>
  render(
    <SelectedPlaylistsPanel
      selectedPlaylists={rows}
      onPlaylistClick={noop}
      currentPlaylistId={null}
      isExporting={false}
      checkedPlaylistIds={new Set<string>()}
      onToggleCheck={noop}
      onToggleCheckAll={noop}
      serverSync={serverSync}
    />,
  );

const NO_NEEDS_YOU: NeedsYouSummary = { waits: [], requests: [] };

const answerBy =
  (playlists: SyncedPlaylistSummary[], needsYou: NeedsYouSummary = NO_NEEDS_YOU) =>
  async (url: string): Promise<Response> =>
    new Response(JSON.stringify(url === '/api/sync/attention' ? needsYou : { playlists }), { status: 200 });

const attentionRequest = (spotifyPlaylistIds: string[]): AttentionRequest => ({
  id: Math.floor(Math.random() * 10_000) + 1,
  albumTitle: `Album ${Math.random().toString(36).slice(2)}`,
  artistName: 'Artist',
  attentionReason: 'Has missing tracks',
  actions: ['different-download', 'import-by-hand'],
  lastError: null,
  spotifyPlaylistIds,
  spotifyTrackId: 'track-a',
});

describe('SelectedPlaylistsPanel Lidarr entry point', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    reviewOutcome.requestedSongCount = 0;
    fetchMock.mockImplementation(answerBy([]));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
  });

  it('shows the button for a server-exported playlist with not-found songs when Lidarr is authorised', () => {
    renderPanel([exportedRow()], selfHosted(authorisedLidarr));

    expect(screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' })).toBeTruthy();
  });

  it('hides the button when Lidarr is not authorised', () => {
    renderPanel([exportedRow()], selfHosted({ reachable: true, authorised: false }));

    expect(screen.queryByRole('button', { name: /missing songs in Lidarr/ })).toBeNull();
  });

  it('hides the button when Lidarr is not configured', () => {
    renderPanel([exportedRow()], selfHosted(null));

    expect(screen.queryByRole('button', { name: /missing songs in Lidarr/ })).toBeNull();
  });

  it('hides the button when the playlist has no not-found songs', async () => {
    renderPanel([exportedRow({ unmatched: 0 })], selfHosted(authorisedLidarr));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /missing songs in Lidarr/ })).toBeNull();
  });

  it('hides the button in hosted mode', () => {
    renderPanel([exportedRow()], { accessCode: '', isAvailable: false, status: { enabled: false } });

    expect(screen.queryByRole('button', { name: /missing songs in Lidarr/ })).toBeNull();
  });

  it('uses the server\'s not-found count for a playlist it synced outside this export', async () => {
    fetchMock.mockImplementation(answerBy([syncedSummary(4)]));

    renderPanel([exportedRow({ isServerExport: undefined, unmatched: 0, status: 'pending', progress: 0 })], selfHosted(authorisedLidarr));

    expect(await screen.findByRole('button', { name: 'Find 4 missing songs in Lidarr' })).toBeTruthy();
  });

  it('opens the review dialog for the playlist', () => {
    renderPanel([exportedRow()], selfHosted(authorisedLidarr));

    fireEvent.click(screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' }));

    expect(screen.getByRole('dialog', { name: 'Review Road Trip' })).toBeTruthy();
  });

  it('gives the review dialog the Harmony and Lidarr addresses from the status', () => {
    const serverSync = selfHosted(authorisedLidarr);
    renderPanel([exportedRow()], {
      ...serverSync,
      status: { ...serverSync.status, enabled: true, harmonyUrl: 'https://harmony.example.test', lidarrUrl: 'http://lidarr.example.test' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' }));

    const dialog = screen.getByRole('dialog', { name: 'Review Road Trip' });
    expect([dialog.dataset.harmonyUrl, dialog.dataset.lidarrUrl]).toEqual(['https://harmony.example.test', 'http://lidarr.example.test']);
  });

  it('uses the singular label for one missing song', () => {
    renderPanel([exportedRow({ unmatched: 1 })], selfHosted(authorisedLidarr));

    expect(screen.getByRole('button', { name: 'Find 1 missing song in Lidarr' })).toBeTruthy();
  });

  it('hides the button for the rest of the session once every missing song is requested', () => {
    reviewOutcome.requestedSongCount = 3;
    renderPanel([exportedRow()], selfHosted(authorisedLidarr));
    fireEvent.click(screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' }));

    fireEvent.click(screen.getByRole('button', { name: 'Confirm review' }));

    expect(screen.queryByRole('button', { name: /missing songs? in Lidarr/ })).toBeNull();
  });

  it('keeps the button for the songs a confirm left behind', () => {
    reviewOutcome.requestedSongCount = 1;
    renderPanel([exportedRow()], selfHosted(authorisedLidarr));
    fireEvent.click(screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' }));

    fireEvent.click(screen.getByRole('button', { name: 'Confirm review' }));

    expect(screen.getByRole('button', { name: 'Find 2 missing songs in Lidarr' })).toBeTruthy();
  });

  it('counts down again on a second confirm', () => {
    reviewOutcome.requestedSongCount = 1;
    renderPanel([exportedRow()], selfHosted(authorisedLidarr));
    fireEvent.click(screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm review' }));
    fireEvent.click(screen.getByRole('button', { name: 'Find 2 missing songs in Lidarr' }));

    fireEvent.click(screen.getByRole('button', { name: 'Confirm review' }));

    expect(screen.getByRole('button', { name: 'Find 1 missing song in Lidarr' })).toBeTruthy();
  });

  it('shows a badge with how many entries need the user on the playlist row', async () => {
    fetchMock.mockImplementation(answerBy([], { waits: [], requests: [attentionRequest(['playlist-1']), attentionRequest(['playlist-1'])] }));

    renderPanel([exportedRow()], selfHosted(authorisedLidarr));

    expect((await screen.findByText('need you')).parentElement?.textContent).toBe('2 need you');
  });

  it('lists what needs the user for the selected playlists', async () => {
    const request = attentionRequest(['playlist-1']);
    fetchMock.mockImplementation(answerBy([], { waits: [], requests: [request] }));

    renderPanel([exportedRow()], selfHosted(authorisedLidarr));

    expect((await screen.findByRole('region', { name: 'Needs you' })).textContent).toContain(request.albumTitle);
  });

  it('shows no Needs you list when nothing needs the user for the selected playlists', async () => {
    fetchMock.mockImplementation(answerBy([], { waits: [], requests: [attentionRequest(['playlist-2'])] }));

    renderPanel([exportedRow()], selfHosted(authorisedLidarr));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/sync/attention', expect.anything()));
    expect(screen.queryByRole('region', { name: 'Needs you' })).toBeNull();
  });

  describe('warming up the review', () => {
    const warmCalls = (): unknown[] =>
      fetchMock.mock.calls.filter(([url]) => url === '/api/sync/warm').map(([, init]) => JSON.parse(init.body));

    const renderWithIsExporting = (rows: SelectedPlaylist[], isExporting: boolean) =>
      render(
        <SelectedPlaylistsPanel
          selectedPlaylists={rows}
          onPlaylistClick={noop}
          currentPlaylistId={null}
          isExporting={isExporting}
          checkedPlaylistIds={new Set<string>()}
          onToggleCheck={noop}
          onToggleCheckAll={noop}
          serverSync={selfHosted(authorisedLidarr)}
        />,
      );

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('warms up the playlist once the pointer has stayed on its button for 250 ms', async () => {
      vi.useFakeTimers();
      renderPanel([exportedRow()], selfHosted(authorisedLidarr));

      fireEvent.pointerEnter(screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' }));
      await act(() => vi.advanceTimersByTimeAsync(249));
      const warmsBefore = warmCalls();
      await act(() => vi.advanceTimersByTimeAsync(1));

      expect({ warmsBefore, warmsAfter: warmCalls() }).toEqual({ warmsBefore: [], warmsAfter: [{ spotifyPlaylistId: 'playlist-1' }] });
    });

    it('does not warm up a playlist the pointer passes over in under 250 ms', async () => {
      vi.useFakeTimers();
      renderPanel([exportedRow()], selfHosted(authorisedLidarr));
      const button = screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' });

      fireEvent.pointerEnter(button);
      await act(() => vi.advanceTimersByTimeAsync(249));
      fireEvent.pointerLeave(button);
      await act(() => vi.advanceTimersByTimeAsync(1000));

      expect(warmCalls()).toEqual([]);
    });

    it('warms up only the playlist the pointer stays on when it passes over others', async () => {
      vi.useFakeTimers();
      renderPanel([exportedRow(), exportedRow({ id: 'playlist-2', name: 'Commute', unmatched: 2 })], selfHosted(authorisedLidarr));
      const passedOver = screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' });

      fireEvent.pointerEnter(passedOver);
      await act(() => vi.advanceTimersByTimeAsync(100));
      fireEvent.pointerLeave(passedOver);
      fireEvent.pointerEnter(screen.getByRole('button', { name: 'Find 2 missing songs in Lidarr' }));
      await act(() => vi.advanceTimersByTimeAsync(250));

      expect(warmCalls()).toEqual([{ spotifyPlaylistId: 'playlist-2' }]);
    });

    it('does not warm up after the panel unmounts while the pointer is waiting', async () => {
      vi.useFakeTimers();
      const { unmount } = renderPanel([exportedRow()], selfHosted(authorisedLidarr));
      fireEvent.pointerEnter(screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' }));

      unmount();
      await act(() => vi.advanceTimersByTimeAsync(1000));

      expect({ warms: warmCalls(), timers: vi.getTimerCount() }).toEqual({ warms: [], timers: 0 });
    });

    it('warms up the playlist at once when its button gets keyboard focus', () => {
      vi.useFakeTimers();
      renderPanel([exportedRow()], selfHosted(authorisedLidarr));

      fireEvent.focus(screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' }));

      expect(warmCalls()).toEqual([{ spotifyPlaylistId: 'playlist-1' }]);
    });

    it('sends the access code with the warm-up', () => {
      renderPanel([exportedRow()], selfHosted(authorisedLidarr));

      fireEvent.focus(screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' }));

      const [, init] = fetchMock.mock.calls.find(([url]) => url === '/api/sync/warm') ?? [];
      expect(init.headers['X-NaviSpot-Access-Code']).toBe('secret-code');
    });

    it('does not warm up any playlist until the user reaches its button', async () => {
      renderPanel([exportedRow(), exportedRow({ id: 'playlist-2', name: 'Commute' })], selfHosted(authorisedLidarr));

      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect(warmCalls()).toEqual([]);
    });

    it('warms up the same playlist once within two minutes', () => {
      renderPanel([exportedRow()], selfHosted(authorisedLidarr));
      const button = screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' });

      fireEvent.focus(button);
      fireEvent.blur(button);
      fireEvent.focus(button);

      expect(warmCalls()).toHaveLength(1);
    });

    it('warms up the same playlist again after two minutes', () => {
      const startedAt = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
      renderPanel([exportedRow()], selfHosted(authorisedLidarr));
      const button = screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' });
      fireEvent.focus(button);
      fireEvent.blur(button);
      nowSpy.mockReturnValue(startedAt + 2 * 60 * 1000);

      fireEvent.focus(button);

      expect(warmCalls()).toHaveLength(2);
    });

    it('throttles each playlist on its own', () => {
      renderPanel([exportedRow(), exportedRow({ id: 'playlist-2', name: 'Commute', unmatched: 2 })], selfHosted(authorisedLidarr));

      fireEvent.focus(screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' }));
      fireEvent.focus(screen.getByRole('button', { name: 'Find 2 missing songs in Lidarr' }));

      expect(warmCalls()).toEqual([{ spotifyPlaylistId: 'playlist-1' }, { spotifyPlaylistId: 'playlist-2' }]);
    });

    it('keeps the button working when the warm-up fails', async () => {
      fetchMock.mockImplementation(async (url: string) =>
        url === '/api/sync/warm' ? new Response(JSON.stringify({ error: 'Playlist not found' }), { status: 404 }) : answerBy([])(url),
      );
      renderPanel([exportedRow()], selfHosted(authorisedLidarr));
      const button = screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' });
      fireEvent.focus(button);
      await waitFor(() => expect(warmCalls()).toHaveLength(1));

      fireEvent.click(button);

      expect(screen.getByRole('dialog', { name: 'Review Road Trip' })).toBeTruthy();
    });

    it('does not warm up when an export starts while the pointer is waiting', async () => {
      vi.useFakeTimers();
      const { rerender } = renderWithIsExporting([exportedRow()], false);
      fireEvent.pointerEnter(screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' }));

      rerender(
        <SelectedPlaylistsPanel
          selectedPlaylists={[exportedRow()]}
          onPlaylistClick={noop}
          currentPlaylistId={null}
          isExporting
          checkedPlaylistIds={new Set<string>()}
          onToggleCheck={noop}
          onToggleCheckAll={noop}
          serverSync={selfHosted(authorisedLidarr)}
        />,
      );
      await act(() => vi.advanceTimersByTimeAsync(1000));

      expect(warmCalls()).toEqual([]);
    });

    it('offers nothing to warm up while an export is running', async () => {
      renderWithIsExporting([exportedRow()], true);

      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      expect({ button: screen.queryByRole('button', { name: /missing songs? in Lidarr/ }), warms: warmCalls() }).toEqual({ button: null, warms: [] });
    });
  });

  it('says when the server no longer accepts the access code', async () => {
    fetchMock.mockImplementation(async (url: string): Promise<Response> =>
      url === '/api/sync/attention'
        ? new Response(JSON.stringify({ error: 'Access code required' }), { status: 401 })
        : new Response(JSON.stringify({ playlists: [] }), { status: 200 }),
    );

    renderPanel([exportedRow()], selfHosted(authorisedLidarr));

    expect((await screen.findByRole('alert')).textContent).toBe(
      'The server no longer accepts your access code. Enter it again in Settings → Self-hosted.',
    );
  });

  it('says when the access code is locked out after too many wrong attempts', async () => {
    fetchMock.mockImplementation(async (url: string): Promise<Response> =>
      url === '/api/sync/attention'
        ? new Response(JSON.stringify({ error: 'Too many attempts; try again later' }), { status: 429, headers: { 'Retry-After': '720' } })
        : new Response(JSON.stringify({ playlists: [] }), { status: 200 }),
    );

    renderPanel([exportedRow()], selfHosted(authorisedLidarr));

    expect((await screen.findByRole('alert')).textContent).toBe('Too many wrong access codes. Try again in 12 minutes.');
  });

  it('stops warming up reviews once the server refuses the access code', async () => {
    fetchMock.mockImplementation(async (url: string): Promise<Response> =>
      url === '/api/sync/warm'
        ? new Response(JSON.stringify({ error: 'Access code required' }), { status: 401 })
        : new Response(JSON.stringify(url === '/api/sync/attention' ? NO_NEEDS_YOU : { playlists: [] }), { status: 200 }),
    );
    renderPanel([exportedRow(), exportedRow({ id: 'playlist-2', name: 'Gym' })], selfHosted(authorisedLidarr));
    const [firstButton, secondButton] = screen.getAllByRole('button', { name: 'Find 3 missing songs in Lidarr' });
    fireEvent.focus(firstButton);
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/api/sync/warm')).toHaveLength(1));

    fireEvent.focus(secondButton);
    await act(async () => {});

    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/sync/warm')).toHaveLength(1);
  });

  it('says how long the lockout lasts when the server reports the access code locked out', async () => {
    renderPanel([exportedRow()], { accessCode: 'secret-code', isAvailable: false, status: { enabled: true, locked: true, retryAfterSeconds: 700 } });

    expect((await screen.findByRole('alert')).textContent).toBe('Too many wrong access codes. Try again in 12 minutes.');
  });

  it('shows no lockout alert while the code is accepted', async () => {
    renderPanel([exportedRow()], selfHosted(authorisedLidarr));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  describe('warming up after a refusal', () => {
    const warmCount = (): number => fetchMock.mock.calls.filter(([url]) => url === '/api/sync/warm').length;

    const answerWarmWith = (warmResponse: () => Response): void => {
      fetchMock.mockImplementation(async (url: string): Promise<Response> =>
        url === '/api/sync/warm'
          ? warmResponse()
          : new Response(JSON.stringify(url === '/api/sync/attention' ? NO_NEEDS_YOU : { playlists: [] }), { status: 200 }),
      );
    };

    const renderTwoPlaylists = (): HTMLElement[] => {
      renderPanel([exportedRow(), exportedRow({ id: 'playlist-2', name: 'Gym' })], selfHosted(authorisedLidarr));
      return screen.getAllByRole('button', { name: 'Find 3 missing songs in Lidarr' });
    };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('warms up again once the lockout has passed', async () => {
      const startedAt = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
      answerWarmWith(() => new Response('{}', { status: 429, headers: { 'Retry-After': '60' } }));
      const [firstButton, secondButton] = renderTwoPlaylists();
      fireEvent.focus(firstButton);
      await waitFor(() => expect(warmCount()).toBe(1));
      nowSpy.mockReturnValue(startedAt + 60_000);

      fireEvent.focus(secondButton);

      expect(warmCount()).toBe(2);
    });

    it('does not warm up again before the lockout has passed', async () => {
      const startedAt = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
      answerWarmWith(() => new Response('{}', { status: 429, headers: { 'Retry-After': '60' } }));
      const [firstButton, secondButton] = renderTwoPlaylists();
      fireEvent.focus(firstButton);
      await waitFor(() => expect(warmCount()).toBe(1));
      nowSpy.mockReturnValue(startedAt + 59_000);

      fireEvent.focus(secondButton);

      expect(warmCount()).toBe(1);
    });

    it('warms up again once the same code is saved after a refusal', async () => {
      answerWarmWith(() => new Response('{}', { status: 401 }));
      const [firstButton, secondButton] = renderTwoPlaylists();
      const { result: settings } = renderHook(() => useSelfHostedStatus(false));
      fireEvent.focus(firstButton);
      await waitFor(() => expect(warmCount()).toBe(1));
      await act(async () => {});

      act(() => settings.current.saveAccessCode('secret-code'));
      fireEvent.focus(secondButton);

      expect(warmCount()).toBe(2);
    });
  });
});
