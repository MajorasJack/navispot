import 'server-only'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { runInTransaction } from '@/lib/self-hosted/store/database'
import { toStoreTimestamp } from '@/lib/self-hosted/store/time'
import type {
  AttentionRequest,
  ReleaseMode,
  ReleaseRequestState,
  ReleaseRequestSummary,
  RequestItem,
  TrackState,
} from '@/lib/self-hosted/sync/types'

export interface StoredRequest {
  id: number
  foreignAlbumId: string
  albumTitle: string
  artistName: string
  mode: ReleaseMode
  state: ReleaseRequestState
  lidarrAlbumId: number | null
  lidarrArtistId: number | null
  lidarrCommandId: number | null
  searchBaseline: string | null
  attempts: number
  lastSearchAt: string | null
  nextCheckAt: string
  lastError: string | null
  stateChangedAt: string
  createdAt: string
  queueItemId: number | null
  attentionReason: string | null
}

export interface RequestChanges {
  state: ReleaseRequestState
  lidarrAlbumId: number | null
  lidarrArtistId: number | null
  lidarrCommandId: number | null
  searchBaseline: string | null
  attempts: number
  lastSearchAt: string | null
  nextCheckAt: string
  lastError: string | null
  queueItemId: number | null
  attentionReason: string | null
}

export interface ExpectedRequest {
  state: ReleaseRequestState
  attempts: number
}

export interface CreatedRequests {
  requestIds: number[]
  linkedTracks: number
}

interface RequestRow {
  id: number
  foreign_album_id: string
  album_title: string
  artist_name: string
  mode: ReleaseMode
  state: ReleaseRequestState
  lidarr_album_id: number | null
  lidarr_artist_id: number | null
  lidarr_command_id: number | null
  search_baseline: string | null
  attempts: number
  last_search_at: string | null
  next_check_at: string
  last_error: string | null
  state_changed_at: string
  created_at: string
  queue_item_id: number | null
  attention_reason: string | null
}

type SummaryRow = Pick<
  RequestRow,
  | 'id'
  | 'foreign_album_id'
  | 'album_title'
  | 'artist_name'
  | 'mode'
  | 'state'
  | 'attempts'
  | 'last_search_at'
  | 'next_check_at'
  | 'last_error'
> & { track_count: number; playlist_count: number }

const REQUEST_COLUMNS =
  'id, foreign_album_id, album_title, artist_name, mode, state, lidarr_album_id, lidarr_artist_id, lidarr_command_id, search_baseline, attempts, last_search_at, next_check_at, last_error, state_changed_at, created_at, queue_item_id, attention_reason'

const RESETTABLE_STATES: readonly ReleaseRequestState[] = ['gave-up', 'failed', 'not-found', 'in-library']

const RETRYABLE_STATES: readonly ReleaseRequestState[] = ['failed', 'gave-up']

const LINKABLE_TRACK_STATES: readonly TrackState[] = ['not-found', 'unavailable']

const ACTIVE_STATES: readonly ReleaseRequestState[] = [
  'searching',
  'downloading',
  'importing',
  'needs-attention',
  'queued',
  'failed',
]

const NOT_DUE_STATES: readonly ReleaseRequestState[] = ['in-library', 'gave-up', 'not-found']

const SEARCHING_STATES: readonly ReleaseRequestState[] = ['searching', 'downloading']

const CHANGE_COLUMNS: Record<keyof RequestChanges, string> = {
  state: 'state',
  lidarrAlbumId: 'lidarr_album_id',
  lidarrArtistId: 'lidarr_artist_id',
  lidarrCommandId: 'lidarr_command_id',
  searchBaseline: 'search_baseline',
  attempts: 'attempts',
  lastSearchAt: 'last_search_at',
  nextCheckAt: 'next_check_at',
  lastError: 'last_error',
  queueItemId: 'queue_item_id',
  attentionReason: 'attention_reason',
}

const TIMESTAMP_CHANGES: ReadonlySet<keyof RequestChanges> = new Set(['lastSearchAt', 'nextCheckAt'])

const quotedList = (values: readonly string[]): string => values.map((value) => `'${value}'`).join(', ')

const toStoredRequest = (row: RequestRow): StoredRequest => ({
  id: row.id,
  foreignAlbumId: row.foreign_album_id,
  albumTitle: row.album_title,
  artistName: row.artist_name,
  mode: row.mode,
  state: row.state,
  lidarrAlbumId: row.lidarr_album_id,
  lidarrArtistId: row.lidarr_artist_id,
  lidarrCommandId: row.lidarr_command_id,
  searchBaseline: row.search_baseline,
  attempts: row.attempts,
  lastSearchAt: row.last_search_at,
  nextCheckAt: row.next_check_at,
  lastError: row.last_error,
  stateChangedAt: row.state_changed_at,
  createdAt: row.created_at,
  queueItemId: row.queue_item_id,
  attentionReason: row.attention_reason,
})

const toSummary = (row: SummaryRow): ReleaseRequestSummary => ({
  id: row.id,
  foreignAlbumId: row.foreign_album_id,
  albumTitle: row.album_title,
  artistName: row.artist_name,
  mode: row.mode,
  state: row.state,
  attempts: row.attempts,
  lastSearchAt: row.last_search_at,
  nextCheckAt: row.next_check_at,
  lastError: row.last_error,
  trackCount: row.track_count,
  playlistCount: row.playlist_count,
})

const toChangeValue = (key: keyof RequestChanges, value: RequestChanges[keyof RequestChanges]): SQLInputValue =>
  TIMESTAMP_CHANGES.has(key) && typeof value === 'string' ? toStoreTimestamp(value) : value

const findOrCreateRequest = (database: DatabaseSync, item: RequestItem, createdAt: string): number => {
  const existing = database
    .prepare('SELECT id, state FROM release_requests WHERE foreign_album_id = ?')
    .get(item.foreignAlbumId) as Pick<RequestRow, 'id' | 'state'> | undefined

  if (!existing) {
    return Number(
      database
        .prepare(
          `INSERT INTO release_requests (
             foreign_album_id, album_title, artist_name, mode, state, attempts, next_check_at, state_changed_at, created_at
           ) VALUES (:foreignAlbumId, :albumTitle, :artistName, :mode, 'queued', 0, :now, :now, :now)`,
        )
        .run({
          foreignAlbumId: item.foreignAlbumId,
          albumTitle: item.albumTitle,
          artistName: item.artistName,
          mode: item.mode,
          now: createdAt,
        }).lastInsertRowid,
    )
  }

  if (RESETTABLE_STATES.includes(existing.state)) {
    database
      .prepare(
        `UPDATE release_requests
         SET state = 'queued', attempts = 0, next_check_at = :now, last_error = NULL, state_changed_at = :now
         WHERE id = :id`,
      )
      .run({ id: existing.id, now: createdAt })
  }

  return existing.id
}

/**
 * Requests the releases for missing playlist tracks and links each track to its request.
 *
 * One request is kept per release (`foreignAlbumId`) and shared by every playlist that wants it. An item's
 * track is eligible only when it exists, was matched at least once and is currently `not-found` or
 * `unavailable`. A release is requested only when at least one of its items is eligible: a new request
 * starts `queued` and due at `now`; an existing request that failed, gave up or was not found is reset to
 * `queued`, as is one already in the library (starting it again finds the files cheaply), while one in any
 * other state is left alone. Eligible tracks are linked and set to `wanted`.
 * Returns the distinct ids of the requests that linked a track, and how many tracks were linked.
 */
export const createRequests = (
  database: DatabaseSync,
  spotifyPlaylistId: string,
  items: RequestItem[],
  now: string,
): CreatedRequests => {
  const createdAt = toStoreTimestamp(now)
  const eligibleTrackGuard = `spotify_playlist_id = :spotifyPlaylistId AND position = :position
    AND state IN (${quotedList(LINKABLE_TRACK_STATES)}) AND last_matched_at IS NOT NULL`
  const itemsByAlbum = items.reduce((grouped, item) => {
    grouped.set(item.foreignAlbumId, [...(grouped.get(item.foreignAlbumId) ?? []), item])
    return grouped
  }, new Map<string, RequestItem[]>())

  return runInTransaction(database, () => {
    const findEligibleTrack = database.prepare(`SELECT 1 FROM playlist_tracks WHERE ${eligibleTrackGuard}`)
    const linkTrack = database.prepare(
      `UPDATE playlist_tracks SET state = 'wanted', release_request_id = :requestId WHERE ${eligibleTrackGuard}`,
    )

    return [...itemsByAlbum.values()].reduce<CreatedRequests>(
      ({ requestIds, linkedTracks }, albumItems) => {
        const eligibleItems = albumItems.filter(
          ({ position }) => findEligibleTrack.get({ spotifyPlaylistId, position }) !== undefined,
        )
        if (eligibleItems.length === 0) return { requestIds, linkedTracks }

        const requestId = findOrCreateRequest(database, eligibleItems[0], createdAt)
        const linked = eligibleItems.reduce(
          (count, { position }) => count + Number(linkTrack.run({ requestId, spotifyPlaylistId, position }).changes),
          0,
        )
        return { requestIds: [...requestIds, requestId], linkedTracks: linkedTracks + linked }
      },
      { requestIds: [], linkedTracks: 0 },
    )
  })
}

const SUMMARY_SELECT = `SELECT request.id, request.foreign_album_id, request.album_title, request.artist_name, request.mode,
     request.state, request.attempts, request.last_search_at, request.next_check_at, request.last_error,
     COUNT(track.position) AS track_count,
     COUNT(DISTINCT track.spotify_playlist_id) AS playlist_count
   FROM release_requests AS request
   LEFT JOIN playlist_tracks AS track ON track.release_request_id = request.id`

/**
 * Lists every release request with how many tracks and playlists want it: active requests
 * (searching, downloading, importing, needing attention, queued or failed) first, then by next
 * check time.
 */
export const listRequests = (database: DatabaseSync): ReleaseRequestSummary[] =>
  (
    database
      .prepare(
        `${SUMMARY_SELECT}
         GROUP BY request.id
         ORDER BY request.state NOT IN (${quotedList(ACTIVE_STATES)}), request.next_check_at, request.id`,
      )
      .all() as unknown as SummaryRow[]
  ).map(toSummary)

/**
 * Returns one release request as `listRequests` lists it, or null when there is no request with that id.
 */
export const findRequestSummary = (database: DatabaseSync, id: number): ReleaseRequestSummary | null => {
  const row = database.prepare(`${SUMMARY_SELECT} WHERE request.id = ? GROUP BY request.id`).get(id) as
    | SummaryRow
    | undefined

  return row === undefined ? null : toSummary(row)
}

/**
 * Returns the stored request with that id, or null when there is none.
 */
export const findRequest = (database: DatabaseSync, id: number): StoredRequest | null => {
  const row = database.prepare(`SELECT ${REQUEST_COLUMNS} FROM release_requests WHERE id = ?`).get(id) as
    | RequestRow
    | undefined

  return row === undefined ? null : toStoredRequest(row)
}

interface LinkedTrackRow {
  spotify_playlist_id: string
  spotify_track_id: string
  track_key: string
}

const selectLinkedTracks = (database: DatabaseSync, requestId: number): LinkedTrackRow[] =>
  database
    .prepare(
      `SELECT spotify_playlist_id, spotify_track_id, track_key FROM playlist_tracks
       WHERE release_request_id = ?
       ORDER BY spotify_playlist_id, position`,
    )
    .all(requestId) as unknown as LinkedTrackRow[]

const toAttentionRequest = (database: DatabaseSync, request: StoredRequest): Omit<AttentionRequest, 'actions'> => {
  const linkedTracks = selectLinkedTracks(database, request.id)
  return {
    id: request.id,
    albumTitle: request.albumTitle,
    artistName: request.artistName,
    attentionReason: request.attentionReason,
    lastError: request.lastError,
    spotifyPlaylistIds: [...new Set(linkedTracks.map((track) => track.spotify_playlist_id))],
    spotifyTrackId:
      linkedTracks.find((track) => track.spotify_track_id !== track.track_key)?.spotify_track_id ?? null,
  }
}

/**
 * Lists every request in `needs-attention`, oldest first, with the playlists of its linked tracks and the
 * first linked track that has a Spotify id, or null when none has.
 */
export const listAttentionRequests = (database: DatabaseSync): Omit<AttentionRequest, 'actions'>[] =>
  (
    database
      .prepare(`SELECT ${REQUEST_COLUMNS} FROM release_requests WHERE state = 'needs-attention' ORDER BY id`)
      .all() as unknown as RequestRow[]
  ).map((row) => toAttentionRequest(database, toStoredRequest(row)))

/**
 * Returns up to `limit` requests due a check at `now`, earliest first. Requests that are in the
 * library, gave up or were not found are never due.
 */
export const findDueRequests = (database: DatabaseSync, now: string, limit: number): StoredRequest[] =>
  (
    database
      .prepare(
        `SELECT ${REQUEST_COLUMNS} FROM release_requests
         WHERE next_check_at <= ? AND state NOT IN (${quotedList(NOT_DUE_STATES)})
         ORDER BY next_check_at, id
         LIMIT ?`,
      )
      .all(toStoreTimestamp(now), limit) as unknown as RequestRow[]
  ).map(toStoredRequest)

/**
 * Counts the requests Lidarr is currently searching for or downloading.
 */
export const countActiveSearches = (database: DatabaseSync): number =>
  (
    database
      .prepare(`SELECT COUNT(*) AS total FROM release_requests WHERE state IN (${quotedList(SEARCHING_STATES)})`)
      .get() as { total: number }
  ).total

/**
 * Applies `changes` to a request and tells whether the row changed. Its state change time becomes
 * `now` only when the state changes.
 *
 * With `expected`, the changes apply only while the row still has that state and number of
 * attempts, so a decision made from an older read cannot overwrite a request that was reset since;
 * nothing changes and false is returned otherwise.
 *
 * `lastError` is stored as given: callers redact it with `redactSecrets` first.
 */
export const updateRequest = (
  database: DatabaseSync,
  id: number,
  changes: Partial<RequestChanges>,
  now: string,
  expected?: ExpectedRequest,
): boolean => {
  const changedKeys = (Object.keys(changes) as (keyof RequestChanges)[]).filter(
    (key) => changes[key] !== undefined,
  )
  if (changedKeys.length === 0) return false

  const stateChangedAssignment = 'state_changed_at = CASE WHEN state IS :state THEN state_changed_at ELSE :now END'
  const assignments = [
    ...(changes.state === undefined ? [] : [stateChangedAssignment]),
    ...changedKeys.map((key) => `${CHANGE_COLUMNS[key]} = :${key}`),
  ]
  const parameters = Object.fromEntries(
    changedKeys.map((key) => [key, toChangeValue(key, changes[key] as RequestChanges[typeof key])]),
  )
  const expectedGuard = expected === undefined ? '' : ' AND state = :expectedState AND attempts = :expectedAttempts'
  const expectedParameters: Record<string, SQLInputValue> =
    expected === undefined ? {} : { expectedState: expected.state, expectedAttempts: expected.attempts }

  return runInTransaction(database, () =>
    Number(
      database
        .prepare(`UPDATE release_requests SET ${assignments.join(', ')} WHERE id = :id${expectedGuard}`)
        .run({
          ...parameters,
          ...expectedParameters,
          ...(changes.state === undefined ? {} : { now: toStoreTimestamp(now) }),
          id,
        }).changes,
    ) > 0,
  )
}

/**
 * Moves every track linked to a request from the state `from` to `to`, in every playlist, and
 * returns how many tracks moved.
 */
export const markRequestTracks = (
  database: DatabaseSync,
  requestId: number,
  from: TrackState,
  to: TrackState,
): number =>
  runInTransaction(database, () =>
    Number(
      database
        .prepare('UPDATE playlist_tracks SET state = ? WHERE release_request_id = ? AND state = ?')
        .run(to, requestId, from).changes,
    ),
  )

/**
 * Retries a request that failed or gave up: it becomes `queued` with no attempts, due at `now` and
 * without an error, and its `unavailable` tracks become `wanted` again. Returns false, changing
 * nothing, for a request in any other state.
 */
export const retryRequest = (database: DatabaseSync, id: number, now: string): boolean => {
  const retriedAt = toStoreTimestamp(now)

  return runInTransaction(database, () => {
    const { changes } = database
      .prepare(
        `UPDATE release_requests
         SET state = 'queued', attempts = 0, next_check_at = :now, last_error = NULL, state_changed_at = :now
         WHERE id = :id AND state IN (${quotedList(RETRYABLE_STATES)})`,
      )
      .run({ id, now: retriedAt })
    if (Number(changes) === 0) return false

    database
      .prepare("UPDATE playlist_tracks SET state = 'wanted' WHERE release_request_id = ? AND state = 'unavailable'")
      .run(id)
    return true
  })
}
