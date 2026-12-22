"use client"

import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import { countOf } from "@/components/SelfHosted/useLidarrReview"
import { lookupReleases } from "@/lib/self-hosted/lidarr-client"
import type { LidarrReleaseSummary } from "@/lib/self-hosted/sync/types"

export interface ReleaseSearchProps {
  /** What the search box starts with, such as the artist and album name. */
  initialTerm: string
  /** What the search is for, read out as the search box's name: "Find the release for Burning Bridges". */
  label: string
  accessCode: string
  /** True while the review is busy elsewhere, so nothing can be picked. */
  isDisabled: boolean
  /** Puts the songs on the picked release; resolves with why it could not, or null once it has. */
  onPick: (release: LidarrReleaseSummary) => Promise<string | null>
  onCancel: () => void
}

type SearchState =
  | { phase: "idle" }
  | { phase: "searching" }
  | { phase: "found"; releases: LidarrReleaseSummary[] }
  | { phase: "failed"; error: string }

export const NOTHING_FOUND_MESSAGE = "Nothing found in Lidarr — try a different search, or Add to MusicBrainz"

const SMALL_BUTTON_CLASSES =
  "px-3 py-1 text-xs font-medium text-zinc-700 dark:text-zinc-300 bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 rounded-md transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const describeArtist = ({ artistName, artistDisambiguation }: LidarrReleaseSummary): string =>
  artistDisambiguation === null ? artistName : `${artistName} · ${artistDisambiguation}`

const describeEdition = ({ year, releaseType }: LidarrReleaseSummary): string =>
  [year === null ? null : String(year), releaseType].filter((part) => part !== null && part !== "").join(" · ")

const statusText = (state: SearchState): string => {
  if (state.phase === "searching") return "Searching Lidarr…"
  if (state.phase !== "found") return ""
  return state.releases.length === 0 ? NOTHING_FOUND_MESSAGE : `${countOf(state.releases.length, "release")} found`
}

/**
 * Lets the user search Lidarr for a song's release themselves and pick one, under the song's row in the review.
 *
 * The search box starts with `initialTerm` and takes focus; Search or Enter searches. While searching, and once
 * the results are in, a status region says so ("3 releases found", or that nothing was found), so screen readers
 * announce it; a failed search is announced as an alert. Each result shows its album, artist and disambiguation,
 * year and type, with a Pick button; a pick that fails shows its reason as an alert. Cancel calls `onCancel`.
 * Unmounting aborts the search in flight.
 */
export function ReleaseSearch({ initialTerm, label, accessCode, isDisabled, onPick, onCancel }: ReleaseSearchProps): React.JSX.Element {
  const [term, setTerm] = useState<string>(initialTerm)
  const [state, setState] = useState<SearchState>({ phase: "idle" })
  const [pickingId, setPickingId] = useState<string | null>(null)
  const [pickError, setPickError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const controllerRef = useRef<AbortController | null>(null)
  const inputId = useId()

  useEffect(() => {
    inputRef.current?.focus()
    return () => controllerRef.current?.abort()
  }, [])

  const search = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (term.trim() === "") return
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setPickError(null)
    setState({ phase: "searching" })

    try {
      const releases = await lookupReleases(term.trim(), accessCode, controller.signal)
      if (!controller.signal.aborted) setState({ phase: "found", releases })
    } catch (searchError) {
      if (!controller.signal.aborted) setState({ phase: "failed", error: describeError(searchError) })
    }
  }

  const pick = async (release: LidarrReleaseSummary): Promise<void> => {
    setPickError(null)
    setPickingId(release.foreignAlbumId)
    const reason = await onPick(release)
    setPickingId(null)
    if (reason !== null) setPickError(reason)
  }

  return (
    <div className="mt-2 space-y-2 rounded-md border border-zinc-200 dark:border-zinc-800 p-3">
      <form onSubmit={(event) => void search(event)} className="flex flex-wrap items-center gap-2">
        <label htmlFor={inputId} className="sr-only">
          {label}
        </label>
        <input
          ref={inputRef}
          id={inputId}
          type="search"
          value={term}
          maxLength={200}
          onChange={(event) => setTerm(event.target.value)}
          className="min-w-0 flex-1 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2 py-1 text-xs text-zinc-900 dark:text-zinc-100"
        />
        <button type="submit" disabled={state.phase === "searching" || term.trim() === ""} className={SMALL_BUTTON_CLASSES}>
          Search
        </button>
        <button type="button" onClick={onCancel} className={SMALL_BUTTON_CLASSES}>
          Cancel
        </button>
      </form>
      <p role="status" className="text-xs text-zinc-600 dark:text-zinc-400 empty:hidden">
        {statusText(state)}
      </p>
      {state.phase === "failed" && (
        <p role="alert" className="text-xs text-red-700 dark:text-red-400">
          {state.error}
        </p>
      )}
      {pickError !== null && (
        <p role="alert" className="text-xs text-red-700 dark:text-red-400">
          {pickError}
        </p>
      )}
      {state.phase === "found" && state.releases.length > 0 && (
        <ul aria-label="Releases found in Lidarr" className="space-y-1">
          {state.releases.map((release) => (
            <li key={release.foreignAlbumId} className="flex items-start justify-between gap-3 text-xs">
              <div className="min-w-0">
                <span className="block font-medium text-zinc-900 dark:text-zinc-100">{release.albumTitle}</span>
                <span className="block text-zinc-500 dark:text-zinc-400">{describeArtist(release)}</span>
                <span className="block text-zinc-500 dark:text-zinc-400">{describeEdition(release)}</span>
              </div>
              <button
                type="button"
                onClick={() => void pick(release)}
                disabled={isDisabled || pickingId !== null}
                aria-label={`Pick ${release.albumTitle} by ${release.artistName}`}
                className={`shrink-0 ${SMALL_BUTTON_CLASSES}`}
              >
                {pickingId === release.foreignAlbumId ? "Picking…" : "Pick"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
