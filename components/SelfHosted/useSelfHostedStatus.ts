"use client"

import { useCallback, useEffect, useState } from "react"
import { ACCESS_CODE_HEADER, type SelfHostedStatus } from "@/lib/self-hosted/types"

export const ACCESS_CODE_STORAGE_KEY = "navispot-access-code"

const STATUS_ENDPOINT = "/api/self-hosted/status"

/** Reads the access code saved in this browser, or an empty string when there is none. */
export const readStoredAccessCode = (): string => {
  if (typeof window === "undefined") return ""
  try {
    return window.localStorage.getItem(ACCESS_CODE_STORAGE_KEY) ?? ""
  } catch {
    return ""
  }
}

export interface SelfHostedStatusState {
  status: SelfHostedStatus | null
  isLoading: boolean
  accessCode: string
  saveAccessCode: (code: string) => void
  refresh: () => void
}

/**
 * Loads the self-hosted status from the server, sending the stored access code.
 *
 * Nothing is fetched while `isActive` is false. The status is fetched each time `isActive`
 * becomes true, and again when the code changes or `refresh` is called. A failed request keeps
 * the last known status.
 */
export const useSelfHostedStatus = (isActive: boolean): SelfHostedStatusState => {
  const [status, setStatus] = useState<SelfHostedStatus | null>(null)
  const [isLoading, setIsLoading] = useState<boolean>(true)
  const [accessCode, setAccessCode] = useState<string>(readStoredAccessCode)
  const [refreshCount, setRefreshCount] = useState<number>(0)

  useEffect(() => {
    if (!isActive) return

    const abortController = new AbortController()
    fetch(STATUS_ENDPOINT, {
      headers: accessCode ? { [ACCESS_CODE_HEADER]: accessCode } : {},
      cache: "no-store",
      signal: abortController.signal,
    })
      .then((response) => {
        if (!response.ok) throw new Error(`Status request failed: ${response.status}`)
        return response.json() as Promise<SelfHostedStatus>
      })
      .then((fetchedStatus) => {
        setStatus(fetchedStatus)
        setIsLoading(false)
      })
      .catch(() => {
        if (abortController.signal.aborted) return
        setStatus((lastKnownStatus) => lastKnownStatus ?? { enabled: false })
        setIsLoading(false)
      })

    return () => abortController.abort()
  }, [isActive, accessCode, refreshCount])

  const saveAccessCode = useCallback((code: string): void => {
    try {
      window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, code)
    } catch {}
    setAccessCode(code)
    setIsLoading(true)
    setRefreshCount((count) => count + 1)
  }, [])

  const refresh = useCallback((): void => {
    setIsLoading(true)
    setRefreshCount((count) => count + 1)
  }, [])

  return { status, isLoading, accessCode, saveAccessCode, refresh }
}
