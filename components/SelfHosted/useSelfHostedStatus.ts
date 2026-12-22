"use client"

import { useCallback, useEffect, useState } from "react"
import { ACCESS_CODE_HEADER, type SelfHostedStatus } from "@/lib/self-hosted/types"

export const ACCESS_CODE_STORAGE_KEY = "navispot-access-code"

const STATUS_ENDPOINT = "/api/self-hosted/status"

const ACCESS_CODE_SAVED_EVENT = "navispot-access-code-saved"

/** Tells every mounted status in this tab that a new access code was saved. */
const accessCodeEvents = new EventTarget()

/** Reads the access code saved in this browser, or an empty string when there is none. */
export const readStoredAccessCode = (): string => {
  if (typeof window === "undefined") return ""
  try {
    return window.localStorage.getItem(ACCESS_CODE_STORAGE_KEY) ?? ""
  } catch {
    return ""
  }
}

/**
 * Calls `listener` with the code each time an access code is saved, through any mounted status in this tab
 * (even when it is the code already saved) or in another tab. Returns the function that unsubscribes it.
 */
export const subscribeToAccessCodeSaves = (listener: (accessCode: string) => void): (() => void) => {
  const onSaved = (event: Event): void => listener((event as CustomEvent<string>).detail)
  const onStorage = (event: StorageEvent): void => {
    if (event.key === ACCESS_CODE_STORAGE_KEY) listener(event.newValue ?? "")
  }
  accessCodeEvents.addEventListener(ACCESS_CODE_SAVED_EVENT, onSaved)
  window.addEventListener("storage", onStorage)
  return (): void => {
    accessCodeEvents.removeEventListener(ACCESS_CODE_SAVED_EVENT, onSaved)
    window.removeEventListener("storage", onStorage)
  }
}

/**
 * Fetches the self-hosted status from the server, sending the access code when there is one.
 *
 * Rejects when the request fails or the server answers with a non-2xx status.
 */
export const fetchSelfHostedStatus = async (accessCode: string, signal?: AbortSignal): Promise<SelfHostedStatus> => {
  const response = await fetch(STATUS_ENDPOINT, {
    headers: accessCode ? { [ACCESS_CODE_HEADER]: accessCode } : {},
    cache: "no-store",
    signal,
  })
  if (!response.ok) throw new Error(`Status request failed: ${response.status}`)
  return (await response.json()) as SelfHostedStatus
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
 * the last known status. A code saved through any mounted status, in this tab or another, is taken
 * up by every one of them at once, so the dashboard follows a code entered in Settings without a reload.
 * While the server reports the client locked out after too many wrong codes, the status is fetched once more
 * when the lockout has passed.
 */
export const useSelfHostedStatus = (isActive: boolean): SelfHostedStatusState => {
  const [status, setStatus] = useState<SelfHostedStatus | null>(null)
  const [isLoading, setIsLoading] = useState<boolean>(true)
  const [accessCode, setAccessCode] = useState<string>(readStoredAccessCode)
  const [refreshCount, setRefreshCount] = useState<number>(0)

  useEffect(() => {
    if (!isActive) return

    const abortController = new AbortController()
    fetchSelfHostedStatus(accessCode, abortController.signal)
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

  const lockedForSeconds = isActive && status?.enabled === true && status.locked ? (status.retryAfterSeconds ?? null) : null

  useEffect(() => {
    if (lockedForSeconds === null) return
    const unlockTimer = setTimeout(() => setRefreshCount((count) => count + 1), lockedForSeconds * 1000)
    return () => clearTimeout(unlockTimer)
  }, [lockedForSeconds, status])

  useEffect(
    () =>
      subscribeToAccessCodeSaves((code: string): void => {
        setAccessCode(code)
        setIsLoading(true)
        setRefreshCount((count) => count + 1)
      }),
    [],
  )

  const saveAccessCode = useCallback((code: string): void => {
    try {
      window.localStorage.setItem(ACCESS_CODE_STORAGE_KEY, code)
    } catch {}
    accessCodeEvents.dispatchEvent(new CustomEvent<string>(ACCESS_CODE_SAVED_EVENT, { detail: code }))
  }, [])

  const refresh = useCallback((): void => {
    setIsLoading(true)
    setRefreshCount((count) => count + 1)
  }, [])

  return { status, isLoading, accessCode, saveAccessCode, refresh }
}
