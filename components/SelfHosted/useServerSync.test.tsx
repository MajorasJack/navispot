import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { Dispatch, SetStateAction } from 'react';
import {
  SERVER_SYNC_POLL_MS,
  SERVER_SYNC_WAIT_LIMIT_MS,
  SERVER_EXPORT_ACCESS_CODE_REQUIRED,
  exportPlaylistsThroughServer,
  resolveServerExportRoute,
  useServerSync,
  type ServerExportOptions,
} from './useServerSync';
import { loadPlaylistExportData, type PlaylistExportData } from '@/lib/export/track-export-cache';
import { ACCESS_CODE_STORAGE_KEY, useSelfHostedStatus } from './useSelfHostedStatus';
import type { SelectedPlaylist } from '@/components/Dashboard/SelectedPlaylistsPanel';
import type { SyncedPlaylistSummary } from '@/lib/self-hosted/sync/types';
import type { SpotifyTrack } from '@/types/spotify';

const jsonResponse = (body: unknown, status: number = 200): Response =>
  new Response(JSON.stringify(body), { status });

const healthyChecks = {
  navidrome: { reachable: true, authenticated: true, admin: true },
  lidarr: null,
  harmony: { reachable: true },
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

  it('reports an unknown status until the server answers', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));

    const { result } = renderHook(() => useServerSync());

    expect(result.current.status).toBeNull();
  });

  it('reports the status with the stored access code it sent', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'stored-code-123');
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ enabled: true, checks: healthyChecks })));

    const { result } = renderHook(() => useServerSync());

    await waitFor(() => expect(result.current.status).toEqual({ enabled: true, checks: healthyChecks }));
    expect(result.current.accessCode).toBe('stored-code-123');
  });

  it('reports sync as available once the server accepts the access code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ enabled: true, checks: healthyChecks })));

    const { result } = renderHook(() => useServerSync());

    await waitFor(() => expect(result.current.isAvailable).toBe(true));
  });

  it('reports sync as unavailable in self-hosted mode without an accepted access code', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ enabled: true })));

    const { result } = renderHook(() => useServerSync());

    await waitFor(() => expect(result.current.status).toEqual({ enabled: true }));
    expect(result.current.isAvailable).toBe(false);
  });

  it('becomes available with a code saved in Settings without a reload', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) =>
        jsonResponse(
          (init.headers as Record<string, string>)['X-NaviSpot-Access-Code'] === 'settings-code-123'
            ? { enabled: true, checks: healthyChecks }
            : { enabled: true },
        ),
      ),
    );
    const { result: dashboard } = renderHook(() => useServerSync());
    const { result: settings } = renderHook(() => useSelfHostedStatus(true));
    await waitFor(() => expect(dashboard.current.status).toEqual({ enabled: true }));

    act(() => settings.current.saveAccessCode('settings-code-123'));

    await waitFor(() => expect(dashboard.current.isAvailable).toBe(true));
    expect(dashboard.current.accessCode).toBe('settings-code-123');
  });
});

describe('resolveServerExportRoute', () => {
  const fetchMock = vi.fn();
  const signal = new AbortController().signal;
  const sentAccessCode = (): string | undefined =>
    (fetchMock.mock.calls[0][1].headers as Record<string, string>)['X-NaviSpot-Access-Code'];

  beforeEach(() => {
    window.localStorage.clear();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses the server with the checked code when the status reported checks', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'checked-code');

    const route = await resolveServerExportRoute(
      { status: { enabled: true, checks: healthyChecks }, accessCode: 'checked-code' },
      signal,
    );

    expect(route).toEqual({ kind: 'server', accessCode: 'checked-code' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('waits for the status with the saved code when none is known yet', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'stored-code');
    fetchMock.mockResolvedValue(jsonResponse({ enabled: true, checks: healthyChecks }));

    const route = await resolveServerExportRoute({ status: null, accessCode: 'stored-code' }, signal);

    expect(route).toEqual({ kind: 'server', accessCode: 'stored-code' });
    expect(sentAccessCode()).toBe('stored-code');
  });

  it('rechecks a code saved since the status was checked', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'saved-later-code');
    fetchMock.mockResolvedValue(jsonResponse({ enabled: true, checks: healthyChecks }));

    const route = await resolveServerExportRoute(
      { status: { enabled: true, checks: healthyChecks }, accessCode: 'checked-code' },
      signal,
    );

    expect(route).toEqual({ kind: 'server', accessCode: 'saved-later-code' });
    expect(sentAccessCode()).toBe('saved-later-code');
  });

  it('asks for the access code when the server did not accept it', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'refused-code');

    const route = await resolveServerExportRoute({ status: { enabled: true }, accessCode: 'refused-code' }, signal);

    expect(route).toEqual({ kind: 'needs-access-code', message: SERVER_EXPORT_ACCESS_CODE_REQUIRED });
  });

  it('asks for the access code when a newly saved code is refused too', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'saved-later-code');
    fetchMock.mockResolvedValue(jsonResponse({ enabled: true }));

    const route = await resolveServerExportRoute({ status: { enabled: true }, accessCode: '' }, signal);

    expect(route).toEqual({ kind: 'needs-access-code', message: SERVER_EXPORT_ACCESS_CODE_REQUIRED });
  });

  it('says how long the lockout lasts when the server has locked access codes out', async () => {
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'right-code');

    const route = await resolveServerExportRoute(
      { status: { enabled: true, locked: true, retryAfterSeconds: 700 }, accessCode: 'right-code' },
      signal,
    );

    expect(route).toEqual({ kind: 'needs-access-code', message: 'Too many wrong access codes. Try again in 12 minutes.' });
  });

  it('exports in the browser when self-hosted mode is off', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ enabled: false }));

    const route = await resolveServerExportRoute({ status: null, accessCode: '' }, signal);

    expect(route).toEqual({ kind: 'browser' });
  });

  it('exports in the browser when the status cannot be loaded', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));

    const route = await resolveServerExportRoute({ status: null, accessCode: '' }, signal);

    expect(route).toEqual({ kind: 'browser' });
  });

  it('names the place to enter the access code', () => {
    expect(SERVER_EXPORT_ACCESS_CODE_REQUIRED).toBe('Enter your access code in Settings → Self-hosted to export playlists');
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

  it('marks a reconciled playlist as exported through the server', async () => {
    answerSync(reconciledSummary);

    const exportRun = exportPlaylistsThroughServer(options());
    await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
    await exportRun;

    expect(statsRows[0].isServerExport).toBe(true);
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
    expect(toast.showError).toHaveBeenCalledWith('The server no longer accepts your access code. Enter it again in Settings → Self-hosted.');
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
  describe('with two playlists', () => {
    const twoPlaylists = [
      { id: 'playlist-1', name: 'Road Trip', snapshot_id: 'snapshot-abc' },
      { id: 'playlist-2', name: 'Workout', snapshot_id: 'snapshot-def' },
    ];
    const reconciledFor = (spotifyPlaylistId: string): SyncedPlaylistSummary => ({ ...reconciledSummary, spotifyPlaylistId });

    beforeEach(() => {
      statsRows = [statsRow, { ...statsRow, id: 'playlist-2', name: 'Workout', total: 3 }];
    });

    it('sends both playlists before the first poll', async () => {
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
        init.method === 'POST'
          ? jsonResponse({ playlist: summary({ spotifyPlaylistId: JSON.parse(init.body as string).spotifyPlaylistId }) }, 202)
          : jsonResponse({ playlists: [reconciledFor('playlist-1'), reconciledFor('playlist-2')] }),
      );

      const exportRun = exportPlaylistsThroughServer(options({ playlists: twoPlaylists }));
      await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
      await exportRun;

      expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['POST', 'POST', 'GET']);
      expect(statsRows.map((row) => row.status)).toEqual(['exported', 'exported']);
    });

    it('still sends the second playlist when loading the first from Spotify fails', async () => {
      spotifyClient.getAllPlaylistTracks.mockImplementation(async (playlistId: string) => {
        if (playlistId === 'playlist-1') throw new Error('Spotify is unavailable');
        return [{ track: track('t1', 'First'), added_at: '' }];
      });
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
        init.method === 'POST'
          ? jsonResponse({ playlist: summary({ spotifyPlaylistId: 'playlist-2' }) }, 202)
          : jsonResponse({ playlists: [reconciledFor('playlist-2')] }),
      );

      const exportRun = exportPlaylistsThroughServer(options({ playlists: twoPlaylists }));
      await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
      const isClean = await exportRun;

      const postedIds = fetchMock.mock.calls
        .filter(([, init]) => init.method === 'POST')
        .map(([, init]) => JSON.parse(init.body).spotifyPlaylistId);
      expect(postedIds).toEqual(['playlist-2']);
      expect(toast.showError).toHaveBeenCalledWith('"Road Trip" could not be sent to the server: Spotify is unavailable');
      expect(statsRows[0]).toMatchObject({ status: 'exported', failed: 2 });
      expect(isClean).toBe(false);
    });

    it('stops polling with one error when the access code is refused while polling', async () => {
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
        init.method === 'POST'
          ? jsonResponse({ playlist: summary({ spotifyPlaylistId: JSON.parse(init.body as string).spotifyPlaylistId }) }, 202)
          : jsonResponse({ error: 'Access code required' }, 401),
      );

      const exportRun = exportPlaylistsThroughServer(options({ playlists: twoPlaylists }));
      await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS * 5);
      const isClean = await exportRun;

      expect(fetchMock.mock.calls.filter(([, init]) => init.method === 'GET')).toHaveLength(1);
      expect(toast.showError).toHaveBeenCalledTimes(1);
      expect(toast.showError).toHaveBeenCalledWith('The server no longer accepts your access code. Enter it again in Settings → Self-hosted.');
      expect(isClean).toBe(false);
    });

    it('marks every playlist not yet sent as failed when the access code is refused', async () => {
      statsRows = [...statsRows, { ...statsRow, id: 'playlist-3', name: 'Chill', total: 4 }];
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) =>
        JSON.parse(init.body as string).spotifyPlaylistId === 'playlist-1'
          ? jsonResponse({ playlist: summary() }, 202)
          : jsonResponse({ error: 'Too many attempts; try again later' }, 429),
      );

      const isClean = await exportPlaylistsThroughServer(
        options({ playlists: [...twoPlaylists, { id: 'playlist-3', name: 'Chill', snapshot_id: 'snapshot-ghi' }] }),
      );

      expect(statsRows.map(({ status, failed }) => ({ status, failed }))).toEqual([
        { status: 'exported', failed: 0 },
        { status: 'exported', failed: 3 },
        { status: 'exported', failed: 4 },
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(toast.showError).toHaveBeenCalledTimes(1);
      expect(isClean).toBe(false);
    });
  });
});
