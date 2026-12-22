import 'server-only'
import {
  lookupReleaseGroupsByIsrcs,
  MUSICBRAINZ_RETRY_BUDGET_MS,
  searchReleaseGroupsByRecording,
  warmReleaseGroupsByIsrcs,
} from '@/lib/musicbrainz/server-client'
import type { MbReleaseGroup } from '@/lib/musicbrainz/server-client'
import type { StoredTrack } from '@/lib/self-hosted/sync/playlist-store'
import type { ReleaseMode, ResolvedTrack, TrackState } from '@/lib/self-hosted/sync/types'
import { artistClashMessage, findArtistNameClash, findNewArtistClashes, newArtistClashMessage } from './artist-clash'
import type { LidarrClient } from './client'
import { prefetchIsrcLookup, resolveChosenRelease, resolveSong, type RecordingSearch } from './resolve'
import { isAlbumComplete } from './start-request'
import type { LidarrAlbum, LidarrAlbumLookup, LidarrArtist, ResolveResult, SongToResolve } from './types'

export interface ResolveTracksDependencies {
  lidarr: Pick<LidarrClient, 'lookupAlbums'> & Partial<Pick<LidarrClient, 'listArtists' | 'getQueue'>>
  lookupIsrcs?: typeof lookupReleaseGroupsByIsrcs
  searchRecordings?: RecordingSearch
  /** How long each MusicBrainz call keeps retrying a busy MusicBrainz; thirty seconds by default. */
  retryBudgetMs?: number
  /** Asks MusicBrainz again instead of reusing cached answers, as a recheck of a waiting song needs. */
  fresh?: boolean
}

interface RememberingLookup extends LidarrAlbumLookup {
  albumFor(foreignAlbumId: string): LidarrAlbum | undefined
}

/** How long a MusicBrainz call made for the review keeps retrying a busy MusicBrainz before the song comes back busy. */
export const REVIEW_RETRY_BUDGET_MS = 10_000

const MISSING_STATES: readonly TrackState[] = ['not-found', 'unavailable']

/**
 * Says whether the review can request a stored track: it was matched against Navidrome at least once and is
 * `not-found` or `unavailable`.
 */
export const isMissingTrack = (track: StoredTrack): boolean =>
  track.lastMatchedAt !== null && MISSING_STATES.includes(track.state)

const RESOLVE_CONCURRENCY = 4

/** Queue states of a download that has finished and is waiting for Lidarr to import it, or failed to. */
const WAITING_FOR_IMPORT_STATES: ReadonlySet<string> = new Set(['importPending', 'importing', 'importFailed', 'importBlocked'])

const toSong = (track: StoredTrack, mode: ReleaseMode): SongToResolve => ({
  key: String(track.position),
  artist: track.artists[0] ?? '',
  album: track.album,
  title: track.title,
  mode,
  ...(track.isrc ? { isrc: track.isrc } : {}),
})

/**
 * Wraps Lidarr's album lookup so songs in one batch share a search for the same term, and remembers every
 * album seen so a resolved release can be checked against the album Lidarr returned for it. A failed search
 * is forgotten, so a later song searches again.
 */
const rememberingLookup = (lidarr: Pick<LidarrClient, 'lookupAlbums'>): RememberingLookup => {
  const searches = new Map<string, Promise<LidarrAlbum[]>>()
  const albums = new Map<string, LidarrAlbum>()

  const search = async (term: string, signal?: AbortSignal): Promise<LidarrAlbum[]> => {
    try {
      const found = await lidarr.lookupAlbums(term, signal)
      found
        .filter(({ foreignAlbumId }) => albums.get(foreignAlbumId)?.id === undefined)
        .forEach((album) => albums.set(album.foreignAlbumId, album))
      return found
    } catch (error) {
      searches.delete(term)
      throw error
    }
  }

  return {
    lookupAlbums: (term: string, signal?: AbortSignal): Promise<LidarrAlbum[]> => {
      const pending = searches.get(term) ?? Promise.resolve().then(() => search(term, signal))
      searches.set(term, pending)
      return pending
    },
    albumFor: (foreignAlbumId: string): LidarrAlbum | undefined => albums.get(foreignAlbumId),
  }
}

const mapWithConcurrency = async <Item, Result>(
  items: Item[],
  limit: number,
  task: (item: Item) => Promise<Result>,
): Promise<Result[]> => {
  const results: Result[] = new Array(items.length)
  let nextIndex = 0

  const work = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex++
      results[index] = await task(items[index])
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, work))
  return results
}

const addsNewArtist = ({ release }: ResolveResult, lookup: RememberingLookup): boolean =>
  release !== null && lookup.albumFor(release.foreignAlbumId)?.artist.id === undefined

/**
 * Lists Lidarr's artists when any resolved release would add a new one, so name clashes can be shown before
 * requesting. A failed listing gives none: the request itself checks again before adding.
 */
const listArtistsIfNeeded = async (
  lidarr: ResolveTracksDependencies['lidarr'],
  results: ResolveResult[],
  lookup: RememberingLookup,
  signal?: AbortSignal,
): Promise<LidarrArtist[]> =>
  lidarr.listArtists && results.some((result) => addsNewArtist(result, lookup))
    ? lidarr.listArtists(signal).catch((error: unknown): LidarrArtist[] => {
        if (signal?.aborted) throw error
        return []
      })
    : []

/**
 * Reads Lidarr's queue once when any resolved release is in Lidarr, and gives the Lidarr album ids with a
 * download waiting for import. A failed read gives none, so the resolve still succeeds.
 */
const readAlbumsWaitingForImport = async (
  lidarr: ResolveTracksDependencies['lidarr'],
  results: ResolveResult[],
  signal?: AbortSignal,
): Promise<ReadonlySet<number>> => {
  if (!lidarr.getQueue || !results.some(({ release }) => release?.lidarrAlbumId !== undefined)) return new Set()
  try {
    const queue = await lidarr.getQueue(signal)
    return new Set(queue.filter((item) => WAITING_FOR_IMPORT_STATES.has(item.trackedDownloadState)).map((item) => item.albumId))
  } catch (error) {
    if (signal?.aborted) throw error
    return new Set()
  }
}

interface ArtistChecks {
  artists: LidarrArtist[]
  newArtistClashes: Set<string>
}

const blockedReasonFor = (result: ResolveResult, lookup: RememberingLookup, checks: ArtistChecks): string | undefined => {
  if (!result.release || !addsNewArtist(result, lookup)) return undefined
  const clash = findArtistNameClash(checks.artists, result.release)
  if (clash) return artistClashMessage(clash.artistName)

  return checks.newArtistClashes.has(result.release.foreignArtistId)
    ? newArtistClashMessage(result.release.artistName)
    : undefined
}

const toResolvedTrack = (
  result: ResolveResult,
  lookup: RememberingLookup,
  checks: ArtistChecks,
  albumsWaitingForImport: ReadonlySet<number>,
): ResolvedTrack => {
  const { key, release, foundBy, fellBackToAlbum, error, errorKind } = result
  const album = release ? lookup.albumFor(release.foreignAlbumId) : undefined
  const inLidarr = release?.lidarrAlbumId !== undefined
  const blockedReason = blockedReasonFor(result, lookup, checks)

  return {
    position: Number(key),
    release: release && {
      foreignAlbumId: release.foreignAlbumId,
      albumTitle: release.title,
      artistName: release.artistName,
      releaseType: release.releaseType,
      year: release.year ?? null,
      inLidarr,
      complete: inLidarr && album !== undefined && isAlbumComplete(album),
      waitingForImport: release.lidarrAlbumId !== undefined && albumsWaitingForImport.has(release.lidarrAlbumId),
      ...(blockedReason === undefined ? {} : { blockedReason }),
    },
    foundBy,
    fellBackToAlbum,
    error: error ?? null,
    ...(error === undefined ? {} : { errorKind: errorKind ?? 'permanent' }),
  }
}

/**
 * Resolves playlist tracks to the Lidarr release each would be requested as, in the given mode.
 *
 * Each track is searched by its first artist, and by its ISRC through one batched MusicBrainz lookup before
 * falling back to a text search, and last by a MusicBrainz recording search for artists Lidarr's text search
 * has not indexed. Songs are resolved a few at a time and share Lidarr searches for the same
 * term. A song that fails carries its error without failing the others. A release that would add an artist
 * whose name a different Lidarr artist, or a different new artist of another release here, already has carries
 * a `blockedReason`. A release whose Lidarr album has a download waiting for import, or that Lidarr failed to
 * import, is `waitingForImport`; Lidarr's queue is read once for this. Results keep the order of `tracks`.
 * Every Lidarr and MusicBrainz call gets `signal`, and an abort rejects instead of failing songs. Every MusicBrainz
 * call retries a busy MusicBrainz for `retryBudgetMs` (thirty seconds by default) before the song is reported
 * busy, with `errorKind` `temporary`. With `fresh`, MusicBrainz is asked again rather than answered from its cache.
 */
export const resolveTracks = async (
  {
    lidarr,
    lookupIsrcs = lookupReleaseGroupsByIsrcs,
    searchRecordings = searchReleaseGroupsByRecording,
    retryBudgetMs = MUSICBRAINZ_RETRY_BUDGET_MS,
    fresh = false,
  }: ResolveTracksDependencies,
  tracks: StoredTrack[],
  mode: ReleaseMode,
  signal?: AbortSignal,
): Promise<ResolvedTrack[]> => {
  const songs = tracks.map((track) => toSong(track, mode))
  const lookup = rememberingLookup(lidarr)
  const musicBrainzOptions = { retryBudgetMs, ...(fresh ? { fresh } : {}) }
  const dependencies = {
    lidarr: lookup,
    lookupIsrc: prefetchIsrcLookup(songs, (isrcs, lookupSignal) => lookupIsrcs(isrcs, lookupSignal, musicBrainzOptions), signal),
    searchRecordings: (artist: string, title: string, searchSignal?: AbortSignal): Promise<MbReleaseGroup[]> =>
      searchRecordings(artist, title, searchSignal, musicBrainzOptions),
    signal,
  }

  const results = await mapWithConcurrency(songs, RESOLVE_CONCURRENCY, (song) => resolveSong(song, dependencies))

  return checkReleases(lidarr, lookup, results, signal)
}

/**
 * Applies the checks every resolved release gets before it is shown: an artist name clash with Lidarr's
 * library or another new artist here (`blockedReason`), already downloaded (`complete`), and a download
 * waiting for import (`waitingForImport`).
 */
const checkReleases = async (
  lidarr: ResolveTracksDependencies['lidarr'],
  lookup: RememberingLookup,
  results: ResolveResult[],
  signal?: AbortSignal,
): Promise<ResolvedTrack[]> => {
  const [artists, albumsWaitingForImport] = await Promise.all([
    listArtistsIfNeeded(lidarr, results, lookup, signal),
    readAlbumsWaitingForImport(lidarr, results, signal),
  ])
  const newArtistClashes = findNewArtistClashes(
    results.flatMap((result) => (result.release && addsNewArtist(result, lookup) ? [result.release] : [])),
  )

  return results.map((result) => toResolvedTrack(result, lookup, { artists, newArtistClashes }, albumsWaitingForImport))
}

/**
 * Resolves playlist tracks to the release the user chose for them, by its MusicBrainz release group id.
 *
 * Lidarr's lookup is asked for that release once; when it does not know it, every track carries an error and
 * no release, so nothing unchecked can be requested. A found release goes through the same checks as
 * `resolveTracks` gives a release it finds: an artist name clash sets `blockedReason`, and `complete` and
 * `waitingForImport` are read from Lidarr. Results keep the order of `tracks`; an abort rejects.
 */
export const resolveTracksAsRelease = async (
  { lidarr }: Pick<ResolveTracksDependencies, 'lidarr'>,
  tracks: StoredTrack[],
  foreignAlbumId: string,
  mode: ReleaseMode,
  signal?: AbortSignal,
): Promise<ResolvedTrack[]> => {
  const lookup = rememberingLookup(lidarr)
  const results = await Promise.all(
    tracks.map((track) => resolveChosenRelease(toSong(track, mode), foreignAlbumId, { lidarr: lookup, signal })),
  )

  return checkReleases(lidarr, lookup, results, signal)
}

/**
 * Fills the MusicBrainz ISRC cache with the ISRCs of `tracks`, so resolving them later costs no ISRC
 * request. Tracks without an ISRC are skipped. At most one warm runs per `warmKey`; see
 * `warmReleaseGroupsByIsrcs`, whose lifetime rules apply. Never rejects.
 */
export const warmIsrcCache = (
  warmKey: string,
  tracks: StoredTrack[],
  retryBudgetMs: number = MUSICBRAINZ_RETRY_BUDGET_MS,
): Promise<void> =>
  warmReleaseGroupsByIsrcs(
    warmKey,
    tracks.flatMap(({ isrc }) => (isrc ? [isrc] : [])),
    { retryBudgetMs },
  )
