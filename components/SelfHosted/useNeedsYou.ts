"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { fetchNeedsYou } from "@/lib/self-hosted/lidarr-client"
import type { AttentionRequest, ListedWait, NeedsYouSummary } from "@/lib/self-hosted/sync/types"

export const NEEDS_YOU_POLL_MS = 60_000

export interface NeedsYou {
  waits: ListedWait[]
  requests: AttentionRequest[]
  /** How many waits and requests need the user for this playlist. */
  countFor: (spotifyPlaylistId: string) => number
  refresh: () => Promise<void>
}

const EMPTY_SUMMARY: NeedsYouSummary = { waits: [], requests: [] }

const isWaitIn = (wait: ListedWait, spotifyPlaylistId: string): boolean =>
  wait.tracks.some((track) => track.spotifyPlaylistId === spotifyPlaylistId)

/**
 * Loads what needs the user: songs waiting for MusicBrainz, and requests whose download Lidarr will not import.
 *
 * Nothing is fetched while `isEnabled` is false, and both lists are then empty. The lists are fetched each time
 * `isEnabled` becomes true or `accessCode` changes, then every `NEEDS_YOU_POLL_MS` while enabled, and again on
 * `refresh`. A failed request keeps the last known lists. Disabling or unmounting aborts the request in flight.
 */
export const useNeedsYou = (isEnabled: boolean, accessCode: string): NeedsYou => {
  const [summary, setSummary] = useState<NeedsYouSummary>(EMPTY_SUMMARY)
  const controllerRef = useRef<AbortController | null>(null)

  const load = useCallback(async (): Promise<void> => {
    const controller = controllerRef.current
    if (controller === null) return
    try {
      const loaded = await fetchNeedsYou(accessCode, controller.signal)
      if (!controller.signal.aborted) setSummary(loaded)
    } catch {}
  }, [accessCode])

  useEffect(() => {
    if (!isEnabled) return
    const controller = new AbortController()
    controllerRef.current = controller
    void load()
    const pollTimer = setInterval(() => void load(), NEEDS_YOU_POLL_MS)
    return () => {
      clearInterval(pollTimer)
      controller.abort()
      controllerRef.current = null
    }
  }, [isEnabled, load])

  const { waits, requests } = isEnabled ? summary : EMPTY_SUMMARY

  const countFor = useCallback(
    (spotifyPlaylistId: string): number =>
      waits.filter((wait) => isWaitIn(wait, spotifyPlaylistId)).length +
      requests.filter((request) => request.spotifyPlaylistIds.includes(spotifyPlaylistId)).length,
    [waits, requests],
  )

  return useMemo(() => ({ waits, requests, countFor, refresh: load }), [waits, requests, countFor, load])
}
