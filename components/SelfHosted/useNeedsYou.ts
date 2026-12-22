"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { fetchNeedsYou } from "@/lib/self-hosted/lidarr-client"
import { isAuthFailure } from "@/lib/self-hosted/sync-client"
import type { AttentionRequest, ListedWait, NeedsYouSummary } from "@/lib/self-hosted/sync/types"

export const NEEDS_YOU_POLL_MS = 60_000

export interface NeedsYou {
  waits: ListedWait[]
  requests: AttentionRequest[]
  /** How many waits and requests need the user for this playlist. */
  countFor: (spotifyPlaylistId: string) => number
  refresh: () => Promise<void>
  /**
   * Set once the server refuses the access code (401) or has locked access codes out (429): the message to show,
   * which for a lockout says how long it lasts. Polling then stops until the code changes.
   */
  codeRefusal: string | null
}

const EMPTY_SUMMARY: NeedsYouSummary = { waits: [], requests: [] }

const isWaitIn = (wait: ListedWait, spotifyPlaylistId: string): boolean =>
  wait.tracks.some((track) => track.spotifyPlaylistId === spotifyPlaylistId)

/**
 * Loads what needs the user: songs waiting for MusicBrainz, and requests whose download Lidarr will not import.
 *
 * Nothing is fetched while `isEnabled` is false, and both lists are then empty. The lists are fetched each time
 * `isEnabled` becomes true or `accessCode` changes, then every `NEEDS_YOU_POLL_MS` while enabled, and again on
 * `refresh`. A failed request keeps the last known lists. When the server refuses the access code (401) or
 * has locked access codes out (429), `codeRefusal` holds the message to show and nothing more is fetched, not
 * even on `refresh`, until `accessCode` changes: a stale code sent every minute would otherwise keep the server's
 * lockout going for everyone. Disabling or unmounting aborts the request in flight.
 */
export const useNeedsYou = (isEnabled: boolean, accessCode: string): NeedsYou => {
  const [summary, setSummary] = useState<NeedsYouSummary>(EMPTY_SUMMARY)
  const [refusal, setRefusal] = useState<{ accessCode: string; message: string } | null>(null)
  const controllerRef = useRef<AbortController | null>(null)
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const isRefusedRef = useRef<boolean>(false)

  const load = useCallback(async (): Promise<void> => {
    const controller = controllerRef.current
    if (controller === null || isRefusedRef.current) return
    try {
      const loaded = await fetchNeedsYou(accessCode, controller.signal)
      if (!controller.signal.aborted) setSummary(loaded)
    } catch (error) {
      if (controller.signal.aborted || !isAuthFailure(error)) return
      isRefusedRef.current = true
      if (pollTimerRef.current !== null) clearInterval(pollTimerRef.current)
      pollTimerRef.current = null
      setRefusal({ accessCode, message: (error as Error).message })
    }
  }, [accessCode])

  useEffect(() => {
    if (!isEnabled) return
    const controller = new AbortController()
    controllerRef.current = controller
    isRefusedRef.current = false
    void load()
    pollTimerRef.current = setInterval(() => void load(), NEEDS_YOU_POLL_MS)
    return () => {
      if (pollTimerRef.current !== null) clearInterval(pollTimerRef.current)
      pollTimerRef.current = null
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

  const codeRefusal = isEnabled && refusal?.accessCode === accessCode ? refusal.message : null

  return useMemo(
    () => ({ waits, requests, countFor, refresh: load, codeRefusal }),
    [waits, requests, countFor, load, codeRefusal],
  )
}
