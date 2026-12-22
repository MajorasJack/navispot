import 'server-only'
import type { LidarrReleaseSummary } from '@/lib/self-hosted/sync/types'
import type { LidarrClient } from './client'
import type { LidarrAlbum } from './types'

/** The most releases a search answers with. */
export const MAX_SEARCH_RELEASES = 20

const yearOf = (releaseDate?: string): number | null => {
  const year = /^\d{4}/.exec(releaseDate ?? '')?.[0]

  return year === undefined ? null : Number(year)
}

const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)

const toSummary = ({ foreignAlbumId, title, artist, albumType, releaseDate, id }: LidarrAlbum): LidarrReleaseSummary => ({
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
 * Searches Lidarr's album lookup for a free-text term and summarises the first `MAX_SEARCH_RELEASES` releases,
 * in Lidarr's order. Entries without a release group id, title or artist name are skipped. A Lidarr failure
 * rejects, as does an abort of `signal`.
 */
export const searchReleases = async (
  lidarr: Pick<LidarrClient, 'lookupAlbums'>,
  term: string,
  signal?: AbortSignal,
): Promise<LidarrReleaseSummary[]> =>
  (await lidarr.lookupAlbums(term, signal)).filter(isListable).slice(0, MAX_SEARCH_RELEASES).map(toSummary)
