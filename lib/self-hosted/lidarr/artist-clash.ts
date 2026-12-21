import 'server-only'
import { normalizeArtistName } from '@/lib/matching/fuzzy'
import type { LidarrArtist } from './types'

type ArtistIdentity = Pick<LidarrArtist, 'artistName' | 'foreignArtistId'>

const foldCase = (value: string): string => value.normalize('NFKC').trim().toLowerCase()

/**
 * Compares artist names after `normalizeArtistName`. Normalising strips every non-Latin character, so when
 * either side normalises to nothing the names are compared case-folded instead; an empty name never matches.
 */
const isSameArtistName = (candidate: string, target: string): boolean => {
  const normalisedCandidate = normalizeArtistName(candidate)
  const normalisedTarget = normalizeArtistName(target)
  if (normalisedCandidate !== '' && normalisedTarget !== '') return normalisedCandidate === normalisedTarget

  return foldCase(candidate) !== '' && foldCase(candidate) === foldCase(target)
}

/**
 * Finds the library artist that adding `artist` would clash with: one with the same name but a different
 * MusicBrainz id. Lidarr's importer cannot tell two such artists apart ("Expected one artist, but found
 * 2"), so adding the second blocks the imports of both. There is no clash when `artist` itself is in the
 * library, as nothing new would be added.
 */
export const findArtistNameClash = (artists: readonly LidarrArtist[], artist: ArtistIdentity): LidarrArtist | undefined =>
  artists.some(({ foreignArtistId }) => foreignArtistId === artist.foreignArtistId)
    ? undefined
    : artists.find(({ artistName }) => isSameArtistName(artistName, artist.artistName))

/** Explains why an artist whose name clashes with a library artist is not added. */
export const artistClashMessage = (artistName: string): string =>
  `Lidarr already has a different artist called "${artistName}"; adding another would block its imports`
