import 'server-only'
import type { DatabaseSync } from 'node:sqlite'
import type { LidarrAddPreferences } from '@/lib/self-hosted/config'
import { redactSecrets } from '@/lib/self-hosted/redact'
import { startChanges } from './advance-request'
import type { LidarrClient } from './client'
import {
  findRequest,
  markRequestTracks,
  updateRequest,
  type ExpectedRequest,
  type RequestChanges,
  type StoredRequest,
} from './request-store'
import { startRequest } from './start-request'

export type AttentionActionResult = { ok: true } | { ok: false; status: 404 | 409 | 502; error: string }

const NOT_FOUND: AttentionActionResult = { ok: false, status: 404, error: 'Request not found' }

const NOT_NEEDING_ATTENTION: AttentionActionResult = {
  ok: false,
  status: 409,
  error: 'Only a request that needs attention can try a different download',
}

const NOTHING_TO_REMOVE: AttentionActionResult = { ok: false, status: 409, error: 'There is no download to remove' }

const CHANGED_MEANWHILE: AttentionActionResult = {
  ok: false,
  status: 409,
  error: 'The request changed meanwhile; refresh and try again',
}

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const lidarrFailure = (error: string): AttentionActionResult => ({ ok: false, status: 502, error })

const expectedFrom = ({ state, attempts }: StoredRequest): ExpectedRequest => ({ state, attempts })

type SearchResult = { changes: RequestChanges; error: null } | { changes: Partial<RequestChanges>; error: string }

/**
 * Starts the request again after its download was removed. A started search or a release already held
 * takes the usual start changes; anything else keeps the request needing attention with the error and
 * without the removed record. Both count one attempt.
 */
const searchAgain = async (
  lidarr: LidarrClient,
  request: StoredRequest,
  preferences: LidarrAddPreferences,
  now: string,
  signal: AbortSignal,
  secrets: readonly string[],
): Promise<SearchResult> => {
  const attempts = request.attempts + 1
  const held = (message: string): SearchResult => {
    const error = redactSecrets(message, secrets)
    return { changes: { attempts, queueItemId: null, lastError: error }, error }
  }

  try {
    const outcome = await startRequest(lidarr, request, preferences, signal)
    return outcome.kind === 'searching' || outcome.kind === 'in-library'
      ? { changes: { ...startChanges(request, outcome, now), attempts }, error: null }
      : held(outcome.message)
  } catch (error) {
    return held(describeError(error))
  }
}

/**
 * Tries a different download for a request that needs attention: removes its held queue record from
 * Lidarr, which blocklists that release, then starts NaviSpot's own verified search for the album.
 *
 * Counts one attempt, even past the retry limit, and never gives up because of it. On success the request
 * is searching (or in the library) and its attention details are cleared. When the delete fails nothing
 * changes; when the delete succeeds but the search does not, the request keeps needing attention, without
 * the removed record, with the error stored. Every error is redacted with `secrets`.
 *
 * The change is written only while the request still has the state and attempts read at the start, so a
 * request tick running at the same time is never overwritten.
 *
 * Answers 404 for an unknown request, 409 for one that does not need attention, has no record to remove or
 * changed meanwhile, and 502 with the error when Lidarr fails.
 */
export const tryDifferentDownload = async (
  database: DatabaseSync,
  lidarr: LidarrClient,
  preferences: LidarrAddPreferences,
  requestId: number,
  now: string,
  signal: AbortSignal,
  secrets: readonly string[],
): Promise<AttentionActionResult> => {
  const request = findRequest(database, requestId)
  if (request === null) return NOT_FOUND
  if (request.state !== 'needs-attention') return NOT_NEEDING_ATTENTION
  if (request.queueItemId === null) return NOTHING_TO_REMOVE

  try {
    await lidarr.removeQueueItem(request.queueItemId, signal)
  } catch (error) {
    return lidarrFailure(redactSecrets(describeError(error), secrets))
  }

  const { changes, error } = await searchAgain(lidarr, request, preferences, now, signal, secrets)
  if (!updateRequest(database, requestId, changes, now, expectedFrom(request))) return CHANGED_MEANWHILE

  return error === null ? { ok: true } : lidarrFailure(error)
}

/**
 * Stops a request that needs attention: it gives up, its attention details are cleared and its `wanted`
 * tracks become `unavailable`. The retry route can start it again. Returns false, changing nothing, for an
 * unknown request, one in any other state, or one a request tick changed meanwhile.
 */
export const stopRequest = (database: DatabaseSync, requestId: number, now: string): boolean => {
  const request = findRequest(database, requestId)
  if (request?.state !== 'needs-attention') return false

  const stopped = updateRequest(
    database,
    requestId,
    { state: 'gave-up', nextCheckAt: now, queueItemId: null, attentionReason: null },
    now,
    expectedFrom(request),
  )
  if (stopped) markRequestTracks(database, requestId, 'wanted', 'unavailable')

  return stopped
}
