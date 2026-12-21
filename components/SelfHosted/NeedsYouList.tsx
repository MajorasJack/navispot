"use client"

import { useState, type ReactNode } from "react"
import { countOf, HARMONY_TAB_BLOCKED, type HarmonyTab } from "@/components/SelfHosted/useLidarrReview"
import { findHarmonyLink } from "@/lib/self-hosted/harmony-link"
import { cancelWait, stopRequest, tryDifferentDownload } from "@/lib/self-hosted/lidarr-client"
import { WAIT_LIFETIME_MS, type AttentionRequest, type ListedWait } from "@/lib/self-hosted/sync/types"
import { spotifyClient, type SpotifyClient } from "@/lib/spotify/client"

export interface NeedsYouListProps {
  waits: ListedWait[]
  requests: AttentionRequest[]
  /** The selected playlists: only what needs the user for one of them is listed. */
  spotifyPlaylistIds: readonly string[]
  accessCode: string
  /** Harmony's base URL; without it, requests get no Add to MusicBrainz button. */
  harmonyUrl: string | null
  /** Lidarr's base URL; without it, requests get no Import by hand link. */
  lidarrUrl: string | null
  /** Called after every action, to load the lists again. */
  onChanged: () => Promise<void>
  spotify?: Pick<SpotifyClient, "getTrack">
}

const DAY_MS = 86_400_000

const NO_SPOTIFY_ALBUM = "Spotify has no album for this song"

export const IMPORT_BY_HAND_HINT =
  "After importing, NaviSpot picks it up on its next check. If you remove the download in Lidarr instead, NaviSpot tries again later."

const SMALL_BUTTON_CLASSES =
  "px-2.5 py-1 text-xs font-medium text-zinc-700 dark:text-zinc-300 bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 rounded-md transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const daysLeftOf = (wait: ListedWait): number =>
  Math.max(0, Math.ceil((Date.parse(wait.startedAt) + WAIT_LIFETIME_MS - Date.now()) / DAY_MS))

const waitKey = (wait: ListedWait): string => `wait:${wait.trackKey}`

const requestKey = (request: AttentionRequest): string => `request:${request.id}`

const withEntry = <Value,>(entries: ReadonlyMap<string, Value>, key: string, value: Value): Map<string, Value> =>
  new Map(entries).set(key, value)

const withoutEntry = <Value,>(entries: ReadonlyMap<string, Value>, key: string): Map<string, Value> => {
  const remaining = new Map(entries)
  remaining.delete(key)
  return remaining
}

/**
 * The Needs you list of the playlist panel, for the selected playlists: songs waiting for MusicBrainz, with the
 * days left and Undo, and requests whose download Lidarr will not import, with Lidarr's reason and the actions
 * the request offers (Try a different download, Import by hand in Lidarr, Add to MusicBrainz) plus Stop.
 *
 * Renders nothing when nothing needs the user for the selected playlists. An entry's buttons are disabled while
 * one of its actions runs; a failed action shows its error under the entry. Every action ends with `onChanged`.
 */
export function NeedsYouList({
  waits,
  requests,
  spotifyPlaylistIds,
  accessCode,
  harmonyUrl,
  lidarrUrl,
  onChanged,
  spotify = spotifyClient,
}: NeedsYouListProps): React.JSX.Element | null {
  const [runningKeys, setRunningKeys] = useState<ReadonlyMap<string, true>>(new Map())
  const [actionErrors, setActionErrors] = useState<ReadonlyMap<string, string>>(new Map())

  const selectedWaitTracks = (wait: ListedWait): ListedWait["tracks"] =>
    wait.tracks.filter((track) => spotifyPlaylistIds.includes(track.spotifyPlaylistId))
  const shownWaits = waits.filter((wait) => selectedWaitTracks(wait).length > 0)
  const shownRequests = requests.filter((request) =>
    request.spotifyPlaylistIds.some((spotifyPlaylistId) => spotifyPlaylistIds.includes(spotifyPlaylistId)),
  )

  if (shownWaits.length === 0 && shownRequests.length === 0) return null

  const runAction = async (key: string, action: () => Promise<void>): Promise<void> => {
    setRunningKeys((current) => withEntry(current, key, true))
    setActionErrors((current) => withoutEntry(current, key))
    try {
      await action()
    } catch (actionError) {
      setActionErrors((current) => withEntry(current, key, describeError(actionError)))
    } finally {
      await onChanged()
      setRunningKeys((current) => withoutEntry(current, key))
    }
  }

  const openHarmony = async (tab: HarmonyTab | null, link: string, spotifyTrackId: string): Promise<void> => {
    if (tab === null) throw new Error(HARMONY_TAB_BLOCKED)
    const harmonyLink = await findHarmonyLink(spotify, link, spotifyTrackId).catch((lookupError: unknown) => {
      tab.close()
      throw lookupError
    })
    if (harmonyLink === null) {
      tab.close()
      throw new Error(NO_SPOTIFY_ALBUM)
    }
    tab.opener = null
    tab.location.href = harmonyLink
  }

  const handleAddToMusicBrainz = (request: AttentionRequest, baseUrl: string, spotifyTrackId: string): void => {
    const tab = window.open("about:blank", "_blank")
    void runAction(requestKey(request), () => openHarmony(tab, baseUrl, spotifyTrackId))
  }

  const renderError = (message: string | null | undefined): ReactNode =>
    message && <p className="mt-1 text-xs text-red-600 dark:text-red-400">{message}</p>

  const renderWait = (wait: ListedWait): ReactNode => {
    const key = waitKey(wait)
    const [{ title, artists }] = selectedWaitTracks(wait)
    return (
      <li key={key} className="px-4 py-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-zinc-900 dark:text-zinc-100">{title}</p>
            <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">{artists.join(", ")}</p>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              {`Waiting for MusicBrainz · ${countOf(daysLeftOf(wait), "day")} left`}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void runAction(key, () => cancelWait(wait.trackKey, accessCode))}
            disabled={runningKeys.has(key)}
            className={`shrink-0 ${SMALL_BUTTON_CLASSES}`}
          >
            Undo
          </button>
        </div>
        {renderError(actionErrors.get(key))}
      </li>
    )
  }

  const renderRequest = (request: AttentionRequest): ReactNode => {
    const key = requestKey(request)
    const isRunning = runningKeys.has(key)
    const { spotifyTrackId } = request
    return (
      <li key={key} className="px-4 py-2">
        <p className="truncate text-sm font-medium text-zinc-900 dark:text-zinc-100">{request.albumTitle}</p>
        <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">{request.artistName}</p>
        {request.attentionReason && (
          <p className="text-xs text-amber-700 dark:text-amber-400">{request.attentionReason}</p>
        )}
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {request.actions.includes("different-download") && (
            <button
              type="button"
              onClick={() =>
                void runAction(key, async () => {
                  await tryDifferentDownload(request.id, accessCode)
                })
              }
              disabled={isRunning}
              className={SMALL_BUTTON_CLASSES}
            >
              Try a different download
            </button>
          )}
          {request.actions.includes("import-by-hand") && lidarrUrl && (
            <a
              href={`${lidarrUrl}/activity/queue`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
            >
              Import by hand in Lidarr
            </a>
          )}
          {request.actions.includes("add-to-musicbrainz") && harmonyUrl && spotifyTrackId !== null && (
            <button
              type="button"
              onClick={() => handleAddToMusicBrainz(request, harmonyUrl, spotifyTrackId)}
              disabled={isRunning}
              className={SMALL_BUTTON_CLASSES}
            >
              Add to MusicBrainz
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              void runAction(key, async () => {
                await stopRequest(request.id, accessCode)
              })
            }
            disabled={isRunning}
            className={SMALL_BUTTON_CLASSES}
          >
            Stop
          </button>
        </div>
        {request.actions.includes("import-by-hand") && lidarrUrl && (
          <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">{IMPORT_BY_HAND_HINT}</p>
        )}
        {renderError(actionErrors.get(key) ?? request.lastError)}
      </li>
    )
  }

  return (
    <section aria-label="Needs you" className="border-t border-zinc-200 dark:border-zinc-800 flex-shrink-0 max-h-72 overflow-auto">
      <h3 className="px-4 pt-3 pb-1 text-xs font-medium uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
        Needs you
      </h3>
      <ul className="divide-y divide-zinc-200 dark:divide-zinc-800">
        {shownWaits.map(renderWait)}
        {shownRequests.map(renderRequest)}
      </ul>
    </section>
  )
}
