import 'server-only';
import type { PlaylistSnapshot, SnapshotTrack } from './types';

export const MAX_SNAPSHOT_TRACKS = 10_000;

export type SnapshotParseResult = { ok: true; snapshot: PlaylistSnapshot } | { ok: false; error: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== '';

const parseTrack = (value: unknown): SnapshotTrack | null => {
  if (!isRecord(value)) return null;

  const { trackKey, spotifyTrackId, title, artists, album, durationMs, isrc } = value;
  const isValid =
    isNonEmptyString(trackKey) &&
    isNonEmptyString(title) &&
    (spotifyTrackId === null || typeof spotifyTrackId === 'string') &&
    Array.isArray(artists) &&
    artists.every((artist) => typeof artist === 'string') &&
    typeof album === 'string' &&
    typeof durationMs === 'number' &&
    Number.isInteger(durationMs) &&
    durationMs >= 0 &&
    (isrc === null || isrc === undefined || typeof isrc === 'string');

  return isValid ? { trackKey, spotifyTrackId, title, artists: [...artists], album, durationMs, isrc: isrc ?? null } : null;
};

/**
 * Validates an untrusted request body as a playlist snapshot.
 *
 * Returns a new snapshot built only from the known fields, so unknown fields never reach the store, or the
 * first problem found as a message safe to return to the browser. Liked Songs are refused because they are
 * exported from the browser, and a snapshot is capped at `MAX_SNAPSHOT_TRACKS` tracks.
 */
export const parsePlaylistSnapshot = (body: unknown): SnapshotParseResult => {
  if (!isRecord(body)) return { ok: false, error: 'spotifyPlaylistId is required' };

  const { spotifyPlaylistId, name, spotifySnapshotId, isPublic, tracks } = body;

  if (!isNonEmptyString(spotifyPlaylistId)) return { ok: false, error: 'spotifyPlaylistId is required' };
  if (spotifyPlaylistId === 'liked-songs') return { ok: false, error: 'Liked Songs are exported from the browser' };
  if (!isNonEmptyString(name)) return { ok: false, error: 'name is required' };
  if (typeof spotifySnapshotId !== 'string') return { ok: false, error: 'spotifySnapshotId must be text' };
  if (typeof isPublic !== 'boolean') return { ok: false, error: 'isPublic must be true or false' };
  if (!Array.isArray(tracks)) return { ok: false, error: 'tracks must be a list' };
  if (tracks.length > MAX_SNAPSHOT_TRACKS) {
    return { ok: false, error: `A playlist can have at most ${MAX_SNAPSHOT_TRACKS} tracks` };
  }

  const parsedTracks = tracks.map(parseTrack);
  const invalidIndex = parsedTracks.indexOf(null);
  if (invalidIndex !== -1) return { ok: false, error: `Track ${invalidIndex} is invalid` };

  return {
    ok: true,
    snapshot: {
      spotifyPlaylistId,
      name,
      spotifySnapshotId,
      isPublic,
      tracks: parsedTracks as SnapshotTrack[],
    },
  };
};
