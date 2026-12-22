import 'server-only'
import { isSameNameStrictly, strictName } from './strict-name'
import type { LidarrArtist } from './types'

type ArtistIdentity = Pick<LidarrArtist, 'artistName' | 'foreignArtistId'>

/**
 * Finds the library artist that adding `artist` would clash with: one with the same name, compared by
 * `isSameNameStrictly`, but a different MusicBrainz id. Lidarr's importer cannot tell two such artists
 * apart ("Expected one artist, but found 2"), so adding the second blocks the imports of both. There is no
 * clash when `artist` itself is in the library, as nothing new would be added.
 */
export const findArtistNameClash = (artists: readonly LidarrArtist[], artist: ArtistIdentity): LidarrArtist | undefined =>
  artists.some(({ foreignArtistId }) => foreignArtistId === artist.foreignArtistId)
    ? undefined
    : artists.find(({ artistName }) => isSameNameStrictly(artistName, artist.artistName))

/**
 * Returns the MusicBrainz ids of the given new artists that share a strict name with a different one of
 * them, as requesting both would add two artists Lidarr cannot tell apart.
 */
export const findNewArtistClashes = (artists: readonly ArtistIdentity[]): Set<string> => {
  const idsByName = artists
    .filter(({ artistName }) => strictName(artistName) !== '')
    .reduce(
      (grouped, { artistName, foreignArtistId }) =>
        grouped.set(strictName(artistName), new Set([...(grouped.get(strictName(artistName)) ?? []), foreignArtistId])),
      new Map<string, Set<string>>(),
    )

  return new Set([...idsByName.values()].filter((ids) => ids.size > 1).flatMap((ids) => [...ids]))
}

/** Explains why an artist whose name clashes with a library artist is not added. */
export const artistClashMessage = (artistName: string): string =>
  `Lidarr already has a different artist called "${artistName}"; adding another would block its imports`

/** Explains why a release whose new artist shares a name with another release's new artist is not requestable. */
export const newArtistClashMessage = (artistName: string): string =>
  `Another release here is by a different artist called "${artistName}"; requesting both would block Lidarr's imports`
