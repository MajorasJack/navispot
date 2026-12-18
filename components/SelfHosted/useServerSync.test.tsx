import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { Dispatch, SetStateAction } from 'react';
import {
  SERVER_SYNC_POLL_MS,
  SERVER_SYNC_WAIT_LIMIT_MS,
  exportPlaylistsThroughServer,
  useServerSync,
  type ServerExportOptions,
} from './useServerSync';
import { ACCESS_CODE_STORAGE_KEY } from './useSelfHostedStatus';
import type { SelectedPlaylist } from '@/components/Dashboard/SelectedPlaylistsPanel';
import type { SyncedPlaylistSummary } from '@/lib/self-hosted/sync/types';
import type { SpotifyTrack } from '@/types/spotify';

const jsonResponse = (body: unknown, status: number = 200): Response =>
  new Response(JSON.stringify(body), { status });

const healthyChecks = {
  navidrome: { reachable: true, authenticated: true, admin: true },
  lidarr: null,
  store: { ok: true },
};

const SUBMITTED_AT = '2026-12-18T10:00:00.000Z';
const RECONCILED_AT = '2026-12-18T10:00:03.000Z';

const track = (id: string, name: string): SpotifyTrack => ({
  id,
  uri: `spotify:track:${id}`,
  name,
  artists: [{ id: `artist-${id}`, name: `Artist ${name}` }],
  album: { id: `album-${id}`, name: `Album ${name}` },
  duration_ms: 180_000,
  external_ids: {},
});

const summary = (overrides: Partial<SyncedPlaylistSummary> = {}): SyncedPlaylistSummary => ({
  spotifyPlaylistId: 'playlist-1',
  name: 'Road Trip',
  navidromePlaylistId: null,
  snapshotAt: SUBMITTED_AT,
  lastReconciledAt: null,
  lastAttemptedAt: null,
  lastError: null,
  total: 2,
  counts: { matched: 0, wanted: 0, 'not-found': 0, unavailable: 0, skipped: 0, pending: 2 },
  ...overrides,
});

const reconciledSummary = summary({
  lastReconciledAt: RECONCILED_AT,
  counts: { matched: 1, wanted: 0, 'not-found': 1, unavailable: 0, skipped: 0, pending: 0 },
});

const statsRow: SelectedPlaylist = {
  id: 'playlist-1',
  name: 'Road Trip',
  matched: 0,
  unmatched: 0,
  exported: 0,
  failed: 0,
  total: 2,
  status: 'pending',
  progress: 0,
};

describe('useServerSync', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is unavailable when self-hosted mode is off', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ enabled: false }));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useServerSync());

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(result.current.isAvailable).toBe(false);
  });

  it('is unavailable when the access code was not accepted', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ enabled: true }));
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useServerSync());

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(result.current.isAvailable).toBe(false);
  });

  it('is available with the stored access code once the checks are reported', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'stored-code-123');
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ enabled: true, checks: healthyChecks })));

    const { result } = renderHook(() => useServerSync());

    await waitFor(() => expect(result.current.isAvailable).toBe(true));
    expect(result.current.accessCode).toBe('stored-code-123');
  });
});

describe('exportPlaylistsThroughServer', () => {
  const fetchMock = vi.fn();
  let statsRows: SelectedPlaylist[] = [];
  const setSelectedPlaylistsStats: Dispatch<SetStateAction<SelectedPlaylist[]>> = (update) => {
    statsRows = typeof update === 'function' ? update(statsRows) : update;
  };
  const toast = { showWarning: vi.fn(), showInfo: vi.fn() };
  const spotifyClient = { getAllPlaylistTracks: vi.fn() };
  const refreshNavidromePlaylists = vi.fn(async () => null);

  const options = (overrides: Partial<ServerExportOptions> = {}): ServerExportOptions => ({
    playlists: [{ id: 'playlist-1', name: 'Road Trip', snapshot_id: 'snapshot-abc' }],
    accessCode: 'access-code-1',
    isPublic: true,
    signal: new AbortController().signal,
    spotifyClient,
    setSelectedPlaylistsStats,
    toast,
    refreshNavidromePlaylists,
    ...overrides,
  });

  const answerSync = (...pollAnswers: SyncedPlaylistSummary[]): void => {
    const remainingAnswers = [...pollAnswers];
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
      init.method === 'POST'
        ? jsonResponse({ playlist: summary() }, 202)
        : jsonResponse({ playlists: [remainingAnswers.length > 1 ? remainingAnswers.shift() : remainingAnswers[0]] }),
    );
  };

  const postedBody = (): Record<string, unknown> =>
    JSON.parse(fetchMock.mock.calls.find(([, init]) => init.method === 'POST')![1].body);

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    statsRows = [statsRow];
    toast.showWarning.mockReset();
    toast.showInfo.mockReset();
    spotifyClient.getAllPlaylistTracks.mockReset();
    spotifyClient.getAllPlaylistTracks.mockResolvedValue([
      { track: track('t1', 'First'), added_at: '' },
      { track: null, added_at: '' },
      { track: track('t2', 'Second'), added_at: '' },
    ]);
    refreshNavidromePlaylists.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('submits an owned playlist with its tracks in order and the visibility setting', async () => {
    answerSync(reconciledSummary);

    const exportRun = exportPlaylistsThroughServer(options());
    await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
    await exportRun;

    expect(spotifyClient.getAllPlaylistTracks).toHaveBeenCalledWith('playlist-1', expect.any(AbortSignal));
    expect(postedBody()).toMatchObject({
      spotifyPlaylistId: 'playlist-1',
      name: 'Road Trip',
      spotifySnapshotId: 'snapshot-abc',
      isPublic: true,
    });
    expect((postedBody().tracks as { trackKey: string }[]).map((snapshotTrack) => snapshotTrack.trackKey)).toEqual([
      'spotify:track:t1',
      'spotify:track:t2',
    ]);
  });

  it('submits an imported playlist from its own tracks with no snapshot id', async () => {
    answerSync(reconciledSummary);

    const exportRun = exportPlaylistsThroughServer(
      options({
        playlists: [{ id: 'playlist-1', name: 'Road Trip', isImported: true, tracks: [track('t9', 'Imported')] }],
      }),
    );
    await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
    await exportRun;

    expect(spotifyClient.getAllPlaylistTracks).not.toHaveBeenCalled();
    expect(postedBody()).toMatchObject({ spotifySnapshotId: '', tracks: [{ trackKey: 'spotify:track:t9' }] });
  });

  it('keeps polling until the playlist is reconciled and then shows its counts as exported', async () => {
    answerSync(summary({ lastReconciledAt: RECONCILED_AT }), reconciledSummary);

    const exportRun = exportPlaylistsThroughServer(options());
    await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS * 2);
    const isClean = await exportRun;

    expect(fetchMock.mock.calls.filter(([, init]) => init.method !== 'POST')).toHaveLength(2);
    expect(statsRows[0]).toMatchObject({ status: 'exported', matched: 1, unmatched: 1, progress: 100 });
    expect(isClean).toBe(true);
  });

  it('refreshes the Navidrome playlists once every playlist is done', async () => {
    answerSync(reconciledSummary);

    const exportRun = exportPlaylistsThroughServer(options());
    await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
    await exportRun;

    expect(refreshNavidromePlaylists).toHaveBeenCalledTimes(1);
  });

  it('warns with the server error when the reconcile failed', async () => {
    answerSync(summary({ lastAttemptedAt: RECONCILED_AT, lastError: 'Navidrome is unreachable' }));

    const exportRun = exportPlaylistsThroughServer(options());
    await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
    const isClean = await exportRun;

    expect(toast.showWarning).toHaveBeenCalledWith('"Road Trip": Navidrome is unreachable');
    expect(statsRows[0].status).toBe('exported');
    expect(isClean).toBe(false);
  });

  it('leaves the playlist matching in the background after the wait limit', async () => {
    answerSync(summary());

    const exportRun = exportPlaylistsThroughServer(options());
    await vi.advanceTimersByTimeAsync(SERVER_SYNC_WAIT_LIMIT_MS + SERVER_SYNC_POLL_MS);
    const isClean = await exportRun;

    expect(toast.showInfo).toHaveBeenCalledWith(
      '"Road Trip" is still matching on the server and will finish in the background',
    );
    expect(statsRows[0].status).toBe('exported');
    expect(isClean).toBe(false);
  });

  it('stops polling when the export is cancelled', async () => {
    answerSync(summary());
    const abortController = new AbortController();

    const exportRun = exportPlaylistsThroughServer(options({ signal: abortController.signal }));
    const rejection = expect(exportRun).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
    const pollCountAtCancel = fetchMock.mock.calls.length;
    abortController.abort();
    await rejection;
    await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS * 3);

    expect(fetchMock.mock.calls.length).toBe(pollCountAtCancel);
  });

  it('rejects with the server error when the snapshot is refused', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'Access code required' }, 401));

    await expect(exportPlaylistsThroughServer(options())).rejects.toThrow('Access code required');
  });
});
