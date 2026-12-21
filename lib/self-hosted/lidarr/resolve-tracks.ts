import 'server-only'
import { lookupReleaseGroupsByIsrcs, searchReleaseGroupsByRecording } from '@/lib/musicbrainz/server-client'
import type { StoredTrack } from '@/lib/self-hosted/sync/playlist-store'
import type { ReleaseMode, ResolvedTrack } from '@/lib/self-hosted/sync/types'
import type { LidarrClient } from './client'
import { prefetchIsrcLookup, resolveSong, type RecordingSearch } from './resolve'
import { isAlbumComplete } from './start-request'
import type { LidarrAlbum, LidarrAlbumLookup, ResolveResult, SongToResolve } from './types'

export interface ResolveTracksDependencies {
  lidarr: Pick<LidarrClient, 'lookupAlbums'>
  lookupIsrcs?: typeof lookupReleaseGroupsByIsrcs
  searchRecordings?: RecordingSearch
}

interface RememberingLookup extends LidarrAlbumLookup {
  albumFor(foreignAlbumId: string): LidarrAlbum | undefined
}

const RESOLVE_CONCURRENCY = 4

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

  const search = async (term: string): Promise<LidarrAlbum[]> => {
    try {
      const found = await lidarr.lookupAlbums(term)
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
    lookupAlbums: (term: string): Promise<LidarrAlbum[]> => {
      const pending = searches.get(term) ?? Promise.resolve().then(() => search(term))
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

const toResolvedTrack = (
  { key, release, foundBy, fellBackToAlbum, error, errorKind }: ResolveResult,
  lookup: RememberingLookup,
): ResolvedTrack => {
  const album = release ? lookup.albumFor(release.foreignAlbumId) : undefined
  const inLidarr = release?.lidarrAlbumId !== undefined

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
 * term. A song that fails carries its error without failing the others. Results keep the order of `tracks`.
 */
export const resolveTracks = async (
  {
    lidarr,
    lookupIsrcs = lookupReleaseGroupsByIsrcs,
    searchRecordings = searchReleaseGroupsByRecording,
  }: ResolveTracksDependencies,
  tracks: StoredTrack[],
  mode: ReleaseMode,
): Promise<ResolvedTrack[]> => {
  const songs = tracks.map((track) => toSong(track, mode))
  const lookup = rememberingLookup(lidarr)
  const dependencies = { lidarr: lookup, lookupIsrc: prefetchIsrcLookup(songs, lookupIsrcs), searchRecordings }

  return mapWithConcurrency(songs, RESOLVE_CONCURRENCY, async (song) =>
    toResolvedTrack(await resolveSong(song, dependencies), lookup),
  )
}
