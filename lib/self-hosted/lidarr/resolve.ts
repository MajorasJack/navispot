import 'server-only'
import { normaliseIsrc, type MbReleaseGroup } from '@/lib/musicbrainz/server-client'
import { buildSearchTerms, pickLidarrAlbum, pickReleaseGroup, type SearchStage } from './release-selection'
import {
  LidarrError,
  type LidarrAlbum,
  type LidarrAlbumLookup,
  type ReleaseType,
  type ResolvedRelease,
  type ResolveResult,
  type SongToResolve,
} from './types'

export type IsrcLookup = (isrc: string) => Promise<MbReleaseGroup[]>

export type RecordingSearch = (artist: string, title: string) => Promise<MbReleaseGroup[]>

interface ResolverDependencies {
  lidarr: LidarrAlbumLookup
  lookupIsrc: IsrcLookup
  searchRecordings?: RecordingSearch
}

interface Found {
  album: LidarrAlbum
  fellBackToAlbum: boolean
}

const UNEXPECTED_RESPONSE_MESSAGE = 'Lidarr returned an unexpected response'
const METADATA_SEARCH_FAILED_MESSAGE = "Lidarr's metadata search failed for this song"
const MUSICBRAINZ_SEARCH_FAILED_MESSAGE = 'MusicBrainz could not be searched for this song'

class MusicBrainzSearchError extends Error {}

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

const errorMessageFor = (error: unknown): string => {
  if (error instanceof MusicBrainzSearchError) return MUSICBRAINZ_SEARCH_FAILED_MESSAGE
  if (error instanceof LidarrError) {
    if (error.kind === 'unauthorised') return "Lidarr rejected NaviSpot's API key"
    if (error.kind === 'unreachable') return 'Lidarr could not be reached'
    if (error.kind === 'bad-response' && error.status === 503) return METADATA_SEARCH_FAILED_MESSAGE
  }

  return UNEXPECTED_RESPONSE_MESSAGE
}

const findByReleaseGroup = async (
  groups: MbReleaseGroup[],
  song: SongToResolve,
  lidarr: LidarrAlbumLookup,
): Promise<Found | null> => {
  const selection = pickReleaseGroup(groups, song)
  if (!selection) return null

  const album = (await lidarr.lookupAlbums(`lidarr:${selection.group.id}`)).find(
    ({ foreignAlbumId }) => foreignAlbumId === selection.group.id,
  )

  return album ? { album, fellBackToAlbum: selection.fellBackToAlbum } : null
}

const findByIsrc = async (
  song: SongToResolve,
  { lidarr, lookupIsrc }: ResolverDependencies,
): Promise<Found | null> => {
  if (!song.isrc) return null

  try {
    return await findByReleaseGroup(await lookupIsrc(song.isrc), song, lidarr)
  } catch {
    return null
  }
}

/**
 * Searches MusicBrainz recordings by artist and title, for artists Lidarr's text search has not
 * indexed, and confirms the chosen release group with Lidarr. A failed MusicBrainz search is
 * raised as a `MusicBrainzSearchError`.
 */
const findByRecording = async (
  song: SongToResolve,
  { lidarr, searchRecordings }: ResolverDependencies,
): Promise<Found | null> => {
  if (!searchRecordings || song.artist.trim() === '' || song.title.trim() === '') return null

  const groups = await searchRecordings(song.artist, song.title).catch((): never => {
    throw new MusicBrainzSearchError(MUSICBRAINZ_SEARCH_FAILED_MESSAGE)
  })

  return findByReleaseGroup(groups, song, lidarr)
}

const isTermSpecificFailure = (error: unknown): boolean =>
  error instanceof LidarrError && (error.kind === 'bad-response' || error.kind === 'not-found')

/**
 * Searches Lidarr by text, trying each stage's terms in order and stopping at the first that
 * gives a qualifying match. A term Lidarr fails to search counts as having no results; the
 * song only errors when every term searched failed.
 */
const findByText = async (song: SongToResolve, { lidarr }: ResolverDependencies): Promise<Found | null> => {
  const albumsByTerm = new Map<string, LidarrAlbum[]>()
  let lastFailure: unknown
  let hasSearched = false

  const search = async (term: string): Promise<LidarrAlbum[]> => {
    const cached = albumsByTerm.get(term)
    if (cached) return cached

    try {
      const albums = await lidarr.lookupAlbums(term)
      hasSearched = true
      albumsByTerm.set(term, albums)

      return albums
    } catch (error) {
      if (!isTermSpecificFailure(error)) throw error
      lastFailure = error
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

  return found
}

/**
 * Starts one batched ISRC lookup for every song and returns a lookup that answers from it.
 * When the batch fails, every lookup rejects, so each song falls back to text search.
 */
export const prefetchIsrcLookup = (
  songs: SongToResolve[],
  lookupMany: (isrcs: string[]) => Promise<Map<string, MbReleaseGroup[]>>,
): IsrcLookup => {
  const isrcs = songs.flatMap(({ isrc }) => (isrc ? [isrc] : []))
  const pendingGroups = isrcs.length > 0 ? lookupMany(isrcs) : Promise.resolve(new Map<string, MbReleaseGroup[]>())
  pendingGroups.catch((): void => undefined)

  return async (isrc: string): Promise<MbReleaseGroup[]> => (await pendingGroups).get(normaliseIsrc(isrc)) ?? []
}

/**
 * Resolves a song to a Lidarr release, trying its ISRC through MusicBrainz first, then Lidarr's
 * text search, and last a MusicBrainz recording search by artist and title when one is given.
 * A match from either text stage is reported as found by `text`. Failures are returned as
 * `error` on the result rather than thrown.
 */
export const resolveSong = async (
  song: SongToResolve,
  dependencies: ResolverDependencies,
): Promise<ResolveResult> => {
  try {
    const isrcMatch = await findByIsrc(song, dependencies)
    const found =
      isrcMatch ?? (await findByText(song, dependencies)) ?? (await findByRecording(song, dependencies))

    return found
      ? {
          key: song.key,
          release: toResolvedRelease(found),
          foundBy: isrcMatch ? 'isrc' : 'text',
          fellBackToAlbum: found.fellBackToAlbum,
        }
      : { key: song.key, release: null, foundBy: null, fellBackToAlbum: false }
  } catch (error) {
    return {
      key: song.key,
      release: null,
      foundBy: null,
      fellBackToAlbum: false,
      error: errorMessageFor(error),
    }
  }
}
