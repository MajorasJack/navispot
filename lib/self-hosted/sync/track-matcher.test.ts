import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NavidromeApiClient } from '@/lib/navidrome/client';
import type { TrackMatch } from '@/types/matching';
import { matchTracks } from '@/lib/matching/orchestrator';
import type { StoredTrack } from './playlist-store';
import { matchStoredTracks, snapshotTrackToSpotifyTrack, verifyMatchedSongs } from './track-matcher';

vi.mock('@/lib/matching/orchestrator', () => ({
  matchTracks: vi.fn(),
  defaultMatchingOptions: { enableISRC: true },
}));

const makeTrack = (position: number, overrides: Partial<StoredTrack> = {}): StoredTrack => ({
  position,
  trackKey: `key-${position}`,
  spotifyTrackId: `spotify-${position}`,
  title: `Title ${position}`,
  artists: ['Artist'],
  album: 'Album',
  durationMs: 200000,
  isrc: null,
  state: 'wanted',
  navidromeSongId: null,
  lastMatchedAt: null,
  ...overrides,
});

const makeMatch = (overrides: Partial<TrackMatch>): TrackMatch =>
  ({ status: 'unmatched', matchStrategy: 'none', matchScore: 0, ...overrides }) as TrackMatch;

const client = {} as NavidromeApiClient;
const signal = new AbortController().signal;

describe('matchStoredTracks', () => {
  beforeEach(() => {
    vi.mocked(matchTracks).mockReset();
  });

  it('maps a matched result to its Navidrome song id', async () => {
    vi.mocked(matchTracks).mockResolvedValue([makeMatch({ status: 'matched', navidromeSong: { id: 'song-1' } as TrackMatch['navidromeSong'] })]);

    await expect(matchStoredTracks(client, [makeTrack(0)], signal)).resolves.toEqual([
      { position: 0, kind: 'matched', navidromeSongId: 'song-1' },
    ]);
  });

  it('maps an unmatched result to not-found', async () => {
    vi.mocked(matchTracks).mockResolvedValue([makeMatch({ status: 'unmatched' })]);

    await expect(matchStoredTracks(client, [makeTrack(0)], signal)).resolves.toEqual([{ position: 0, kind: 'not-found' }]);
  });

  it('maps an ambiguous result to not-found', async () => {
    vi.mocked(matchTracks).mockResolvedValue([makeMatch({ status: 'ambiguous' })]);

    await expect(matchStoredTracks(client, [makeTrack(0)], signal)).resolves.toEqual([{ position: 0, kind: 'not-found' }]);
  });

  it('maps a result with a match error to an error carrying the message', async () => {
    const message = 'Navidrome search failed';
    vi.mocked(matchTracks).mockResolvedValue([makeMatch({ status: 'unmatched', matchError: message })]);

    await expect(matchStoredTracks(client, [makeTrack(0)], signal)).resolves.toEqual([{ position: 0, kind: 'error', message }]);
  });

  it('keeps the position of each input when positions are not contiguous', async () => {
    vi.mocked(matchTracks).mockResolvedValue([
      makeMatch({ status: 'matched', navidromeSong: { id: 'song-a' } as TrackMatch['navidromeSong'] }),
      makeMatch({ status: 'unmatched' }),
      makeMatch({ status: 'matched', navidromeSong: { id: 'song-c' } as TrackMatch['navidromeSong'] }),
    ]);

    const results = await matchStoredTracks(client, [makeTrack(0), makeTrack(4), makeTrack(9)], signal);

    expect(results).toEqual([
      { position: 0, kind: 'matched', navidromeSongId: 'song-a' },
      { position: 4, kind: 'not-found' },
      { position: 9, kind: 'matched', navidromeSongId: 'song-c' },
    ]);
  });

  it('rethrows an abort', async () => {
    vi.mocked(matchTracks).mockRejectedValue(new DOMException('cancelled', 'AbortError'));

    await expect(matchStoredTracks(client, [makeTrack(0)], signal)).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('snapshotTrackToSpotifyTrack', () => {
  it('maps a missing isrc to empty external ids and artists to nameless-id artists', () => {
    const spotifyTrack = snapshotTrackToSpotifyTrack(makeTrack(0, { artists: ['One', 'Two'], isrc: null }));

    expect(spotifyTrack).toMatchObject({
      external_ids: {},
      artists: [{ id: null, name: 'One' }, { id: null, name: 'Two' }],
    });
  });

  it('carries the isrc across when present', () => {
    expect(snapshotTrackToSpotifyTrack(makeTrack(0, { isrc: 'GBAAA2600001' })).external_ids).toEqual({ isrc: 'GBAAA2600001' });
  });
});

describe('verifyMatchedSongs', () => {
  const clientWith = (getAvailableSongIds: () => Promise<Set<string>>): NavidromeApiClient =>
    ({ getAvailableSongIds: vi.fn(getAvailableSongIds) }) as unknown as NavidromeApiClient;

  it('returns the positions whose matched song is no longer available', async () => {
    const tracks = [
      makeTrack(0, { navidromeSongId: 'song-a' }),
      makeTrack(3, { navidromeSongId: 'song-b' }),
      makeTrack(5),
    ];

    const missingPositions = await verifyMatchedSongs(clientWith(() => Promise.resolve(new Set(['song-a']))), tracks, signal);

    expect(missingPositions).toEqual(new Set([3]));
  });

  it('returns error when verification fails', async () => {
    const tracks = [makeTrack(0, { navidromeSongId: 'song-a' })];

    await expect(verifyMatchedSongs(clientWith(() => Promise.reject(new Error('down'))), tracks, signal)).resolves.toBe('error');
  });
});
