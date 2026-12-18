import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { SpotifyTrack } from '@/types/spotify';
import type { SyncedPlaylistSummary } from '@/lib/self-hosted/sync/types';
import { SERVER_SYNC_POLL_MS } from '@/components/SelfHosted/useServerSync';
import { ACCESS_CODE_STORAGE_KEY } from '@/components/SelfHosted/useSelfHostedStatus';

const { exportPlaylistMock, getAllPlaylistTracksMock, refreshDataMock, toastMock } = vi.hoisted(() => ({
  exportPlaylistMock: vi.fn(),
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
    likedSongsCount: 0,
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
    <button onClick={() => onToggleSelection('playlist-1')}>Select Road Trip</button>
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

const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (url === '/api/self-hosted/status') {
    return jsonResponse({
      enabled: true,
      checks: {
        navidrome: { reachable: true, authenticated: true, admin: true },
        lidarr: null,
        store: { ok: true },
      },
    });
  }
  if (url === '/api/sync/playlists' && init?.method === 'POST') {
    return jsonResponse({ playlist: { ...reconciledSummary, lastReconciledAt: null } }, 202);
  }
  if (url === '/api/sync/playlists') return jsonResponse({ playlists: [reconciledSummary] });
  return jsonResponse({}, 404);
});

const isSnapshotSubmission = ([url, init]: [string, RequestInit?]): boolean =>
  url === '/api/sync/playlists' && init?.method === 'POST';

const postedSnapshot = (): { spotifyPlaylistId: string; tracks: { trackKey: string }[] } =>
  JSON.parse(fetchMock.mock.calls.find(isSnapshotSubmission)![1]!.body as string);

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
    exportPlaylistMock.mockReset();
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
});
