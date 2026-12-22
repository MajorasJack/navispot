import 'server-only'
import type { DatabaseSync } from 'node:sqlite'
import { isAbortError } from '@/lib/self-hosted/errors'
import { redactSecrets } from '@/lib/self-hosted/redact'
import { nowTimestamp } from '@/lib/self-hosted/store/time'
import type { ResolvedTrack } from '@/lib/self-hosted/sync/types'
import type { LidarrClient } from './client'
import { createRequests } from './request-store'
import { resolveTracks } from './resolve-tracks'
import {
  cancelWait,
  deferWait,
  findDueWaits,
  findWaitTracks,
  isWaitExpired,
  recordWaitCheck,
  type StoredWait,
} from './wait-store'

export interface WaitTickDependencies {
  database: DatabaseSync
  lidarr: LidarrClient | null
  secrets: readonly string[]
  now?: () => string
}

export const WAIT_BATCH_SIZE = 3

const BUSY_RETRY_MS = 15 * 60_000

type WaitTrack = ReturnType<typeof findWaitTracks>[number]

type RequestableRelease = NonNullable<ResolvedTrack['release']>

/** Recorded as a check's reason when Lidarr has downloaded the release and is waiting to import it, or failed to. */
export const WAITING_FOR_IMPORT_REASON = 'Downloaded, waiting for import in Lidarr'

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const groupByPlaylist = (tracks: WaitTrack[]): Map<string, WaitTrack[]> =>
  tracks.reduce(
    (byPlaylist, track) =>
      byPlaylist.set(track.spotifyPlaylistId, [...(byPlaylist.get(track.spotifyPlaylistId) ?? []), track]),
    new Map<string, WaitTrack[]>(),
  )

/**
 * Creates the wait tick, run after the request tick on every reconciler tick. With no Lidarr
 * configured it does nothing. Otherwise it checks up to `WAIT_BATCH_SIZE` waits that are due, one
 * at a time:
 *
 * - a wait whose song is no longer `not-found` or `unavailable` in any playlist, or that has lasted
 *   its 30 days, is removed without resolving;
 * - otherwise the first waiting track is resolved in the wait's mode, asking MusicBrainz afresh rather than
 *   reusing a cached "not found". A release found, not blocked
 *   by an artist name clash and not downloaded and waiting for import in Lidarr, is requested for the song in every playlist it waits in and
 *   the wait is removed; when no song could be linked a check is recorded instead;
 * - a busy or unreachable service defers the wait by 15 minutes without counting a check;
 * - anything else, including an unexpected error, records a check with the reason, redacted.
 *
 * @throws AbortError when the signal is aborted
 */
export const createWaitTick =
  ({ database, lidarr, secrets, now: clock = nowTimestamp }: WaitTickDependencies) =>
  async (signal: AbortSignal): Promise<void> => {
    if (lidarr === null) return

    const now = clock()
    const recordCheck = (wait: StoredWait, reason: string | null): void =>
      recordWaitCheck(database, wait.trackKey, now, reason === null ? null : redactSecrets(reason, secrets))

    const requestRelease = (wait: StoredWait, tracks: WaitTrack[], release: RequestableRelease): void => {
      const linkedTracks = [...groupByPlaylist(tracks)].reduce(
        (linked, [spotifyPlaylistId, playlistTracks]) =>
          linked +
          createRequests(
            database,
            spotifyPlaylistId,
            playlistTracks.map(({ position }) => ({
              position,
              foreignAlbumId: release.foreignAlbumId,
              albumTitle: release.albumTitle,
              artistName: release.artistName,
              mode: wait.mode,
            })),
            now,
          ).linkedTracks,
        0,
      )

      if (linkedTracks > 0) cancelWait(database, wait.trackKey)
      else recordCheck(wait, null)
    }

    const checkWait = async (wait: StoredWait): Promise<void> => {
      const tracks = findWaitTracks(database, wait.trackKey)
      if (tracks.length === 0 || isWaitExpired(wait, now)) {
        cancelWait(database, wait.trackKey)
        return
      }

      const [resolved] = await resolveTracks({ lidarr, fresh: true }, [tracks[0]], wait.mode, signal)
      if (resolved === undefined) return recordCheck(wait, null)

      const { release, error, errorKind } = resolved
      if (release !== null && release.blockedReason === undefined && !release.waitingForImport) {
        return requestRelease(wait, tracks, release)
      }
      if (errorKind === 'temporary') return deferWait(database, wait.trackKey, BUSY_RETRY_MS, now)

      recordCheck(wait, error ?? release?.blockedReason ?? (release?.waitingForImport ? WAITING_FOR_IMPORT_REASON : null))
    }

    for (const wait of findDueWaits(database, now, WAIT_BATCH_SIZE)) {
      if (signal.aborted) return
      try {
        await checkWait(wait)
      } catch (error) {
        if (isAbortError(error) || signal.aborted) throw error
        recordCheck(wait, describeError(error))
      }
    }
  }
