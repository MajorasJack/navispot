import 'server-only'
import type { LidarrAddPreferences } from '@/lib/self-hosted/config'
import { toStoreTimestamp } from '@/lib/self-hosted/store/time'
import { chooseAddTarget } from './add-target'
import { artistClashMessage, findArtistNameClash } from './artist-clash'
import { forgetListedArtists } from './artist-list-cache'
import type { AddTarget, LidarrClient } from './client'
import type { StoredRequest } from './request-store'
import { LidarrError, type LidarrAlbum } from './types'

export type StartOutcome =
  | { kind: 'in-library'; lidarrAlbumId: number; lidarrArtistId: number }
  | { kind: 'searching'; lidarrAlbumId: number; lidarrArtistId: number; commandId: number; searchBaseline: string | null }
  | { kind: 'not-found'; message: 'Lidarr could not find this release' }
  | { kind: 'failed'; message: string }
  | { kind: 'blocked'; message: string }

interface LibraryIds {
  albumId: number
  artistId: number
}

class StartFailure extends Error {}

class StartBlocked extends Error {}

const TRANSIENT_KINDS = new Set<LidarrError['kind']>(['unreachable', 'unauthorised'])

/**
 * Tells whether an error is a Lidarr failure worth retrying soon without counting an attempt:
 * Lidarr could not be reached or rejected the API key.
 */
export const isTransientLidarrError = (error: unknown): boolean =>
  error instanceof LidarrError && TRANSIENT_KINDS.has(error.kind)

const artistIdOf = (album: LidarrAlbum): number | undefined => album.artistId ?? album.artist.id

const requireArtistId = (album: LidarrAlbum): number => {
  const artistId = artistIdOf(album)
  if (artistId === undefined) {
    throw new StartFailure('Lidarr did not return the artist for this album')
  }

  return artistId
}

const toSearchBaseline = (lastSearchTime: string | null | undefined): string | null => {
  if (lastSearchTime === null || lastSearchTime === undefined) {
    return null
  }

  try {
    return toStoreTimestamp(lastSearchTime)
  } catch {
    throw new StartFailure('Lidarr returned an invalid date')
  }
}

/**
 * Tells whether Lidarr holds a file for every track of the album.
 */
export const isAlbumComplete = (album: LidarrAlbum): boolean =>
  album.statistics !== undefined &&
  album.statistics.trackCount > 0 &&
  album.statistics.trackFileCount >= album.statistics.trackCount

/**
 * Adds the album to Lidarr and, when that adds its artist, forgets the shared artist list so the review's
 * name-clash check sees the new artist. The list is forgotten even when the add fails, as Lidarr may have
 * added the artist before failing.
 */
const addAlbumForgettingNewArtists = async (
  lidarr: LidarrClient,
  album: LidarrAlbum,
  target: AddTarget,
  signal: AbortSignal,
): Promise<LidarrAlbum> => {
  try {
    return await lidarr.addAlbum(album, target, signal)
  } finally {
    if (album.artist.id === undefined) forgetListedArtists()
  }
}

const ensureInLibrary = async (
  lidarr: LidarrClient,
  album: LidarrAlbum,
  request: StoredRequest,
  preferences: LidarrAddPreferences,
  signal: AbortSignal,
): Promise<LibraryIds> => {
  if (album.id !== undefined) {
    return {
      albumId: album.id,
      artistId: artistIdOf(album) ?? requireArtistId(await lidarr.getAlbum(album.id, signal)),
    }
  }

  if (album.artist.id === undefined) {
    const clash = findArtistNameClash(await lidarr.listArtists(signal), album.artist)
    if (clash) {
      throw new StartBlocked(artistClashMessage(clash.artistName))
    }
  }

  const target = chooseAddTarget(await lidarr.getAddOptions(signal), preferences, request.mode)
  if ('error' in target) {
    throw new StartFailure(target.error)
  }

  const created = await addAlbumForgettingNewArtists(lidarr, album, target, signal)
  if (created.id === undefined) {
    throw new StartFailure('Lidarr did not return the added album')
  }

  return { albumId: created.id, artistId: requireArtistId(created) }
}

const runStart = async (
  lidarr: LidarrClient,
  request: StoredRequest,
  preferences: LidarrAddPreferences,
  signal: AbortSignal,
): Promise<StartOutcome> => {
  const found = (await lidarr.lookupAlbums(`lidarr:${request.foreignAlbumId}`, signal)).find(
    ({ foreignAlbumId }) => foreignAlbumId === request.foreignAlbumId,
  )
  if (found === undefined) {
    return { kind: 'not-found', message: 'Lidarr could not find this release' }
  }

  const { albumId, artistId } = await ensureInLibrary(lidarr, found, request, preferences, signal)
  await lidarr.setArtistMonitored(artistId, signal)

  const album = await lidarr.getAlbum(albumId, signal)
  if (!album.monitored) {
    await lidarr.setAlbumMonitored(albumId, signal)
  }

  if (isAlbumComplete(album)) {
    return { kind: 'in-library', lidarrAlbumId: albumId, lidarrArtistId: artistId }
  }

  const searchBaseline = toSearchBaseline(album.lastSearchTime)

  return {
    kind: 'searching',
    lidarrAlbumId: albumId,
    lidarrArtistId: artistId,
    commandId: await lidarr.searchAlbum(albumId, signal),
    searchBaseline,
  }
}

/**
 * Makes sure a requested release is in Lidarr and monitored, together with its
 * artist, then starts a search whose effect can be verified later against the
 * returned `searchBaseline` (the album's previous `lastSearchTime`). A release
 * Lidarr already holds in full is reported as `in-library` without searching.
 * A release whose artist would be added while Lidarr already has a different
 * artist of the same name is `blocked`, as Lidarr could then import neither.
 * Transient Lidarr errors (`unreachable`, `unauthorised`) and caller aborts are
 * thrown so the caller can retry without counting an attempt; any other
 * problem is returned as `failed`. This makes no database writes.
 */
export const startRequest = async (
  lidarr: LidarrClient,
  request: StoredRequest,
  preferences: LidarrAddPreferences,
  signal: AbortSignal,
): Promise<StartOutcome> => {
  try {
    return await runStart(lidarr, request, preferences, signal)
  } catch (error) {
    if (error instanceof StartBlocked) {
      return { kind: 'blocked', message: error.message }
    }
    if (error instanceof StartFailure) {
      return { kind: 'failed', message: error.message }
    }
    if (error instanceof LidarrError && !isTransientLidarrError(error)) {
      return { kind: 'failed', message: error.message }
    }
    throw error
  }
}
