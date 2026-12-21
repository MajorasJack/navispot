import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { LidarrReviewDialog } from './LidarrReviewDialog';
import { fetchPlaylistTracks, resolveMissing, submitRequests } from '@/lib/self-hosted/lidarr-client';
import type { PlaylistTrackSummary, ResolvedTrack } from '@/lib/self-hosted/sync/types';

const showSuccess = vi.fn();
const showError = vi.fn();

vi.mock('@/components/Toast', () => ({
  useToast: () => ({ showSuccess, showError, showInfo: vi.fn(), showWarning: vi.fn() }),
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
  lastMatchedAt: '2026-12-18T10:00:00.000Z',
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

const busy = (position: number): ResolvedTrack => ({
  position,
  release: null,
  foundBy: null,
  fellBackToAlbum: false,
  error: 'MusicBrainz is busy — try again',
  errorKind: 'temporary',
});

const onClose = vi.fn();
const onRequested = vi.fn();

const renderDialog = () =>
  render(<LidarrReviewDialog spotifyPlaylistId="playlist-1" playlistName="Road Trip" accessCode="secret-code" onClose={onClose} onRequested={onRequested} />);

describe('LidarrReviewDialog', () => {
  beforeEach(() => {
    fetchTracksMock.mockReset();
    resolveMock.mockReset();
    submitMock.mockReset();
    showSuccess.mockReset();
    showError.mockReset();
    onClose.mockReset();
    onRequested.mockReset();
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

    fireEvent.click(await screen.findByRole('button', { name: 'Request 1 release' }));

    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(showSuccess).toHaveBeenCalledWith('Asked Lidarr for 1 release');
  });

  it('shows the server error and stays open when the request fails', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([resolvedOn(0, 'album-a')]);
    submitMock.mockRejectedValue(new Error('Could not save the requests'));
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Request 1 release' }));

    expect((await screen.findByRole('alert')).textContent).toContain('Could not save the requests');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('shows an error toast and stays open when nothing was requested', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([resolvedOn(0, 'album-a')]);
    submitMock.mockResolvedValue({ requestIds: [], linkedTracks: 0 });
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Request 1 release' }));

    await vi.waitFor(() => expect(showError).toHaveBeenCalledWith('Nothing to request: these songs are no longer missing'));
    expect({ closed: onClose.mock.calls.length, requested: onRequested.mock.calls.length, succeeded: showSuccess.mock.calls.length }).toEqual({
      closed: 0,
      requested: 0,
      succeeded: 0,
    });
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

  it('shows the singular progress copy for one song', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockReturnValue(new Promise(() => {}));

    renderDialog();

    expect(await screen.findByText('Looking up 0 of 1 song…')).toBeTruthy();
  });

  it('confirms several releases with plural copy and reports the request', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1)]);
    resolveMock.mockResolvedValue([resolvedOn(0, 'album-a'), resolvedOn(1, 'album-b')]);
    submitMock.mockResolvedValue({ requestIds: [3, 4], linkedTracks: 2 });
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Request 2 releases' }));

    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(showSuccess).toHaveBeenCalledWith('Asked Lidarr for 2 releases');
    expect(onRequested).toHaveBeenCalled();
  });

  it('disables Confirm and the switching row\'s checkbox while a row switches mode', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValueOnce([resolvedOn(0, 'album-a')]).mockReturnValueOnce(new Promise(() => {}));
    renderDialog();
    const row = await screen.findByRole('group', { name: 'Title album-a' });

    fireEvent.click(within(row).getByRole('button', { name: 'Just the single' }));

    await vi.waitFor(() => expect((within(row).getByRole('checkbox') as HTMLInputElement).disabled).toBe(true));
    expect((screen.getByRole('button', { name: 'Request 1 release' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps other rows\' checkboxes enabled while one row switches mode', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1)]);
    resolveMock.mockResolvedValueOnce([resolvedOn(0, 'album-a'), resolvedOn(1, 'album-b')]).mockReturnValueOnce(new Promise(() => {}));
    renderDialog();
    const switchingRow = await screen.findByRole('group', { name: 'Title album-a' });

    fireEvent.click(within(switchingRow).getByRole('button', { name: 'Just the single' }));

    await vi.waitFor(() => expect((within(switchingRow).getByRole('checkbox') as HTMLInputElement).disabled).toBe(true));
    expect((within(screen.getByRole('group', { name: 'Title album-b' })).getByRole('checkbox') as HTMLInputElement).disabled).toBe(false);
  });

  it('lists busy songs apart from "Not found in Lidarr" with plural copy', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0), playlistTrack(1), playlistTrack(2)]);
    resolveMock.mockResolvedValue([busy(0), busy(1), unresolved(2, 'No release matches this song')]);

    renderDialog();

    const section = await screen.findByRole('region', { name: '2 songs could not be looked up' });
    expect({
      busySongs: section.textContent?.includes('Song 0') && section.textContent.includes('Song 1'),
      reason: section.textContent?.includes('MusicBrainz is busy — try again'),
      notFoundSection: screen.getByRole('region', { name: 'Not found in Lidarr' }).textContent?.includes('Song 2'),
    }).toEqual({ busySongs: true, reason: true, notFoundSection: true });
  });

  it('uses the singular copy for one busy song', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([busy(0)]);

    renderDialog();

    expect(await screen.findByRole('region', { name: '1 song could not be looked up' })).toBeTruthy();
  });

  it('tries the busy songs again and shows the releases it finds', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValueOnce([busy(0)]).mockResolvedValueOnce([resolvedOn(0, 'retried-album')]);
    renderDialog();

    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('group', { name: 'Title retried-album' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '1 song could not be looked up' })).toBeNull();
  });

  it('shows why a blocked release cannot be requested and keeps it unticked', async () => {
    const blockedReason = `Lidarr already has a different artist called "${Math.random().toString(36).slice(2)}"`;
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([resolvedOn(0, 'blocked-album', { blockedReason })]);

    renderDialog();

    const row = await screen.findByRole('group', { name: 'Title blocked-album' });
    const checkbox = within(row).getByRole('checkbox') as HTMLInputElement;
    expect({ reason: row.textContent?.includes(blockedReason), checked: checkbox.checked, disabled: checkbox.disabled }).toEqual({
      reason: true,
      checked: false,
      disabled: true,
    });
  });
});
