"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { LidarrReviewDialog } from "@/components/SelfHosted/LidarrReviewDialog"
import { NeedsYouList } from "@/components/SelfHosted/NeedsYouList"
import { countOf, useSyncedNotFoundCounts } from "@/components/SelfHosted/useLidarrReview"
import { useNeedsYou } from "@/components/SelfHosted/useNeedsYou"
import type { ServerSyncAvailability } from "@/components/SelfHosted/useServerSync"
import { subscribeToAccessCodeSaves } from "@/components/SelfHosted/useSelfHostedStatus"
import { warmReview } from "@/lib/self-hosted/lidarr-client"
import { accessCodeLockedMessage, isAuthFailure, SyncRequestError } from "@/lib/self-hosted/sync-client"

export interface SelectedPlaylist {
  id: string
  name: string
  matched: number
  unmatched: number
  exported: number
  failed: number
  total: number
  status: "exported" | "exporting" | "pending"
  progress: number
  isCurrent?: boolean
  isServerExport?: boolean
}

interface SelectedPlaylistsPanelProps {
  selectedPlaylists: SelectedPlaylist[]
  onPlaylistClick: (id: string) => void
  currentPlaylistId: string | null
  isExporting: boolean
  checkedPlaylistIds: Set<string>
  onToggleCheck: (id: string) => void
  onToggleCheckAll: () => void
  serverSync?: ServerSyncAvailability
}

const isLidarrAuthorised = (serverSync: ServerSyncAvailability | undefined): boolean =>
  serverSync?.isAvailable === true &&
  serverSync.status?.enabled === true &&
  serverSync.status.checks?.lidarr?.authorised === true

const selfHostedUrls = (serverSync: ServerSyncAvailability): { harmonyUrl: string | null; lidarrUrl: string | null } =>
  serverSync.status?.enabled === true
    ? { harmonyUrl: serverSync.status.harmonyUrl ?? null, lidarrUrl: serverSync.status.lidarrUrl ?? null }
    : { harmonyUrl: null, lidarrUrl: null }

/** Says how long the server's lockout of access codes lasts, when the status reports one. */
const lockoutMessage = (serverSync: ServerSyncAvailability | undefined): string | null =>
  serverSync?.status?.enabled === true && serverSync.status.locked
    ? accessCodeLockedMessage(serverSync.status.retryAfterSeconds ?? null)
    : null

/** The access code the server last refused for warm-ups, and until when (epoch ms) none are sent with it. */
interface WarmRefusal {
  accessCode: string
  refusedUntil: number
}

const warmRefusalFor = (accessCode: string, error: unknown): WarmRefusal => ({
  accessCode,
  refusedUntil:
    error instanceof SyncRequestError && error.retryAfterSeconds !== null
      ? Date.now() + error.retryAfterSeconds * 1000
      : Number.POSITIVE_INFINITY,
})

/** How long after warming up a playlist's review the panel waits before warming it up again. */
const REVIEW_WARM_INTERVAL_MS = 2 * 60 * 1000

/** How long the pointer must stay on a playlist's button before its review is warmed up. */
const REVIEW_WARM_HOVER_MS = 250

const statusColors = {
  exported: "bg-green-100 text-green-800 border-green-200",
  exporting: "bg-blue-100 text-blue-800 border-blue-200",
  pending: "bg-zinc-100 text-zinc-600 border-zinc-200",
}

const statusLabels = {
  exported: "Exported",
  exporting: "Exporting",
  pending: "Pending",
}

export function SelectedPlaylistsPanel({
  selectedPlaylists,
  onPlaylistClick,
  currentPlaylistId,
  isExporting,
  checkedPlaylistIds,
  onToggleCheck,
  onToggleCheckAll,
  serverSync,
}: SelectedPlaylistsPanelProps) {
  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set())
  const [reviewedPlaylist, setReviewedPlaylist] = useState<SelectedPlaylist | null>(null)
  const canFindMissingSongs = isLidarrAuthorised(serverSync) && !isExporting
  const syncedNotFoundCounts = useSyncedNotFoundCounts(canFindMissingSongs, serverSync?.accessCode ?? "")
  const needsYou = useNeedsYou(isLidarrAuthorised(serverSync), serverSync?.accessCode ?? "")
  const [requestedSongCounts, setRequestedSongCounts] = useState<ReadonlyMap<string, number>>(new Map())
  const lastWarmedAtRef = useRef<Map<string, number>>(new Map())
  const warmRefusalRef = useRef<WarmRefusal | null>(null)
  useEffect(
    () =>
      subscribeToAccessCodeSaves((): void => {
        warmRefusalRef.current = null
      }),
    [],
  )
  const isWarmRefused = (accessCode: string): boolean =>
    warmRefusalRef.current !== null &&
    warmRefusalRef.current.accessCode === accessCode &&
    Date.now() < warmRefusalRef.current.refusedUntil
  const warmUpReview = (spotifyPlaylistId: string): void => {
    if (!canFindMissingSongs || !serverSync || isWarmRefused(serverSync.accessCode)) return
    const lastWarmedAt = lastWarmedAtRef.current.get(spotifyPlaylistId)
    if (lastWarmedAt !== undefined && Date.now() - lastWarmedAt < REVIEW_WARM_INTERVAL_MS) return
    lastWarmedAtRef.current.set(spotifyPlaylistId, Date.now())
    const { accessCode } = serverSync
    warmReview(spotifyPlaylistId, accessCode).catch((error: unknown): void => {
      if (isAuthFailure(error)) warmRefusalRef.current = warmRefusalFor(accessCode, error)
    })
  }
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelHoverWarmUp = (): void => {
    if (hoverTimerRef.current !== null) clearTimeout(hoverTimerRef.current)
    hoverTimerRef.current = null
  }
  const warmUpReviewAfterHover = (spotifyPlaylistId: string): void => {
    cancelHoverWarmUp()
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = null
      warmUpReview(spotifyPlaylistId)
    }, REVIEW_WARM_HOVER_MS)
  }
  useEffect(() => {
    if (!canFindMissingSongs) return
    return (): void => {
      if (hoverTimerRef.current !== null) clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = null
    }
  }, [canFindMissingSongs])
  const closeReview = useCallback((): void => setReviewedPlaylist(null), [])
  const markReviewedPlaylistRequested = useCallback(
    (requestedSongCount: number): void =>
      setRequestedSongCounts((current) =>
        reviewedPlaylist
          ? new Map(current).set(reviewedPlaylist.id, (current.get(reviewedPlaylist.id) ?? 0) + requestedSongCount)
          : current,
      ),
    [reviewedPlaylist],
  )
  const accessCodeAlert = needsYou.codeRefusal ?? lockoutMessage(serverSync)
  const missingSongCount = (playlist: SelectedPlaylist): number =>
    Math.max(
      0,
      (playlist.isServerExport ? playlist.unmatched : (syncedNotFoundCounts.get(playlist.id) ?? 0)) -
        (requestedSongCounts.get(playlist.id) ?? 0),
    )

  const allChecked =
    selectedPlaylists.length > 0 &&
    selectedPlaylists.every((p) => checkedPlaylistIds.has(p.id))

  const toggleRow = (id: string) => {
    setExpandedRows((prev) => {
      const newSet = new Set(prev)
      if (newSet.has(id)) {
        newSet.delete(id)
      } else {
        newSet.add(id)
      }
      return newSet
    })
  }

  return (
    <div className="rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden flex flex-col h-full">
      <div className="flex items-center justify-between px-4 py-3 border-b border-zinc-200 dark:border-zinc-800 flex-shrink-0">
        <h2 className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
          Selected Playlists ({selectedPlaylists.length})
        </h2>
      </div>
      <div className="overflow-auto flex-1">
        <table className="w-full">
          <thead className="bg-zinc-50 dark:bg-zinc-800/95 sticky top-0">
            <tr className="border-b border-zinc-200 dark:border-zinc-800">
              <th className="w-12 px-4 py-2">
                <input
                  type="checkbox"
                  checked={allChecked}
                  onChange={onToggleCheckAll}
                  className="rounded border-zinc-300 dark:border-zinc-600"
                />
              </th>
              <th className="px-4 py-2 text-left text-xs font-medium uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                Name
              </th>
              <th className="px-4 py-2 text-left text-xs font-medium uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                Status
              </th>
              <th className="px-4 py-2 text-left text-xs font-medium uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                Progress
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-200 dark:divide-zinc-800">
            {selectedPlaylists.map((playlist) => (
              <tr
                key={playlist.id}
                onClick={() => onToggleCheck(playlist.id)}
                className={`
                  cursor-pointer transition-colors
                  ${
                    checkedPlaylistIds.has(playlist.id)
                      ? "bg-zinc-100 dark:bg-zinc-800 border-l-4 border-l-green-500"
                      : "hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
                  }
                `}
              >
                <td
                  className="w-12 px-4 py-3"
                  onClick={(e) => e.stopPropagation()}
                >
                  <input
                    type="checkbox"
                    checked={checkedPlaylistIds.has(playlist.id)}
                    onChange={() => onToggleCheck(playlist.id)}
                    className="rounded border-zinc-300 dark:border-zinc-600"
                  />
                </td>
                <td
                  className="px-4 py-3 text-sm font-medium text-zinc-900 dark:text-zinc-100 max-w-[200px]"
                  title={playlist.name}
                >
                  <span className="flex items-center gap-2">
                    <span className="truncate">{playlist.name}</span>
                    {needsYou.countFor(playlist.id) > 0 && (
                      <span className="shrink-0 inline-flex min-w-5 justify-center rounded-full bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                        {needsYou.countFor(playlist.id)}
                        <span className="sr-only"> need you</span>
                      </span>
                    )}
                  </span>
                </td>
                <td className="px-4 py-3">
                  <span
                    className={`inline-flex px-2.5 py-0.5 rounded-full text-xs font-medium border ${statusColors[playlist.status]}`}
                  >
                    {statusLabels[playlist.status]}
                  </span>
                  {canFindMissingSongs && missingSongCount(playlist) > 0 && (
                    <button
                      type="button"
                      onPointerEnter={() => warmUpReviewAfterHover(playlist.id)}
                      onPointerLeave={cancelHoverWarmUp}
                      onFocus={() => warmUpReview(playlist.id)}
                      onClick={(event) => {
                        event.stopPropagation()
                        setReviewedPlaylist(playlist)
                      }}
                      className="mt-1 block text-left text-xs font-medium text-blue-600 hover:text-blue-700 hover:underline dark:text-blue-400 dark:hover:text-blue-300 cursor-pointer"
                    >
                      {`Find ${countOf(missingSongCount(playlist), "missing song", "missing songs")} in Lidarr`}
                    </button>
                  )}
                </td>
                <td className="px-4 py-3 text-sm text-zinc-600 dark:text-zinc-400">
                  <div className="w-24">
                    <div className="flex justify-between text-xs text-zinc-500 dark:text-zinc-400 mb-1">
                      <span>{playlist.progress}%</span>
                    </div>
                    <div className="h-2 bg-zinc-100 dark:bg-zinc-800 rounded-full overflow-hidden">
                      <div
                        className={`h-full transition-all duration-300 ${
                          playlist.status === "exported"
                            ? "bg-green-500"
                            : playlist.status === "exporting"
                              ? "bg-blue-500"
                              : "bg-zinc-300 dark:bg-zinc-700"
                        }`}
                        style={{ width: `${playlist.progress}%` }}
                      />
                    </div>
                  </div>
                </td>
              </tr>
            ))}
            {selectedPlaylists.length === 0 && (
              <tr>
                <td
                  colSpan={4}
                  className="px-4 py-8 text-center text-sm text-zinc-500 dark:text-zinc-400"
                >
                  No playlists selected. Select playlists from the table below
                  to export.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {accessCodeAlert !== null && (
        <p
          role="alert"
          className="border-t border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-800 dark:border-amber-900/60 dark:bg-amber-900/20 dark:text-amber-300"
        >
          {accessCodeAlert}
        </p>
      )}
      {serverSync && (
        <NeedsYouList
          waits={needsYou.waits}
          requests={needsYou.requests}
          spotifyPlaylistIds={selectedPlaylists.map((playlist) => playlist.id)}
          accessCode={serverSync.accessCode}
          {...selfHostedUrls(serverSync)}
          onChanged={needsYou.refresh}
        />
      )}
      {reviewedPlaylist && serverSync && (
        <LidarrReviewDialog
          spotifyPlaylistId={reviewedPlaylist.id}
          playlistName={reviewedPlaylist.name}
          accessCode={serverSync.accessCode}
          {...selfHostedUrls(serverSync)}
          onClose={closeReview}
          onRequested={markReviewedPlaylistRequested}
        />
      )}
    </div>
  )
}
