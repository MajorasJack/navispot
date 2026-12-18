"use client"

import type { Dispatch, SetStateAction } from "react"
import type { SelectedPlaylist } from "@/components/Dashboard/SelectedPlaylistsPanel"
import { useSelfHostedStatus } from "@/components/SelfHosted/useSelfHostedStatus"
import {
  SERVER_SYNC_POLL_MS,
  SERVER_SYNC_WAIT_LIMIT_MS,
  fetchSyncedPlaylists,
  isReconciled,
  submitPlaylistSnapshot,
  toSnapshotTrack,
} from "@/lib/self-hosted/sync-client"
import type { SyncedPlaylistSummary } from "@/lib/self-hosted/sync/types"
import type { SpotifyPlaylistTrack, SpotifyTrack } from "@/types/spotify"

export { SERVER_SYNC_POLL_MS, SERVER_SYNC_WAIT_LIMIT_MS }

export interface ServerSyncState {
  isAvailable: boolean
  accessCode: string
}

/**
 * Reports whether the dashboard can export playlists through the self-hosted server.
 *
 * Available once the server reports self-hosted mode with its connection checks, which it only does after
 * accepting the stored access code.
 */
export const useServerSync = (): ServerSyncState => {
  const { status, accessCode } = useSelfHostedStatus(true)
  return { isAvailable: status?.enabled === true && status.checks !== undefined, accessCode }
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
  toast: { showWarning: (message: string) => void; showInfo: (message: string) => void }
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
    const latest = (await fetchSyncedPlaylists(options.accessCode, options.signal)).find(
      (summary) => summary.spotifyPlaylistId === playlistId,
    )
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
 * that snapshot, updating the playlist's stats row as it goes. A reconcile error is shown as a warning,
 * and a playlist still matching after `SERVER_SYNC_WAIT_LIMIT_MS` is left to finish in the background.
 * The Navidrome playlists are refreshed once every playlist is done.
 *
 * Resolves true when every playlist finished without an error. Rejects when a request fails or the
 * signal aborts; snapshots already submitted carry on on the server.
 */
export const exportPlaylistsThroughServer = async (options: ServerExportOptions): Promise<boolean> => {
  const { playlists, accessCode, isPublic, signal, spotifyClient, setSelectedPlaylistsStats, toast } = options
  const updateRow = (playlistId: string, changes: Partial<SelectedPlaylist>): void =>
    setSelectedPlaylistsStats((rows) => rows.map((row) => (row.id === playlistId ? { ...row, ...changes } : row)))
  let isClean = true

  for (const playlist of playlists) {
    updateRow(playlist.id, { status: "exporting" })
    const tracks = await loadTracks(playlist, spotifyClient, signal)
    const submitted = await submitPlaylistSnapshot(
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

    const reconciled = await waitForReconcile(playlist.id, submitted.snapshotAt, options, (summary) =>
      updateRow(playlist.id, {
        matched: summary.counts.matched,
        unmatched: summary.counts["not-found"],
        progress: percentDone(summary),
      }),
    )

    if (!reconciled) {
      isClean = false
      updateRow(playlist.id, { status: "exported", progress: 100 })
      toast.showInfo(`"${playlist.name}" is still matching on the server and will finish in the background`)
      continue
    }

    updateRow(playlist.id, {
      status: "exported",
      progress: 100,
      matched: reconciled.counts.matched,
      unmatched: reconciled.counts["not-found"],
      exported: reconciled.counts.matched,
    })
    if (reconciled.lastError !== null) {
      isClean = false
      toast.showWarning(`"${playlist.name}": ${reconciled.lastError}`)
    }
  }

  await options.refreshNavidromePlaylists()
  return isClean
}
