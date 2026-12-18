import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { Dispatch, SetStateAction } from 'react';
import {
  SERVER_SYNC_POLL_MS,
  SERVER_SYNC_WAIT_LIMIT_MS,
  exportPlaylistsThroughServer,
  resolveServerExportAccessCode,
  useServerSync,
  type ServerExportOptions,
} from './useServerSync';
import { loadPlaylistExportData, type PlaylistExportData } from '@/lib/export/track-export-cache';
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

describe('resolveServerExportAccessCode', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('uses the code saved since the status was checked', () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'saved-later-code');

    const accessCode = resolveServerExportAccessCode({ isAvailable: true, isEnabled: true, accessCode: 'checked-code' });

    expect(accessCode).toBe('saved-later-code');
  });

  it('falls back to the checked code when none is stored', () => {
    const accessCode = resolveServerExportAccessCode({ isAvailable: true, isEnabled: true, accessCode: 'checked-code' });

    expect(accessCode).toBe('checked-code');
  });

  it('tries a newly stored code when the checked one was refused', () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'saved-later-code');

    const accessCode = resolveServerExportAccessCode({ isAvailable: false, isEnabled: true, accessCode: '' });

    expect(accessCode).toBe('saved-later-code');
  });

  it('keeps the browser export when the refused code is still the stored one', () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'refused-code');

    const accessCode = resolveServerExportAccessCode({ isAvailable: false, isEnabled: true, accessCode: 'refused-code' });

    expect(accessCode).toBeNull();
  });

  it('keeps the browser export when self-hosted mode is off', () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'saved-later-code');

    const accessCode = resolveServerExportAccessCode({ isAvailable: false, isEnabled: false, accessCode: '' });

    expect(accessCode).toBeNull();
  });
});

describe('exportPlaylistsThroughServer', () => {
  const fetchMock = vi.fn();
  let statsRows: SelectedPlaylist[] = [];
  const setSelectedPlaylistsStats: Dispatch<SetStateAction<SelectedPlaylist[]>> = (update) => {
    statsRows = typeof update === 'function' ? update(statsRows) : update;
  };
  const toast = { showWarning: vi.fn(), showInfo: vi.fn(), showError: vi.fn() };
  let exportCache = new Map<string, PlaylistExportData>();
  const setTrackExportCache = vi.fn((update: (cache: Map<string, PlaylistExportData>) => Map<string, PlaylistExportData>) => {
    exportCache = update(exportCache);
  });
  const spotifyClient = { getAllPlaylistTracks: vi.fn() };
  const refreshNavidromePlaylists = vi.fn(async () => null);

  const options = (overrides: Partial<ServerExportOptions> = {}): ServerExportOptions => ({
    playlists: [{ id: 'playlist-1', name: 'Road Trip', snapshot_id: 'snapshot-abc' }],
    accessCode: 'access-code-1',
    isPublic: true,
    signal: new AbortController().signal,
    spotifyClient,
    setSelectedPlaylistsStats,
    setTrackExportCache: setTrackExportCache as ServerExportOptions['setTrackExportCache'],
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
    toast.showError.mockReset();
    exportCache = new Map();
    setTrackExportCache.mockClear();
    window.localStorage.clear();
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

  it('keeps polling after a failed poll and still completes the row', async () => {
    let pollCount = 0;
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      if (init.method === 'POST') return jsonResponse({ playlist: summary() }, 202);
      pollCount += 1;
      if (pollCount === 1) throw new TypeError('Failed to fetch');
      return jsonResponse({ playlists: [reconciledSummary] });
    });

    const exportRun = exportPlaylistsThroughServer(options());
    await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS * 2);
    await exportRun;

    expect(statsRows[0]).toMatchObject({ status: 'exported', matched: 1, unmatched: 1 });
  });

  describe('when one snapshot is refused by the server', () => {
    const twoPlaylists = [
      { id: 'playlist-1', name: 'Road Trip', snapshot_id: 'snapshot-abc' },
      { id: 'playlist-2', name: 'Workout', snapshot_id: 'snapshot-def' },
    ];

    beforeEach(() => {
      statsRows = [statsRow, { ...statsRow, id: 'playlist-2', name: 'Workout', total: 3 }];
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
        if (init.method !== 'POST') {
          return jsonResponse({ playlists: [{ ...reconciledSummary, spotifyPlaylistId: 'playlist-2' }] });
        }
        return JSON.parse(init.body as string).spotifyPlaylistId === 'playlist-1'
          ? jsonResponse({ error: 'Could not save the playlist' }, 500)
          : jsonResponse({ playlist: summary({ spotifyPlaylistId: 'playlist-2' }) }, 202);
      });
    });

    it('still sends the next playlist', async () => {
      const exportRun = exportPlaylistsThroughServer(options({ playlists: twoPlaylists }));
      await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
      await exportRun;

      const postedIds = fetchMock.mock.calls
        .filter(([, init]) => init.method === 'POST')
        .map(([, init]) => JSON.parse(init.body).spotifyPlaylistId);
      expect(postedIds).toEqual(['playlist-1', 'playlist-2']);
    });

    it('reports the refused playlist and marks all its tracks failed', async () => {
      const exportRun = exportPlaylistsThroughServer(options({ playlists: twoPlaylists }));
      await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
      const isClean = await exportRun;

      expect(toast.showError).toHaveBeenCalledWith(
        '"Road Trip" could not be sent to the server: Could not save the playlist',
      );
      expect(statsRows[0]).toMatchObject({ status: 'exported', failed: 2 });
      expect(isClean).toBe(false);
    });
  });

  it('stops the server export with one error when the access code is refused', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'Access code required' }, 401));

    const isClean = await exportPlaylistsThroughServer(
      options({
        playlists: [
          { id: 'playlist-1', name: 'Road Trip', snapshot_id: 'snapshot-abc' },
          { id: 'playlist-2', name: 'Workout', snapshot_id: 'snapshot-def' },
        ],
      }),
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(toast.showError).toHaveBeenCalledTimes(1);
    expect(toast.showError).toHaveBeenCalledWith('Access code required');
    expect(isClean).toBe(false);
  });

  it('records a reconciled imported playlist as exported in the browser cache', async () => {
    answerSync({ ...reconciledSummary, navidromePlaylistId: 'navidrome-9', total: 1 });

    const exportRun = exportPlaylistsThroughServer(
      options({
        playlists: [{ id: 'playlist-1', name: 'Road Trip', isImported: true, tracks: [track('t9', 'Imported')] }],
      }),
    );
    await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
    await exportRun;

    const expectedRecord: PlaylistExportData = {
      spotifyPlaylistId: 'playlist-1',
      spotifySnapshotId: '',
      playlistName: 'Road Trip',
      navidromePlaylistId: 'navidrome-9',
      exportedAt: RECONCILED_AT,
      trackCount: 1,
      tracks: {},
      statistics: { total: 0, matched: 0, unmatched: 0, ambiguous: 0 },
    };
    expect(loadPlaylistExportData('playlist-1')).toEqual(expectedRecord);
    expect(exportCache.get('playlist-1')).toEqual(expectedRecord);
  });

  it('leaves the browser cache alone for an owned playlist', async () => {
    answerSync(reconciledSummary);

    const exportRun = exportPlaylistsThroughServer(options());
    await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
    await exportRun;

    expect(loadPlaylistExportData('playlist-1')).toBeUndefined();
    expect(setTrackExportCache).not.toHaveBeenCalled();
  });
});
