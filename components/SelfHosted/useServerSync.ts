"use client"

import type { Dispatch, SetStateAction } from "react"
import type { SelectedPlaylist } from "@/components/Dashboard/SelectedPlaylistsPanel"
import {
  fetchSelfHostedStatus,
  readStoredAccessCode,
  useSelfHostedStatus,
} from "@/components/SelfHosted/useSelfHostedStatus"
import { savePlaylistExportData, type PlaylistExportData, type PlaylistExportDataV2 } from "@/lib/export/track-export-cache"
import {
  SERVER_SYNC_POLL_MS,
  SERVER_SYNC_WAIT_LIMIT_MS,
  accessCodeLockedMessage,
  fetchSyncedPlaylists,
  isAuthFailure,
  isReconciled,
  submitPlaylistSnapshot,
  toSnapshotTrack,
} from "@/lib/self-hosted/sync-client"
import type { SyncedPlaylistSummary } from "@/lib/self-hosted/sync/types"
import type { SelfHostedStatus } from "@/lib/self-hosted/types"
import type { SpotifyPlaylistTrack, SpotifyTrack } from "@/types/spotify"

export { SERVER_SYNC_POLL_MS, SERVER_SYNC_WAIT_LIMIT_MS }

export const SERVER_EXPORT_ACCESS_CODE_REQUIRED = "Enter your access code in Settings → Self-hosted to export playlists"

export interface ServerSyncState {
  status: SelfHostedStatus | null
  accessCode: string
}

export type ServerExportRoute =
  | { kind: "browser" }
  | { kind: "server"; accessCode: string }
  | { kind: "needs-access-code"; message: string }

export interface ServerSyncAvailability extends ServerSyncState {
  isAvailable: boolean
}

/**
 * Reports the self-hosted status the dashboard last loaded, and the access code it sent with it.
 *
 * `status` is null until the server has answered. `isAvailable` is true once the server runs in self-hosted
 * mode and has accepted the access code, so the sync API can be called with it.
 */
export const useServerSync = (): ServerSyncAvailability => {
  const { status, accessCode } = useSelfHostedStatus(true)
  return { status, accessCode, isAvailable: status?.enabled === true && status.checks !== undefined }
}

const loadStatus = async (accessCode: string, signal: AbortSignal): Promise<SelfHostedStatus | null> => {
  try {
    return await fetchSelfHostedStatus(accessCode, signal)
  } catch (error) {
    if (signal.aborted) throw error
    return null
  }
}

/**
 * Decides where an export starting now sends its playlists.
 *
 * When the status is not known yet, or a different access code has been saved in this browser since it was
 * loaded, the status is fetched again with the saved code first. Hosted mode exports in the browser. In
 * self-hosted mode playlists go to the server with the accepted code, or, when the server has not accepted
 * a code, are not exported at all (`needs-access-code`, with the message to show: where to enter the code, or
 * how long the server's lockout lasts after too many wrong codes), so they never fall back to the browser silently.
 * A status that cannot be loaded keeps the last known one, and with none exports in the browser.
 */
export const resolveServerExportRoute = async (
  { status, accessCode }: ServerSyncState,
  signal: AbortSignal,
): Promise<ServerExportRoute> => {
  const storedCode = readStoredAccessCode()
  const isStale = status === null || (storedCode !== "" && storedCode !== accessCode)
  const currentStatus = isStale ? ((await loadStatus(storedCode, signal)) ?? status) : status

  if (currentStatus?.enabled !== true) return { kind: "browser" }
  if (currentStatus.checks !== undefined) return { kind: "server", accessCode: isStale ? storedCode : accessCode }
  return {
    kind: "needs-access-code",
    message: currentStatus.locked
      ? accessCodeLockedMessage(currentStatus.retryAfterSeconds ?? null)
      : SERVER_EXPORT_ACCESS_CODE_REQUIRED,
  }
}

/** Shows the given playlists' rows as finished with every track failed, for playlists that were never sent. */
export const markPlaylistsUnsent = (
  playlistIds: readonly string[],
  setSelectedPlaylistsStats: Dispatch<SetStateAction<SelectedPlaylist[]>>,
): void =>
  setSelectedPlaylistsStats((rows) =>
    rows.map((row) => (playlistIds.includes(row.id) ? { ...row, status: "exported", failed: row.total, progress: 100 } : row)),
  )

export interface ServerExportPlaylist {
  id: string
  name: string
  snapshot_id?: string
  isImported?: boolean
  tracks?: SpotifyTrack[]
}

export interface ServerExportOptions {
  playlists: ServerExportPlaylist[]
  accessCode: string
  isPublic: boolean
  signal: AbortSignal
  spotifyClient: {
    getAllPlaylistTracks: (playlistId: string, signal?: AbortSignal) => Promise<SpotifyPlaylistTrack[]>
  }
  setSelectedPlaylistsStats: Dispatch<SetStateAction<SelectedPlaylist[]>>
  setTrackExportCache: Dispatch<SetStateAction<Map<string, PlaylistExportData | PlaylistExportDataV2>>>
  toast: {
    showWarning: (message: string) => void
    showInfo: (message: string) => void
    showError: (message: string) => void
  }
  refreshNavidromePlaylists: () => Promise<unknown>
}

const pause = (milliseconds: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const rejectOnAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", rejectOnAbort)
      resolve()
    }, milliseconds)
    signal.addEventListener("abort", rejectOnAbort, { once: true })
  })

const loadTracks = async (
  playlist: ServerExportPlaylist,
  spotifyClient: ServerExportOptions["spotifyClient"],
  signal: AbortSignal,
): Promise<SpotifyTrack[]> =>
  playlist.isImported && playlist.tracks
    ? playlist.tracks
    : (await spotifyClient.getAllPlaylistTracks(playlist.id, signal))
        .map((playlistTrack) => playlistTrack.track)
        .filter((track): track is SpotifyTrack => track != null)

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

interface SubmittedPlaylist {
  playlist: ServerExportPlaylist
  snapshotAt: string
}

interface SubmissionResult {
  submitted: SubmittedPlaylist[]
  isClean: boolean
  isAuthStopped: boolean
}

type UpdateRow = (playlistId: string, changes: (row: SelectedPlaylist) => Partial<SelectedPlaylist>) => void

const recordImportedExport = (
  playlist: ServerExportPlaylist,
  reconciled: SyncedPlaylistSummary,
  setTrackExportCache: ServerExportOptions["setTrackExportCache"],
): void => {
  const exportRecord: PlaylistExportData = {
    spotifyPlaylistId: playlist.id,
    spotifySnapshotId: "",
    playlistName: playlist.name,
    navidromePlaylistId: reconciled.navidromePlaylistId ?? undefined,
    exportedAt: reconciled.lastReconciledAt ?? new Date().toISOString(),
    trackCount: reconciled.total,
    tracks: {},
    statistics: { total: 0, matched: 0, unmatched: 0, ambiguous: 0 },
  }
  savePlaylistExportData(playlist.id, exportRecord)
  setTrackExportCache((cache) => new Map(cache).set(playlist.id, exportRecord))
}

const percentDone = ({ total, counts }: SyncedPlaylistSummary): number =>
  total > 0 ? Math.round(((total - counts.pending) / total) * 100) : 0

const submitPlaylists = async (options: ServerExportOptions, updateRow: UpdateRow): Promise<SubmissionResult> => {
  const { playlists, accessCode, isPublic, signal, spotifyClient, toast } = options
  const submitted: SubmittedPlaylist[] = []
  let isClean = true

  for (const [index, playlist] of playlists.entries()) {
    updateRow(playlist.id, () => ({ status: "exporting" }))
    try {
      const tracks = await loadTracks(playlist, spotifyClient, signal)
      const summary = await submitPlaylistSnapshot(
        {
          spotifyPlaylistId: playlist.id,
          name: playlist.name,
          spotifySnapshotId: playlist.isImported ? "" : (playlist.snapshot_id ?? ""),
          isPublic,
          tracks: tracks.map(toSnapshotTrack),
        },
        accessCode,
        signal,
      )
      submitted.push({ playlist, snapshotAt: summary.snapshotAt })
    } catch (error) {
      if (signal.aborted) throw error
      isClean = false
      if (isAuthFailure(error)) {
        toast.showError(describeError(error))
        markPlaylistsUnsent(
          playlists.slice(index).map(({ id }) => id),
          options.setSelectedPlaylistsStats,
        )
        return { submitted, isClean, isAuthStopped: true }
      }
      markPlaylistsUnsent([playlist.id], options.setSelectedPlaylistsStats)
      toast.showError(`"${playlist.name}" could not be sent to the server: ${describeError(error)}`)
    }
  }

  return { submitted, isClean, isAuthStopped: false }
}

const finishPlaylist = (
  { playlist }: SubmittedPlaylist,
  reconciled: SyncedPlaylistSummary,
  options: ServerExportOptions,
  updateRow: UpdateRow,
): boolean => {
  updateRow(playlist.id, () => ({
    status: "exported",
    progress: 100,
    isServerExport: true,
    matched: reconciled.counts.matched,
    unmatched: reconciled.counts["not-found"],
    exported: reconciled.counts.matched,
  }))
  if (reconciled.lastError !== null) {
    options.toast.showWarning(`"${playlist.name}": ${reconciled.lastError}`)
    return false
  }
  if (playlist.isImported) recordImportedExport(playlist, reconciled, options.setTrackExportCache)
  return true
}

const waitForServer = async (
  submitted: SubmittedPlaylist[],
  options: ServerExportOptions,
  updateRow: UpdateRow,
): Promise<boolean> => {
  const { accessCode, signal, toast } = options
  const unfinished = new Map(submitted.map((submission) => [submission.playlist.id, submission]))
  const deadline = Date.now() + SERVER_SYNC_WAIT_LIMIT_MS
  let isClean = true
  let isAuthStopped = false

  while (unfinished.size > 0 && Date.now() < deadline) {
    await pause(SERVER_SYNC_POLL_MS, signal)
    let summaries: SyncedPlaylistSummary[]
    try {
      summaries = await fetchSyncedPlaylists(accessCode, signal)
    } catch (error) {
      if (signal.aborted) throw error
      if (!isAuthFailure(error)) continue
      toast.showError(describeError(error))
      isAuthStopped = true
      break
    }

    for (const summary of summaries) {
      const submission = unfinished.get(summary.spotifyPlaylistId)
      if (!submission) continue
      if (!isReconciled(summary, submission.snapshotAt)) {
        updateRow(submission.playlist.id, () => ({
          matched: summary.counts.matched,
          unmatched: summary.counts["not-found"],
          progress: percentDone(summary),
        }))
        continue
      }
      unfinished.delete(submission.playlist.id)
      isClean = finishPlaylist(submission, summary, options, updateRow) && isClean
    }
  }

  for (const { playlist } of unfinished.values()) {
    isClean = false
    updateRow(playlist.id, () => ({ status: "exported", progress: 100 }))
    if (!isAuthStopped) {
      toast.showInfo(`"${playlist.name}" is still matching on the server and will finish in the background`)
    }
  }
  return isClean
}

/**
 * Exports playlists through the self-hosted server instead of matching them in the browser.
 *
 * First every playlist's tracks are loaded and submitted as a snapshot, in order. A playlist whose tracks
 * cannot be loaded or whose snapshot the server refuses is reported and its tracks counted as failed, and
 * the next playlist is sent; a refused or rate-limited access code stops the submissions with one error and
 * counts every playlist not yet sent as failed. Then the server is polled every `SERVER_SYNC_POLL_MS` for all
 * submitted playlists together, updating each stats row until the server has reconciled its snapshot. A
 * failed poll is retried at the next interval, but a refused or rate-limited access code stops polling with
 * one error. A reconcile error is shown as a warning, and playlists still matching
 * `SERVER_SYNC_WAIT_LIMIT_MS` after polling began are left to finish in the background. A reconciled
 * imported playlist is recorded in the browser export cache, since only owned playlists are found through
 * their Navidrome comment. The Navidrome playlists are refreshed at the end.
 *
 * Resolves true when every playlist finished without an error. Rejects when the signal aborts; snapshots
 * already submitted carry on on the server.
 */
export const exportPlaylistsThroughServer = async (options: ServerExportOptions): Promise<boolean> => {
  const updateRow: UpdateRow = (playlistId, changes) =>
    options.setSelectedPlaylistsStats((rows) =>
      rows.map((row) => (row.id === playlistId ? { ...row, ...changes(row) } : row)),
    )

  const { submitted, isClean: isSubmissionClean, isAuthStopped } = await submitPlaylists(options, updateRow)
  if (isAuthStopped) {
    submitted.forEach(({ playlist }) => updateRow(playlist.id, () => ({ status: "exported", progress: 100 })))
  }
  const isWaitClean = isAuthStopped || (await waitForServer(submitted, options, updateRow))

  await options.refreshNavidromePlaylists()
  return isSubmissionClean && isWaitClean
}
