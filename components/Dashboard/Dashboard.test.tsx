import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { SpotifyTrack } from '@/types/spotify';
import type { SyncedPlaylistSummary } from '@/lib/self-hosted/sync/types';
import { SERVER_SYNC_POLL_MS } from '@/components/SelfHosted/useServerSync';
import { ACCESS_CODE_STORAGE_KEY } from '@/components/SelfHosted/useSelfHostedStatus';

const { exportPlaylistMock, exportFavoritesMock, getAllPlaylistTracksMock, refreshDataMock, toastMock } = vi.hoisted(() => ({
  exportPlaylistMock: vi.fn(),
  exportFavoritesMock: vi.fn(),
  getAllPlaylistTracksMock: vi.fn(),
  refreshDataMock: vi.fn(async () => null),
  toastMock: {
    showSuccess: vi.fn(),
    showError: vi.fn(),
    showInfo: vi.fn(),
    showWarning: vi.fn(),
  },
}));

vi.mock('@/lib/auth/auth-context', () => {
  const authState = {
    spotify: { isAuthenticated: true, user: null, token: { accessToken: 'spotify-token', expiresAt: Date.now() + 3_600_000 } },
    navidrome: {
      isConnected: true,
      credentials: { url: 'http://navidrome.test', username: 'listener', password: 'secret' },
      token: null,
      clientId: null,
    },
    spotifyLogout: vi.fn(),
    setSkipSpotify: vi.fn(),
    playlists: [
      {
        id: 'playlist-1',
        name: 'Road Trip',
        description: '',
        images: [],
        owner: { id: 'owner-1', display_name: 'Owner' },
        items: { total: 2 },
        snapshot_id: 'snapshot-abc',
        public: false,
      },
    ],
    navidromePlaylists: [],
    likedSongsCount: 2,
    refreshing: false,
    refreshData: refreshDataMock,
  };
  return { useAuth: () => authState };
});

vi.mock('@/lib/spotify/client', () => ({
  spotifyClient: {
    setToken: vi.fn(),
    getAllPlaylistTracks: getAllPlaylistTracksMock,
    getAllSavedTracks: vi.fn(async () => []),
    getPlaylistCreatedDate: vi.fn(async () => null),
  },
}));

vi.mock('@/lib/navidrome/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/navidrome/client')>()),
  NavidromeApiClient: class {
    getPlaylistByComment = async (): Promise<null> => null;
  },
}));

vi.mock('@/lib/matching/batch-matcher', () => ({
  createBatchMatcher: () => ({ matchTracks: async () => ({ matches: [] }) }),
}));

vi.mock('@/lib/export/favorites-exporter', () => ({
  createFavoritesExporter: () => ({ exportFavorites: exportFavoritesMock }),
}));

vi.mock('@/lib/export/playlist-exporter', () => ({
  createPlaylistExporter: () => ({ exportPlaylist: exportPlaylistMock }),
  describeExportFailure: () => 'Export failed',
  getCacheablePlaylistId: () => null,
}));

vi.mock('@/components/Toast', () => ({
  useToast: () => toastMock,
}));

vi.mock('@/components/Dashboard/PlaylistTable', () => ({
  PlaylistTable: ({ onToggleSelection }: { onToggleSelection: (id: string) => void }) => (
    <>
      <button onClick={() => onToggleSelection('playlist-1')}>Select Road Trip</button>
      <button onClick={() => onToggleSelection('liked-songs')}>Select Liked Songs</button>
    </>
  ),
}));

vi.mock('@/components/Dashboard/SettingsModal', () => ({
  SettingsModal: () => null,
}));

vi.mock('@/components/Dashboard/ExportLayoutManager', () => ({
  ExportLayoutManager: ({ mainTableSection, fixedExportButton }: { mainTableSection: ReactNode; fixedExportButton: ReactNode }) => (
    <div>
      {mainTableSection}
      {fixedExportButton}
    </div>
  ),
}));

import { Dashboard } from './Dashboard';

const jsonResponse = (body: unknown, status: number = 200): Response =>
  new Response(JSON.stringify(body), { status });

const track = (id: string, name: string): SpotifyTrack => ({
  id,
  uri: `spotify:track:${id}`,
  name,
  artists: [{ id: `artist-${id}`, name: `Artist ${name}` }],
  album: { id: `album-${id}`, name: `Album ${name}` },
  duration_ms: 180_000,
  external_ids: {},
});

const reconciledSummary: SyncedPlaylistSummary = {
  spotifyPlaylistId: 'playlist-1',
  name: 'Road Trip',
  navidromePlaylistId: 'navidrome-1',
  snapshotAt: '2026-12-18T10:00:00.000Z',
  lastReconciledAt: '2026-12-18T10:00:01.000Z',
  lastAttemptedAt: '2026-12-18T10:00:01.000Z',
  lastError: null,
  total: 2,
  counts: { matched: 2, wanted: 0, 'not-found': 0, unavailable: 0, skipped: 0, pending: 0 },
};

const healthyStatus = {
  enabled: true,
  checks: {
    navidrome: { reachable: true, authenticated: true, admin: true },
    lidarr: null,
    store: { ok: true },
  },
};

let statusBody: unknown = healthyStatus;
let statusGate: Promise<void> = Promise.resolve();
let snapshotResponse = (): Response =>
  jsonResponse({ playlist: { ...reconciledSummary, lastReconciledAt: null } }, 202);

const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (url === '/api/self-hosted/status') {
    await statusGate;
    return jsonResponse(statusBody);
  }
  if (url === '/api/sync/playlists' && init?.method === 'POST') return snapshotResponse();
  if (url === '/api/sync/playlists') return jsonResponse({ playlists: [reconciledSummary] });
  return jsonResponse({}, 404);
});

const isSnapshotSubmission = ([url, init]: [string, RequestInit?]): boolean =>
  url === '/api/sync/playlists' && init?.method === 'POST';

const postedSnapshot = (): { spotifyPlaylistId: string; tracks: { trackKey: string }[] } =>
  JSON.parse(fetchMock.mock.calls.find(isSnapshotSubmission)![1]!.body as string);

const startExport = (itemLabels: string[]): void => {
  itemLabels.forEach((label) => fireEvent.click(screen.getByText(label)));
  fireEvent.click(screen.getByText(`Export Selected (${itemLabels.length})`));
  fireEvent.click(screen.getByRole('button', { name: 'Export' }));
};

const waitForStatusRequest = async (): Promise<void> => {
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/self-hosted/status', expect.anything()));
};

const finishPolling = async (): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
  });
};

const exportSelectedPlaylist = async (): Promise<void> => {
  await waitFor(() =>
    expect(fetchMock).toHaveBeenCalledWith('/api/self-hosted/status', expect.anything()),
  );
  fireEvent.click(screen.getByText('Select Road Trip'));
  fireEvent.click(screen.getByText('Export Selected (1)'));
  fireEvent.click(screen.getByRole('button', { name: 'Export' }));
  await waitFor(() => expect(fetchMock.mock.calls.some(isSnapshotSubmission)).toBe(true));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
  });
  await waitFor(() => expect(screen.getByText('Export Selected (1)')).toBeTruthy());
};

describe('Dashboard export in self-hosted mode', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    window.localStorage.clear();
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    statusBody = healthyStatus;
    statusGate = Promise.resolve();
    snapshotResponse = () => jsonResponse({ playlist: { ...reconciledSummary, lastReconciledAt: null } }, 202);
    Object.values(toastMock).forEach((toastFunction) => toastFunction.mockClear());
    exportPlaylistMock.mockReset();
    exportPlaylistMock.mockResolvedValue({
      success: true,
      statistics: { total: 2, exported: 2, skipped: 0, failed: 0 },
    });
    exportFavoritesMock.mockReset();
    exportFavoritesMock.mockResolvedValue({ statistics: { total: 2, starred: 2, skipped: 0, failed: 0 } });
    refreshDataMock.mockClear();
    getAllPlaylistTracksMock.mockReset();
    getAllPlaylistTracksMock.mockResolvedValue([
      { track: track('t1', 'First'), added_at: '' },
      { track: track('t2', 'Second'), added_at: '' },
    ]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('sends the playlist to the server with its tracks in order', async () => {
    render(<Dashboard />);

    await exportSelectedPlaylist();

    expect(postedSnapshot().spotifyPlaylistId).toBe('playlist-1');
    expect(postedSnapshot().tracks.map((snapshotTrack) => snapshotTrack.trackKey)).toEqual([
      'spotify:track:t1',
      'spotify:track:t2',
    ]);
  });

  it('sends the access code saved after the dashboard loaded', async () => {
    render(<Dashboard />);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/self-hosted/status', expect.anything()),
    );
    window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, 'saved-later-code');

    await exportSelectedPlaylist();

    const submission = fetchMock.mock.calls.find(isSnapshotSubmission)!;
    expect((submission[1]!.headers as Record<string, string>)['X-NaviSpot-Access-Code']).toBe('saved-later-code');
  });

  it('never exports the playlist from the browser', async () => {
    render(<Dashboard />);

    await exportSelectedPlaylist();

    expect(exportPlaylistMock).not.toHaveBeenCalled();
  });
  it('waits for a status still loading at export time and then sends the playlist to the server', async () => {
    let releaseStatus: () => void = () => {};
    statusGate = new Promise((resolve) => {
      releaseStatus = resolve;
    });
    render(<Dashboard />);
    await waitForStatusRequest();

    startExport(['Select Road Trip']);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SERVER_SYNC_POLL_MS);
    });
    const wasSubmittedBeforeStatus = fetchMock.mock.calls.some(isSnapshotSubmission);
    releaseStatus();
    await waitFor(() => expect(fetchMock.mock.calls.some(isSnapshotSubmission)).toBe(true));
    await finishPolling();

    expect(wasSubmittedBeforeStatus).toBe(false);
    expect(exportPlaylistMock).not.toHaveBeenCalled();
  });

  it('asks for the access code instead of exporting playlists when the server has not accepted one', async () => {
    statusBody = { enabled: true };
    render(<Dashboard />);
    await waitForStatusRequest();

    startExport(['Select Road Trip']);
    await waitFor(() => expect(screen.getByText('Export Selected (1)')).toBeTruthy());

    expect(toastMock.showError).toHaveBeenCalledTimes(1);
    expect(toastMock.showError).toHaveBeenCalledWith('Enter your access code in Settings → Self-hosted to export playlists');
    expect(fetchMock.mock.calls.some(isSnapshotSubmission)).toBe(false);
    expect(exportPlaylistMock).not.toHaveBeenCalled();
  });

  it('still exports Liked Songs in the browser when the server has not accepted an access code', async () => {
    statusBody = { enabled: true };
    render(<Dashboard />);
    await waitForStatusRequest();

    startExport(['Select Liked Songs', 'Select Road Trip']);
    await waitFor(() => expect(exportFavoritesMock).toHaveBeenCalledTimes(1));

    expect(fetchMock.mock.calls.some(isSnapshotSubmission)).toBe(false);
  });

  it('exports playlists in the browser and never posts them in hosted mode', async () => {
    statusBody = { enabled: false };
    render(<Dashboard />);
    await waitForStatusRequest();

    startExport(['Select Road Trip']);
    await waitFor(() => expect(exportPlaylistMock).toHaveBeenCalledTimes(1));

    expect(fetchMock.mock.calls.some(isSnapshotSubmission)).toBe(false);
  });

  it('sends the playlist to the server and Liked Songs to the favourites exporter in a mixed run', async () => {
    render(<Dashboard />);
    await waitForStatusRequest();

    startExport(['Select Liked Songs', 'Select Road Trip']);
    await waitFor(() => expect(fetchMock.mock.calls.some(isSnapshotSubmission)).toBe(true));
    await finishPolling();
    await waitFor(() => expect(exportFavoritesMock).toHaveBeenCalledTimes(1));

    expect(postedSnapshot().spotifyPlaylistId).toBe('playlist-1');
    expect(exportPlaylistMock).not.toHaveBeenCalled();
  });

  it('still exports Liked Songs after the server refuses the access code', async () => {
    snapshotResponse = () => jsonResponse({ error: 'Access code required' }, 401);
    render(<Dashboard />);
    await waitForStatusRequest();

    startExport(['Select Liked Songs', 'Select Road Trip']);
    await waitFor(() => expect(exportFavoritesMock).toHaveBeenCalledTimes(1));

    expect(toastMock.showError).toHaveBeenCalledWith('The server no longer accepts your access code. Enter it again in Settings → Self-hosted.');
    expect(exportPlaylistMock).not.toHaveBeenCalled();
  });
});
