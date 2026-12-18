import 'server-only'
import type { DatabaseSync } from 'node:sqlite'
import type { LidarrAddPreferences } from '@/lib/self-hosted/config'
import { redactSecrets } from '@/lib/self-hosted/redact'
import { nowTimestamp, toStoreTimestamp } from '@/lib/self-hosted/store/time'
import {
  advanceRequest,
  failedChanges,
  hasImportFailed,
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

const isAbortError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const after = (now: string, durationMs: number): string => toStoreTimestamp(new Date(Date.parse(now) + durationMs))

const FOLLOWED_STATES = new Set<StoredRequest['state']>(['searching', 'downloading', 'importing'])

const earliestSearch = (requests: StoredRequest[]): string | null =>
  requests.filter(({ state }) => FOLLOWED_STATES.has(state)).reduce<string | null>(
    (earliest, { lastSearchAt }) =>
      lastSearchAt !== null && (earliest === null || Date.parse(lastSearchAt) < Date.parse(earliest))
        ? lastSearchAt
        : earliest,
    null,
  )

const indexQueue = (queue: LidarrQueueItem[]): Map<number, LidarrQueueItem> =>
  queue.reduce((byAlbum, item) => {
    const existing = byAlbum.get(item.albumId)
    return existing !== undefined && hasImportFailed(existing)
      ? byAlbum
      : byAlbum.set(item.albumId, item)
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
  const since = earliestSearch(requests)
  const [queue, history] = await Promise.all([
    lidarr.getQueue(signal),
    since === null ? Promise.resolve([]) : lidarr.getHistorySince(since, signal),
  ])

  return { queueByAlbum: indexQueue(queue), historyByAlbum: groupHistory(history) }
}

/**
 * Creates the request tick, run after the playlist sync on every reconciler tick. It loads up to
 * twenty due requests and, with none due or no Lidarr configured, makes no Lidarr call. Otherwise
 * it reads Lidarr's queue once, and its history since the earliest last search of the due requests
 * it is following (searching, downloading or importing), then starts each queued or failed request while fewer
 * than `MAX_ACTIVE_SEARCHES` are searching or downloading, and advances every other one.
 *
 * A request that gives up or is not found moves its `wanted` tracks to `unavailable`. When Lidarr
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
      updateRequest(database, request.id, { ...changes, lastError }, now)
      if (changes.state !== undefined && TRACKS_LOST_STATES.has(changes.state)) {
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
