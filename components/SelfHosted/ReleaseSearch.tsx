"use client"

import { useEffect, useId, useRef, useState, type FormEvent } from "react"
import { countOf } from "@/components/SelfHosted/useLidarrReview"
import { lookupReleases, type LookupReleasesBody } from "@/lib/self-hosted/lidarr-client"
import type { LidarrReleaseSummary, ReleaseLookup } from "@/lib/self-hosted/sync/types"

/** The Add to MusicBrainz action offered when the search finds nothing to pick. */
export interface SearchAddToMusicBrainz {
  onAdd: () => void
  isDisabled: boolean
}

export interface ReleaseSearchProps {
  /** What the Artist box starts with, such as the song's artist without a qualifier like "(NYC)". */
  initialArtist: string
  /** What the Release box starts with, such as the song's album name. */
  initialRelease: string
  /** What the search is for, read out as the search's name: "Find the release for Burning Bridges". */
  label: string
  accessCode: string
  /** True while the review is busy elsewhere, so nothing can be picked. */
  isDisabled: boolean
  /** Puts the songs on the picked release; resolves with why it could not, or null once it has. */
  onPick: (release: LidarrReleaseSummary) => Promise<string | null>
  onCancel: () => void
  /** Offered beside a search that found no match; null or left out to offer nothing. */
  addToMusicBrainz?: SearchAddToMusicBrainz | null
}

type SearchState =
  | { phase: "idle" }
  | { phase: "searching" }
  | { phase: "found"; searched: LookupReleasesBody; lookup: ReleaseLookup }
  | { phase: "failed"; error: string }

export const MUSICBRAINZ_BUSY_NOTE = "MusicBrainz is busy, showing Lidarr results only."

export const MUSICBRAINZ_BUSY_RETRY = "MusicBrainz is busy, try again in a moment."

const SMALL_BUTTON_CLASSES =
  "px-3 py-1 text-xs font-medium text-zinc-700 dark:text-zinc-300 bg-zinc-100 dark:bg-zinc-800 hover:bg-zinc-200 dark:hover:bg-zinc-700 rounded-md transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"

const INPUT_CLASSES =
  "min-w-0 w-full rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-2 py-1 text-xs text-zinc-900 dark:text-zinc-100"

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const describeArtist = ({ artistName, artistDisambiguation }: LidarrReleaseSummary): string =>
  artistDisambiguation === null ? artistName : `${artistName} · ${artistDisambiguation}`

const describeEdition = ({ year, releaseType }: LidarrReleaseSummary): string =>
  [year === null ? null : String(year), releaseType].filter((part) => part !== null && part !== "").join(" · ")

const foundCounts = ({ matches, otherReleases }: ReleaseLookup): string =>
  `${[
    matches.length > 0 ? countOf(matches.length, "match", "matches") : null,
    otherReleases.length > 0 ? countOf(otherReleases.length, "other release") : null,
  ]
    .filter((part) => part !== null)
    .join(" and ")} found.`

const isMissingFromMusicBrainz = ({ searched, lookup }: Extract<SearchState, { phase: "found" }>): boolean =>
  !lookup.musicBrainzUnavailable && lookup.matches.length === 0 && (searched.release !== "" || lookup.otherReleases.length === 0)

const leadingSentence = ({ searched: { artist, release }, lookup }: Extract<SearchState, { phase: "found" }>): string | null => {
  const { matches, otherReleases, musicBrainzUnavailable } = lookup
  const isEmpty = matches.length === 0 && otherReleases.length === 0
  if (isEmpty && !musicBrainzUnavailable) return `Nothing found for ${artist} on MusicBrainz or Lidarr.`
  if (release !== "" && matches.length === 0) {
    return musicBrainzUnavailable ? `No "${release}" by ${artist} found in Lidarr.` : `No "${release}" by ${artist} on MusicBrainz yet.`
  }
  return isEmpty ? `Nothing found for ${artist} in Lidarr.` : null
}

const foundSummary = (found: Extract<SearchState, { phase: "found" }>): string => {
  const { matches, otherReleases, musicBrainzUnavailable } = found.lookup
  if (musicBrainzUnavailable && found.searched.release === "" && otherReleases.length === 0) return MUSICBRAINZ_BUSY_RETRY

  return [
    leadingSentence(found),
    matches.length === 0 && otherReleases.length === 0 ? null : foundCounts(found.lookup),
    musicBrainzUnavailable ? MUSICBRAINZ_BUSY_NOTE : null,
  ]
    .filter((sentence) => sentence !== null)
    .join(" ")
}

const statusText = (state: SearchState): string => {
  if (state.phase === "searching") return "Searching Lidarr and MusicBrainz…"
  return state.phase === "found" ? foundSummary(state) : ""
}

interface ReleaseListProps {
  title: string
  releases: LidarrReleaseSummary[]
  isDisabled: boolean
  pickingId: string | null
  onPick: (release: LidarrReleaseSummary) => void
}

const ReleaseList = ({ title, releases, isDisabled, pickingId, onPick }: ReleaseListProps): React.JSX.Element => (
  <div className="space-y-1">
    <h4 className="text-xs font-medium text-zinc-700 dark:text-zinc-300">{title}</h4>
    <ul aria-label={title} className="space-y-1">
      {releases.map((release) => (
        <li key={release.foreignAlbumId} className="flex items-start justify-between gap-3 text-xs">
          <div className="min-w-0">
            <span className="block font-medium text-zinc-900 dark:text-zinc-100">{release.albumTitle}</span>
            <span className="block text-zinc-500 dark:text-zinc-400">{describeArtist(release)}</span>
            <span className="block text-zinc-500 dark:text-zinc-400">{describeEdition(release)}</span>
          </div>
          <button
            type="button"
            onClick={() => onPick(release)}
            disabled={isDisabled || pickingId !== null}
            aria-label={`Pick ${release.albumTitle} by ${release.artistName}`}
            className={`shrink-0 ${SMALL_BUTTON_CLASSES}`}
          >
            {pickingId === release.foreignAlbumId ? "Picking…" : "Pick"}
          </button>
        </li>
      ))}
    </ul>
  </div>
)

/**
 * Lets the user search Lidarr and MusicBrainz for a song's release by artist and release title, and pick one,
 * under the song's row in the review.
 *
 * The Artist and Release boxes start with `initialArtist` and `initialRelease`, and the Artist box takes focus;
 * Search, or Enter in either box, searches (an artist is needed; an empty release lists the artist's releases).
 * The matches are listed first, then the artist's other releases; each shows its album, artist and
 * disambiguation, year and type, with a Pick button, and a pick that fails shows its reason as an alert. A status
 * region announces the search and what it found, including when the release is not on MusicBrainz yet, when
 * nothing was found at all, and when MusicBrainz was busy so only Lidarr's results are shown; a failed search is
 * an alert. With `addToMusicBrainz`, a search with no match offers Add to MusicBrainz beside that message, unless
 * MusicBrainz was busy, as then it cannot tell the release is missing; a busy MusicBrainz with an empty Release
 * box, where Lidarr is not searched, just asks to try again.
 * Cancel calls `onCancel`. Unmounting aborts the search in flight.
 */
export function ReleaseSearch({
  initialArtist,
  initialRelease,
  label,
  accessCode,
  isDisabled,
  onPick,
  onCancel,
  addToMusicBrainz = null,
}: ReleaseSearchProps): React.JSX.Element {
  const [artist, setArtist] = useState<string>(initialArtist)
  const [release, setRelease] = useState<string>(initialRelease)
  const [state, setState] = useState<SearchState>({ phase: "idle" })
  const [pickingId, setPickingId] = useState<string | null>(null)
  const [pickError, setPickError] = useState<string | null>(null)
  const artistRef = useRef<HTMLInputElement>(null)
  const controllerRef = useRef<AbortController | null>(null)
  const artistId = useId()
  const releaseId = useId()

  useEffect(() => {
    artistRef.current?.focus()
    return () => controllerRef.current?.abort()
  }, [])

  const search = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    const searched = { artist: artist.trim(), release: release.trim() }
    if (searched.artist === "") return
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setPickError(null)
    setState({ phase: "searching" })

    try {
      const lookup = await lookupReleases(searched, accessCode, controller.signal)
      if (!controller.signal.aborted) setState({ phase: "found", searched, lookup })
    } catch (searchError) {
      if (!controller.signal.aborted) setState({ phase: "failed", error: describeError(searchError) })
    }
  }

  const pick = async (picked: LidarrReleaseSummary): Promise<void> => {
    setPickError(null)
    setPickingId(picked.foreignAlbumId)
    const reason = await onPick(picked)
    setPickingId(null)
    if (reason !== null) setPickError(reason)
  }

  return (
    <div role="group" aria-label={label} className="mt-2 space-y-2 rounded-md border border-zinc-200 dark:border-zinc-800 p-3">
      <form onSubmit={(event) => void search(event)} className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <label htmlFor={artistId} className="block text-xs text-zinc-600 dark:text-zinc-400">
            Artist
          </label>
          <input
            ref={artistRef}
            id={artistId}
            type="search"
            value={artist}
            maxLength={200}
            onChange={(event) => setArtist(event.target.value)}
            className={INPUT_CLASSES}
          />
        </div>
        <div className="min-w-0 flex-1 space-y-0.5">
          <label htmlFor={releaseId} className="block text-xs text-zinc-600 dark:text-zinc-400">
            Release
          </label>
          <input
            id={releaseId}
            type="search"
            value={release}
            maxLength={200}
            onChange={(event) => setRelease(event.target.value)}
            className={INPUT_CLASSES}
          />
        </div>
        <button type="submit" disabled={state.phase === "searching" || artist.trim() === ""} className={SMALL_BUTTON_CLASSES}>
          Search
        </button>
        <button type="button" onClick={onCancel} className={SMALL_BUTTON_CLASSES}>
          Cancel
        </button>
      </form>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-xs text-zinc-600 dark:text-zinc-400 empty:hidden">
          {statusText(state)}
        </p>
        {state.phase === "found" && isMissingFromMusicBrainz(state) && addToMusicBrainz !== null && (
          <button type="button" onClick={addToMusicBrainz.onAdd} disabled={addToMusicBrainz.isDisabled} className={`shrink-0 ${SMALL_BUTTON_CLASSES}`}>
            Add to MusicBrainz
          </button>
        )}
      </div>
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
      {state.phase === "found" && state.lookup.matches.length > 0 && (
        <ReleaseList title="Matches" releases={state.lookup.matches} isDisabled={isDisabled} pickingId={pickingId} onPick={(picked) => void pick(picked)} />
      )}
      {state.phase === "found" && state.lookup.otherReleases.length > 0 && (
        <ReleaseList
          title={`Other releases by ${state.searched.artist}`}
          releases={state.lookup.otherReleases}
          isDisabled={isDisabled}
          pickingId={pickingId}
          onPick={(picked) => void pick(picked)}
        />
      )}
    </div>
  )
}
