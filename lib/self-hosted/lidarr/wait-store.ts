import 'server-only'
import type { DatabaseSync } from 'node:sqlite'
import { runInTransaction } from '@/lib/self-hosted/store/database'
import { after, toStoreTimestamp } from '@/lib/self-hosted/store/time'
import { toStoredTrack, type StoredTrack, type TrackRow } from '@/lib/self-hosted/sync/playlist-store'
import type {
  ListedWait,
  ReleaseMode,
  StoredWait,
  TrackState,
  WaitTrackSummary,
} from '@/lib/self-hosted/sync/types'
import { WAIT_LIFETIME_MS } from '@/lib/self-hosted/sync/types'

export const WAIT_DELAYS_MS: readonly number[] = [3_600_000, 21_600_000, 86_400_000]

export { WAIT_LIFETIME_MS }

export type { ListedWait, StoredWait, WaitTrackSummary }

interface WaitRow {
  track_key: string
  mode: ReleaseMode
  started_at: string
  next_check_at: string
  checks: number
  last_error: string | null
}

type WaitTrackRow = TrackRow & { spotify_playlist_id: string }

const WAIT_COLUMNS = 'track_key, mode, started_at, next_check_at, checks, last_error'

const WAITING_TRACK_STATES: readonly TrackState[] = ['not-found', 'unavailable']

const quotedList = (values: readonly string[]): string => values.map((value) => `'${value}'`).join(', ')

const delayAfterChecks = (checks: number): number => WAIT_DELAYS_MS[Math.min(checks, WAIT_DELAYS_MS.length - 1)]

const toStoredWait = (row: WaitRow): StoredWait => ({
  trackKey: row.track_key,
  mode: row.mode,
  startedAt: row.started_at,
  nextCheckAt: row.next_check_at,
  checks: row.checks,
  lastError: row.last_error,
})

const selectWaitTracks = (database: DatabaseSync, trackKey: string): WaitTrackRow[] =>
  database
    .prepare(
      `SELECT spotify_playlist_id, position, spotify_track_id, track_key, isrc, title, artists_json, album,
         duration_ms, state, navidrome_song_id, last_matched_at
       FROM playlist_tracks
       WHERE track_key = ? AND state IN (${quotedList(WAITING_TRACK_STATES)})
       ORDER BY spotify_playlist_id, position`,
    )
    .all(trackKey) as unknown as WaitTrackRow[]

/**
 * Starts waiting for MusicBrainz to know a song, first checking it an hour after `now`. Starting a
 * wait that already exists restarts it: no checks made, and the 30 days begin again at `now`.
 */
export const startWait = (database: DatabaseSync, trackKey: string, mode: ReleaseMode, now: string): void => {
  const startedAt = toStoreTimestamp(now)

  database
    .prepare(
      `INSERT INTO musicbrainz_waits (track_key, mode, started_at, next_check_at, checks, last_error)
       VALUES (:trackKey, :mode, :startedAt, :nextCheckAt, 0, NULL)
       ON CONFLICT (track_key) DO UPDATE SET
         mode = excluded.mode, started_at = excluded.started_at, next_check_at = excluded.next_check_at,
         checks = 0, last_error = NULL`,
    )
    .run({ trackKey, mode, startedAt, nextCheckAt: after(startedAt, WAIT_DELAYS_MS[0]) })
}

/**
 * Stops waiting for a song and tells whether a wait was removed.
 */
export const cancelWait = (database: DatabaseSync, trackKey: string): boolean =>
  Number(database.prepare('DELETE FROM musicbrainz_waits WHERE track_key = ?').run(trackKey).changes) > 0

/**
 * Returns up to `limit` waits due a check at `now`, earliest first.
 */
export const findDueWaits = (database: DatabaseSync, now: string, limit: number): StoredWait[] =>
  (
    database
      .prepare(
        `SELECT ${WAIT_COLUMNS} FROM musicbrainz_waits
         WHERE next_check_at <= ?
         ORDER BY next_check_at, track_key
         LIMIT ?`,
      )
      .all(toStoreTimestamp(now), limit) as unknown as WaitRow[]
  ).map(toStoredWait)

/**
 * Records a finished check: the next one is due after 1 hour, then 6 hours, then every 24 hours.
 * `lastError` is stored as given: callers redact it with `redactSecrets` first.
 */
export const recordWaitCheck = (
  database: DatabaseSync,
  trackKey: string,
  now: string,
  lastError: string | null,
): void => {
  runInTransaction(database, () => {
    const current = database.prepare('SELECT checks FROM musicbrainz_waits WHERE track_key = ?').get(trackKey) as
      | Pick<WaitRow, 'checks'>
      | undefined
    if (!current) return

    const checks = current.checks + 1
    database
      .prepare('UPDATE musicbrainz_waits SET checks = ?, next_check_at = ?, last_error = ? WHERE track_key = ?')
      .run(checks, after(now, delayAfterChecks(checks)), lastError, trackKey)
  })
}

/**
 * Pushes a wait's next check `delayMs` after `now` without counting a check, for when MusicBrainz was busy.
 */
export const deferWait = (database: DatabaseSync, trackKey: string, delayMs: number, now: string): void => {
  database
    .prepare('UPDATE musicbrainz_waits SET next_check_at = ? WHERE track_key = ?')
    .run(after(now, delayMs), trackKey)
}

/**
 * Tells whether a wait has lasted its full 30 days at `now`.
 */
export const isWaitExpired = (wait: StoredWait, now: string): boolean =>
  Date.parse(now) >= Date.parse(wait.startedAt) + WAIT_LIFETIME_MS

/**
 * Returns the playlist tracks with this track key that are still `not-found` or `unavailable`, in every playlist.
 */
export const findWaitTracks = (
  database: DatabaseSync,
  trackKey: string,
): (StoredTrack & { spotifyPlaylistId: string })[] =>
  selectWaitTracks(database, trackKey).map((row) => ({
    ...toStoredTrack(row),
    spotifyPlaylistId: row.spotify_playlist_id,
  }))

const toWaitTrackSummary = ({
  spotifyPlaylistId,
  position,
  title,
  artists,
  spotifyTrackId,
}: StoredTrack & { spotifyPlaylistId: string }): WaitTrackSummary => ({
  spotifyPlaylistId,
  position,
  title,
  artists,
  spotifyTrackId,
})

const toListedWait = (database: DatabaseSync, row: WaitRow): ListedWait => ({
  ...toStoredWait(row),
  tracks: findWaitTracks(database, row.track_key).map(toWaitTrackSummary),
})

/**
 * Lists every wait, earliest check first, with the playlist tracks still waiting on it.
 */
export const listWaits = (database: DatabaseSync): ListedWait[] =>
  (
    database
      .prepare(`SELECT ${WAIT_COLUMNS} FROM musicbrainz_waits ORDER BY next_check_at, track_key`)
      .all() as unknown as WaitRow[]
  ).map((row) => toListedWait(database, row))

/**
 * Returns the wait for a song with the playlist tracks still waiting on it, or null when the song is not waiting.
 */
export const findWait = (database: DatabaseSync, trackKey: string): ListedWait | null => {
  const row = database.prepare(`SELECT ${WAIT_COLUMNS} FROM musicbrainz_waits WHERE track_key = ?`).get(trackKey) as
    | WaitRow
    | undefined

  return row ? toListedWait(database, row) : null
}
