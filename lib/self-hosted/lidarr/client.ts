import 'server-only'
import { toStoreTimestamp } from '@/lib/self-hosted/store/time'
import { LidarrError, type LidarrAlbum } from './types'

export { LidarrError }

export interface AddTarget {
  rootFolderPath: string
  qualityProfileId: number
  metadataProfileId: number
}

export type LidarrCommandStatus = 'queued' | 'started' | 'completed' | 'failed'

export interface LidarrQueueItem {
  albumId: number
  trackedDownloadState: string
  statusMessage: string | null
}

export interface LidarrHistoryEvent {
  albumId: number
  eventType: string
  date: string
  message: string | null
}

export interface LidarrAddOptions {
  rootFolders: string[]
  qualityProfiles: { id: number; name: string }[]
  metadataProfiles: { id: number; name: string; allowsSingles: boolean }[]
}

export interface LidarrClient {
  lookupAlbums(term: string, signal?: AbortSignal): Promise<LidarrAlbum[]>
  getAlbum(albumId: number, signal?: AbortSignal): Promise<LidarrAlbum>
  addAlbum(album: LidarrAlbum, target: AddTarget, signal?: AbortSignal): Promise<LidarrAlbum>
  setArtistMonitored(artistId: number, signal?: AbortSignal): Promise<void>
  setAlbumMonitored(albumId: number, signal?: AbortSignal): Promise<void>
  searchAlbum(albumId: number, signal?: AbortSignal): Promise<number>
  getCommandStatus(commandId: number, signal?: AbortSignal): Promise<LidarrCommandStatus | null>
  getQueue(signal?: AbortSignal): Promise<LidarrQueueItem[]>
  getHistorySince(since: string, signal?: AbortSignal): Promise<LidarrHistoryEvent[]>
  getAddOptions(signal?: AbortSignal): Promise<LidarrAddOptions>
}

interface RawQueueRecord {
  albumId: number
  trackedDownloadState?: string
  errorMessage?: string
  statusMessages?: { messages?: string[] }[]
}

interface RawHistoryRecord {
  albumId: number
  eventType: string
  date: string
  data?: { message?: string }
}

interface RawMetadataProfile {
  id: number
  name: string
  primaryAlbumTypes?: { albumType?: { name?: string }; allowed: boolean }[]
}

const REQUEST_TIMEOUT_MS = 10_000
const QUEUE_PAGE_SIZE = 500
const KNOWN_COMMAND_STATUSES = new Set<LidarrCommandStatus>(['queued', 'started', 'completed', 'failed'])

const errorForStatus = (status: number): LidarrError => {
  if (status === 401 || status === 403) {
    return new LidarrError('unauthorised', 'Lidarr rejected the API key', status)
  }

  return status === 404
    ? new LidarrError('not-found', 'Lidarr could not find the requested resource', status)
    : new LidarrError('bad-response', `Lidarr responded with status ${status}`, status)
}

const toCommandStatus = (status: string): LidarrCommandStatus =>
  KNOWN_COMMAND_STATUSES.has(status as LidarrCommandStatus) ? (status as LidarrCommandStatus) : 'failed'

const allowsSingles = (profile: RawMetadataProfile): boolean =>
  (profile.primaryAlbumTypes ?? []).some((item) => item.allowed && item.albumType?.name === 'Single')

/**
 * Creates the server-side Lidarr client. Every request carries the API key,
 * times out after ten seconds and honours an optional caller abort signal.
 * Failures are raised as `LidarrError` with a stable `kind`.
 */
export const createLidarrClient = (config: { url: string; apiKey: string }): LidarrClient => {
  const send = async (
    path: string,
    init: { method?: string; body?: unknown } = {},
    signal?: AbortSignal,
  ): Promise<Response> => {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const response = await fetch(`${config.url}/api/v1${path}`, {
      method: init.method ?? 'GET',
      headers: {
        'X-Api-Key': config.apiKey,
        Accept: 'application/json',
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      cache: 'no-store',
    }).catch((): never => {
      throw new LidarrError('unreachable', 'Lidarr could not be reached')
    })

    if (!response.ok) {
      throw errorForStatus(response.status)
    }

    return response
  }

  const readJson = async <T>(response: Response): Promise<T> =>
    (await response.json().catch((): never => {
      throw new LidarrError('bad-response', 'Lidarr returned an unreadable response', response.status)
    })) as T

  const getJson = async <T>(path: string, signal?: AbortSignal): Promise<T> =>
    readJson<T>(await send(path, {}, signal))

  const sendJson = async <T>(
    path: string,
    method: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<T> => readJson<T>(await send(path, { method, body }, signal))

  return {
    lookupAlbums: (term, signal) =>
      getJson<LidarrAlbum[]>(`/album/lookup?term=${encodeURIComponent(term)}`, signal),

    getAlbum: (albumId, signal) => getJson<LidarrAlbum>(`/album/${albumId}`, signal),

    addAlbum: (album, target, signal) =>
      sendJson<LidarrAlbum>(
        '/album',
        'POST',
        {
          ...album,
          monitored: true,
          anyReleaseOk: true,
          addOptions: { searchForNewAlbum: false },
          artist: {
            ...album.artist,
            qualityProfileId: target.qualityProfileId,
            metadataProfileId: target.metadataProfileId,
            rootFolderPath: target.rootFolderPath,
            monitored: true,
            monitorNewItems: 'none',
            addOptions: { monitor: 'none', searchForMissingAlbums: false },
          },
        },
        signal,
      ),

    setArtistMonitored: async (artistId, signal): Promise<void> => {
      await send('/artist/editor', { method: 'PUT', body: { artistIds: [artistId], monitored: true } }, signal)
    },

    setAlbumMonitored: async (albumId, signal): Promise<void> => {
      await send('/album/monitor', { method: 'PUT', body: { albumIds: [albumId], monitored: true } }, signal)
    },

    searchAlbum: async (albumId, signal): Promise<number> =>
      (await sendJson<{ id: number }>('/command', 'POST', { name: 'AlbumSearch', albumIds: [albumId] }, signal)).id,

    getCommandStatus: async (commandId, signal): Promise<LidarrCommandStatus | null> => {
      try {
        const command = await getJson<{ status: string }>(`/command/${commandId}`, signal)

        return toCommandStatus(command.status)
      } catch (error) {
        if (error instanceof LidarrError && error.kind === 'not-found') {
          return null
        }
        throw error
      }
    },

    getQueue: async (signal): Promise<LidarrQueueItem[]> => {
      const { records } = await getJson<{ records: RawQueueRecord[] }>(
        `/queue?page=1&pageSize=${QUEUE_PAGE_SIZE}`,
        signal,
      )

      return records.map((record) => ({
        albumId: record.albumId,
        trackedDownloadState: record.trackedDownloadState ?? '',
        statusMessage: record.statusMessages?.[0]?.messages?.[0] ?? record.errorMessage ?? null,
      }))
    },

    getHistorySince: async (since, signal): Promise<LidarrHistoryEvent[]> => {
      const records = await getJson<RawHistoryRecord[]>(
        `/history/since?date=${encodeURIComponent(since)}`,
        signal,
      )

      return records.map((record) => ({
        albumId: record.albumId,
        eventType: record.eventType,
        date: toStoreTimestamp(record.date),
        message: record.data?.message ?? null,
      }))
    },

    getAddOptions: async (signal): Promise<LidarrAddOptions> => {
      const [rootFolders, qualityProfiles, metadataProfiles] = await Promise.all([
        getJson<{ path: string }[]>('/rootfolder', signal),
        getJson<{ id: number; name: string }[]>('/qualityprofile', signal),
        getJson<RawMetadataProfile[]>('/metadataprofile', signal),
      ])

      return {
        rootFolders: rootFolders.map(({ path }) => path),
        qualityProfiles: qualityProfiles.map(({ id, name }) => ({ id, name })),
        metadataProfiles: metadataProfiles.map((profile) => ({
          id: profile.id,
          name: profile.name,
          allowsSingles: allowsSingles(profile),
        })),
      }
    },
  }
}
