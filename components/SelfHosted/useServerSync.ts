"use client"

import type { Dispatch, SetStateAction } from "react"
import type { SelectedPlaylist } from "@/components/Dashboard/SelectedPlaylistsPanel"
import { readStoredAccessCode, useSelfHostedStatus } from "@/components/SelfHosted/useSelfHostedStatus"
import { savePlaylistExportData, type PlaylistExportData, type PlaylistExportDataV2 } from "@/lib/export/track-export-cache"
import {
  SERVER_SYNC_POLL_MS,
  SERVER_SYNC_WAIT_LIMIT_MS,
  fetchSyncedPlaylists,
  isAuthFailure,
  isReconciled,
  submitPlaylistSnapshot,
  toSnapshotTrack,
} from "@/lib/self-hosted/sync-client"
import type { SyncedPlaylistSummary } from "@/lib/self-hosted/sync/types"
import type { SpotifyPlaylistTrack, SpotifyTrack } from "@/types/spotify"

export { SERVER_SYNC_POLL_MS, SERVER_SYNC_WAIT_LIMIT_MS }

export interface ServerSyncState {
  isAvailable: boolean
  isEnabled: boolean
  accessCode: string
}

/**
 * Reports whether the dashboard can export playlists through the self-hosted server.
 *
 * Available once the server reports self-hosted mode with its connection checks, which it only does after
 * accepting the access code it was sent; `accessCode` is that code.
 */
export const useServerSync = (): ServerSyncState => {
  const { status, accessCode } = useSelfHostedStatus(true)
  return {
    isAvailable: status?.enabled === true && status.checks !== undefined,
    isEnabled: status?.enabled === true,
    accessCode,
  }
}

/**
 * Chooses the access code an export starting now should send to the server, or null to export in the browser.
 *
 * The code saved in this browser wins over the one the status check used, so a code saved after the
 * dashboard loaded is sent. When the checked code was refused, a different saved code is still tried; the
 * server answers 401 if it is wrong too.
 */
export const resolveServerExportAccessCode = ({ isAvailable, isEnabled, accessCode }: ServerSyncState): string | null => {
  const storedCode = readStoredAccessCode()
  if (isAvailable) return storedCode || accessCode
  return isEnabled && storedCode !== "" && storedCode !== accessCode ? storedCode : null
}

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

const fetchSummary = async (
  playlistId: string,
  options: ServerExportOptions,
): Promise<SyncedPlaylistSummary | undefined> => {
  try {
    return (await fetchSyncedPlaylists(options.accessCode, options.signal)).find(
      (summary) => summary.spotifyPlaylistId === playlistId,
    )
  } catch (error) {
    if (options.signal.aborted) throw error
    return undefined
  }
}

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

const waitForReconcile = async (
  playlistId: string,
  submittedSnapshotAt: string,
  options: ServerExportOptions,
  onProgress: (summary: SyncedPlaylistSummary) => void,
): Promise<SyncedPlaylistSummary | null> => {
  const deadline = Date.now() + SERVER_SYNC_WAIT_LIMIT_MS
  while (Date.now() < deadline) {
    await pause(SERVER_SYNC_POLL_MS, options.signal)
    const latest = await fetchSummary(playlistId, options)
    if (!latest) continue
    if (isReconciled(latest, submittedSnapshotAt)) return latest
    onProgress(latest)
  }
  return null
}

/**
 * Exports playlists through the self-hosted server instead of matching them in the browser.
 *
 * Each playlist's tracks are submitted as a snapshot, then the server is polled until it has reconciled
 * that snapshot, updating the playlist's stats row as it goes. A failed poll is retried at the next
 * interval. A reconcile error is shown as a warning, and a playlist still matching after
 * `SERVER_SYNC_WAIT_LIMIT_MS` is left to finish in the background. A snapshot the server refuses is
 * reported and its tracks counted as failed, and the next playlist is sent; a refused or rate-limited
 * access code stops the server export with one error instead. A reconciled imported playlist is recorded
 * in the browser export cache, since only owned playlists are found through their Navidrome comment. The
 * Navidrome playlists are refreshed at the end.
 *
 * Resolves true when every playlist finished without an error. Rejects when loading Spotify tracks fails
 * or the signal aborts; snapshots already submitted carry on on the server.
 */
export const exportPlaylistsThroughServer = async (options: ServerExportOptions): Promise<boolean> => {
  const { playlists, accessCode, isPublic, signal, spotifyClient, setSelectedPlaylistsStats, toast } = options
  const updateRow = (playlistId: string, changes: (row: SelectedPlaylist) => Partial<SelectedPlaylist>): void =>
    setSelectedPlaylistsStats((rows) => rows.map((row) => (row.id === playlistId ? { ...row, ...changes(row) } : row)))
  let isClean = true

  for (const playlist of playlists) {
    updateRow(playlist.id, () => ({ status: "exporting" }))
    const tracks = await loadTracks(playlist, spotifyClient, signal)

    let submitted: SyncedPlaylistSummary
    try {
      submitted = await submitPlaylistSnapshot(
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
    } catch (error) {
      if (signal.aborted) throw error
      isClean = false
      updateRow(playlist.id, (row) => ({ status: "exported", failed: row.total, progress: 100 }))
      if (isAuthFailure(error)) {
        toast.showError(describeError(error))
        break
      }
      toast.showError(`"${playlist.name}" could not be sent to the server: ${describeError(error)}`)
      continue
    }

    const reconciled = await waitForReconcile(playlist.id, submitted.snapshotAt, options, (summary) =>
      updateRow(playlist.id, () => ({
        matched: summary.counts.matched,
        unmatched: summary.counts["not-found"],
        progress: percentDone(summary),
      })),
    )

    if (!reconciled) {
      isClean = false
      updateRow(playlist.id, () => ({ status: "exported", progress: 100 }))
      toast.showInfo(`"${playlist.name}" is still matching on the server and will finish in the background`)
      continue
    }

    updateRow(playlist.id, () => ({
      status: "exported",
      progress: 100,
      matched: reconciled.counts.matched,
      unmatched: reconciled.counts["not-found"],
      exported: reconciled.counts.matched,
    }))
    if (reconciled.lastError !== null) {
      isClean = false
      toast.showWarning(`"${playlist.name}": ${reconciled.lastError}`)
    } else if (playlist.isImported) {
      recordImportedExport(playlist, reconciled, options.setTrackExportCache)
    }
  }

  await options.refreshNavidromePlaylists()
  return isClean
}
