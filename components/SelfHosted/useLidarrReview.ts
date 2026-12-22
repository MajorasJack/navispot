"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { findHarmonyLink } from "@/lib/self-hosted/harmony-link"
import {
  cancelWait,
  fetchPlaylistTracks,
  fetchWaits,
  resolveMissing,
  startWait,
  submitRequests,
  type SubmittedRequests,
} from "@/lib/self-hosted/lidarr-client"
import { fetchSyncedPlaylists, isAuthFailure, SyncRequestError } from "@/lib/self-hosted/sync-client"
import type { ListedWait, ReleaseMode, RequestItem, ResolvedTrack } from "@/lib/self-hosted/sync/types"
import type { SpotifyClient } from "@/lib/spotify/client"

/** How many positions to resolve per request: small enough that progress moves every few songs. */
export const RESOLVE_BATCH_SIZE = 5

/** How long the review waits after looking up every song before trying the busy ones again by itself. */
export const AUTO_RETRY_DELAY_MS = 3000

/** The most items the server accepts in one requests submission. */
export const REQUEST_BATCH_SIZE = 200

/** Formats a count with the singular or plural noun, as in "1 song" or "3 songs". */
export const countOf = (count: number, singular: string, plural: string = `${singular}s`): string =>
  `${count} ${count === 1 ? singular : plural}`

/** Shown when the browser refused to open the Harmony tab. */
export const HARMONY_TAB_BLOCKED = "Your browser blocked the Harmony tab: allow pop-ups for this site and try again"

export type ReviewPhase = "loading" | "resolving" | "ready"

/** The parts of a newly opened browser tab the review uses to send it to Harmony. */
export type HarmonyTab = Pick<Window, "close" | "opener"> & { location: Pick<Location, "href"> }

export interface ReviewSong {
  position: number
  trackKey: string
  spotifyTrackId: string | null
  title: string
  artists: string[]
  /** The album name stored for the track, which may be empty. */
  album: string
}

export interface UnresolvedSong extends ReviewSong {
  error: string | null
  /** True when the song has no Spotify track id, or Spotify has no album for it, so Harmony has nothing to import. */
  hasNoSpotifyAlbum: boolean
  /** True while the song's MusicBrainz wait is being started or cancelled. */
  isUpdatingWait: boolean
}

/** Songs not found in Lidarr that share an album name and first artist, added to MusicBrainz together. */
export interface NotFoundAlbum {
  /** Identifies the album within the review: its normalised name and first artist. */
  key: string
  /** The album name as stored for the album's first song. */
  album: string
  /** The first artist of the album's first song. */
  artist: string
  songs: UnresolvedSong[]
  /** True when no song in the album has a Spotify album, so Harmony has nothing to import. */
  hasNoSpotifyAlbum: boolean
  /** True while any of the album's songs has its MusicBrainz wait being started or cancelled. */
  isUpdatingWait: boolean
  /** Why waits for some of its songs could not be started, or null. */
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
  waitingForImport: boolean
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
  notFoundAlbums: NotFoundAlbum[]
  waiting: UnresolvedSong[]
  busy: UnresolvedSong[]
  error: string | null
  isSubmitting: boolean
  isSwitching: boolean
  isRetrying: boolean
  /** True from when the review schedules its one automatic retry of the busy songs until that retry ends. */
  isRetryingAutomatically: boolean
  /** True once the server has refused the access code (401) or locked it out (429) during this review. */
  isCodeRefused: boolean
  /** True while a release the user picked is being resolved. */
  isPicking: boolean
  tickedCount: number
  toggleRow: (foreignAlbumId: string) => void
  switchMode: (foreignAlbumId: string, mode: ReleaseMode) => Promise<void>
  retryBusy: () => Promise<void>
  submit: () => Promise<SubmittedRequests | null>
  addToMusicBrainz: (positions: readonly number[], tab: HarmonyTab | null) => Promise<void>
  undoWait: (position: number) => Promise<void>
  /** Puts the songs at `positions` on the release the user chose; resolves with why it could not, or null. */
  pickRelease: (positions: readonly number[], foreignAlbumId: string) => Promise<string | null>
}

export interface LidarrReviewOptions {
  spotifyPlaylistId: string
  accessCode: string
  spotify: Pick<SpotifyClient, "getTrack">
  harmonyUrl: string | null
}

const chunk = <T>(items: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size))

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * Says whether a failed resolve request may work if tried again: the network dropped it, or the server or a
 * service behind it was busy or unreachable (a 5xx or 408).
 */
const isTemporaryRequestFailure = (error: unknown): boolean =>
  !(error instanceof SyncRequestError) || error.status >= 500 || error.status === 408

/** Gives every position of a batch whose resolve request failed a result carrying that failure. */
const failedBatch = (positions: readonly number[], error: unknown): ResolvedTrack[] =>
  positions.map(
    (position): ResolvedTrack => ({
      position,
      release: null,
      foundBy: null,
      fellBackToAlbum: false,
      error: describeError(error),
      errorKind: isTemporaryRequestFailure(error) ? "temporary" : "permanent",
    }),
  )

const isNotMissing = (result: ResolvedTrack): boolean => result.errorKind === "not-missing"

/** Merges resolved songs into the current results, dropping songs the server says are no longer missing. */
const withResults = (current: ReadonlyMap<number, ResolvedTrack>, resolved: readonly ResolvedTrack[]): Map<number, ResolvedTrack> => {
  const merged = new Map([...current, ...resolved.map((result): [number, ResolvedTrack] => [result.position, result])])
  resolved.filter(isNotMissing).forEach(({ position }) => merged.delete(position))
  return merged
}

const modeOf = (modes: ReadonlyMap<number, ReleaseMode>, position: number): ReleaseMode => modes.get(position) ?? "full-release"

const isTemporaryFailure = (result: ResolvedTrack): boolean => result.release === null && result.errorKind === "temporary"

const withItem = <Item>(items: ReadonlySet<Item>, item: Item): Set<Item> => new Set(items).add(item)

const withoutItem = <Item>(items: ReadonlySet<Item>, item: Item): Set<Item> => {
  const remaining = new Set(items)
  remaining.delete(item)
  return remaining
}

const normaliseName = (name: string): string => name.trim().toLowerCase()

const albumKeyOf = ({ position, album, artists }: ReviewSong): string =>
  normaliseName(album) === "" ? `position:${position}` : `album:${normaliseName(album)}\u0000${normaliseName(artists[0] ?? "")}`

/** Groups not-found songs by album name and first artist, keeping the order of each album's first song. */
const groupByAlbum = (songs: readonly UnresolvedSong[], waitErrors: ReadonlyMap<number, string>): NotFoundAlbum[] => {
  const songsByAlbum = songs.reduce(
    (grouped, song) => grouped.set(albumKeyOf(song), [...(grouped.get(albumKeyOf(song)) ?? []), song]),
    new Map<string, UnresolvedSong[]>(),
  )

  return [...songsByAlbum].map(([key, albumSongs]): NotFoundAlbum => {
    const errors = albumSongs.flatMap((song) => {
      const waitError = waitErrors.get(song.position)
      return waitError === undefined ? [] : [`${song.title}: ${waitError}`]
    })
    return {
      key,
      album: albumSongs[0].album,
      artist: albumSongs[0].artists[0] ?? "",
      songs: albumSongs,
      hasNoSpotifyAlbum: albumSongs.every((song) => song.hasNoSpotifyAlbum),
      isUpdatingWait: albumSongs.some((song) => song.isUpdatingWait),
      error: errors.length > 0 ? errors.join(". ") : null,
    }
  })
}

/** Loads the songs already waiting for MusicBrainz; a failure gives none, so the review still opens. */
const loadWaitingTrackKeys = async (accessCode: string, signal: AbortSignal): Promise<Set<string>> =>
  new Set((await fetchWaits(accessCode, signal).catch((): ListedWait[] => [])).map((wait) => wait.trackKey))

/**
 * Drives the review of a synced playlist's missing songs before any of them is requested from Lidarr.
 *
 * On mount it loads the playlist's tracks, takes the ones in state `not-found` that the server has matched at
 * least once (as the server only requests those), and resolves them as full
 * releases in sequential batches of `RESOLVE_BATCH_SIZE`, reporting progress. Resolved songs are grouped into
 * one row per release (`foreignAlbumId`), ticked unless the release is already downloaded or blocked (its
 * `blockedReason` says why it cannot be requested, and it cannot be ticked). Songs whose lookup failed
 * temporarily, as MusicBrainz or Lidarr was busy, are listed in `busy`, and `retryBusy` resolves just those
 * again in their current mode and merges the results. A batch whose request fails does not stop the others:
 * its songs are `busy` when the failure may pass (a 5xx, 408 or dropped connection) and otherwise listed with
 * the error; a refused or rate-limited access code stops the look-up, lists every song not yet looked up with
 * the error and shows it in `error`. `retryBusy` likewise carries on past a failed batch, showing the last
 * failure in `error`. Once the server refuses or locks out the access code in any request of the review,
 * `isCodeRefused` is set and the busy songs are not tried again, by hand or by themselves, so a refused code
 * is not sent again. When the first look-up leaves songs busy and the code was not refused, the review
 * waits `AUTO_RETRY_DELAY_MS` and runs `retryBusy` once by itself, with `isRetryingAutomatically` set from the
 * wait until that retry ends; pressing `retryBusy` during the wait replaces the automatic retry, and unmounting
 * cancels it. Other songs with no release are listed in `notFound`, or
 * in `waiting` when the server is already waiting for MusicBrainz to know them. A release Lidarr has downloaded
 * and is waiting to import is `waitingForImport`, and, like a blocked one, cannot be ticked.
 * Songs in `notFound` are also grouped in `notFoundAlbums` by album name and first artist, ignoring case and
 * surrounding spaces; a song without an album name is a group of its own. `addToMusicBrainz` takes the
 * positions of one such album, sends the already opened `tab` to the Harmony page for the Spotify album of its
 * first song with a Spotify track id, and starts waiting for every one of the songs in its current mode, which
 * moves each to `waiting`. That mode is always `full-release` today: a song with no release has no row to
 * switch, and a switch that finds nothing keeps the song's release. A song whose wait cannot be started stays
 * in its album, whose `error` says why. When Spotify has no album for the linked song, the tab is closed and
 * that song is marked `hasNoSpotifyAlbum`. `undoWait` cancels a song's wait and puts it back in
 * `notFound`; it does nothing for a song the review has no track key for.
 * A song the server reports as no longer missing drops out of the review.
 * `switchMode` re-resolves one row's songs in the other mode and regroups
 * them; a song the new mode finds no release for keeps its current release and the reason is shown in `error`.
 * `pickRelease` asks the server to resolve the given songs to a release the user found themselves, in the mode
 * of the first of them; the server only offers a release Lidarr's lookup knows, with the usual checks, so a
 * picked release becomes an ordinary row (ticked unless blocked, downloaded or waiting for import). Songs it
 * could not be picked for stay as they were, and the reason is the resolved value; a failed request resolves
 * with its message. Neither sets `error`. `isPicking` is true while any pick is being resolved,
 * and an aborted pick (the review reloading or closing) stops counting too.
 * `submit` sends the ticked rows' songs and resolves with the request ids and how many songs the server
 * linked to them, or null on failure with the server's message in `error`. Unmounting aborts every request in flight.
 */
export const useLidarrReview = ({ spotifyPlaylistId, accessCode, spotify, harmonyUrl }: LidarrReviewOptions): LidarrReview => {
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
  const [isRetryingAutomatically, setIsRetryingAutomatically] = useState<boolean>(false)
  const [waitingTrackKeys, setWaitingTrackKeys] = useState<ReadonlySet<string>>(new Set())
  const [albumlessPositions, setAlbumlessPositions] = useState<ReadonlySet<number>>(new Set())
  const [updatingWaitPositions, setUpdatingWaitPositions] = useState<ReadonlySet<number>>(new Set())
  const [waitErrors, setWaitErrors] = useState<ReadonlyMap<number, string>>(new Map())
  const [refusedAccessCode, setRefusedAccessCode] = useState<string | null>(null)
  const [pickingCount, setPickingCount] = useState<number>(0)
  const isCodeRefusedRef = useRef<boolean>(false)
  const controllerRef = useRef<AbortController>(new AbortController())
  const autoRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const resolveBusyAgainRef = useRef<() => Promise<void>>(async (): Promise<void> => undefined)

  const noteFailure = useCallback((failure: unknown): void => {
    if (!isAuthFailure(failure)) return
    isCodeRefusedRef.current = true
    setRefusedAccessCode(accessCode)
  }, [accessCode])

  useEffect(() => {
    const controller = new AbortController()
    controllerRef.current = controller
    isCodeRefusedRef.current = false

    const scheduleAutoRetry = (): void => {
      setIsRetryingAutomatically(true)
      autoRetryTimerRef.current = setTimeout(() => {
        autoRetryTimerRef.current = null
        void resolveBusyAgainRef.current().finally(() => {
          if (!controller.signal.aborted) setIsRetryingAutomatically(false)
        })
      }, AUTO_RETRY_DELAY_MS)
    }

    const load = async (): Promise<void> => {
      try {
        const [tracks, trackKeys] = await Promise.all([
          fetchPlaylistTracks(spotifyPlaylistId, accessCode, controller.signal),
          loadWaitingTrackKeys(accessCode, controller.signal),
        ])
        const missingTracks = tracks.filter((track) => track.state === "not-found" && track.lastMatchedAt !== null)
        setWaitingTrackKeys(trackKeys)
        setSongs(
          new Map(
            missingTracks.map(({ position, trackKey, spotifyTrackId, title, artists, album }) => [
              position,
              { position, trackKey, spotifyTrackId, title, artists, album },
            ]),
          ),
        )
        setProgress({ done: 0, total: missingTracks.length })
        setPhase("resolving")

        let resolvedSoFar: ReadonlyMap<number, ResolvedTrack> = new Map()
        const batches = chunk(missingTracks.map((track) => track.position), RESOLVE_BATCH_SIZE)
        for (const [batchIndex, positions] of batches.entries()) {
          let resolved: ResolvedTrack[]
          try {
            resolved = await resolveMissing({ spotifyPlaylistId, positions, mode: "full-release" }, accessCode, controller.signal)
          } catch (batchError) {
            if (controller.signal.aborted) throw batchError
            if (isAuthFailure(batchError)) {
              noteFailure(batchError)
              const unresolved = failedBatch(batches.slice(batchIndex).flat(), batchError)
              setResults((current) => withResults(current, unresolved))
              setProgress((current) => ({ ...current, done: current.total }))
              setError(describeError(batchError))
              break
            }
            resolved = failedBatch(positions, batchError)
          }
          resolvedSoFar = withResults(resolvedSoFar, resolved)
          setResults((current) => withResults(current, resolved))
          setProgress((current) => ({ ...current, done: current.done + positions.length }))
        }
        if (!isCodeRefusedRef.current && [...resolvedSoFar.values()].some(isTemporaryFailure)) scheduleAutoRetry()
      } catch (loadError) {
        if (controller.signal.aborted) return
        noteFailure(loadError)
        setError(describeError(loadError))
      }
      if (!controller.signal.aborted) setPhase("ready")
    }

    void load()
    return () => {
      controller.abort()
      if (autoRetryTimerRef.current !== null) clearTimeout(autoRetryTimerRef.current)
      autoRetryTimerRef.current = null
    }
  }, [spotifyPlaylistId, accessCode, noteFailure])

  const songFor = useCallback(
    (position: number): ReviewSong =>
      songs.get(position) ?? { position, trackKey: "", spotifyTrackId: null, title: `Song ${position + 1}`, artists: [], album: "" },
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
      const { foreignAlbumId, albumTitle, artistName, releaseType, year, inLidarr, complete, waitingForImport, blockedReason } =
        result.release
      grouped.set(foreignAlbumId, {
        foreignAlbumId,
        albumTitle,
        artistName,
        releaseType,
        year,
        inLidarr,
        complete,
        waitingForImport,
        blockedReason: blockedReason ?? null,
        mode: modeOf(modes, result.position),
        songs: [songFor(result.position)],
        isTicked: blockedReason === undefined && !waitingForImport && (tickOverrides.get(foreignAlbumId) ?? !complete),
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
        .map((result): UnresolvedSong => {
          const song = songFor(result.position)
          return {
            ...song,
            error: result.error,
            hasNoSpotifyAlbum: song.spotifyTrackId === null || albumlessPositions.has(result.position),
            isUpdatingWait: updatingWaitPositions.has(result.position),
          }
        }),
    [results, songFor, albumlessPositions, updatingWaitPositions],
  )

  const isWaiting = useCallback(
    (result: ResolvedTrack): boolean => waitingTrackKeys.has(songFor(result.position).trackKey),
    [waitingTrackKeys, songFor],
  )

  const notFound = useMemo(
    (): UnresolvedSong[] => unresolvedSongs((result) => !isTemporaryFailure(result) && !isWaiting(result)),
    [unresolvedSongs, isWaiting],
  )

  const notFoundAlbums = useMemo((): NotFoundAlbum[] => groupByAlbum(notFound, waitErrors), [notFound, waitErrors])

  const waiting = useMemo(
    (): UnresolvedSong[] => unresolvedSongs((result) => !isTemporaryFailure(result) && isWaiting(result)),
    [unresolvedSongs, isWaiting],
  )

  const busy = useMemo((): UnresolvedSong[] => unresolvedSongs(isTemporaryFailure), [unresolvedSongs])

  const toggleRow = useCallback(
    (foreignAlbumId: string): void => {
      const row = rows.find((candidate) => candidate.foreignAlbumId === foreignAlbumId)
      if (row && row.blockedReason === null && !row.waitingForImport) setTickOverrides((current) => new Map(current).set(foreignAlbumId, !row.isTicked))
    },
    [rows],
  )

  const resolveBusyAgain = useCallback(async (): Promise<void> => {
    if (isCodeRefusedRef.current) return
    const { signal } = controllerRef.current
    const positionsByMode = busy.reduce(
      (grouped, { position }) => grouped.set(modeOf(modes, position), [...(grouped.get(modeOf(modes, position)) ?? []), position]),
      new Map<ReleaseMode, number[]>(),
    )
    setError(null)
    setIsRetrying(true)

    try {
      let lastFailure: unknown = null
      retrying: for (const [mode, positions] of positionsByMode) {
        for (const batch of chunk(positions, RESOLVE_BATCH_SIZE)) {
          try {
            const resolved = await resolveMissing({ spotifyPlaylistId, positions: batch, mode }, accessCode, signal)
            setResults((current) => withResults(current, resolved))
          } catch (batchError) {
            if (signal.aborted) return
            lastFailure = batchError
            noteFailure(batchError)
            if (isAuthFailure(batchError)) break retrying
          }
        }
      }
      if (lastFailure !== null && !signal.aborted) setError(describeError(lastFailure))
    } finally {
      if (!signal.aborted) setIsRetrying(false)
    }
  }, [busy, modes, spotifyPlaylistId, accessCode, noteFailure])

  useEffect(() => {
    resolveBusyAgainRef.current = resolveBusyAgain
  }, [resolveBusyAgain])

  const retryBusy = useCallback(async (): Promise<void> => {
    if (autoRetryTimerRef.current !== null) {
      clearTimeout(autoRetryTimerRef.current)
      autoRetryTimerRef.current = null
      setIsRetryingAutomatically(false)
    }
    await resolveBusyAgain()
  }, [resolveBusyAgain])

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
        noteFailure(switchError)
        setError(describeError(switchError))
      }
      if (signal.aborted) return
      setSwitchingAlbumIds((current) => {
        const remaining = new Set(current)
        remaining.delete(foreignAlbumId)
        return remaining
      })
    },
    [rows, spotifyPlaylistId, accessCode, songFor, noteFailure],
  )

  const submit = useCallback(async (): Promise<SubmittedRequests | null> => {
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
      let linkedTracks = 0
      for (const batch of chunk(items, REQUEST_BATCH_SIZE)) {
        const submitted = await submitRequests({ spotifyPlaylistId, items: batch }, accessCode, signal)
        submitted.requestIds.forEach((requestId) => requestIds.add(requestId))
        linkedTracks += submitted.linkedTracks
      }
      return { requestIds: [...requestIds], linkedTracks }
    } catch (submitError) {
      if (signal.aborted) return null
      noteFailure(submitError)
      setError(describeError(submitError))
      return null
    } finally {
      if (!signal.aborted) setIsSubmitting(false)
    }
  }, [rows, modes, spotifyPlaylistId, accessCode, noteFailure])

  const addToMusicBrainz = useCallback(
    async (positions: readonly number[], tab: HarmonyTab | null): Promise<void> => {
      const linkSong = positions
        .map(songFor)
        .find((song) => song.spotifyTrackId !== null && !albumlessPositions.has(song.position))
      if (!linkSong || linkSong.spotifyTrackId === null || harmonyUrl === null) {
        tab?.close()
        return
      }
      if (tab === null) {
        setError(HARMONY_TAB_BLOCKED)
        return
      }
      const { signal } = controllerRef.current
      const withoutPositions = <Value>(current: ReadonlyMap<number, Value>): Map<number, Value> =>
        new Map([...current].filter(([position]) => !positions.includes(position)))
      setError(null)
      setWaitErrors(withoutPositions)
      setUpdatingWaitPositions((current) => new Set([...current, ...positions]))

      try {
        const link = await findHarmonyLink(spotify, harmonyUrl, linkSong.spotifyTrackId, signal).catch((lookupError: unknown) => {
          tab.close()
          throw lookupError
        })
        if (link === null) {
          tab.close()
          setAlbumlessPositions((current) => withItem(current, linkSong.position))
          return
        }
        tab.opener = null
        tab.location.href = link
        const outcomes = await Promise.allSettled(
          positions.map((position) => startWait({ spotifyPlaylistId, position, mode: modeOf(modes, position) }, accessCode, signal)),
        )
        if (signal.aborted) return
        const startedTrackKeys = outcomes.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value.trackKey] : []))
        const failures = outcomes.flatMap((outcome, index): [number, string][] =>
          outcome.status === "rejected" ? [[positions[index], describeError(outcome.reason)]] : [],
        )
        setWaitingTrackKeys((current) => new Set([...current, ...startedTrackKeys]))
        setWaitErrors((current) => new Map([...current, ...failures]))
      } catch (addError) {
        if (signal.aborted) return
        noteFailure(addError)
        setError(describeError(addError))
      } finally {
        if (!signal.aborted) setUpdatingWaitPositions((current) => new Set([...current].filter((position) => !positions.includes(position))))
      }
    },
    [songFor, albumlessPositions, harmonyUrl, spotify, spotifyPlaylistId, modes, accessCode, noteFailure],
  )

  const undoWait = useCallback(
    async (position: number): Promise<void> => {
      const { trackKey } = songFor(position)
      if (trackKey === "") return
      const { signal } = controllerRef.current
      setError(null)
      setUpdatingWaitPositions((current) => withItem(current, position))

      try {
        await cancelWait(trackKey, accessCode)
        if (!signal.aborted) setWaitingTrackKeys((current) => withoutItem(current, trackKey))
      } catch (undoError) {
        if (signal.aborted) return
        noteFailure(undoError)
        setError(describeError(undoError))
      } finally {
        if (!signal.aborted) setUpdatingWaitPositions((current) => withoutItem(current, position))
      }
    },
    [songFor, accessCode, noteFailure],
  )

  const pickRelease = useCallback(
    async (positions: readonly number[], foreignAlbumId: string): Promise<string | null> => {
      const { signal } = controllerRef.current
      const mode = modeOf(modes, positions[0])
      setPickingCount((count) => count + 1)

      try {
        const resolved: ResolvedTrack[] = []
        for (const batch of chunk(positions, RESOLVE_BATCH_SIZE)) {
          resolved.push(...(await resolveMissing({ spotifyPlaylistId, positions: batch, mode, foreignAlbumId }, accessCode, signal)))
        }
        if (signal.aborted) return null
        const found = resolved.filter((result) => result.release !== null)
        const missed = resolved.filter((result) => result.release === null && !isNotMissing(result))
        setResults((current) => withResults(current, [...found, ...resolved.filter(isNotMissing)]))
        setModes((current) => new Map([...current, ...found.map((result): [number, ReleaseMode] => [result.position, mode])]))
        return missed.length === 0 ? null : [...new Set(missed.map((result) => result.error ?? "No release found"))].join(". ")
      } catch (pickError) {
        if (signal.aborted) return null
        noteFailure(pickError)
        return describeError(pickError)
      } finally {
        setPickingCount((count) => count - 1)
      }
    },
    [modes, spotifyPlaylistId, accessCode, noteFailure],
  )

  return {
    phase,
    progress,
    rows,
    notFound,
    notFoundAlbums,
    waiting,
    busy,
    error,
    isSubmitting,
    isSwitching: switchingAlbumIds.size > 0,
    isRetrying,
    isRetryingAutomatically,
    isCodeRefused: refusedAccessCode === accessCode,
    isPicking: pickingCount > 0,
    tickedCount: rows.filter((row) => row.isTicked).length,
    toggleRow,
    switchMode,
    retryBusy,
    submit,
    addToMusicBrainz,
    undoWait,
    pickRelease,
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
