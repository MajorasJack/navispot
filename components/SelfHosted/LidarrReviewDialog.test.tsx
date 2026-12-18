import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { LidarrReviewDialog } from './LidarrReviewDialog';
import { fetchPlaylistTracks, resolveMissing, submitRequests } from '@/lib/self-hosted/lidarr-client';
import type { PlaylistTrackSummary, ResolvedTrack } from '@/lib/self-hosted/sync/types';

const showSuccess = vi.fn();

vi.mock('@/components/Toast', () => ({
  useToast: () => ({ showSuccess, showError: vi.fn(), showInfo: vi.fn(), showWarning: vi.fn() }),
}));

vi.mock('@/lib/self-hosted/lidarr-client', () => ({
  fetchPlaylistTracks: vi.fn(),
  resolveMissing: vi.fn(),
  submitRequests: vi.fn(),
}));

const fetchTracksMock = vi.mocked(fetchPlaylistTracks);
const resolveMock = vi.mocked(resolveMissing);
const submitMock = vi.mocked(submitRequests);

const playlistTrack = (position: number): PlaylistTrackSummary => ({
  position,
  title: `Song ${position}`,
  artists: [`Artist ${position}`],
  album: `Album ${position}`,
  state: 'not-found',
  releaseRequestId: null,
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
    artistName: `Artist of ${foreignAlbumId}`,
    releaseType: 'EP',
    year: 2019,
    inLidarr: false,
    complete: false,
    ...overrides,
  },
  foundBy: 'isrc',
  fellBackToAlbum: false,
  error: null,
});

const unresolved = (position: number, error: string): ResolvedTrack => ({
  position,
  release: null,
  foundBy: null,
  fellBackToAlbum: false,
  error,
});

const onClose = vi.fn();

const renderDialog = () =>
  render(<LidarrReviewDialog spotifyPlaylistId="playlist-1" playlistName="Road Trip" accessCode="secret-code" onClose={onClose} />);

describe('LidarrReviewDialog', () => {
  beforeEach(() => {
    fetchTracksMock.mockReset();
    resolveMock.mockReset();
    submitMock.mockReset();
    showSuccess.mockReset();
    onClose.mockReset();
  });

  it('shows how many songs it has looked up while resolving', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1)]);
    resolveMock.mockReturnValue(new Promise(() => {}));

    renderDialog();

    expect(await screen.findByText('Looking up 0 of 2 songs…')).toBeTruthy();
  });

  it('tags releases already in Lidarr and already downloaded', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1)]);
    resolveMock.mockResolvedValue([resolvedOn(0, 'known-album', { inLidarr: true }), resolvedOn(1, 'owned-album', { complete: true })]);

    renderDialog();

    const knownRow = await screen.findByRole('group', { name: 'Title known-album' });
    const ownedRow = screen.getByRole('group', { name: 'Title owned-album' });
    expect([within(knownRow).queryByText('Already in Lidarr'), within(ownedRow).queryByText('Already downloaded')]).not.toContain(null);
  });

  it('shows the release details and the songs it covers', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([resolvedOn(0, 'album-a')]);

    renderDialog();

    const row = await screen.findByRole('group', { name: 'Title album-a' });
    expect(row.textContent).toContain('Artist of album-a');
    expect(row.textContent).toContain('2019');
    expect(row.textContent).toContain('EP');
    expect(row.textContent).toContain('Song 0');
  });

  it('lists songs without a release under "Not found in Lidarr" with their errors', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([unresolved(0, 'No release matches this song')]);

    renderDialog();

    const section = await screen.findByRole('region', { name: 'Not found in Lidarr' });
    expect(section.textContent).toContain('Song 0');
    expect(section.textContent).toContain('No release matches this song');
  });

  it('disables Confirm when no rows are ticked', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([resolvedOn(0, 'owned-album', { complete: true })]);

    renderDialog();

    const confirmButton = await screen.findByRole('button', { name: 'Request 0 releases' });
    expect((confirmButton as HTMLButtonElement).disabled).toBe(true);
  });

  it('confirms the ticked releases, shows a success toast and closes', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([resolvedOn(0, 'album-a')]);
    submitMock.mockResolvedValue({ requestIds: [3], linkedTracks: 1 });
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Request 1 releases' }));

    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(showSuccess).toHaveBeenCalledWith('Asked Lidarr for 1 releases');
  });

  it('shows the server error and stays open when the request fails', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([resolvedOn(0, 'album-a')]);
    submitMock.mockRejectedValue(new Error('Could not save the requests'));
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Request 1 releases' }));

    expect((await screen.findByRole('alert')).textContent).toContain('Could not save the requests');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes when Cancel is pressed', async () => {
    fetchTracksMock.mockResolvedValue([]);
    renderDialog();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(onClose).toHaveBeenCalled();
  });

  it('closes when Escape is pressed', async () => {
    fetchTracksMock.mockResolvedValue([]);
    renderDialog();

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(onClose).toHaveBeenCalled();
  });

  it('switches a row to just the single', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockImplementation(async ({ mode }) => [resolvedOn(0, mode === 'single' ? 'single-a' : 'album-a')]);
    renderDialog();
    const row = await screen.findByRole('group', { name: 'Title album-a' });

    fireEvent.click(within(row).getByRole('button', { name: 'Just the single' }));

    expect(await screen.findByRole('group', { name: 'Title single-a' })).toBeTruthy();
  });
});
