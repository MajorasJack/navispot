import 'server-only'
import { withoutArtistQualifier } from '@/lib/matching/fuzzy'
import { MusicBrainzError, normaliseIsrc, type MbReleaseGroup, type MusicBrainzRequestOptions } from '@/lib/musicbrainz/server-client'
import {
  buildSearchTerms,
  pickIsrcFallbackGroup,
  pickLidarrAlbum,
  pickReleaseGroup,
  type SearchStage,
} from './release-selection'
import {
  LidarrError,
  type LidarrAlbum,
  type LidarrAlbumLookup,
  type ReleaseType,
  type ResolveErrorKind,
  type ResolvedRelease,
  type ResolveResult,
  type SongToResolve,
} from './types'

export type IsrcLookup = (isrc: string) => Promise<MbReleaseGroup[]>

export type RecordingSearch = (
  artist: string,
  title: string,
  signal?: AbortSignal,
  options?: MusicBrainzRequestOptions,
) => Promise<MbReleaseGroup[]>

interface ResolverDependencies {
  lidarr: LidarrAlbumLookup
  lookupIsrc: IsrcLookup
  searchRecordings?: RecordingSearch
  signal?: AbortSignal
}

interface Found {
  album: LidarrAlbum
  fellBackToAlbum: boolean
}

interface Failure {
  error: string
  errorKind: ResolveErrorKind
}

interface StageOutcome {
  found: Found | null
  temporaryFailure?: unknown
}

const UNEXPECTED_RESPONSE_MESSAGE = 'Lidarr returned an unexpected response'
const METADATA_SERVER_BUSY_MESSAGE = "Lidarr's metadata server is busy — try again"
const MUSICBRAINZ_BUSY_MESSAGE = 'MusicBrainz is busy — try again'
const MUSICBRAINZ_UNEXPECTED_MESSAGE = 'MusicBrainz returned an unexpected response'

class MusicBrainzSearchError extends Error {}

class MusicBrainzUnexpectedError extends Error {}

const isMusicBrainzBusy = (error: unknown): boolean => error instanceof MusicBrainzError && error.temporary

const RELEASE_TYPES: Record<string, ReleaseType> = {
  album: 'Album',
  single: 'Single',
  ep: 'EP',
}

const toReleaseType = (albumType: string): ReleaseType =>
  RELEASE_TYPES[albumType.toLowerCase()] ?? 'Other'

const toYear = (releaseDate?: string): number | undefined => {
  const year = /^\d{4}/.exec(releaseDate ?? '')?.[0]

  return year === undefined ? undefined : Number(year)
}

const toResolvedRelease = ({ album }: Found): ResolvedRelease => {
  const year = toYear(album.releaseDate)

  return {
    foreignAlbumId: album.foreignAlbumId,
    title: album.title,
    artistName: album.artist.artistName,
    foreignArtistId: album.artist.foreignArtistId,
    releaseType: toReleaseType(album.albumType),
    ...(year === undefined ? {} : { year }),
    ...(album.id === undefined
      ? {}
      : { lidarrAlbumId: album.id, monitored: album.monitored }),
    ...(album.artist.id === undefined || album.artist.metadataProfileId === undefined
      ? {}
      : { artistMetadataProfileId: album.artist.metadataProfileId }),
  }
}

const temporary = (error: string): Failure => ({ error, errorKind: 'temporary' })

const permanent = (error: string): Failure => ({ error, errorKind: 'permanent' })

const failureFor = (error: unknown): Failure => {
  if (error instanceof MusicBrainzSearchError) return temporary(MUSICBRAINZ_BUSY_MESSAGE)
  if (error instanceof MusicBrainzUnexpectedError) return permanent(MUSICBRAINZ_UNEXPECTED_MESSAGE)
  if (error instanceof LidarrError) {
    if (error.kind === 'unauthorised') return permanent("Lidarr rejected NaviSpot's API key")
    if (error.kind === 'unreachable') return temporary('Lidarr could not be reached')
    if (error.kind === 'bad-response' && error.status !== undefined && error.status >= 500) {
      return temporary(METADATA_SERVER_BUSY_MESSAGE)
    }
  }

  return permanent(UNEXPECTED_RESPONSE_MESSAGE)
}

type GroupPicker = typeof pickReleaseGroup

const pickIsrcGroup: GroupPicker = (groups, song) => pickReleaseGroup(groups, song) ?? pickIsrcFallbackGroup(groups, song)

const findByReleaseGroup = async (
  groups: MbReleaseGroup[],
  song: SongToResolve,
  { lidarr, signal }: ResolverDependencies,
  pickGroup: GroupPicker = pickReleaseGroup,
): Promise<Found | null> => {
  const selection = pickGroup(groups, song)
  if (!selection) return null

  const album = (await lidarr.lookupAlbums(`lidarr:${selection.group.id}`, signal)).find(
    ({ foreignAlbumId }) => foreignAlbumId === selection.group.id,
  )

  return album ? { album, fellBackToAlbum: selection.fellBackToAlbum } : null
}

const isTemporary = (error: unknown): boolean => failureFor(error).errorKind === 'temporary'

/**
 * Looks the song up by its ISRC. A temporary failure (MusicBrainz or Lidarr busy) does not stop the
 * later stages, so it is returned for reporting when they find nothing either; any other failure
 * counts as no match. When no group's title matches, the artist's own release is used, as chosen by
 * `pickIsrcFallbackGroup`.
 */
const findByIsrc = async (song: SongToResolve, dependencies: ResolverDependencies): Promise<StageOutcome> => {
  const { lookupIsrc, signal } = dependencies
  if (!song.isrc) return { found: null }

  const lookup = await lookupIsrc(song.isrc).then(
    (groups) => ({ groups }),
    (error: unknown): { failure: unknown } => {
      if (signal?.aborted) throw error
      return { failure: error }
    },
  )
  if ('failure' in lookup) {
    return isMusicBrainzBusy(lookup.failure)
      ? { found: null, temporaryFailure: new MusicBrainzSearchError(MUSICBRAINZ_BUSY_MESSAGE) }
      : { found: null }
  }
  const { groups } = lookup

  try {
    return { found: await findByReleaseGroup(groups, song, dependencies, pickIsrcGroup) }
  } catch (failure) {
    if (signal?.aborted) throw failure
    return isTemporary(failure) ? { found: null, temporaryFailure: failure } : { found: null }
  }
}

/**
 * Searches MusicBrainz recordings by artist and title, for artists Lidarr's text search has not
 * indexed, and confirms the chosen release group with Lidarr. A MusicBrainz search that failed
 * because MusicBrainz was busy is raised as a `MusicBrainzSearchError`, any other failure as a
 * `MusicBrainzUnexpectedError`.
 */
const findByRecording = async (song: SongToResolve, dependencies: ResolverDependencies): Promise<Found | null> => {
  const { searchRecordings, signal } = dependencies
  if (!searchRecordings || song.artist.trim() === '' || song.title.trim() === '') return null

  const groups = await searchRecordings(song.artist, song.title, signal).catch((error: unknown): never => {
    if (signal?.aborted) throw error
    if (isMusicBrainzBusy(error)) throw new MusicBrainzSearchError(MUSICBRAINZ_BUSY_MESSAGE)
    throw new MusicBrainzUnexpectedError(MUSICBRAINZ_UNEXPECTED_MESSAGE)
  })

  return findByReleaseGroup(groups, song, dependencies)
}

const isTermSpecificFailure = (error: unknown): boolean =>
  error instanceof LidarrError && (error.kind === 'bad-response' || error.kind === 'not-found')

/**
 * Searches Lidarr by text, trying each stage's terms in order and stopping at the first that
 * gives a qualifying match. A term Lidarr fails to search counts as having no results; the
 * song only errors when every term searched failed. When nothing is found and a term failed
 * temporarily, that failure is returned for reporting.
 */
const findByText = async (song: SongToResolve, { lidarr, signal }: ResolverDependencies): Promise<StageOutcome> => {
  const albumsByTerm = new Map<string, LidarrAlbum[]>()
  let lastFailure: unknown
  let temporaryFailure: unknown
  let hasSearched = false

  const search = async (term: string): Promise<LidarrAlbum[]> => {
    const cached = albumsByTerm.get(term)
    if (cached) return cached

    try {
      const albums = await lidarr.lookupAlbums(term, signal)
      hasSearched = true
      albumsByTerm.set(term, albums)

      return albums
    } catch (error) {
      if (!isTermSpecificFailure(error)) throw error
      lastFailure = error
      if (isTemporary(error)) temporaryFailure = error
      albumsByTerm.set(term, [])

      return []
    }
  }

  const findInStage = async (stage: SearchStage, selectionSong: SongToResolve): Promise<Found | null> => {
    let fallback: Found | null = null
    for (const term of buildSearchTerms(song, stage)) {
      const match = pickLidarrAlbum(await search(term), selectionSong)
      if (match && (selectionSong.mode !== 'single' || !match.fellBackToAlbum)) return match
      fallback ??= match
    }

    return fallback
  }

  const found = await (async (): Promise<Found | null> => {
    if (song.mode !== 'single') return findInStage('full-release', song)

    const single = await findInStage('single', song)
    if (single && !single.fellBackToAlbum) return single

    const fullRelease = await findInStage('album-fallback', { ...song, mode: 'full-release' })

    return fullRelease ? { album: fullRelease.album, fellBackToAlbum: true } : single
  })()

  if (!found && !hasSearched && lastFailure !== undefined) throw lastFailure

  return found || temporaryFailure === undefined ? { found } : { found, temporaryFailure }
}

/** The song with a trailing qualifier such as "(NYC)" removed from its artist, or null when it has none. */
const withoutQualifiedArtist = (song: SongToResolve): SongToResolve | null => {
  const artist = withoutArtistQualifier(song.artist)

  return artist === song.artist.trim() ? null : { ...song, artist }
}

/**
 * Runs a lookup stage for the song and, when it finds nothing and the song's artist ends in a qualifier such
 * as "(NYC)", once more with the qualifier removed, as Lidarr and MusicBrainz know "Irate (NYC)" as "Irate".
 * The second run applies the same release checks, so a release is only accepted when its title matches too.
 */
const withQualifierRetry = async <Outcome extends { found: Found | null }>(
  song: SongToResolve,
  stage: (stageSong: SongToResolve) => Promise<Outcome>,
): Promise<Outcome> => {
  const outcome = await stage(song)
  const plainSong = withoutQualifiedArtist(song)
  if (outcome.found || plainSong === null) return outcome

  const retried = await stage(plainSong)
  return retried.found ? retried : { ...outcome, ...retried, found: null }
}

/**
 * Starts one batched ISRC lookup for every song and returns a lookup that answers from it.
 * When the batch fails, every lookup rejects, so each song falls back to text search.
 */
export const prefetchIsrcLookup = (
  songs: SongToResolve[],
  lookupMany: (isrcs: string[], signal?: AbortSignal) => Promise<Map<string, MbReleaseGroup[]>>,
  signal?: AbortSignal,
): IsrcLookup => {
  const isrcs = songs.flatMap(({ isrc }) => (isrc ? [isrc] : []))
  const pendingGroups = isrcs.length > 0 ? lookupMany(isrcs, signal) : Promise.resolve(new Map<string, MbReleaseGroup[]>())
  pendingGroups.catch((): void => undefined)

  return async (isrc: string): Promise<MbReleaseGroup[]> => (await pendingGroups).get(normaliseIsrc(isrc)) ?? []
}

/**
 * Shown for a song whose chosen release Lidarr's lookup does not know, such as one just added to MusicBrainz
 * that Lidarr's metadata has not caught up with.
 */
export const CHOSEN_RELEASE_NOT_FOUND_MESSAGE =
  "Lidarr doesn't have this release yet — try again later, or it may still be syncing from MusicBrainz"

/**
 * Resolves a song to the release the user chose, by MusicBrainz release group id, as found by Lidarr's
 * `lidarr:<id>` lookup; a release Lidarr does not return is not accepted, and the song carries
 * `CHOSEN_RELEASE_NOT_FOUND_MESSAGE` instead. Failures are reported as `resolveSong` reports them, and an
 * abort from the caller's `signal` is rethrown. The release is reported as found by neither ISRC nor text.
 */
export const resolveChosenRelease = async (
  song: SongToResolve,
  foreignAlbumId: string,
  { lidarr, signal }: Pick<ResolverDependencies, 'lidarr' | 'signal'>,
): Promise<ResolveResult> => {
  const unresolved = { key: song.key, release: null, foundBy: null, fellBackToAlbum: false }

  try {
    const album = (await lidarr.lookupAlbums(`lidarr:${foreignAlbumId}`, signal)).find(
      (candidate) => candidate.foreignAlbumId === foreignAlbumId,
    )

    return album
      ? { ...unresolved, release: toResolvedRelease({ album, fellBackToAlbum: false }) }
      : { ...unresolved, ...permanent(CHOSEN_RELEASE_NOT_FOUND_MESSAGE) }
  } catch (error) {
    if (signal?.aborted) throw error
    return { ...unresolved, ...failureFor(error) }
  }
}

/**
 * Resolves a song to a Lidarr release, trying its ISRC through MusicBrainz first, then Lidarr's
 * text search, and last a MusicBrainz recording search by artist and title when one is given.
 * When the text search or the recording search finds nothing for an artist with a trailing qualifier such as
 * "(NYC)", it is tried once more without it. A match from either text stage is reported as found by `text`. Failures are returned as
 * `error` on the result rather than thrown, with an `errorKind` telling a busy or unreachable
 * service (`temporary`) from one that will not change on a retry (`permanent`). An ISRC lookup or
 * a Lidarr text search that failed temporarily does not stop the later stages, but when they find
 * nothing it is reported in place of a plain not-found. Every lookup gets the caller's `signal`;
 * once it is aborted the abort is rethrown rather than reported as a failure of the song.
 */
export const resolveSong = async (
  song: SongToResolve,
  dependencies: ResolverDependencies,
): Promise<ResolveResult> => {
  const unresolved = { key: song.key, release: null, foundBy: null, fellBackToAlbum: false }

  try {
    const { found: isrcMatch, temporaryFailure: isrcFailure } = await findByIsrc(song, dependencies)
    const text: StageOutcome = isrcMatch
      ? { found: null }
      : await withQualifierRetry(song, (stageSong) => findByText(stageSong, dependencies))
    const found =
      isrcMatch ??
      text.found ??
      (await withQualifierRetry(song, async (stageSong) => ({ found: await findByRecording(stageSong, dependencies) }))).found

    if (found) {
      return {
        key: song.key,
        release: toResolvedRelease(found),
        foundBy: isrcMatch ? 'isrc' : 'text',
        fellBackToAlbum: found.fellBackToAlbum,
      }
    }

    const temporaryFailure = isrcFailure ?? text.temporaryFailure

    return temporaryFailure === undefined ? unresolved : { ...unresolved, ...failureFor(temporaryFailure) }
  } catch (error) {
    if (dependencies.signal?.aborted) throw error
    return { ...unresolved, ...failureFor(error) }
  }
}
