import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { LidarrReviewDialog } from './LidarrReviewDialog';
import { cancelWait, fetchPlaylistTracks, fetchWaits, lookupReleases, resolveMissing, startWait, submitRequests } from '@/lib/self-hosted/lidarr-client';
import type { LidarrReleaseSummary, ListedWait, PlaylistTrackSummary, ReleaseLookup, ResolvedTrack } from '@/lib/self-hosted/sync/types';
import { SyncRequestError } from '@/lib/self-hosted/sync-client';

const showSuccess = vi.fn();
const showError = vi.fn();

vi.mock('@/components/Toast', () => ({
  useToast: () => ({ showSuccess, showError, showInfo: vi.fn(), showWarning: vi.fn() }),
}));

vi.mock('@/lib/self-hosted/lidarr-client', () => ({
  fetchPlaylistTracks: vi.fn(),
  resolveMissing: vi.fn(),
  submitRequests: vi.fn(),
  fetchWaits: vi.fn(),
  startWait: vi.fn(),
  cancelWait: vi.fn(),
  lookupReleases: vi.fn(),
}));

const lookupReleasesMock = vi.mocked(lookupReleases);
const fetchTracksMock = vi.mocked(fetchPlaylistTracks);
const resolveMock = vi.mocked(resolveMissing);
const submitMock = vi.mocked(submitRequests);
const fetchWaitsMock = vi.mocked(fetchWaits);
const startWaitMock = vi.mocked(startWait);
const cancelWaitMock = vi.mocked(cancelWait);
const getTrack = vi.fn();

const HARMONY_URL = 'https://harmony.example.test';
const LIDARR_URL = 'http://lidarr.example.test';

const playlistTrack = (position: number): PlaylistTrackSummary => ({
  position,
  trackKey: `spotify:track:track-${position}`,
  spotifyTrackId: `track-${position}`,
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
    waitingForImport: false,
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

const waitOn = (track: PlaylistTrackSummary): ListedWait => ({
  trackKey: track.trackKey,
  mode: 'full-release',
  startedAt: '2026-12-21T10:00:00.000Z',
  nextCheckAt: '2026-12-21T11:00:00.000Z',
  checks: 0,
  lastError: null,
  tracks: [{ spotifyPlaylistId: 'playlist-1', position: track.position, title: track.title, artists: track.artists, spotifyTrackId: track.spotifyTrackId }],
});

const renderDialog = () =>
  render(
    <LidarrReviewDialog
      spotifyPlaylistId="playlist-1"
      playlistName="Road Trip"
      accessCode="secret-code"
      harmonyUrl={HARMONY_URL}
      lidarrUrl={LIDARR_URL}
      spotify={{ getTrack }}
      onClose={onClose}
      onRequested={onRequested}
    />,
  );

const renderNotFound = async (track: PlaylistTrackSummary) => {
  fetchTracksMock.mockResolvedValue([track]);
  resolveMock.mockResolvedValue([unresolved(track.position, 'No release found')]);
  renderDialog();
  return screen.findByRole('region', { name: 'Not found in Lidarr' });
};

describe('LidarrReviewDialog', () => {
  beforeEach(() => {
    fetchTracksMock.mockReset();
    resolveMock.mockReset();
    submitMock.mockReset();
    showSuccess.mockReset();
    showError.mockReset();
    onClose.mockReset();
    onRequested.mockReset();
    fetchWaitsMock.mockReset().mockResolvedValue([]);
    startWaitMock.mockReset();
    cancelWaitMock.mockReset();
    getTrack.mockReset();
    lookupReleasesMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows a release Lidarr is waiting to import with a link to its queue, and cannot request it', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([resolvedOn(0, 'held-album', { inLidarr: true, waitingForImport: true })]);

    renderDialog();

    const row = await screen.findByRole('group', { name: 'Title held-album' });
    expect({
      link: within(row).getByRole('link', { name: 'Downloaded, waiting for import in Lidarr' }).getAttribute('href'),
      checkbox: (within(row).getByRole('checkbox') as HTMLInputElement).disabled,
    }).toEqual({ link: `${LIDARR_URL}/activity/queue`, checkbox: true });
  });

  it('opens Harmony for a not-found song and starts waiting for it', async () => {
    const tab = { close: vi.fn(), opener: {}, location: { href: 'about:blank' } };
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    getTrack.mockResolvedValue({ id: 'track-0', name: 'Song 0', artists: [], album: { id: 'album-x', name: 'Album' }, duration_ms: 1000, external_ids: {} });
    startWaitMock.mockResolvedValue(waitOn(playlistTrack(0)));
    const section = await renderNotFound(playlistTrack(0));

    fireEvent.click(within(section).getByRole('button', { name: 'Add to MusicBrainz' }));

    expect(await screen.findByRole('region', { name: 'Waiting for MusicBrainz' })).toBeTruthy();
    expect({ opened: openSpy.mock.calls[0], href: tab.location.href, wait: startWaitMock.mock.calls[0][0] }).toEqual({
      opened: ['about:blank', '_blank'],
      href: `${HARMONY_URL}/release?url=${encodeURIComponent('https://open.spotify.com/album/album-x')}`,
      wait: { spotifyPlaylistId: 'playlist-1', position: 0, mode: 'full-release' },
    });
  });

  it('shows songs already waiting for MusicBrainz when it opens', async () => {
    fetchWaitsMock.mockResolvedValue([waitOn(playlistTrack(0))]);
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([unresolved(0, 'No release found')]);

    renderDialog();

    expect((await screen.findByRole('region', { name: 'Waiting for MusicBrainz' })).textContent).toContain('Song 0');
  });

  it('cancels the wait when Undo is pressed', async () => {
    fetchWaitsMock.mockResolvedValue([waitOn(playlistTrack(0))]);
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([unresolved(0, 'No release found')]);
    cancelWaitMock.mockResolvedValue();
    renderDialog();
    const section = await screen.findByRole('region', { name: 'Waiting for MusicBrainz' });

    fireEvent.click(within(section).getByRole('button', { name: 'Undo' }));

    await vi.waitFor(() => expect(cancelWaitMock).toHaveBeenCalledWith('spotify:track:track-0', 'secret-code'));
  });

  it('disables Add to MusicBrainz for a song without a Spotify track id', async () => {
    const section = await renderNotFound({ ...playlistTrack(0), trackKey: 'local:fingerprint', spotifyTrackId: null });

    const button = within(section).getByRole('button', { name: 'Add to MusicBrainz' }) as HTMLButtonElement;
    expect({ disabled: button.disabled, title: button.title }).toEqual({ disabled: true, title: 'Spotify has no album for this song' });
  });

  it('closes the Harmony tab and disables Add to MusicBrainz when Spotify has no album for the song', async () => {
    const tab = { close: vi.fn(), opener: {}, location: { href: 'about:blank' } };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    getTrack.mockResolvedValue({ id: 'track-0', name: 'Song 0', artists: [], album: { id: null, name: 'Album' }, duration_ms: 1000, external_ids: {} });
    const section = await renderNotFound(playlistTrack(0));

    fireEvent.click(within(section).getByRole('button', { name: 'Add to MusicBrainz' }));

    await vi.waitFor(() => expect(tab.close).toHaveBeenCalled());
    const button = within(section).getByRole('button', { name: 'Add to MusicBrainz' }) as HTMLButtonElement;
    expect({ disabled: button.disabled, title: button.title }).toEqual({ disabled: true, title: 'Spotify has no album for this song' });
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
    expect(onRequested).toHaveBeenCalledWith(2);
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

  it('announces that it is trying the busy songs again in a status region it keeps mounted', async () => {
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    const firstLookUp = Promise.withResolvers<ResolvedTrack[]>();
    resolveMock.mockReturnValueOnce(firstLookUp.promise).mockReturnValue(new Promise(() => {}));
    renderDialog();
    await screen.findByText('Looking up 0 of 1 song…');
    const status = screen.getByRole('status');
    const textWhileResolving = status.textContent;

    await act(async () => firstLookUp.resolve([busy(0)]));

    expect({
      textWhileResolving,
      sameRegion: screen.getByRole('status') === status,
      textAfter: status.textContent,
    }).toEqual({ textWhileResolving: '', sameRegion: true, textAfter: 'Some lookups were busy — trying them again…' });
  });

  it('shows Try again for songs still busy after trying them again by itself', async () => {
    vi.useFakeTimers();
    fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
    resolveMock.mockResolvedValue([busy(0)]);
    renderDialog();
    for (let round = 0; round < 10; round += 1) await act(() => vi.advanceTimersByTimeAsync(0));

    await act(() => vi.advanceTimersByTimeAsync(3000));
    for (let round = 0; round < 10; round += 1) await act(() => vi.advanceTimersByTimeAsync(0));

    expect({
      calls: resolveMock.mock.calls.length,
      tryAgain: (screen.getByRole('button', { name: 'Try again' }) as HTMLButtonElement).disabled,
      message: screen.queryByText('Some lookups were busy — trying them again…'),
    }).toEqual({ calls: 2, tryAgain: false, message: null });
  });

  it('disables Try again once the server refuses the access code', async () => {
    fetchTracksMock.mockResolvedValue(Array.from({ length: 7 }, (_, index) => playlistTrack(index)));
    resolveMock
      .mockResolvedValueOnce(Array.from({ length: 5 }, (_, index) => busy(index)))
      .mockRejectedValue(new SyncRequestError('The server no longer accepts your access code.', 401));
    renderDialog();

    await screen.findByRole('alert');

    expect((screen.getByRole('button', { name: 'Try again' }) as HTMLButtonElement).disabled).toBe(true);
  });

  describe('songs not found on the same album', () => {
    const onNightDrive = (position: number, overrides: Partial<PlaylistTrackSummary> = {}): PlaylistTrackSummary => ({
      ...playlistTrack(position),
      album: position === 1 ? ' night DRIVE ' : 'Night Drive',
      artists: ['The Artist'],
      ...overrides,
    });

    const renderAlbum = async (tracks: PlaylistTrackSummary[]) => {
      fetchTracksMock.mockResolvedValue(tracks);
      resolveMock.mockResolvedValue(tracks.map((track) => unresolved(track.position, 'No release found')));
      renderDialog();
      return screen.findByRole('group', { name: 'Night Drive' });
    };

    const harmonyTab = () => {
      const tab = { close: vi.fn(), opener: {}, location: { href: 'about:blank' } };
      return { tab, openSpy: vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window) };
    };

    it('shows the album with its artist, its songs and one Add to MusicBrainz button', async () => {
      const album = await renderAlbum([onNightDrive(0), onNightDrive(1)]);

      expect({
        artist: album.textContent?.includes('The Artist'),
        songs: album.textContent?.includes('Song 0') && album.textContent.includes('Song 1'),
        buttons: within(album).getAllByRole('button', { name: 'Add to MusicBrainz' }).length,
      }).toEqual({ artist: true, songs: true, buttons: 1 });
    });

    it('opens one Harmony tab and starts waiting for every song on the album', async () => {
      const { openSpy } = harmonyTab();
      getTrack.mockResolvedValue({ id: 'track-0', name: 'Song 0', artists: [], album: { id: 'album-x', name: 'Night Drive' }, duration_ms: 1000, external_ids: {} });
      startWaitMock.mockImplementation(async ({ position }) => waitOn(playlistTrack(position)));
      const album = await renderAlbum([onNightDrive(0), onNightDrive(1), onNightDrive(2)]);

      fireEvent.click(within(album).getByRole('button', { name: 'Add to MusicBrainz' }));

      const waiting = await screen.findByRole('region', { name: 'Waiting for MusicBrainz' });
      await vi.waitFor(() => expect(within(waiting).getAllByRole('button', { name: 'Undo' })).toHaveLength(3));
      expect({ tabs: openSpy.mock.calls.length, waits: startWaitMock.mock.calls.map(([body]) => body.position) }).toEqual({ tabs: 1, waits: [0, 1, 2] });
    });

    it('keeps a song whose wait failed in the album and shows why', async () => {
      harmonyTab();
      getTrack.mockResolvedValue({ id: 'track-0', name: 'Song 0', artists: [], album: { id: 'album-x', name: 'Night Drive' }, duration_ms: 1000, external_ids: {} });
      startWaitMock.mockImplementation(async ({ position }) => {
        if (position === 1) throw new Error('Song is not missing');
        return waitOn(playlistTrack(position));
      });
      await renderAlbum([onNightDrive(0), onNightDrive(1), onNightDrive(2)]);

      fireEvent.click(within(screen.getByRole('group', { name: 'Night Drive' })).getByRole('button', { name: 'Add to MusicBrainz' }));

      const notFound = await screen.findByRole('region', { name: 'Not found in Lidarr' });
      await vi.waitFor(() => expect(notFound.textContent).toContain('Song 1: Song is not missing'));
      expect({ notFound: notFound.textContent?.includes('Song 0'), waiting: screen.getByRole('region', { name: 'Waiting for MusicBrainz' }).textContent?.includes('Song 2') }).toEqual({
        notFound: false,
        waiting: true,
      });
    });

    it("announces a failed wait as an alert inside the album", async () => {
      harmonyTab();
      getTrack.mockResolvedValue({ id: 'track-0', name: 'Song 0', artists: [], album: { id: 'album-x', name: 'Night Drive' }, duration_ms: 1000, external_ids: {} });
      startWaitMock.mockRejectedValue(new Error('Song is not missing'));
      const album = await renderAlbum([onNightDrive(0), onNightDrive(1)]);

      fireEvent.click(within(album).getByRole('button', { name: 'Add to MusicBrainz' }));

      expect((await within(album).findByRole('alert')).textContent).toBe('Song 0: Song is not missing. Song 1: Song is not missing');
    });

    it("announces a failed wait as an alert for a song alone on its album", async () => {
      harmonyTab();
      getTrack.mockResolvedValue({ id: 'track-0', name: 'Song 0', artists: [], album: { id: 'album-x', name: 'Album 0' }, duration_ms: 1000, external_ids: {} });
      startWaitMock.mockRejectedValue(new Error('Song is not missing'));
      const section = await renderNotFound(playlistTrack(0));

      fireEvent.click(within(section).getByRole('button', { name: 'Add to MusicBrainz' }));

      expect((await within(section).findByRole('alert')).textContent).toBe('Song 0: Song is not missing');
    });

    it('disables Add to MusicBrainz for an album where no song has a Spotify track id', async () => {
      const album = await renderAlbum([
        onNightDrive(0, { spotifyTrackId: null, trackKey: 'local:zero' }),
        onNightDrive(1, { spotifyTrackId: null, trackKey: 'local:one' }),
      ]);

      const button = within(album).getByRole('button', { name: 'Add to MusicBrainz' }) as HTMLButtonElement;
      expect({ disabled: button.disabled, title: button.title }).toEqual({ disabled: true, title: 'Spotify has no album for these songs' });
    });

    it('shows no Add to MusicBrainz button without Harmony', async () => {
      fetchTracksMock.mockResolvedValue([onNightDrive(0), onNightDrive(1)]);
      resolveMock.mockResolvedValue([unresolved(0, 'No release found'), unresolved(1, 'No release found')]);
      render(
        <LidarrReviewDialog spotifyPlaylistId="playlist-1" playlistName="Road Trip" accessCode="secret-code" spotify={{ getTrack }} onClose={onClose} />,
      );

      const album = await screen.findByRole('group', { name: 'Night Drive' });

      expect(within(album).queryByRole('button', { name: 'Add to MusicBrainz' })).toBeNull();
    });
  });

  describe('keyboard and focus', () => {
    const submittingDialog = async (): Promise<void> => {
      fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
      resolveMock.mockResolvedValue([resolvedOn(0, 'album-a')]);
      submitMock.mockReturnValue(new Promise(() => {}));
      renderDialog();
      fireEvent.click(await screen.findByRole('button', { name: 'Request 1 release' }));
      await vi.waitFor(() => expect(submitMock).toHaveBeenCalled());
    };

    it('moves focus from the last control back to the first on Tab', async () => {
      fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
      resolveMock.mockResolvedValue([resolvedOn(0, 'album-a')]);
      renderDialog();
      const confirm = await screen.findByRole('button', { name: 'Request 1 release' });
      confirm.focus();

      fireEvent.keyDown(confirm, { key: 'Tab' });

      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
    });

    it('moves focus from the first control to the last on Shift+Tab', async () => {
      fetchTracksMock.mockResolvedValue([playlistTrack(0)]);
      resolveMock.mockResolvedValue([resolvedOn(0, 'album-a')]);
      renderDialog();
      const confirm = await screen.findByRole('button', { name: 'Request 1 release' });
      const close = screen.getByRole('button', { name: 'Close' });
      close.focus();

      fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });

      expect(document.activeElement).toBe(confirm);
    });

    it('gives focus back to the button that opened it when it closes', async () => {
      fetchTracksMock.mockResolvedValue([]);
      const opener = document.createElement('button');
      document.body.append(opener);
      opener.focus();
      const { unmount } = renderDialog();

      unmount();

      expect(document.activeElement).toBe(opener);
      opener.remove();
    });

    it('makes the rest of the page inert while open', async () => {
      fetchTracksMock.mockResolvedValue([]);
      const background = document.createElement('div');
      document.body.append(background);

      renderDialog();

      expect(background.hasAttribute('inert')).toBe(true);
      background.remove();
    });

    it('makes the page usable again once it closes', async () => {
      fetchTracksMock.mockResolvedValue([]);
      const background = document.createElement('div');
      document.body.append(background);
      const { unmount } = renderDialog();

      unmount();

      expect(background.hasAttribute('inert')).toBe(false);
      background.remove();
    });

    it('ignores Escape while the request is being sent', async () => {
      await submittingDialog();

      fireEvent.keyDown(document, { key: 'Escape' });

      expect(onClose).not.toHaveBeenCalled();
    });

    it('ignores a click on the backdrop while the request is being sent', async () => {
      await submittingDialog();

      fireEvent.click(screen.getByTestId('lidarr-review-backdrop'));

      expect(onClose).not.toHaveBeenCalled();
    });

    it('closes on a click on the backdrop', async () => {
      fetchTracksMock.mockResolvedValue([]);
      renderDialog();

      fireEvent.click(screen.getByTestId('lidarr-review-backdrop'));

      expect(onClose).toHaveBeenCalled();
    });

    it('disables Cancel and Close while the request is being sent', async () => {
      await submittingDialog();

      expect({
        cancel: (screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled,
        close: (screen.getByRole('button', { name: 'Close' }) as HTMLButtonElement).disabled,
      }).toEqual({ cancel: true, close: true });
    });
  });

  describe('finding a release myself', () => {
    const irateTrack = (position: number, title: string): PlaylistTrackSummary => ({
      ...playlistTrack(position),
      title,
      artists: ['Irate (NYC)'],
      album: '1134',
    });

    const irateRelease: LidarrReleaseSummary = {
      foreignAlbumId: 'irate-1134',
      albumTitle: '11:34',
      artistName: 'Irate',
      artistDisambiguation: 'US hardcore band, NYC',
      releaseType: 'Album',
      year: 2019,
      inLidarr: false,
    };

    const chosenOn = (position: number, overrides: Partial<NonNullable<ResolvedTrack['release']>> = {}): ResolvedTrack =>
      resolvedOn(position, 'irate-1134', { albumTitle: '11:34', artistName: 'Irate', ...overrides });

    const renderIrateNotFound = async (tracks: PlaylistTrackSummary[]): Promise<void> => {
      fetchTracksMock.mockResolvedValue(tracks);
      resolveMock.mockImplementation(async ({ positions, foreignAlbumId }) =>
        foreignAlbumId === undefined ? positions.map((position) => unresolved(position, 'No release found')) : positions.map((position) => chosenOn(position)),
      );
      renderDialog();
      await screen.findByRole('region', { name: 'Not found in Lidarr' });
    };

    const found = (matches: LidarrReleaseSummary[], otherReleases: LidarrReleaseSummary[] = [], musicBrainzUnavailable: boolean = false): ReleaseLookup => ({
      matches,
      otherReleases,
      musicBrainzUnavailable,
    });

    const steadyHands: LidarrReleaseSummary = {
      foreignAlbumId: 'irate-steady-hands',
      albumTitle: 'Steady Hands',
      artistName: 'Irate',
      artistDisambiguation: 'US hardcore band, NYC',
      releaseType: 'EP',
      year: 2022,
      inLidarr: false,
    };

    const artistBox = (): HTMLInputElement => screen.getByRole('searchbox', { name: 'Artist' }) as HTMLInputElement;
    const releaseBox = (): HTMLInputElement => screen.getByRole('searchbox', { name: 'Release' }) as HTMLInputElement;
    const searchPanel = (): HTMLElement => screen.getByRole('group', { name: 'Find the release for Burning Bridges' });
    const announced = (): string[] => screen.getAllByRole('status').map((status) => status.textContent ?? '').filter((text) => text !== '');

    const searchFor = async (lookup: ReleaseLookup, artist: string, release: string): Promise<void> => {
      lookupReleasesMock.mockResolvedValue(lookup);
      fireEvent.click(screen.getByRole('button', { name: 'Find it myself' }));
      fireEvent.change(artistBox(), { target: { value: artist } });
      fireEvent.change(releaseBox(), { target: { value: release } });
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      await vi.waitFor(() => expect(lookupReleasesMock).toHaveBeenCalled());
    };

    it('fills the artist in without its qualifier and the release with the album', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);

      fireEvent.click(screen.getByRole('button', { name: 'Find it myself' }));

      expect({ artist: artistBox().value, release: releaseBox().value }).toEqual({ artist: 'Irate', release: '1134' });
    });

    it('fills the release in with the song title when the song has no album', async () => {
      await renderIrateNotFound([{ ...irateTrack(0, 'Burning Bridges'), album: '' }]);

      fireEvent.click(screen.getByRole('button', { name: 'Find it myself' }));

      expect(releaseBox().value).toBe('Burning Bridges');
    });

    it('moves focus to the artist box when it opens', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);

      fireEvent.click(screen.getByRole('button', { name: 'Find it myself' }));

      expect(document.activeElement).toBe(artistBox());
    });

    it('searches by the trimmed artist and release when the form is submitted from the release box, as Enter does', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);
      lookupReleasesMock.mockResolvedValue(found([irateRelease]));
      fireEvent.click(screen.getByRole('button', { name: 'Find it myself' }));
      fireEvent.change(releaseBox(), { target: { value: ' 11:34 ' } });

      fireEvent.submit(releaseBox());

      await vi.waitFor(() => expect(lookupReleasesMock).toHaveBeenCalledWith({ artist: 'Irate', release: '11:34' }, 'secret-code', expect.any(AbortSignal)));
    });

    it('searches when the form is submitted from the artist box, as Enter does', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);
      lookupReleasesMock.mockResolvedValue(found([irateRelease]));
      fireEvent.click(screen.getByRole('button', { name: 'Find it myself' }));

      fireEvent.submit(artistBox());

      await vi.waitFor(() => expect(lookupReleasesMock).toHaveBeenCalledWith({ artist: 'Irate', release: '1134' }, 'secret-code', expect.any(AbortSignal)));
    });

    it('does not search without an artist', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);
      fireEvent.click(screen.getByRole('button', { name: 'Find it myself' }));
      fireEvent.change(artistBox(), { target: { value: '  ' } });

      fireEvent.submit(releaseBox());

      expect({ searched: lookupReleasesMock.mock.calls.length, disabled: (screen.getByRole('button', { name: 'Search' }) as HTMLButtonElement).disabled }).toEqual({
        searched: 0,
        disabled: true,
      });
    });

    it('lists the matches and then the artist\'s other releases, and announces how many there are', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);

      await searchFor(found([irateRelease], [steadyHands]), 'Irate', '1134');

      const lists = await screen.findAllByRole('list', { name: /^(Matches|Other releases by Irate)$/ });
      expect({
        lists: lists.map((list) => [list.getAttribute('aria-label'), list.textContent]),
        status: announced(),
      }).toEqual({
        lists: [
          ['Matches', '11:34Irate · US hardcore band, NYC2019 · AlbumPick'],
          ['Other releases by Irate', 'Steady HandsIrate · US hardcore band, NYC2022 · EPPick'],
        ],
        status: ['1 match and 1 other release found.'],
      });
    });

    it('says the release is not on MusicBrainz yet and offers Add to MusicBrainz when nothing matches', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);

      await searchFor(found([], [steadyHands]), 'In Her Own Words', 'Serotonin');

      await vi.waitFor(() => expect(announced()).toEqual(['No "Serotonin" by In Her Own Words on MusicBrainz yet. 1 other release found.']));
      expect(within(searchPanel()).getByRole('button', { name: 'Add to MusicBrainz' })).toBeTruthy();
    });

    it('says nothing was found anywhere and offers Add to MusicBrainz when the artist has no releases', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);

      await searchFor(found([]), 'These Streets', 'Unfinished Business');

      await vi.waitFor(() => expect(announced()).toEqual(['Nothing found for These Streets on MusicBrainz or Lidarr.']));
      expect(within(searchPanel()).getByRole('button', { name: 'Add to MusicBrainz' })).toBeTruthy();
    });

    it('offers no Add to MusicBrainz in the search when something matches', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);

      await searchFor(found([irateRelease]), 'Irate', '1134');

      await screen.findByRole('list', { name: 'Matches' });
      expect(within(searchPanel()).queryByRole('button', { name: 'Add to MusicBrainz' })).toBeNull();
    });

    it('opens Harmony and starts waiting from the search\'s Add to MusicBrainz, as the album\'s button does', async () => {
      const tab = { close: vi.fn(), opener: {}, location: { href: 'about:blank' } };
      vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
      getTrack.mockResolvedValue({ id: 'track-0', name: 'Burning Bridges', artists: [], album: { id: 'album-x', name: '1134' }, duration_ms: 1000, external_ids: {} });
      startWaitMock.mockResolvedValue(waitOn(irateTrack(0, 'Burning Bridges')));
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);
      await searchFor(found([]), 'Irate', '1134');

      fireEvent.click(await within(searchPanel()).findByRole('button', { name: 'Add to MusicBrainz' }));

      expect(await screen.findByRole('region', { name: 'Waiting for MusicBrainz' })).toBeTruthy();
      expect({ href: tab.location.href, wait: startWaitMock.mock.calls[0][0] }).toEqual({
        href: `${HARMONY_URL}/release?url=${encodeURIComponent('https://open.spotify.com/album/album-x')}`,
        wait: { spotifyPlaylistId: 'playlist-1', position: 0, mode: 'full-release' },
      });
    });

    it('offers no Add to MusicBrainz in the search without Harmony', async () => {
      fetchTracksMock.mockResolvedValue([irateTrack(0, 'Burning Bridges')]);
      resolveMock.mockResolvedValue([unresolved(0, 'No release found')]);
      render(<LidarrReviewDialog spotifyPlaylistId="playlist-1" playlistName="Road Trip" accessCode="secret-code" spotify={{ getTrack }} onClose={onClose} />);
      await screen.findByRole('region', { name: 'Not found in Lidarr' });

      await searchFor(found([]), 'Irate', '1134');

      await vi.waitFor(() => expect(announced()).toEqual(['Nothing found for Irate on MusicBrainz or Lidarr.']));
      expect(screen.queryByRole('button', { name: 'Add to MusicBrainz' })).toBeNull();
    });

    it('offers no Add to MusicBrainz in the search for a song without a Spotify track id', async () => {
      await renderIrateNotFound([{ ...irateTrack(0, 'Burning Bridges'), spotifyTrackId: null }]);

      await searchFor(found([]), 'Irate', '1134');

      await vi.waitFor(() => expect(announced()).toEqual(['Nothing found for Irate on MusicBrainz or Lidarr.']));
      expect(within(searchPanel()).queryByRole('button', { name: 'Add to MusicBrainz' })).toBeNull();
    });

    it('says when MusicBrainz was busy and only Lidarr\'s results are shown', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);

      await searchFor(found([irateRelease], [], true), 'Irate', '1134');

      await vi.waitFor(() => expect(announced()).toEqual(['1 match found. MusicBrainz is busy, showing Lidarr results only.']));
    });

    it('does not claim the release is missing from MusicBrainz when MusicBrainz was busy', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);

      await searchFor(found([], [], true), 'These Streets', 'Unfinished Business');

      await vi.waitFor(() =>
        expect(announced()).toEqual(['No "Unfinished Business" by These Streets found in Lidarr. MusicBrainz is busy, showing Lidarr results only.']),
      );
    });

    it('offers no Add to MusicBrainz when MusicBrainz was busy', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);

      await searchFor(found([], [], true), 'These Streets', 'Unfinished Business');

      await vi.waitFor(() => expect(announced().join(' ')).toContain('MusicBrainz is busy'));
      expect(within(searchPanel()).queryByRole('button', { name: 'Add to MusicBrainz' })).toBeNull();
    });

    it('asks to try again when MusicBrainz was busy and the release box is empty', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);

      await searchFor(found([], [], true), 'Irate', '');

      await vi.waitFor(() => expect(announced()).toEqual(['MusicBrainz is busy, try again in a moment.']));
    });

    it('lists only the artist\'s releases when the release box is empty', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);

      await searchFor(found([], [steadyHands]), 'Irate', '');

      await vi.waitFor(() => expect(announced()).toEqual(['1 other release found.']));
      expect({
        asked: lookupReleasesMock.mock.calls[0][0],
        matches: screen.queryByRole('list', { name: 'Matches' }),
        addButton: within(searchPanel()).queryByRole('button', { name: 'Add to MusicBrainz' }),
      }).toEqual({ asked: { artist: 'Irate', release: '' }, matches: null, addButton: null });
    });

    it('announces a failed search as an alert', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);
      lookupReleasesMock.mockRejectedValue(new Error('Lidarr search failed: Lidarr could not be reached'));
      fireEvent.click(screen.getByRole('button', { name: 'Find it myself' }));

      fireEvent.click(screen.getByRole('button', { name: 'Search' }));

      expect((await screen.findByRole('alert')).textContent).toBe('Lidarr search failed: Lidarr could not be reached');
    });

    it('puts the songs on a release picked from the artist\'s other releases', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);
      await searchFor(found([], [steadyHands]), 'Irate', '1134');

      fireEvent.click(await screen.findByRole('button', { name: 'Pick Steady Hands by Irate' }));

      await vi.waitFor(() =>
        expect(resolveMock.mock.calls.at(-1)?.[0]).toEqual({ spotifyPlaylistId: 'playlist-1', positions: [0], mode: 'full-release', foreignAlbumId: 'irate-steady-hands' }),
      );
    });

    it('turns a not-found song into a ticked release row when a result is picked', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);
      lookupReleasesMock.mockResolvedValue(found([irateRelease]));
      fireEvent.click(screen.getByRole('button', { name: 'Find it myself' }));
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));

      fireEvent.click(await screen.findByRole('button', { name: 'Pick 11:34 by Irate' }));

      const checkbox = (await screen.findByRole('checkbox', { name: 'Request 11:34' })) as HTMLInputElement;
      expect({ ticked: checkbox.checked, notFound: screen.queryByRole('region', { name: 'Not found in Lidarr' }) }).toEqual({
        ticked: true,
        notFound: null,
      });
    });

    it('puts every song of an album group on the picked release', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges'), irateTrack(1, 'Last Chance')]);
      lookupReleasesMock.mockResolvedValue(found([irateRelease]));
      fireEvent.click(screen.getByRole('button', { name: 'Find it myself' }));
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));

      fireEvent.click(await screen.findByRole('button', { name: 'Pick 11:34 by Irate' }));

      const row = await screen.findByRole('group', { name: '11:34' });
      expect({
        asked: resolveMock.mock.calls.at(-1)?.[0],
        songs: within(row).getAllByRole('listitem').map((item) => item.textContent),
      }).toEqual({
        asked: { spotifyPlaylistId: 'playlist-1', positions: [0, 1], mode: 'full-release', foreignAlbumId: 'irate-1134' },
        songs: ['Burning Bridges — Irate (NYC)', 'Last Chance — Irate (NYC)'],
      });
    });

    it('replaces the release of a found row with the one picked', async () => {
      fetchTracksMock.mockResolvedValue([irateTrack(0, 'Burning Bridges')]);
      resolveMock.mockImplementation(async ({ positions, foreignAlbumId }) =>
        positions.map((position) => (foreignAlbumId === undefined ? resolvedOn(position, 'wrong-album') : chosenOn(position))),
      );
      lookupReleasesMock.mockResolvedValue(found([irateRelease]));
      renderDialog();
      fireEvent.click(await screen.findByRole('button', { name: 'Wrong release? Choose another instead of Title wrong-album' }));
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));

      fireEvent.click(await screen.findByRole('button', { name: 'Pick 11:34 by Irate' }));

      await screen.findByRole('group', { name: '11:34' });
      expect(screen.queryByRole('group', { name: 'Title wrong-album' })).toBeNull();
    });

    it('offers no Add to MusicBrainz in a release row\'s search', async () => {
      fetchTracksMock.mockResolvedValue([irateTrack(0, 'Burning Bridges')]);
      resolveMock.mockResolvedValue([resolvedOn(0, 'wrong-album')]);
      lookupReleasesMock.mockResolvedValue(found([]));
      renderDialog();
      fireEvent.click(await screen.findByRole('button', { name: 'Wrong release? Choose another instead of Title wrong-album' }));

      fireEvent.click(screen.getByRole('button', { name: 'Search' }));

      await vi.waitFor(() => expect(announced()).toEqual(['Nothing found for Irate on MusicBrainz or Lidarr.']));
      expect(screen.queryByRole('button', { name: 'Add to MusicBrainz' })).toBeNull();
    });

    it('blocks a picked release whose artist clashes with a library artist', async () => {
      const blockedReason = 'Lidarr already has a different artist called "Irate"; adding another would block its imports';
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);
      resolveMock.mockImplementation(async ({ positions }) => positions.map((position) => chosenOn(position, { blockedReason })));
      lookupReleasesMock.mockResolvedValue(found([irateRelease]));
      fireEvent.click(screen.getByRole('button', { name: 'Find it myself' }));
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));

      fireEvent.click(await screen.findByRole('button', { name: 'Pick 11:34 by Irate' }));

      const checkbox = (await screen.findByRole('checkbox', { name: 'Request 11:34' })) as HTMLInputElement;
      expect({ ticked: checkbox.checked, disabled: checkbox.disabled, reason: screen.getByText(blockedReason) !== null }).toEqual({
        ticked: false,
        disabled: true,
        reason: true,
      });
    });

    it('shows why a pick was refused when Lidarr does not have the release yet, and keeps the song not found', async () => {
      const notYet = "Lidarr doesn't have this release yet — try again later, or it may still be syncing from MusicBrainz";
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);
      resolveMock.mockImplementation(async ({ positions }) => positions.map((position) => ({ ...unresolved(position, notYet), errorKind: 'permanent' as const })));
      lookupReleasesMock.mockResolvedValue(found([], [steadyHands]));
      fireEvent.click(screen.getByRole('button', { name: 'Find it myself' }));
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));

      fireEvent.click(await screen.findByRole('button', { name: 'Pick Steady Hands by Irate' }));

      expect({
        alert: (await within(searchPanel()).findByRole('alert')).textContent,
        notFound: screen.getByRole('region', { name: 'Not found in Lidarr' }) !== null,
      }).toEqual({ alert: notYet, notFound: true });
    });

    const deferredPick = (): { promise: Promise<ResolvedTrack[]>; finish: (tracks: ResolvedTrack[]) => void } => {
      let finish: (tracks: ResolvedTrack[]) => void = () => undefined;
      const promise = new Promise<ResolvedTrack[]>((resolve) => {
        finish = resolve;
      });
      return { promise, finish };
    };

    it('moves focus to the picked release\'s checkbox', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);
      lookupReleasesMock.mockResolvedValue(found([irateRelease]));
      fireEvent.click(screen.getByRole('button', { name: 'Find it myself' }));
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));

      fireEvent.click(await screen.findByRole('button', { name: 'Pick 11:34 by Irate' }));

      const checkbox = await screen.findByRole('checkbox', { name: 'Request 11:34' });
      await vi.waitFor(() => expect(document.activeElement).toBe(checkbox));
    });

    it('moves focus to the picked release\'s row when it cannot be ticked', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);
      resolveMock.mockImplementation(async ({ positions }) => positions.map((position) => chosenOn(position, { blockedReason: 'Blocked' })));
      lookupReleasesMock.mockResolvedValue(found([irateRelease]));
      fireEvent.click(screen.getByRole('button', { name: 'Find it myself' }));
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));

      fireEvent.click(await screen.findByRole('button', { name: 'Pick 11:34 by Irate' }));

      const row = await screen.findByRole('group', { name: '11:34' });
      await vi.waitFor(() => expect(document.activeElement).toBe(row));
    });

    it('keeps the request button disabled while a pick is being resolved', async () => {
      fetchTracksMock.mockResolvedValue([playlistTrack(0), irateTrack(1, 'Burning Bridges')]);
      const pick = deferredPick();
      resolveMock.mockImplementation(async ({ positions, foreignAlbumId }) =>
        foreignAlbumId !== undefined ? pick.promise : positions.map((position) => (position === 0 ? resolvedOn(0, 'found-album') : unresolved(position, 'No release found'))),
      );
      lookupReleasesMock.mockResolvedValue(found([irateRelease]));
      renderDialog();
      fireEvent.click(await screen.findByRole('button', { name: 'Find it myself' }));
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));

      fireEvent.click(await screen.findByRole('button', { name: 'Pick 11:34 by Irate' }));

      const requestButton = (await screen.findByRole('button', { name: 'Request 1 release' })) as HTMLButtonElement;
      await vi.waitFor(() => expect(requestButton.disabled).toBe(true));
      await act(async () => pick.finish([chosenOn(1)]));
      expect((screen.getByRole('button', { name: 'Request 2 releases' }) as HTMLButtonElement).disabled).toBe(false);
    });

    it('enables the request button again once the review reloads with a new code during a pick', async () => {
      fetchTracksMock.mockResolvedValue([playlistTrack(0), irateTrack(1, 'Burning Bridges')]);
      resolveMock.mockImplementation(async ({ positions, foreignAlbumId }, _accessCode, signal) =>
        foreignAlbumId !== undefined
          ? new Promise<ResolvedTrack[]>((_, reject) => signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError'))))
          : positions.map((position) => (position === 0 ? resolvedOn(0, 'found-album') : unresolved(position, 'No release found'))),
      );
      lookupReleasesMock.mockResolvedValue(found([irateRelease]));
      const dialogWith = (accessCode: string) => (
        <LidarrReviewDialog spotifyPlaylistId="playlist-1" playlistName="Road Trip" accessCode={accessCode} spotify={{ getTrack }} onClose={onClose} />
      );
      const { rerender } = render(dialogWith('secret-code'));
      fireEvent.click(await screen.findByRole('button', { name: 'Find it myself' }));
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Pick 11:34 by Irate' }));
      await vi.waitFor(() => expect((screen.getByRole('button', { name: 'Request 1 release' }) as HTMLButtonElement).disabled).toBe(true));

      rerender(dialogWith('new-code'));

      await vi.waitFor(() => expect((screen.getByRole('button', { name: 'Request 1 release' }) as HTMLButtonElement).disabled).toBe(false));
    });

    it('leaves a search opened while an earlier pick was resolving open when that pick finishes', async () => {
      fetchTracksMock.mockResolvedValue([irateTrack(0, 'Burning Bridges'), playlistTrack(1)]);
      const pick = deferredPick();
      resolveMock.mockImplementation(async ({ positions, foreignAlbumId }) =>
        foreignAlbumId !== undefined ? pick.promise : positions.map((position) => unresolved(position, 'No release found')),
      );
      lookupReleasesMock.mockResolvedValue(found([irateRelease]));
      renderDialog();
      await screen.findByRole('region', { name: 'Not found in Lidarr' });
      fireEvent.click(screen.getAllByRole('button', { name: 'Find it myself' })[0]);
      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Pick 11:34 by Irate' }));
      fireEvent.click(screen.getAllByRole('button', { name: 'Find it myself' })[1]);
      const laterSearch = screen.getByRole('searchbox', { name: 'Artist' });

      await act(async () => pick.finish([chosenOn(0)]));

      expect({ search: screen.queryByRole('searchbox', { name: 'Artist' }), row: screen.queryByRole('group', { name: '11:34' }) !== null }).toEqual({
        search: laterSearch,
        row: true,
      });
    });

    it('closes the search on Cancel and leaves the row as it was', async () => {
      await renderIrateNotFound([irateTrack(0, 'Burning Bridges')]);
      const trigger = screen.getByRole('button', { name: 'Find it myself' });
      fireEvent.click(trigger);
      const region = screen.getByRole('region', { name: 'Not found in Lidarr' });

      fireEvent.click(within(region).getByRole('button', { name: 'Cancel' }));

      expect({
        search: screen.queryByRole('searchbox', { name: 'Artist' }),
        focused: document.activeElement === trigger,
        song: within(region).getByText('Burning Bridges') !== null,
        resolves: resolveMock.mock.calls.length,
      }).toEqual({ search: null, focused: true, song: true, resolves: 1 });
    });
  });
});

