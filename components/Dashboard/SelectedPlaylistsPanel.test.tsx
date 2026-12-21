import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SelectedPlaylistsPanel, type SelectedPlaylist } from './SelectedPlaylistsPanel';
import type { ServerSyncAvailability } from '@/components/SelfHosted/useServerSync';
import type { SyncedPlaylistSummary } from '@/lib/self-hosted/sync/types';
import type { LidarrCheck } from '@/lib/self-hosted/types';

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
    onRequested: () => void;
    onClose: () => void;
  }) => (
    <div role="dialog" aria-label={`Review ${playlistName}`} data-harmony-url={harmonyUrl ?? ''} data-lidarr-url={lidarrUrl ?? ''}>
      <button
        onClick={() => {
          onRequested();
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

describe('SelectedPlaylistsPanel Lidarr entry point', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ playlists: [] }), { status: 200 }));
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
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ playlists: [syncedSummary(4)] }), { status: 200 }));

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

  it('hides the button for the rest of the session once the songs are requested', () => {
    renderPanel([exportedRow()], selfHosted(authorisedLidarr));
    fireEvent.click(screen.getByRole('button', { name: 'Find 3 missing songs in Lidarr' }));

    fireEvent.click(screen.getByRole('button', { name: 'Confirm review' }));

    expect(screen.queryByRole('button', { name: /missing songs? in Lidarr/ })).toBeNull();
  });
});
