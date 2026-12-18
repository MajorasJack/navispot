import 'server-only'
import { toStoreTimestamp } from '@/lib/self-hosted/store/time'
import type { ReleaseRequestState } from '@/lib/self-hosted/sync/types'
import type { LidarrClient, LidarrHistoryEvent, LidarrQueueItem } from './client'
import type { RequestChanges, StoredRequest } from './request-store'
import { isAlbumComplete, isTransientLidarrError, type StartOutcome } from './start-request'
import { LidarrError, type LidarrAlbum } from './types'

export const RETRY_DELAYS_MS = [3_600_000, 21_600_000, 86_400_000, 259_200_000]
export const MAX_ACTIVE_SEARCHES = 3
export const SEARCH_CHECK_MS = 60_000
export const STATUS_CHECK_MS = 300_000
export const TRANSIENT_RETRY_MS = 300_000
export const NO_GRAB_GRACE_MS = 120_000
export const IMPORT_TIMEOUT_MS = 3_600_000
export const SEARCH_UNVERIFIED_TIMEOUT_MS = 600_000

export interface LidarrSnapshot {
  queueByAlbum: Map<number, LidarrQueueItem>
  historyByAlbum: Map<number, LidarrHistoryEvent[]>
}

type AdvancedChanges = RequestChanges & { state: ReleaseRequestState }

const IMPORT_FAILED_STATES = new Set(['importFailed', 'importBlocked'])

const OUTCOME_EVENTS = new Set([
  'grabbed',
  'downloadFailed',
  'downloadImported',
  'trackFileImported',
  'albumImportIncomplete',
])

const after = (now: string, durationMs: number): string => toStoreTimestamp(new Date(Date.parse(now) + durationMs))

const elapsedSince = (since: string | null, now: string): number =>
  since === null ? Number.POSITIVE_INFINITY : Date.parse(now) - Date.parse(since)

const currentChanges = (request: StoredRequest): RequestChanges => ({
  state: request.state,
  lidarrAlbumId: request.lidarrAlbumId,
  lidarrArtistId: request.lidarrArtistId,
  lidarrCommandId: request.lidarrCommandId,
  searchBaseline: request.searchBaseline,
  attempts: request.attempts,
  lastSearchAt: request.lastSearchAt,
  nextCheckAt: request.nextCheckAt,
  lastError: request.lastError,
})

const recheck = (
  request: StoredRequest,
  state: ReleaseRequestState,
  delayMs: number,
  now: string,
): AdvancedChanges => ({ ...currentChanges(request), state, nextCheckAt: after(now, delayMs) })

const inLibrary = (request: StoredRequest, now: string): AdvancedChanges => ({
  ...currentChanges(request),
  state: 'in-library',
  nextCheckAt: now,
  lastError: null,
})

/**
 * Records a failed attempt. Each failure schedules the next attempt after the matching entry of
 * `RETRY_DELAYS_MS` (1, 6, 24 then 72 hours); the failure after the last delay gives up. The
 * message is stored as given, so the caller redacts it.
 */
export const failedChanges = (request: StoredRequest, message: string, now: string): RequestChanges => {
  const attempts = request.attempts + 1
  const delayMs = RETRY_DELAYS_MS[request.attempts]

  return delayMs === undefined
    ? { ...currentChanges(request), state: 'gave-up', attempts, nextCheckAt: now, lastError: message }
    : { ...currentChanges(request), state: 'failed', attempts, nextCheckAt: after(now, delayMs), lastError: message }
}

/**
 * Turns the outcome of `startRequest` into the request's changes: a release already held is in the
 * library, a started search is checked again in `SEARCH_CHECK_MS`, a release Lidarr cannot find is
 * `not-found`, and any other failure counts as an attempt through `failedChanges`.
 */
export const startChanges = (request: StoredRequest, outcome: StartOutcome, now: string): RequestChanges => {
  switch (outcome.kind) {
    case 'in-library':
      return {
        ...inLibrary(request, now),
        lidarrAlbumId: outcome.lidarrAlbumId,
        lidarrArtistId: outcome.lidarrArtistId,
      }
    case 'searching':
      return {
        ...currentChanges(request),
        state: 'searching',
        lidarrAlbumId: outcome.lidarrAlbumId,
        lidarrArtistId: outcome.lidarrArtistId,
        lidarrCommandId: outcome.commandId,
        searchBaseline: outcome.searchBaseline,
        lastSearchAt: now,
        nextCheckAt: after(now, SEARCH_CHECK_MS),
        lastError: null,
      }
    case 'not-found':
      return { ...currentChanges(request), state: 'not-found', nextCheckAt: now, lastError: outcome.message }
    case 'failed':
      return failedChanges(request, outcome.message, now)
  }
}

const eventsSinceSearch = (request: StoredRequest, albumId: number, snapshot: LidarrSnapshot): LidarrHistoryEvent[] =>
  (snapshot.historyByAlbum.get(albumId) ?? []).filter(
    ({ eventType, date }) =>
      OUTCOME_EVENTS.has(eventType) &&
      request.lastSearchAt !== null &&
      Date.parse(date) >= Date.parse(request.lastSearchAt),
  )

const latestEvent = (events: LidarrHistoryEvent[]): LidarrHistoryEvent | undefined =>
  events.reduce<LidarrHistoryEvent | undefined>(
    (latest, event) => (latest === undefined || Date.parse(event.date) >= Date.parse(latest.date) ? event : latest),
    undefined,
  )

/**
 * Tells whether a queued download finished but Lidarr could not import it.
 */
export const hasImportFailed = (queueItem: LidarrQueueItem): boolean =>
  IMPORT_FAILED_STATES.has(queueItem.trackedDownloadState)

const importFailure = (queueItem: LidarrQueueItem | undefined): string | null =>
  queueItem !== undefined && hasImportFailed(queueItem)
    ? (queueItem.statusMessage ?? 'Lidarr downloaded the release but could not import it')
    : null

const applyOutcomeRule = (
  request: StoredRequest,
  album: LidarrAlbum,
  albumId: number,
  snapshot: LidarrSnapshot,
  now: string,
): RequestChanges => {
  if (isAlbumComplete(album)) return inLibrary(request, now)

  const queueItem = snapshot.queueByAlbum.get(albumId)
  const queueFailure = importFailure(queueItem)
  if (queueFailure !== null) return failedChanges(request, queueFailure, now)
  if (queueItem !== undefined) return recheck(request, 'downloading', STATUS_CHECK_MS, now)

  const latest = latestEvent(eventsSinceSearch(request, albumId, snapshot))
  switch (latest?.eventType) {
    case 'downloadFailed':
      return failedChanges(request, latest.message ?? 'The download failed', now)
    case 'albumImportIncomplete':
      return failedChanges(request, latest.message ?? 'Lidarr imported only part of the release', now)
    case 'downloadImported':
    case 'trackFileImported':
    case 'grabbed':
      return recheck(request, 'importing', STATUS_CHECK_MS, now)
  }

  return elapsedSince(request.lastSearchAt, now) < NO_GRAB_GRACE_MS
    ? recheck(request, request.state, SEARCH_CHECK_MS, now)
    : failedChanges(request, 'Lidarr found no release to download', now)
}

const normaliseSearchTime = (lastSearchTime: string | null | undefined): string | null => {
  if (lastSearchTime === null || lastSearchTime === undefined) return null

  try {
    return toStoreTimestamp(lastSearchTime)
  } catch {
    throw new LidarrError('bad-response', 'Lidarr returned an invalid date')
  }
}

const advanceSearch = async (
  lidarr: LidarrClient,
  request: StoredRequest,
  album: LidarrAlbum,
  albumId: number,
  snapshot: LidarrSnapshot,
  now: string,
  signal: AbortSignal,
): Promise<RequestChanges> => {
  if (isAlbumComplete(album)) return inLibrary(request, now)

  const status = request.lidarrCommandId === null ? null : await lidarr.getCommandStatus(request.lidarrCommandId, signal)
  if (status === 'queued' || status === 'started') return recheck(request, 'searching', SEARCH_CHECK_MS, now)
  if (status === 'failed') return failedChanges(request, "Lidarr's search failed", now)

  const lastSearchTime = normaliseSearchTime(album.lastSearchTime)
  const searchRan = lastSearchTime !== null && lastSearchTime !== request.searchBaseline
  if (searchRan) return applyOutcomeRule(request, album, albumId, snapshot, now)

  return status === null && elapsedSince(request.lastSearchAt, now) < SEARCH_UNVERIFIED_TIMEOUT_MS
    ? recheck(request, 'searching', SEARCH_CHECK_MS, now)
    : failedChanges(request, "Lidarr's search did not run", now)
}

const advanceImport = (
  request: StoredRequest,
  album: LidarrAlbum,
  albumId: number,
  snapshot: LidarrSnapshot,
  now: string,
): RequestChanges => {
  if (isAlbumComplete(album)) return inLibrary(request, now)

  const queueFailure = importFailure(snapshot.queueByAlbum.get(albumId))
  if (queueFailure !== null) return failedChanges(request, queueFailure, now)

  const latest = latestEvent(eventsSinceSearch(request, albumId, snapshot))
  if (latest?.eventType === 'albumImportIncomplete') {
    return failedChanges(request, latest.message ?? 'Lidarr imported only part of the release', now)
  }

  return elapsedSince(request.stateChangedAt, now) > IMPORT_TIMEOUT_MS
    ? failedChanges(request, 'Lidarr did not finish importing the download', now)
    : recheck(request, 'importing', STATUS_CHECK_MS, now)
}

const decide = async (
  lidarr: LidarrClient,
  request: StoredRequest,
  albumId: number,
  snapshot: LidarrSnapshot,
  now: string,
  signal: AbortSignal,
): Promise<RequestChanges> => {
  const album = await lidarr.getAlbum(albumId, signal)

  switch (request.state) {
    case 'searching':
      return advanceSearch(lidarr, request, album, albumId, snapshot, now, signal)
    case 'downloading':
      return applyOutcomeRule(request, album, albumId, snapshot, now)
    default:
      return advanceImport(request, album, albumId, snapshot, now)
  }
}

/**
 * Decides the next step for a request Lidarr is searching for, downloading or importing, from the
 * album's files and search time, the search command's status and the tick's queue and history
 * snapshot (only events on or after the request's last search count). Queued and failed requests
 * are started by the request tick instead.
 *
 * Every non-terminal result sets `nextCheckAt`. Lidarr errors that are not transient fail the
 * attempt through `failedChanges`; messages are returned unredacted. This makes no database writes.
 *
 * @throws LidarrError when Lidarr is unreachable or rejects the API key, so the tick can postpone without counting an attempt
 * @throws AbortError when the signal is aborted
 * @throws Error when the request is not searching, downloading or importing
 */
export const advanceRequest = async (
  lidarr: LidarrClient,
  request: StoredRequest,
  snapshot: LidarrSnapshot,
  now: string,
  signal: AbortSignal,
): Promise<AdvancedChanges> => {
  if (request.state !== 'searching' && request.state !== 'downloading' && request.state !== 'importing') {
    throw new Error(`A ${request.state} request is started by the request tick, not advanced`)
  }
  if (request.lidarrAlbumId === null) {
    return failedChanges(request, 'NaviSpot lost track of the album in Lidarr', now)
  }

  try {
    return await decide(lidarr, request, request.lidarrAlbumId, snapshot, now, signal)
  } catch (error) {
    if (error instanceof LidarrError && !isTransientLidarrError(error)) {
      return failedChanges(request, error.message, now)
    }
    throw error
  }
}
