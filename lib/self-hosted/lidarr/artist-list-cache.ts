import 'server-only'
import type { LidarrClient } from './client'
import type { LidarrArtist } from './types'

type ArtistLister = Pick<LidarrClient, 'listArtists'>

interface SharedArtistList {
  lidarr: ArtistLister
  read: Promise<LidarrArtist[]>
  expiresAt: number
}

/** How long a read of Lidarr's artist list is shared before it is read again. */
export const ARTIST_LIST_TTL_MS = 2 * 60 * 1000

const ARTIST_LIST_KEY: unique symbol = Symbol.for('navispot.lidarrSharedArtistList') as never

type ArtistListHolder = typeof globalThis & { [ARTIST_LIST_KEY]?: SharedArtistList | null }

const artistListHolder = globalThis as ArtistListHolder

const isCurrent = (read: Promise<LidarrArtist[]>): boolean => artistListHolder[ARTIST_LIST_KEY]?.read === read

const startRead = (lidarr: ArtistLister): SharedArtistList => {
  const read = lidarr.listArtists()
  const shared: SharedArtistList = { lidarr, read, expiresAt: Number.POSITIVE_INFINITY }
  read.then(
    (): void => {
      if (isCurrent(read)) shared.expiresAt = Date.now() + ARTIST_LIST_TTL_MS
    },
    (): void => {
      if (isCurrent(read)) artistListHolder[ARTIST_LIST_KEY] = null
    },
  )
  artistListHolder[ARTIST_LIST_KEY] = shared

  return shared
}

const untilAborted = <Value>(pending: Promise<Value>, signal?: AbortSignal): Promise<Value> => {
  if (!signal) return pending
  if (signal.aborted) return Promise.reject(signal.reason)

  return new Promise<Value>((resolve, reject) => {
    const abort = (): void => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

/**
 * Lists Lidarr's artists through one read shared by every caller for two minutes, so a review that
 * resolves its songs a few at a time reads the list once. Callers that ask while a read is in flight
 * share it; a failed read is not kept, so the next caller reads again. The shared read is made without
 * a caller's signal, so one caller going away does not end it for the others; `signal` only makes this
 * caller stop waiting. Only one client's list is kept, in the process rather than the module, so
 * `forgetListedArtists` clears it for every route and tick. Use this only where a slightly stale list
 * is safe: the check just before NaviSpot adds an artist must read Lidarr live.
 */
export const listArtistsShared = (lidarr: ArtistLister, signal?: AbortSignal): Promise<LidarrArtist[]> => {
  signal?.throwIfAborted()
  const current = artistListHolder[ARTIST_LIST_KEY]
  const shared = current && current.lidarr === lidarr && Date.now() < current.expiresAt ? current : startRead(lidarr)

  return untilAborted(shared.read, signal)
}

/**
 * Forgets the shared artist list, so the next caller reads Lidarr again. Called whenever NaviSpot
 * adds an artist to Lidarr; a read already in flight is answered but not kept.
 */
export const forgetListedArtists = (): void => {
  artistListHolder[ARTIST_LIST_KEY] = null
}

/**
 * Wraps a Lidarr client so its `listArtists` goes through the shared artist list; every other method is
 * the client's own, and a client without `listArtists` is returned with none.
 */
export const withSharedArtistList = <Lidarr extends Partial<ArtistLister>>(lidarr: Lidarr): Lidarr => {
  if (!lidarr.listArtists) return lidarr
  const lister = lidarr as Lidarr & ArtistLister

  return { ...lidarr, listArtists: (signal?: AbortSignal): Promise<LidarrArtist[]> => listArtistsShared(lister, signal) }
}
