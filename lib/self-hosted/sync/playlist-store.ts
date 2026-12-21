import 'server-only';
import type { DatabaseSync } from 'node:sqlite';
import { runInTransaction } from '../store/database';
import { toStoreTimestamp } from '../store/time';
import type { PlaylistSnapshot, PlaylistTrackSummary, SnapshotTrack, SyncedPlaylistSummary, TrackState } from './types';

export type StoredTrack = SnapshotTrack & {
  position: number;
  state: TrackState;
  navidromeSongId: string | null;
  lastMatchedAt: string | null;
};

export interface ReconcilePlaylist {
  spotifyPlaylistId: string;
  name: string;
  spotifySnapshotId: string;
  isPublic: boolean;
  navidromePlaylistId: string | null;
  snapshotAt: string;
  lastReconciledAt: string | null;
  rematchAll: boolean;
  tracks: StoredTrack[];
}

export interface TrackOutcome {
  position: number;
  state: TrackState;
  navidromeSongId: string | null;
}

export interface DuePlaylistQuery {
  libraryScannedAt: string | null;
  now: string;
  retryAfterErrorMs: number;
}

interface PlaylistRow {
  spotify_playlist_id: string;
  name: string;
  navidrome_playlist_id: string | null;
  is_public: number;
  snapshot_at: string;
  last_reconciled_at: string | null;
  last_attempted_at: string | null;
  spotify_snapshot_id: string;
  last_error: string | null;
}

export interface TrackRow {
  position: number;
  spotify_track_id: string;
  track_key: string;
  isrc: string | null;
  title: string;
  artists_json: string;
  album: string;
  duration_ms: number;
  state: TrackState;
  navidrome_song_id: string | null;
  last_matched_at: string | null;
}

interface CountRow {
  spotify_playlist_id: string;
  bucket: TrackState | 'pending';
  total: number;
}

type CarriedMatch = Pick<TrackRow, 'state' | 'navidrome_song_id' | 'last_matched_at'> & {
  release_request_id: number | null;
};

const PLAYLIST_COLUMNS =
  'spotify_playlist_id, name, navidrome_playlist_id, is_public, snapshot_at, last_reconciled_at, last_attempted_at, spotify_snapshot_id, last_error';

const COUNT_SELECT = `
  SELECT spotify_playlist_id,
    CASE WHEN last_matched_at IS NULL THEN 'pending' ELSE state END AS bucket,
    COUNT(*) AS total
  FROM playlist_tracks`;

const CARRIED_STATES: readonly TrackState[] = ['matched', 'skipped'];

const CARRIED_REQUESTED_STATES: readonly TrackState[] = ['wanted', 'unavailable'];

const placeholders = (values: readonly unknown[]): string => values.map(() => '?').join(', ');

const emptyCounts = (): SyncedPlaylistSummary['counts'] => ({
  pending: 0,
  matched: 0,
  wanted: 0,
  'not-found': 0,
  unavailable: 0,
  skipped: 0,
});

const toSummary = (playlist: PlaylistRow, countRows: CountRow[]): SyncedPlaylistSummary => {
  const counts = emptyCounts();
  countRows.forEach(({ bucket, total }) => {
    counts[bucket] = total;
  });

  return {
    spotifyPlaylistId: playlist.spotify_playlist_id,
    name: playlist.name,
    navidromePlaylistId: playlist.navidrome_playlist_id,
    snapshotAt: playlist.snapshot_at,
    lastReconciledAt: playlist.last_reconciled_at,
    lastAttemptedAt: playlist.last_attempted_at,
    lastError: playlist.last_error,
    total: countRows.reduce((sum, { total }) => sum + total, 0),
    counts,
  };
};

export const toStoredTrack = (row: TrackRow): StoredTrack => ({
  trackKey: row.track_key,
  spotifyTrackId: row.spotify_track_id === row.track_key ? null : row.spotify_track_id,
  title: row.title,
  artists: JSON.parse(row.artists_json) as string[],
  album: row.album,
  durationMs: row.duration_ms,
  isrc: row.isrc,
  position: row.position,
  state: row.state,
  navidromeSongId: row.navidrome_song_id,
  lastMatchedAt: row.last_matched_at,
});

const readPlaylistRow = (database: DatabaseSync, spotifyPlaylistId: string): PlaylistRow | undefined =>
  database
    .prepare(`SELECT ${PLAYLIST_COLUMNS} FROM synced_playlists WHERE spotify_playlist_id = ?`)
    .get(spotifyPlaylistId) as PlaylistRow | undefined;

const readCarriedMatches = (database: DatabaseSync, spotifyPlaylistId: string): Map<string, CarriedMatch[]> => {
  const rows = database
    .prepare(
      `SELECT track_key, state, navidrome_song_id, last_matched_at, release_request_id FROM playlist_tracks
       WHERE spotify_playlist_id = ?
         AND (
           (last_matched_at IS NOT NULL AND state IN (${placeholders(CARRIED_STATES)}))
           OR (release_request_id IS NOT NULL AND state IN (${placeholders(CARRIED_REQUESTED_STATES)}))
         )
       ORDER BY position`
    )
    .all(spotifyPlaylistId, ...CARRIED_STATES, ...CARRIED_REQUESTED_STATES) as (CarriedMatch & { track_key: string })[];

  return rows.reduce((matchesByKey, { track_key, ...match }) => {
    matchesByKey.set(track_key, [...(matchesByKey.get(track_key) ?? []), match]);
    return matchesByKey;
  }, new Map<string, CarriedMatch[]>());
};

/**
 * Stores a Spotify playlist snapshot, replacing every track row of an earlier snapshot.
 *
 * The playlist keeps its Navidrome playlist id and last reconcile time; its snapshot time becomes
 * `savedAt` and its last error is cleared. New tracks are pending with the state `not-found`, except
 * that each `matched` or `skipped` row of the earlier snapshot, and each `wanted` or `unavailable` row
 * linked to a release request, carries its state, Navidrome song id, release request and match time
 * over to a new row with the same track key. Repeated track keys are paired in order of occurrence,
 * so the first earlier occurrence carries to the first new one.
 */
export const saveSnapshot = (database: DatabaseSync, snapshot: PlaylistSnapshot, savedAt: string): void => {
  const snapshotAt = toStoreTimestamp(savedAt);

  runInTransaction(database, () => {
    const carriedMatches = readCarriedMatches(database, snapshot.spotifyPlaylistId);

    database
      .prepare(
        `INSERT INTO synced_playlists (spotify_playlist_id, name, is_public, snapshot_at, spotify_snapshot_id, last_error)
         VALUES (:spotifyPlaylistId, :name, :isPublic, :snapshotAt, :spotifySnapshotId, NULL)
         ON CONFLICT (spotify_playlist_id) DO UPDATE SET
           name = excluded.name,
           is_public = excluded.is_public,
           snapshot_at = excluded.snapshot_at,
           spotify_snapshot_id = excluded.spotify_snapshot_id,
           last_error = NULL`
      )
      .run({
        spotifyPlaylistId: snapshot.spotifyPlaylistId,
        name: snapshot.name,
        isPublic: snapshot.isPublic ? 1 : 0,
        snapshotAt,
        spotifySnapshotId: snapshot.spotifySnapshotId,
      });

    database.prepare('DELETE FROM playlist_tracks WHERE spotify_playlist_id = ?').run(snapshot.spotifyPlaylistId);

    const insertTrack = database.prepare(
      `INSERT INTO playlist_tracks (
         spotify_playlist_id, position, spotify_track_id, track_key, isrc, title, artist, artists_json,
         album, duration_ms, state, navidrome_song_id, release_request_id, last_matched_at
       ) VALUES (
         :spotifyPlaylistId, :position, :spotifyTrackId, :trackKey, :isrc, :title, :artist, :artistsJson,
         :album, :durationMs, :state, :navidromeSongId, :releaseRequestId, :lastMatchedAt
       )`
    );

    snapshot.tracks.forEach((track, position) => {
      const carriedMatch = carriedMatches.get(track.trackKey)?.shift();
      insertTrack.run({
        spotifyPlaylistId: snapshot.spotifyPlaylistId,
        position,
        spotifyTrackId: track.spotifyTrackId ?? track.trackKey,
        trackKey: track.trackKey,
        isrc: track.isrc,
        title: track.title,
        artist: track.artists.join(', '),
        artistsJson: JSON.stringify(track.artists),
        album: track.album,
        durationMs: track.durationMs,
        state: carriedMatch?.state ?? 'not-found',
        navidromeSongId: carriedMatch?.navidrome_song_id ?? null,
        releaseRequestId: carriedMatch?.release_request_id ?? null,
        lastMatchedAt: carriedMatch?.last_matched_at ?? null,
      });
    });
  });
};

/**
 * Lists every synced playlist with its track counts, ordered by name.
 */
export const listSyncedPlaylists = (database: DatabaseSync): SyncedPlaylistSummary[] => {
  const playlists = database
    .prepare(`SELECT ${PLAYLIST_COLUMNS} FROM synced_playlists ORDER BY name, spotify_playlist_id`)
    .all() as unknown as PlaylistRow[];
  const countRows = database
    .prepare(`${COUNT_SELECT} GROUP BY spotify_playlist_id, bucket`)
    .all() as unknown as CountRow[];

  return playlists.map((playlist) =>
    toSummary(
      playlist,
      countRows.filter(({ spotify_playlist_id }) => spotify_playlist_id === playlist.spotify_playlist_id)
    )
  );
};

/**
 * Returns one synced playlist with its track counts, or null when it is not stored.
 */
export const getSyncedPlaylist = (database: DatabaseSync, spotifyPlaylistId: string): SyncedPlaylistSummary | null => {
  const playlist = readPlaylistRow(database, spotifyPlaylistId);
  if (!playlist) return null;

  return toSummary(
    playlist,
    database
      .prepare(`${COUNT_SELECT} WHERE spotify_playlist_id = ? GROUP BY spotify_playlist_id, bucket`)
      .all(spotifyPlaylistId) as unknown as CountRow[]
  );
};

/**
 * Lists a synced playlist's tracks in position order, each with its state, the release request it
 * is linked to and when it was last matched (null while it is still pending), or returns null when
 * the playlist is not stored.
 */
export const listPlaylistTracks = (database: DatabaseSync, spotifyPlaylistId: string): PlaylistTrackSummary[] | null => {
  if (!readPlaylistRow(database, spotifyPlaylistId)) return null;

  return (
    database
      .prepare(
        `SELECT position, spotify_track_id, track_key, title, artists_json, album, state, release_request_id, last_matched_at
         FROM playlist_tracks WHERE spotify_playlist_id = ? ORDER BY position`
      )
      .all(spotifyPlaylistId) as unknown as (Pick<
      TrackRow,
      'position' | 'spotify_track_id' | 'track_key' | 'title' | 'artists_json' | 'album' | 'state' | 'last_matched_at'
    > & {
      release_request_id: number | null;
    })[]
  ).map(({ position, spotify_track_id, track_key, title, artists_json, album, state, release_request_id, last_matched_at }) => ({
    position,
    trackKey: track_key,
    spotifyTrackId: spotify_track_id === track_key ? null : spotify_track_id,
    title,
    artists: JSON.parse(artists_json) as string[],
    album,
    state,
    releaseRequestId: release_request_id,
    lastMatchedAt: last_matched_at,
  }));
};

/**
 * Loads a playlist and its tracks, ordered by position, for a reconcile, or null when it is not stored.
 *
 * `rematchAll` is true when the library was scanned after the playlist was last reconciled, and
 * false when either time is unknown.
 */
export const loadPlaylistForReconcile = (
  database: DatabaseSync,
  spotifyPlaylistId: string,
  libraryScannedAt: string | null = null
): ReconcilePlaylist | null => {
  const playlist = readPlaylistRow(database, spotifyPlaylistId);
  if (!playlist) return null;

  const tracks = database
    .prepare(
      `SELECT position, spotify_track_id, track_key, isrc, title, artists_json, album, duration_ms, state,
         navidrome_song_id, last_matched_at
       FROM playlist_tracks WHERE spotify_playlist_id = ? ORDER BY position`
    )
    .all(spotifyPlaylistId) as unknown as TrackRow[];

  return {
    spotifyPlaylistId: playlist.spotify_playlist_id,
    name: playlist.name,
    spotifySnapshotId: playlist.spotify_snapshot_id,
    isPublic: playlist.is_public === 1,
    navidromePlaylistId: playlist.navidrome_playlist_id,
    snapshotAt: playlist.snapshot_at,
    lastReconciledAt: playlist.last_reconciled_at,
    rematchAll:
      libraryScannedAt !== null &&
      playlist.last_reconciled_at !== null &&
      toStoreTimestamp(libraryScannedAt) > playlist.last_reconciled_at,
    tracks: tracks.map(toStoredTrack),
  };
};

/**
 * Records the match outcome of each track position and marks those tracks as no longer pending.
 *
 * Writes nothing when `snapshotAt` is not the playlist's stored snapshot time, so a reconcile that
 * started before a newer snapshot was saved cannot overwrite it. Outcomes for positions the
 * snapshot does not have are ignored. A `not-found` outcome leaves a `wanted` track wanted, so a
 * rematch that runs before the requested release arrives keeps the track's release request.
 */
export const recordTrackOutcomes = (
  database: DatabaseSync,
  spotifyPlaylistId: string,
  snapshotAt: string,
  outcomes: TrackOutcome[],
  matchedAt: string
): void => {
  const expectedSnapshotAt = toStoreTimestamp(snapshotAt);
  const lastMatchedAt = toStoreTimestamp(matchedAt);

  runInTransaction(database, () => {
    if (readPlaylistRow(database, spotifyPlaylistId)?.snapshot_at !== expectedSnapshotAt) return;

    const updateTrack = database.prepare(
      `UPDATE playlist_tracks
       SET state = CASE WHEN state = 'wanted' AND :state = 'not-found' THEN state ELSE :state END,
         navidrome_song_id = :navidromeSongId, last_matched_at = :lastMatchedAt
       WHERE spotify_playlist_id = :spotifyPlaylistId AND position = :position`
    );
    outcomes.forEach(({ position, state, navidromeSongId }) =>
      updateTrack.run({ spotifyPlaylistId, position, state, navidromeSongId, lastMatchedAt })
    );
  });
};

/**
 * Sets or clears the Navidrome playlist a synced playlist is exported to.
 *
 * Throws a UNIQUE constraint error when another synced playlist already holds that Navidrome id.
 */
export const setNavidromePlaylistId = (
  database: DatabaseSync,
  spotifyPlaylistId: string,
  navidromePlaylistId: string | null
): void => {
  database
    .prepare('UPDATE synced_playlists SET navidrome_playlist_id = ? WHERE spotify_playlist_id = ?')
    .run(navidromePlaylistId, spotifyPlaylistId);
};

/**
 * Records a successful reconcile: sets the last reconcile and attempt times to `reconciledAt` and
 * clears the last error.
 */
export const markReconciled = (database: DatabaseSync, spotifyPlaylistId: string, reconciledAt: string): void => {
  database
    .prepare(
      `UPDATE synced_playlists SET last_reconciled_at = :reconciledAt, last_attempted_at = :reconciledAt, last_error = NULL
       WHERE spotify_playlist_id = :spotifyPlaylistId`
    )
    .run({ reconciledAt: toStoreTimestamp(reconciledAt), spotifyPlaylistId });
};

/**
 * Records a failed reconcile: sets the last attempt time and error, leaving the last reconcile time
 * unchanged so the retry covers the same work.
 *
 * `lastError` is stored as given: callers redact it with `redactSecrets` first.
 */
export const markReconcileFailed = (
  database: DatabaseSync,
  spotifyPlaylistId: string,
  attemptedAt: string,
  lastError: string
): void => {
  database
    .prepare('UPDATE synced_playlists SET last_attempted_at = ?, last_error = ? WHERE spotify_playlist_id = ?')
    .run(toStoreTimestamp(attemptedAt), lastError, spotifyPlaylistId);
};

/**
 * Returns the ids of the playlists due a reconcile, least recently reconciled first.
 *
 * A playlist is due when it has never been reconciled successfully, or since its last successful
 * reconcile its snapshot was saved, a track was matched or the library was scanned, or it has
 * pending tracks. A playlist whose last attempt ended with an error is not due until
 * `retryAfterErrorMs` has passed since that attempt.
 */
export const findDuePlaylistIds = (
  database: DatabaseSync,
  { libraryScannedAt, now, retryAfterErrorMs }: DuePlaylistQuery
): string[] =>
  (
    database
      .prepare(
        `SELECT spotify_playlist_id FROM synced_playlists AS playlist
         WHERE (playlist.last_error IS NULL OR playlist.last_attempted_at IS NULL OR playlist.last_attempted_at <= :retryAfter)
           AND (
             playlist.last_reconciled_at IS NULL
             OR playlist.snapshot_at > playlist.last_reconciled_at
             OR (:libraryScannedAt IS NOT NULL AND :libraryScannedAt > playlist.last_reconciled_at)
             OR EXISTS (
               SELECT 1 FROM playlist_tracks AS track
               WHERE track.spotify_playlist_id = playlist.spotify_playlist_id
                 AND (track.last_matched_at IS NULL OR track.last_matched_at > playlist.last_reconciled_at)
             )
           )
         ORDER BY playlist.last_reconciled_at IS NOT NULL, playlist.last_reconciled_at, playlist.spotify_playlist_id`
      )
      .all({
        libraryScannedAt: libraryScannedAt === null ? null : toStoreTimestamp(libraryScannedAt),
        retryAfter: toStoreTimestamp(new Date(Date.parse(now) - retryAfterErrorMs)),
      }) as unknown as { spotify_playlist_id: string }[]
  ).map(({ spotify_playlist_id }) => spotify_playlist_id);
