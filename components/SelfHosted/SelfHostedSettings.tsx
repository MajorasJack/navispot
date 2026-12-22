"use client"

import React, { useState } from "react"
import { accessCodeLockedMessage } from "@/lib/self-hosted/sync-client"
import type { SelfHostedStatusState } from "./useSelfHostedStatus"

type SelfHostedSettingsProps = Pick<
  SelfHostedStatusState,
  "status" | "isLoading" | "accessCode" | "saveAccessCode"
>

interface CheckRowProps {
  label: string
  message: string | null
}

const CheckRow = ({ label, message }: CheckRowProps): React.ReactElement => (
  <li className="flex items-start justify-between gap-4 rounded-lg border border-zinc-200 dark:border-zinc-800 p-4">
    <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
      {label}
    </span>
    <span
      className={`text-sm text-right ${
        message === null
          ? "text-emerald-600 dark:text-emerald-400"
          : "text-zinc-600 dark:text-zinc-400"
      }`}
    >
      {message ?? "OK"}
    </span>
  </li>
)

export function SelfHostedSettings({
  status,
  isLoading,
  accessCode,
  saveAccessCode,
}: SelfHostedSettingsProps): React.ReactElement | null {
  const [draftAccessCode, setDraftAccessCode] = useState<string>("")

  if (!status || !status.enabled) return null

  const { checks } = status

  const navidromeMessage = !checks
    ? null
    : !checks.navidrome.reachable || !checks.navidrome.authenticated
      ? (checks.navidrome.error ?? "Navidrome check failed.")
      : !checks.navidrome.admin
        ? "NaviSpot's Navidrome account must be an admin so it can start library scans."
        : null

  const lidarrMessage = !checks
    ? null
    : checks.lidarr === null
      ? "Lidarr is not configured. Set LIDARR_URL and LIDARR_API_KEY to request missing songs."
      : checks.lidarr.reachable && checks.lidarr.authorised
        ? null
        : (checks.lidarr.error ?? "Lidarr check failed.")

  const harmonyMessage = !checks || checks.harmony.reachable
    ? null
    : (checks.harmony.error ?? "Harmony check failed.")

  const harmonyLabel = status.harmonyUrl
    ? `Harmony (${new URL(status.harmonyUrl).host})`
    : "Harmony"

  const storeMessage = !checks || checks.store.ok
    ? null
    : `NaviSpot cannot write to its data folder: ${checks.store.error ?? "unknown error"}`

  return (
    <div
      role="tabpanel"
      id="settings-panel-self-hosted"
      aria-labelledby="settings-tab-self-hosted"
      className="space-y-6"
    >
      <div>
        <h3 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
          Self-hosted
        </h3>
        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
          Connection checks for this NaviSpot server.
        </p>
      </div>

      {checks ? (
        <ul className="space-y-3">
          <CheckRow label="Navidrome" message={navidromeMessage} />
          <CheckRow label="Lidarr" message={lidarrMessage} />
          <CheckRow label={harmonyLabel} message={harmonyMessage} />
          <CheckRow label="Data folder" message={storeMessage} />
        </ul>
      ) : (
        <form
          className="rounded-lg border border-zinc-200 dark:border-zinc-800 p-4 space-y-3"
          onSubmit={(event) => {
            event.preventDefault()
            saveAccessCode(draftAccessCode.trim())
          }}
        >
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Enter the access code from NAVISPOT_ACCESS_CODE to manage self-hosted sync.
          </p>
          {status.locked ? (
            <p role="alert" className="text-sm text-red-600 dark:text-red-400">
              {accessCodeLockedMessage(status.retryAfterSeconds ?? null)}
            </p>
          ) : (
            accessCode && !isLoading && (
              <p className="text-sm text-red-600 dark:text-red-400">
                That access code was not accepted.
              </p>
            )
          )}
          <div className="flex gap-2">
            <input
              type="password"
              autoComplete="off"
              aria-label="Access code"
              value={draftAccessCode}
              onChange={(event) => setDraftAccessCode(event.target.value)}
              className="flex-1 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-1.5 text-sm text-zinc-900 dark:text-zinc-100"
            />
            <button
              type="submit"
              disabled={!draftAccessCode.trim() || isLoading}
              className="rounded-md px-4 py-1.5 text-sm font-medium bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Save
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
