"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { fetchPlaylistTracks, resolveMissing, submitRequests } from "@/lib/self-hosted/lidarr-client"
import { fetchSyncedPlaylists } from "@/lib/self-hosted/sync-client"
import type { ReleaseMode, RequestItem, ResolvedTrack } from "@/lib/self-hosted/sync/types"

/** How many positions to resolve per request: small enough that progress moves every few songs. */
export const RESOLVE_BATCH_SIZE = 5

/** The most items the server accepts in one requests submission. */
export const REQUEST_BATCH_SIZE = 200

/** Formats a count with the singular or plural noun, as in "1 song" or "3 songs". */
export const countOf = (count: number, singular: string, plural: string = `${singular}s`): string =>
  `${count} ${count === 1 ? singular : plural}`

export type ReviewPhase = "loading" | "resolving" | "ready"

export interface ReviewSong {
  position: number
  title: string
  artists: string[]
}

export interface UnresolvedSong extends ReviewSong {
  error: string | null
}

export interface ReviewRow {
  foreignAlbumId: string
  albumTitle: string
  artistName: string
  releaseType: string
  year: number | null
  inLidarr: boolean
  complete: boolean
  blockedReason: string | null
  mode: ReleaseMode
  songs: ReviewSong[]
  isTicked: boolean
  isSwitching: boolean
}

export interface LidarrReview {
  phase: ReviewPhase
  progress: { done: number; total: number }
  rows: ReviewRow[]
  notFound: UnresolvedSong[]
  busy: UnresolvedSong[]
  error: string | null
  isSubmitting: boolean
  isSwitching: boolean
  isRetrying: boolean
  tickedCount: number
  toggleRow: (foreignAlbumId: string) => void
  switchMode: (foreignAlbumId: string, mode: ReleaseMode) => Promise<void>
  retryBusy: () => Promise<void>
  submit: () => Promise<number[] | null>
}

export interface LidarrReviewOptions {
  spotifyPlaylistId: string
  accessCode: string
}

const chunk = <T>(items: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size))

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const isNotMissing = (result: ResolvedTrack): boolean => result.errorKind === "not-missing"

/** Merges resolved songs into the current results, dropping songs the server says are no longer missing. */
const withResults = (current: ReadonlyMap<number, ResolvedTrack>, resolved: readonly ResolvedTrack[]): Map<number, ResolvedTrack> => {
  const merged = new Map([...current, ...resolved.map((result): [number, ResolvedTrack] => [result.position, result])])
  resolved.filter(isNotMissing).forEach(({ position }) => merged.delete(position))
  return merged
}

const modeOf = (modes: ReadonlyMap<number, ReleaseMode>, position: number): ReleaseMode => modes.get(position) ?? "full-release"

const isTemporaryFailure = (result: ResolvedTrack): boolean => result.release === null && result.errorKind === "temporary"

/**
 * Drives the review of a synced playlist's missing songs before any of them is requested from Lidarr.
 *
 * On mount it loads the playlist's tracks, takes the ones in state `not-found` that the server has matched at
 * least once (as the server only requests those), and resolves them as full
 * releases in sequential batches of `RESOLVE_BATCH_SIZE`, reporting progress. Resolved songs are grouped into
 * one row per release (`foreignAlbumId`), ticked unless the release is already downloaded or blocked (its
 * `blockedReason` says why it cannot be requested, and it cannot be ticked). Songs whose lookup failed
 * temporarily, as MusicBrainz or Lidarr was busy, are listed in `busy`, and `retryBusy` resolves just those
 * again in their current mode and merges the results; other songs with no release are listed in `notFound`.
 * A song the server reports as no longer missing drops out of the review.
 * `switchMode` re-resolves one row's songs in the other mode and regroups
 * them; a song the new mode finds no release for keeps its current release and the reason is shown in `error`.
 * `submit` sends the ticked rows' songs and resolves with the request ids, or null on failure with the
 * server's message in `error`. Unmounting aborts every request in flight.
 */
export const useLidarrReview = ({ spotifyPlaylistId, accessCode }: LidarrReviewOptions): LidarrReview => {
  const [phase, setPhase] = useState<ReviewPhase>("loading")
  const [progress, setProgress] = useState<{ done: number; total: number }>({ done: 0, total: 0 })
  const [songs, setSongs] = useState<ReadonlyMap<number, ReviewSong>>(new Map())
  const [results, setResults] = useState<ReadonlyMap<number, ResolvedTrack>>(new Map())
  const [modes, setModes] = useState<ReadonlyMap<number, ReleaseMode>>(new Map())
  const [tickOverrides, setTickOverrides] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [switchingAlbumIds, setSwitchingAlbumIds] = useState<ReadonlySet<string>>(new Set())
  const [error, setError] = useState<string | null>(null)
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false)
  const [isRetrying, setIsRetrying] = useState<boolean>(false)
  const controllerRef = useRef<AbortController>(new AbortController())

  useEffect(() => {
    const controller = new AbortController()
    controllerRef.current = controller

    const load = async (): Promise<void> => {
      try {
        const missingTracks = (await fetchPlaylistTracks(spotifyPlaylistId, accessCode, controller.signal)).filter(
          (track) => track.state === "not-found" && track.lastMatchedAt !== null,
        )
        setSongs(new Map(missingTracks.map(({ position, title, artists }) => [position, { position, title, artists }])))
        setProgress({ done: 0, total: missingTracks.length })
        setPhase("resolving")

        for (const positions of chunk(missingTracks.map((track) => track.position), RESOLVE_BATCH_SIZE)) {
          const resolved = await resolveMissing({ spotifyPlaylistId, positions, mode: "full-release" }, accessCode, controller.signal)
          setResults((current) => withResults(current, resolved))
          setProgress((current) => ({ ...current, done: current.done + positions.length }))
        }
      } catch (loadError) {
        if (controller.signal.aborted) return
        setError(describeError(loadError))
      }
      if (!controller.signal.aborted) setPhase("ready")
    }

    void load()
    return () => controller.abort()
  }, [spotifyPlaylistId, accessCode])

  const songFor = useCallback(
    (position: number): ReviewSong => songs.get(position) ?? { position, title: `Song ${position + 1}`, artists: [] },
    [songs],
  )

  const rows = useMemo((): ReviewRow[] => {
    const grouped = new Map<string, ReviewRow>()
    for (const result of [...results.values()].sort((left, right) => left.position - right.position)) {
      if (!result.release) continue
      const existing = grouped.get(result.release.foreignAlbumId)
      if (existing) {
        existing.songs.push(songFor(result.position))
        continue
      }
      const { foreignAlbumId, albumTitle, artistName, releaseType, year, inLidarr, complete, blockedReason } = result.release
      grouped.set(foreignAlbumId, {
        foreignAlbumId,
        albumTitle,
        artistName,
        releaseType,
        year,
        inLidarr,
        complete,
        blockedReason: blockedReason ?? null,
        mode: modeOf(modes, result.position),
        songs: [songFor(result.position)],
        isTicked: blockedReason === undefined && (tickOverrides.get(foreignAlbumId) ?? !complete),
        isSwitching: switchingAlbumIds.has(foreignAlbumId),
      })
    }
    return [...grouped.values()]
  }, [results, modes, tickOverrides, switchingAlbumIds, songFor])

  const unresolvedSongs = useCallback(
    (isWanted: (result: ResolvedTrack) => boolean): UnresolvedSong[] =>
      [...results.values()]
        .filter((result) => result.release === null && isWanted(result))
        .sort((left, right) => left.position - right.position)
        .map((result) => ({ ...songFor(result.position), error: result.error })),
    [results, songFor],
  )

  const notFound = useMemo(
    (): UnresolvedSong[] => unresolvedSongs((result) => !isTemporaryFailure(result)),
    [unresolvedSongs],
  )

  const busy = useMemo((): UnresolvedSong[] => unresolvedSongs(isTemporaryFailure), [unresolvedSongs])

  const toggleRow = useCallback(
    (foreignAlbumId: string): void => {
      const row = rows.find((candidate) => candidate.foreignAlbumId === foreignAlbumId)
      if (row && row.blockedReason === null) setTickOverrides((current) => new Map(current).set(foreignAlbumId, !row.isTicked))
    },
    [rows],
  )

  const retryBusy = useCallback(async (): Promise<void> => {
    const { signal } = controllerRef.current
    const positionsByMode = busy.reduce(
      (grouped, { position }) => grouped.set(modeOf(modes, position), [...(grouped.get(modeOf(modes, position)) ?? []), position]),
      new Map<ReleaseMode, number[]>(),
    )
    setError(null)
    setIsRetrying(true)

    try {
      for (const [mode, positions] of positionsByMode) {
        for (const batch of chunk(positions, RESOLVE_BATCH_SIZE)) {
          const resolved = await resolveMissing({ spotifyPlaylistId, positions: batch, mode }, accessCode, signal)
          setResults((current) => withResults(current, resolved))
        }
      }
    } catch (retryError) {
      if (!signal.aborted) setError(describeError(retryError))
    } finally {
      if (!signal.aborted) setIsRetrying(false)
    }
  }, [busy, modes, spotifyPlaylistId, accessCode])

  const switchMode = useCallback(
    async (foreignAlbumId: string, mode: ReleaseMode): Promise<void> => {
      const row = rows.find((candidate) => candidate.foreignAlbumId === foreignAlbumId)
      if (!row) return
      const { signal } = controllerRef.current
      const positions = row.songs.map((song) => song.position)
      setError(null)
      setSwitchingAlbumIds((current) => new Set(current).add(foreignAlbumId))

      try {
        const resolved: ResolvedTrack[] = []
        for (const batch of chunk(positions, RESOLVE_BATCH_SIZE)) {
          resolved.push(...(await resolveMissing({ spotifyPlaylistId, positions: batch, mode }, accessCode, signal)))
        }
        const found = resolved.filter((result) => result.release !== null)
        const missed = resolved.filter((result) => result.release === null && !isNotMissing(result))
        setResults((current) => withResults(current, [...found, ...resolved.filter(isNotMissing)]))
        setModes((current) => new Map([...current, ...found.map((result): [number, ReleaseMode] => [result.position, mode])]))
        if (missed.length > 0) {
          setError(missed.map((result) => `${songFor(result.position).title}: ${result.error ?? "No release found"}`).join(". "))
        }
      } catch (switchError) {
        if (signal.aborted) return
        setError(describeError(switchError))
      }
      if (signal.aborted) return
      setSwitchingAlbumIds((current) => {
        const remaining = new Set(current)
        remaining.delete(foreignAlbumId)
        return remaining
      })
    },
    [rows, spotifyPlaylistId, accessCode, songFor],
  )

  const submit = useCallback(async (): Promise<number[] | null> => {
    const { signal } = controllerRef.current
    const items = rows
      .filter((row) => row.isTicked)
      .flatMap((row) =>
        row.songs.map(
          (song): RequestItem => ({
            position: song.position,
            foreignAlbumId: row.foreignAlbumId,
            albumTitle: row.albumTitle,
            artistName: row.artistName,
            mode: modeOf(modes, song.position),
          }),
        ),
      )
    setError(null)
    setIsSubmitting(true)

    try {
      const requestIds = new Set<number>()
      for (const batch of chunk(items, REQUEST_BATCH_SIZE)) {
        const submitted = await submitRequests({ spotifyPlaylistId, items: batch }, accessCode, signal)
        submitted.requestIds.forEach((requestId) => requestIds.add(requestId))
      }
      return [...requestIds]
    } catch (submitError) {
      if (!signal.aborted) setError(describeError(submitError))
      return null
    } finally {
      if (!signal.aborted) setIsSubmitting(false)
    }
  }, [rows, modes, spotifyPlaylistId, accessCode])

  return {
    phase,
    progress,
    rows,
    notFound,
    busy,
    error,
    isSubmitting,
    isSwitching: switchingAlbumIds.size > 0,
    isRetrying,
    tickedCount: rows.filter((row) => row.isTicked).length,
    toggleRow,
    switchMode,
    retryBusy,
    submit,
  }
}

/**
 * Loads how many songs the server could not find in Navidrome for each playlist it syncs, keyed by Spotify
 * playlist id.
 *
 * Nothing is fetched while `isEnabled` is false, and the map is then empty. The counts are fetched again
 * each time `isEnabled` becomes true or `accessCode` changes. A failed request keeps the last known counts.
 */
export const useSyncedNotFoundCounts = (isEnabled: boolean, accessCode: string): ReadonlyMap<string, number> => {
  const [counts, setCounts] = useState<ReadonlyMap<string, number>>(new Map())

  useEffect(() => {
    if (!isEnabled) return
    const controller = new AbortController()
    fetchSyncedPlaylists(accessCode, controller.signal)
      .then((summaries) =>
        setCounts(new Map(summaries.map((summary) => [summary.spotifyPlaylistId, summary.counts["not-found"]]))),
      )
      .catch(() => {})
    return () => controller.abort()
  }, [isEnabled, accessCode])

  return useMemo(() => (isEnabled ? counts : new Map<string, number>()), [isEnabled, counts])
}
