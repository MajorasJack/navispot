import 'server-only';
import type { NavidromeApiClient } from '@/lib/navidrome/client';
import { defaultMatchingOptions, matchTracks } from '@/lib/matching/orchestrator';
import type { SpotifyTrack } from '@/types/spotify';
import type { StoredTrack } from './playlist-store';
import type { SnapshotTrack } from './types';

export type MatchedTrack = { position: number } & (
  | { kind: 'matched'; navidromeSongId: string }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string }
);

/**
 * Rebuilds the Spotify track the matching code expects from a stored snapshot track.
 */
export const snapshotTrackToSpotifyTrack = (track: SnapshotTrack): SpotifyTrack => ({
  id: track.spotifyTrackId,
  name: track.title,
  artists: track.artists.map((name) => ({ id: null, name })),
  album: { id: null, name: track.album },
  duration_ms: track.durationMs,
  external_ids: track.isrc ? { isrc: track.isrc } : {},
});

/**
 * Matches stored tracks against Navidrome, keeping each result tied to its track's position.
 * A track whose search failed is reported as an error, distinct from a confirmed miss.
 *
 * @throws AbortError when the signal is aborted
 */
export const matchStoredTracks = async (
  client: NavidromeApiClient,
  tracks: StoredTrack[],
  signal: AbortSignal,
): Promise<MatchedTrack[]> => {
  const matches = await matchTracks(client, tracks.map(snapshotTrackToSpotifyTrack), defaultMatchingOptions, signal);

  return tracks.map(({ position }, index): MatchedTrack => {
    const match = matches[index];
    if (match.matchError) {
      return { position, kind: 'error', message: match.matchError };
    }
    if (match.status === 'matched' && match.navidromeSong) {
      return { position, kind: 'matched', navidromeSongId: match.navidromeSong.id };
    }
    return { position, kind: 'not-found' };
  });
};

/**
 * Finds the positions whose matched song Navidrome no longer has available.
 * Returns 'error' when the check itself failed, so callers can leave the tracks as they are.
 */
export const verifyMatchedSongs = async (
  client: NavidromeApiClient,
  tracks: StoredTrack[],
  signal?: AbortSignal,
): Promise<Set<number> | 'error'> => {
  const matchedTracks = tracks.filter((track) => track.navidromeSongId !== null);

  try {
    const availableSongIds = await client.getAvailableSongIds(
      matchedTracks.map((track) => track.navidromeSongId as string),
      signal,
    );
    return new Set(
      matchedTracks
        .filter((track) => !availableSongIds.has(track.navidromeSongId as string))
        .map((track) => track.position),
    );
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw error;
    }
    return 'error';
  }
};
