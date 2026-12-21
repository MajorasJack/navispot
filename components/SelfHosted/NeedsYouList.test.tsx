import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NeedsYouList } from './NeedsYouList';
import { HARMONY_TAB_BLOCKED } from './useLidarrReview';
import { cancelWait, stopRequest, tryDifferentDownload } from '@/lib/self-hosted/lidarr-client';
import { WAIT_LIFETIME_MS, type AttentionAction, type AttentionRequest, type ListedWait } from '@/lib/self-hosted/sync/types';

vi.mock('@/lib/self-hosted/lidarr-client', () => ({
  cancelWait: vi.fn(),
  stopRequest: vi.fn(),
  tryDifferentDownload: vi.fn(),
}));

const cancelWaitMock = vi.mocked(cancelWait);
const stopRequestMock = vi.mocked(stopRequest);
const tryDifferentDownloadMock = vi.mocked(tryDifferentDownload);
const getTrack = vi.fn();
const refresh = vi.fn();

const DAY_MS = 86_400_000;
const NOW = Date.parse('2026-12-21T12:00:00.000Z');
const HARMONY_URL = 'https://harmony.example.test';
const LIDARR_URL = 'http://lidarr.example.test';
const IMPORT_HINT =
  'After importing, NaviSpot picks it up on its next check. If you remove the download in Lidarr instead, NaviSpot tries again later.';

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

let spotifyPlaylistId: string;
let accessCode: string;

const buildWait = (startedAt: string = new Date(NOW).toISOString()): ListedWait => ({
  trackKey: `spotify:track:${randomText('track')}`,
  mode: 'full-release',
  startedAt,
  nextCheckAt: new Date(NOW + 3_600_000).toISOString(),
  checks: 0,
  lastError: null,
  tracks: [
    { spotifyPlaylistId, position: 0, title: randomText('title'), artists: [randomText('artist'), randomText('artist')], spotifyTrackId: randomText('track') },
  ],
});

const buildRequest = (overrides: Partial<AttentionRequest> = {}): AttentionRequest => ({
  id: Math.floor(Math.random() * 10_000) + 1,
  albumTitle: randomText('album'),
  artistName: randomText('artist'),
  attentionReason: randomText('reason'),
  actions: ['different-download', 'import-by-hand'],
  lastError: null,
  spotifyPlaylistIds: [spotifyPlaylistId],
  spotifyTrackId: randomText('track'),
  ...overrides,
});

const ALL_ACTIONS: AttentionAction[] = ['different-download', 'import-by-hand', 'add-to-musicbrainz'];

const renderList = (
  { waits = [], requests = [] }: { waits?: ListedWait[]; requests?: AttentionRequest[] },
  harmonyUrl: string | null = HARMONY_URL,
) =>
  render(
    <NeedsYouList
      waits={waits}
      requests={requests}
      spotifyPlaylistIds={[spotifyPlaylistId]}
      accessCode={accessCode}
      harmonyUrl={harmonyUrl}
      lidarrUrl={LIDARR_URL}
      onChanged={refresh}
      spotify={{ getTrack }}
    />,
  );

const entryFor = (text: string): HTMLElement => screen.getByText(text).closest('li') as HTMLElement;

describe('NeedsYouList', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    spotifyPlaylistId = randomText('playlist');
    accessCode = randomText('code');
    refresh.mockReset().mockResolvedValue(undefined);
    getTrack.mockReset();
    cancelWaitMock.mockReset();
    stopRequestMock.mockReset();
    tryDifferentDownloadMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows nothing when nothing needs the user for the selected playlists', () => {
    const otherPlaylistId = randomText('playlist');
    const { container } = renderList({
      requests: [buildRequest({ spotifyPlaylistIds: [otherPlaylistId] })],
      waits: [{ ...buildWait(), tracks: [{ ...buildWait().tracks[0], spotifyPlaylistId: otherPlaylistId }] }],
    });

    expect(container.innerHTML).toBe('');
  });

  it('shows a waiting song with its title and artists', () => {
    const wait = buildWait();

    renderList({ waits: [wait] });

    expect(within(entryFor(wait.tracks[0].title)).getByText(wait.tracks[0].artists.join(', '))).toBeTruthy();
  });

  it('counts the days left down from 30 days after the wait started', () => {
    const wait = buildWait(new Date(NOW - 10 * DAY_MS - 3_600_000).toISOString());

    renderList({ waits: [wait] });

    expect(within(entryFor(wait.tracks[0].title)).getByText('Waiting for MusicBrainz · 20 days left')).toBeTruthy();
  });

  it('shows the last day left in the singular', () => {
    const wait = buildWait(new Date(NOW - WAIT_LIFETIME_MS + 3_600_000).toISOString());

    renderList({ waits: [wait] });

    expect(within(entryFor(wait.tracks[0].title)).getByText('Waiting for MusicBrainz · 1 day left')).toBeTruthy();
  });

  it('cancels a wait on Undo and refreshes', async () => {
    const wait = buildWait();
    cancelWaitMock.mockResolvedValue();
    renderList({ waits: [wait] });

    fireEvent.click(within(entryFor(wait.tracks[0].title)).getByRole('button', { name: 'Undo' }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(cancelWaitMock).toHaveBeenCalledWith(wait.trackKey, accessCode);
  });

  it('shows a request with its album, artist and Lidarr reason', () => {
    const request = buildRequest();

    renderList({ requests: [request] });

    const entry = entryFor(request.albumTitle);
    expect([within(entry).getByText(request.artistName), within(entry).getByText(request.attentionReason as string)]).toHaveLength(2);
  });

  it('shows the last error of a request', () => {
    const request = buildRequest({ lastError: randomText('error') });

    renderList({ requests: [request] });

    expect(within(entryFor(request.albumTitle)).getByText(request.lastError as string)).toBeTruthy();
  });

  it('tries a different download and refreshes', async () => {
    const request = buildRequest();
    tryDifferentDownloadMock.mockResolvedValue({} as never);
    renderList({ requests: [request] });

    fireEvent.click(within(entryFor(request.albumTitle)).getByRole('button', { name: 'Try a different download' }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(tryDifferentDownloadMock).toHaveBeenCalledWith(request.id, accessCode);
  });

  it('stops a request and refreshes', async () => {
    const request = buildRequest();
    stopRequestMock.mockResolvedValue({} as never);
    renderList({ requests: [request] });

    fireEvent.click(within(entryFor(request.albumTitle)).getByRole('button', { name: 'Stop' }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(stopRequestMock).toHaveBeenCalledWith(request.id, accessCode);
  });

  it('shows the error of an action that fails', async () => {
    const request = buildRequest();
    const message = randomText('error');
    tryDifferentDownloadMock.mockRejectedValue(new Error(message));
    renderList({ requests: [request] });

    fireEvent.click(within(entryFor(request.albumTitle)).getByRole('button', { name: 'Try a different download' }));

    expect(await within(entryFor(request.albumTitle)).findByText(message)).toBeTruthy();
  });

  it('disables the buttons of a request while its action runs', async () => {
    const request = buildRequest();
    tryDifferentDownloadMock.mockReturnValue(new Promise(() => {}));
    renderList({ requests: [request] });
    const entry = entryFor(request.albumTitle);

    fireEvent.click(within(entry).getByRole('button', { name: 'Try a different download' }));

    await waitFor(() =>
      expect(within(entry).getAllByRole('button').map((button) => (button as HTMLButtonElement).disabled)).toEqual([true, true]),
    );
  });

  it('links Import by hand to Lidarr\'s queue with the hint', () => {
    const request = buildRequest();

    renderList({ requests: [request] });

    const entry = entryFor(request.albumTitle);
    expect({
      href: within(entry).getByRole('link', { name: 'Import by hand in Lidarr' }).getAttribute('href'),
      hint: within(entry).queryByText(IMPORT_HINT) !== null,
    }).toEqual({ href: `${LIDARR_URL}/activity/queue`, hint: true });
  });

  it('shows only the buttons the request offers', () => {
    const request = buildRequest({ actions: ['import-by-hand'] });

    renderList({ requests: [request] });

    expect(within(entryFor(request.albumTitle)).getAllByRole('button').map((button) => button.textContent)).toEqual(['Stop']);
  });

  it('opens Harmony for the request\'s song on Add to MusicBrainz and refreshes', async () => {
    const request = buildRequest({ actions: ALL_ACTIONS });
    const tab = { close: vi.fn(), opener: {}, location: { href: 'about:blank' } };
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    const spotifyAlbumId = randomText('album');
    getTrack.mockResolvedValue({ album: { id: spotifyAlbumId } });
    renderList({ requests: [request] });

    fireEvent.click(within(entryFor(request.albumTitle)).getByRole('button', { name: 'Add to MusicBrainz' }));

    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect({ opened: openSpy.mock.calls[0], track: getTrack.mock.calls[0][0], href: tab.location.href, opener: tab.opener }).toEqual({
      opened: ['about:blank', '_blank'],
      track: request.spotifyTrackId,
      href: `${HARMONY_URL}/release?url=${encodeURIComponent(`https://open.spotify.com/album/${spotifyAlbumId}`)}`,
      opener: null,
    });
  });

  it('closes the tab and shows why when Spotify has no album for the song', async () => {
    const request = buildRequest({ actions: ALL_ACTIONS });
    const tab = { close: vi.fn(), opener: {}, location: { href: 'about:blank' } };
    vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
    getTrack.mockResolvedValue({ album: { id: null } });
    renderList({ requests: [request] });

    fireEvent.click(within(entryFor(request.albumTitle)).getByRole('button', { name: 'Add to MusicBrainz' }));

    expect(await within(entryFor(request.albumTitle)).findByText('Spotify has no album for this song')).toBeTruthy();
    expect(tab.close).toHaveBeenCalled();
  });

  it('shows that the browser blocked the Harmony tab', async () => {
    const request = buildRequest({ actions: ALL_ACTIONS });
    vi.spyOn(window, 'open').mockReturnValue(null);
    renderList({ requests: [request] });

    fireEvent.click(within(entryFor(request.albumTitle)).getByRole('button', { name: 'Add to MusicBrainz' }));

    expect(await within(entryFor(request.albumTitle)).findByText(HARMONY_TAB_BLOCKED)).toBeTruthy();
  });

  it('offers no Add to MusicBrainz without a Harmony URL', () => {
    const request = buildRequest({ actions: ALL_ACTIONS });

    renderList({ requests: [request] }, null);

    expect(within(entryFor(request.albumTitle)).queryByRole('button', { name: 'Add to MusicBrainz' })).toBeNull();
  });

  it('offers no Add to MusicBrainz for a request without a Spotify track', () => {
    const request = buildRequest({ actions: ALL_ACTIONS, spotifyTrackId: null });

    renderList({ requests: [request] });

    expect(within(entryFor(request.albumTitle)).queryByRole('button', { name: 'Add to MusicBrainz' })).toBeNull();
  });
});
