"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { fetchNeedsYou } from "@/lib/self-hosted/lidarr-client"
import { isAuthFailure, type SyncRequestError } from "@/lib/self-hosted/sync-client"
import { subscribeToAccessCodeSaves } from "@/components/SelfHosted/useSelfHostedStatus"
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
   * which for a lockout says how long it lasts. Polling then stops until the lockout passes or a code is saved.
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
 * `isEnabled` becomes true, `accessCode` changes or an access code is saved (even the same one again), then every
 * `NEEDS_YOU_POLL_MS` while enabled, and again on `refresh`. A failed request keeps the last known lists. When
 * the server refuses the access code (401) or has locked access codes out (429), `codeRefusal` holds the message
 * to show and polling stops, so a stale code sent every minute does not keep the server's lockout going for
 * everyone; `refresh` then does nothing. After a lockout whose length the server gave, the lists are fetched once
 * more when it has passed, and polling resumes if that works. A refused code is only tried again once a code is
 * saved. A successful load clears `codeRefusal`. Disabling or unmounting aborts the request in flight.
 */
export const useNeedsYou = (isEnabled: boolean, accessCode: string): NeedsYou => {
  const [summary, setSummary] = useState<NeedsYouSummary>(EMPTY_SUMMARY)
  const [refusal, setRefusal] = useState<{ accessCode: string; message: string } | null>(null)
  const [savedCodeCount, setSavedCodeCount] = useState<number>(0)
  const loadRef = useRef<() => Promise<void>>(async (): Promise<void> => undefined)

  useEffect(() => subscribeToAccessCodeSaves((): void => setSavedCodeCount((count) => count + 1)), [])

  useEffect(() => {
    if (!isEnabled) return
    const controller = new AbortController()
    let pollTimer: ReturnType<typeof setInterval> | null = null
    let unlockTimer: ReturnType<typeof setTimeout> | null = null
    let isRefused = false

    const stopPolling = (): void => {
      if (pollTimer !== null) clearInterval(pollTimer)
      pollTimer = null
    }

    const load = async (): Promise<void> => {
      if (isRefused || controller.signal.aborted) return
      try {
        const loaded = await fetchNeedsYou(accessCode, controller.signal)
        if (controller.signal.aborted) return
        setSummary(loaded)
        setRefusal(null)
      } catch (error) {
        if (controller.signal.aborted || !isAuthFailure(error)) return
        isRefused = true
        stopPolling()
        setRefusal({ accessCode, message: (error as Error).message })
        const { retryAfterSeconds } = error as SyncRequestError
        if (retryAfterSeconds !== null) unlockTimer = setTimeout(tryAfterLockout, retryAfterSeconds * 1000)
      }
    }

    const startPolling = (): void => {
      stopPolling()
      pollTimer = setInterval(() => void load(), NEEDS_YOU_POLL_MS)
    }

    const tryAfterLockout = (): void => {
      unlockTimer = null
      isRefused = false
      startPolling()
      void load()
    }

    loadRef.current = load
    void load()
    startPolling()
    return () => {
      stopPolling()
      if (unlockTimer !== null) clearTimeout(unlockTimer)
      controller.abort()
      loadRef.current = async (): Promise<void> => undefined
    }
  }, [isEnabled, accessCode, savedCodeCount])

  const refresh = useCallback((): Promise<void> => loadRef.current(), [])

  const { waits, requests } = isEnabled ? summary : EMPTY_SUMMARY

  const countFor = useCallback(
    (spotifyPlaylistId: string): number =>
      waits.filter((wait) => isWaitIn(wait, spotifyPlaylistId)).length +
      requests.filter((request) => request.spotifyPlaylistIds.includes(spotifyPlaylistId)).length,
    [waits, requests],
  )

  const codeRefusal = isEnabled && refusal?.accessCode === accessCode ? refusal.message : null

  return useMemo(
    () => ({ waits, requests, countFor, refresh, codeRefusal }),
    [waits, requests, countFor, refresh, codeRefusal],
  )
}
