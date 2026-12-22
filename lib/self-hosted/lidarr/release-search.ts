import 'server-only'
import { withoutArtistQualifier } from '@/lib/matching/fuzzy'
import { searchReleaseGroups, type MbSearchedReleaseGroup } from '@/lib/musicbrainz/server-client'
import type { LidarrReleaseSummary, ReleaseLookup } from '@/lib/self-hosted/sync/types'
import type { LidarrClient } from './client'
import { isSameArtistStrictly, normaliseTitle } from './release-selection'
import { strictName } from './strict-name'
import type { LidarrAlbum } from './types'

/** The most matches a search answers with. */
export const MAX_SEARCH_MATCHES = 20

/** The most of the artist's other releases a search answers with. */
export const MAX_OTHER_RELEASES = 25

/** What to search for: an artist, and a release title, which is '' to list only the artist's releases. */
export interface ReleaseQuery {
  artist: string
  release: string
}

const yearOf = (releaseDate?: string): number | null => {
  const year = /^\d{4}/.exec(releaseDate ?? '')?.[0]

  return year === undefined ? null : Number(year)
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)

const albumSummary = ({ foreignAlbumId, title, artist, albumType, releaseDate, id }: LidarrAlbum): LidarrReleaseSummary => ({
  foreignAlbumId,
  albumTitle: title,
  artistName: artist.artistName,
  artistDisambiguation: textOrNull(artist.disambiguation),
  releaseType: albumType,
  year: yearOf(releaseDate),
  inLidarr: id !== undefined,
})

const isListable = (album: LidarrAlbum): boolean =>
  typeof album?.foreignAlbumId === 'string' &&
  album.foreignAlbumId !== '' &&
  typeof album.title === 'string' &&
  typeof album.artist?.artistName === 'string'

/**
 * Tells whether a release title is the one searched for: the same once case, accents and punctuation are
 * ignored (so "11:34" is "1134"), the same once version qualifiers are dropped, or the searched title followed
 * by more words, such as "Serotonin (Deluxe)" for "Serotonin".
 */
const isTitleOf = (title: string, release: string): boolean => {
  const strictTitle = strictName(title)
  const strictRelease = strictName(release)
  if (strictRelease === '') return title.trim().toLowerCase() === release.trim().toLowerCase()

  return (
    strictTitle === strictRelease ||
    strictTitle.startsWith(`${strictRelease} `) ||
    (normaliseTitle(release) !== '' && normaliseTitle(title) === normaliseTitle(release))
  )
}

const creditedArtist = ({ artists }: MbSearchedReleaseGroup, artist: string): MbSearchedReleaseGroup['artists'][number] | undefined =>
  artists.find(({ name }) => isSameArtistStrictly(name, artist))

const groupSummary = (group: MbSearchedReleaseGroup, artist: string): LidarrReleaseSummary => {
  const credit = creditedArtist(group, artist) ?? group.artists[0]

  return {
    foreignAlbumId: group.id,
    albumTitle: group.title,
    artistName: credit?.name ?? artist,
    artistDisambiguation: credit?.disambiguation ?? null,
    releaseType: group.primaryType ?? 'Other',
    year: yearOf(group.firstReleaseDate),
    inLidarr: false,
  }
}

const newestFirst = (first: MbSearchedReleaseGroup, second: MbSearchedReleaseGroup): number =>
  (second.firstReleaseDate ?? '').localeCompare(first.firstReleaseDate ?? '')

const uniqueById = (releases: LidarrReleaseSummary[]): LidarrReleaseSummary[] =>
  releases.filter((release, index) => releases.findIndex(({ foreignAlbumId }) => foreignAlbumId === release.foreignAlbumId) === index)

interface MusicBrainzFindings {
  byTitle: MbSearchedReleaseGroup[]
  byArtist: MbSearchedReleaseGroup[]
  unavailable: boolean
}

const searchMusicBrainz = async (
  { artist, release }: ReleaseQuery,
  signal: AbortSignal | undefined,
  retryBudgetMs: number,
): Promise<MusicBrainzFindings> => {
  const searchedArtist = withoutArtistQualifier(artist)
  const options = { retryBudgetMs }
  const settle = (search: Promise<MbSearchedReleaseGroup[]>): Promise<MbSearchedReleaseGroup[] | null> =>
    search.catch((error: unknown): null => {
      if (signal?.aborted) throw error
      return null
    })
  const [byTitle, byArtist] = await Promise.all([
    release === '' ? Promise.resolve([]) : settle(searchReleaseGroups({ artist: searchedArtist, release }, signal, options)),
    settle(searchReleaseGroups({ artist: searchedArtist }, signal, options)),
  ])

  return { byTitle: byTitle ?? [], byArtist: byArtist ?? [], unavailable: byTitle === null || byArtist === null }
}

/**
 * Finds the releases called `release` by `artist`, and the artist's other releases, for the user to pick one.
 *
 * Matches come from Lidarr's album lookup for the release title alone and from MusicBrainz release group
 * searches, keeping only releases credited to the artist (compared strictly, also without a trailing qualifier
 * such as "(NYC)") whose title is the one searched for (see `isTitleOf`). A release both found is listed once,
 * as Lidarr has it, and Lidarr's come first; at most `MAX_SEARCH_MATCHES` are answered. Other releases are the
 * artist's MusicBrainz release groups that are not matches, newest first, at most `MAX_OTHER_RELEASES`. With
 * no release title only the artist's releases are listed and Lidarr is not asked.
 *
 * MusicBrainz is searched with the artist's qualifier removed, through the shared rate queue, retrying a busy
 * MusicBrainz for `retryBudgetMs`. A MusicBrainz failure does not reject: what was found is answered with
 * `musicBrainzUnavailable`. A Lidarr failure rejects and stops the MusicBrainz searches still in flight, so they
 * do not hold the shared rate queue; an abort of `signal` rejects and stops them too.
 */
export const findReleases = async (
  lidarr: Pick<LidarrClient, 'lookupAlbums'>,
  query: ReleaseQuery,
  signal: AbortSignal | undefined,
  retryBudgetMs: number,
): Promise<ReleaseLookup> => {
  const { artist, release } = query
  const musicBrainzController = new AbortController()
  const musicBrainzSignal = signal ? AbortSignal.any([signal, musicBrainzController.signal]) : musicBrainzController.signal
  const [albums, musicBrainz] = await Promise.all([
    release === ''
      ? Promise.resolve([])
      : lidarr.lookupAlbums(release, signal).catch((error: unknown): never => {
          musicBrainzController.abort()
          throw error
        }),
    searchMusicBrainz(query, musicBrainzSignal, retryBudgetMs),
  ])
  const isByArtist = (group: MbSearchedReleaseGroup): boolean => creditedArtist(group, artist) !== undefined
  const isMatch = (group: MbSearchedReleaseGroup): boolean => release !== '' && isByArtist(group) && isTitleOf(group.title, release)
  const matches = uniqueById([
    ...albums
      .filter(isListable)
      .filter((album) => isSameArtistStrictly(album.artist.artistName, artist) && isTitleOf(album.title, release))
      .map(albumSummary),
    ...[...musicBrainz.byTitle, ...musicBrainz.byArtist].filter(isMatch).map((group) => groupSummary(group, artist)),
  ]).slice(0, MAX_SEARCH_MATCHES)
  const matchedIds = new Set(matches.map(({ foreignAlbumId }) => foreignAlbumId))
  const otherReleases = uniqueById(
    musicBrainz.byArtist
      .filter((group) => isByArtist(group) && !matchedIds.has(group.id))
      .sort(newestFirst)
      .map((group) => groupSummary(group, artist)),
  ).slice(0, MAX_OTHER_RELEASES)

  return { matches, otherReleases, musicBrainzUnavailable: musicBrainz.unavailable }
}
