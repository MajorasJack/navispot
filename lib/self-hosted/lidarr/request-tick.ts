import 'server-only'
import type { DatabaseSync } from 'node:sqlite'
import type { LidarrAddPreferences } from '@/lib/self-hosted/config'
import { isAbortError } from '@/lib/self-hosted/errors'
import { redactSecrets } from '@/lib/self-hosted/redact'
import { after, nowTimestamp } from '@/lib/self-hosted/store/time'
import {
  advanceRequest,
  failedChanges,
  hasImportFailed,
  historyWindowStart,
  MAX_ACTIVE_SEARCHES,
  SEARCH_CHECK_MS,
  startChanges,
  TRANSIENT_RETRY_MS,
  type LidarrSnapshot,
} from './advance-request'
import type { LidarrClient, LidarrHistoryEvent, LidarrQueueItem } from './client'
import {
  countActiveSearches,
  findDueRequests,
  markRequestTracks,
  updateRequest,
  type RequestChanges,
  type StoredRequest,
} from './request-store'
import { isTransientLidarrError, startRequest } from './start-request'
import { LidarrError } from './types'

export interface RequestTickDependencies {
  database: DatabaseSync
  lidarr: LidarrClient | null
  preferences: LidarrAddPreferences
  secrets: readonly string[]
  now?: () => string
}

const DUE_REQUEST_LIMIT = 20

const ERROR_PREFIX = 'Lidarr: '

const TRACKS_LOST_STATES = new Set<RequestChanges['state']>(['gave-up', 'not-found'])

class PostponeRequests extends Error {
  constructor(readonly lidarrError: LidarrError) {
    super(lidarrError.message)
  }
}

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const FOLLOWED_STATES = new Set<StoredRequest['state']>(['searching', 'downloading', 'importing', 'needs-attention'])

const EMPTY_SNAPSHOT: LidarrSnapshot = { queueByAlbum: new Map(), historyByAlbum: new Map() }

const isFollowed = ({ state }: StoredRequest): boolean => FOLLOWED_STATES.has(state)

const earliestWindowStart = (requests: StoredRequest[]): string | null =>
  requests
    .map(historyWindowStart)
    .reduce<string | null>(
      (earliest, windowStart) =>
        windowStart !== null && (earliest === null || Date.parse(windowStart) < Date.parse(earliest))
          ? windowStart
          : earliest,
      null,
    )

const isNewer = (candidate: LidarrQueueItem, existing: LidarrQueueItem): boolean =>
  candidate.added !== null && existing.added !== null && candidate.added !== existing.added
    ? Date.parse(candidate.added) > Date.parse(existing.added)
    : candidate.id > existing.id

const isPreferred = (candidate: LidarrQueueItem, existing: LidarrQueueItem): boolean =>
  hasImportFailed(candidate) === hasImportFailed(existing) ? isNewer(candidate, existing) : hasImportFailed(candidate)

/**
 * Keeps one queue record per album: the newest one Lidarr will not import when there is one,
 * otherwise the newest. Newest compares the `added` times, or the ids when either has none.
 */
const indexQueue = (queue: LidarrQueueItem[]): Map<number, LidarrQueueItem> =>
  queue.reduce((byAlbum, item) => {
    const existing = byAlbum.get(item.albumId)
    return existing === undefined || isPreferred(item, existing) ? byAlbum.set(item.albumId, item) : byAlbum
  }, new Map<number, LidarrQueueItem>())

const groupHistory = (history: LidarrHistoryEvent[]): Map<number, LidarrHistoryEvent[]> =>
  history.reduce(
    (byAlbum, event) => byAlbum.set(event.albumId, [...(byAlbum.get(event.albumId) ?? []), event]),
    new Map<number, LidarrHistoryEvent[]>(),
  )

const readSnapshot = async (
  lidarr: LidarrClient,
  requests: StoredRequest[],
  signal: AbortSignal,
): Promise<LidarrSnapshot> => {
  const followedRequests = requests.filter(isFollowed)
  if (followedRequests.length === 0) return EMPTY_SNAPSHOT

  const since = earliestWindowStart(followedRequests)
  const [queue, history] = await Promise.all([
    lidarr.getQueue(signal),
    since === null ? Promise.resolve([]) : lidarr.getHistorySince(since, signal),
  ])

  return { queueByAlbum: indexQueue(queue), historyByAlbum: groupHistory(history) }
}

/**
 * Creates the request tick, run after the playlist sync on every reconciler tick. It loads up to
 * twenty due requests and, with none due or no Lidarr configured, makes no Lidarr call. When any
 * due request is being followed (searching, downloading, importing or needing attention) it reads
 * Lidarr's queue once, and its history from the earliest `historyWindowStart` among them. It then
 * starts each queued or failed request while fewer than `MAX_ACTIVE_SEARCHES` are searching or
 * downloading, and advances every other one.
 *
 * Every change is written only while the request still has the state and attempts the tick read,
 * so a request reset in the meantime is left for the next tick to decide again. A request that
 * gives up or is not found moves its `wanted` tracks to `unavailable`. When Lidarr
 * is unreachable or rejects the key, the request and every one after it are postponed by
 * `TRANSIENT_RETRY_MS` without counting an attempt and the tick stops. Any other unexpected error
 * fails that request's attempt and the tick carries on. Stored errors are redacted.
 *
 * @throws AbortError when the signal is aborted
 */
export const createRequestTick =
  ({ database, lidarr, preferences, secrets, now: clock = nowTimestamp }: RequestTickDependencies) =>
  async (signal: AbortSignal): Promise<void> => {
    if (lidarr === null) return

    const now = clock()
    const dueRequests = findDueRequests(database, now, DUE_REQUEST_LIMIT)
    if (dueRequests.length === 0) return

    const apply = (request: StoredRequest, changes: Partial<RequestChanges>): void => {
      const lastError = changes.lastError ? redactSecrets(changes.lastError, secrets) : changes.lastError
      const applied = updateRequest(database, request.id, { ...changes, lastError }, now, {
        state: request.state,
        attempts: request.attempts,
      })
      if (applied && changes.state !== undefined && TRACKS_LOST_STATES.has(changes.state)) {
        markRequestTracks(database, request.id, 'wanted', 'unavailable')
      }
    }

    const nextChanges = async (request: StoredRequest, snapshot: LidarrSnapshot): Promise<Partial<RequestChanges>> => {
      if (request.state !== 'queued' && request.state !== 'failed') {
        return advanceRequest(lidarr, request, snapshot, now, signal)
      }
      if (countActiveSearches(database) >= MAX_ACTIVE_SEARCHES) {
        return { nextCheckAt: after(now, SEARCH_CHECK_MS) }
      }

      return startChanges(request, await startRequest(lidarr, request, preferences, signal), now)
    }

    const advanceOne = async (request: StoredRequest, snapshot: LidarrSnapshot): Promise<void> => {
      try {
        apply(request, await nextChanges(request, snapshot))
      } catch (error) {
        if (isAbortError(error)) throw error
        if (error instanceof LidarrError && isTransientLidarrError(error)) throw new PostponeRequests(error)
        apply(request, failedChanges(request, describeError(error), now))
      }
    }

    const postpone = (requests: StoredRequest[], error: LidarrError): void => {
      const lastError = `${ERROR_PREFIX}${error.message}`
      requests.forEach((request) => apply(request, { nextCheckAt: after(now, TRANSIENT_RETRY_MS), lastError }))
    }

    let snapshot: LidarrSnapshot
    try {
      snapshot = await readSnapshot(lidarr, dueRequests, signal)
    } catch (error) {
      if (error instanceof LidarrError) return postpone(dueRequests, error)
      throw error
    }

    for (const [index, request] of dueRequests.entries()) {
      if (signal.aborted) return
      try {
        await advanceOne(request, snapshot)
      } catch (error) {
        if (error instanceof PostponeRequests) return postpone(dueRequests.slice(index), error.lidarrError)
        throw error
      }
    }
  }
