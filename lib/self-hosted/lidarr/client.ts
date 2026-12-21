import 'server-only'
import { toStoreTimestamp } from '@/lib/self-hosted/store/time'
import { LidarrError, type LidarrAlbum, type LidarrArtist } from './types'

export { LidarrError }

export interface AddTarget {
  rootFolderPath: string
  qualityProfileId: number
  metadataProfileId: number
}

export type LidarrCommandStatus = 'queued' | 'started' | 'completed' | 'failed'

export interface LidarrQueueItem {
  id: number
  albumId: number
  trackedDownloadState: string
  statusMessage: string | null
  added: string | null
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
  removeQueueItem(queueItemId: number, signal?: AbortSignal): Promise<void>
  getHistorySince(since: string, signal?: AbortSignal): Promise<LidarrHistoryEvent[]>
  getAddOptions(signal?: AbortSignal): Promise<LidarrAddOptions>
  listArtists(signal?: AbortSignal): Promise<LidarrArtist[]>
}

interface RawQueueRecord {
  id: unknown
  albumId: unknown
  added?: unknown
  trackedDownloadState?: string
  errorMessage?: string
  statusMessages?: unknown
}

interface RawHistoryRecord {
  albumId: unknown
  eventType?: unknown
  date?: unknown
  data?: { message?: string }
}

interface RawMetadataProfile {
  id: number
  name: string
  primaryAlbumTypes?: { albumType?: { name?: string }; allowed: boolean }[]
}

const REQUEST_TIMEOUT_MS = 10_000
const LOOKUP_RETRY_DELAYS_MS = [1_000, 2_000]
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

const badResponse = (message = 'Lidarr returned an unexpected response'): LidarrError =>
  new LidarrError('bad-response', message)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const requireArray = <T>(value: unknown): T[] => {
  if (!Array.isArray(value)) {
    throw badResponse()
  }

  return value as T[]
}

const requireRecords = (value: unknown): Record<string, unknown>[] => {
  const items = requireArray<unknown>(value)
  if (!items.every(isRecord)) {
    throw badResponse()
  }

  return items as Record<string, unknown>[]
}

const requireNumber = (value: unknown): number => {
  if (typeof value !== 'number') {
    throw badResponse()
  }

  return value
}

const requireString = (value: unknown): string => {
  if (typeof value !== 'string') {
    throw badResponse()
  }

  return value
}

const hasAlbum = <T extends { albumId: unknown }>(record: T): record is T & { albumId: number } =>
  typeof record.albumId === 'number'

const firstText = (values: unknown[]): string | undefined =>
  values.find((value): value is string => typeof value === 'string' && value.trim() !== '')

const toStatusMessage = ({ statusMessages, errorMessage }: RawQueueRecord): string | null => {
  const entries = Array.isArray(statusMessages) ? statusMessages.filter(isRecord) : []

  return (
    firstText(entries.flatMap(({ messages }) => (Array.isArray(messages) ? messages : []))) ??
    firstText(entries.map(({ title }) => title)) ??
    firstText([errorMessage]) ??
    null
  )
}

const hasQueueItemId = <T extends { id: unknown }>(record: T): record is T & { id: number } =>
  typeof record.id === 'number'

const requireAlbum = (value: unknown): LidarrAlbum => {
  if (!isRecord(value) || typeof value.title !== 'string' || !isRecord(value.artist)) {
    throw badResponse()
  }

  return value as unknown as LidarrAlbum
}

const toTimestampOrNull = (value: unknown): string | null =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? toStoreTimestamp(value) : null

const toHistoryEvent = (record: RawHistoryRecord): LidarrHistoryEvent[] => {
  const date = toTimestampOrNull(record.date)
  if (!hasAlbum(record) || typeof record.eventType !== 'string' || date === null) return []

  return [{ albumId: record.albumId, eventType: record.eventType, date, message: record.data?.message ?? null }]
}

const isTransientLookupFailure = (error: unknown): boolean =>
  error instanceof LidarrError && error.status !== undefined && error.status >= 500

const sleep = (durationMs: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, durationMs))

/**
 * Creates the server-side Lidarr client. Every request carries the API key,
 * times out after ten seconds and honours an optional caller abort signal.
 * Failures are raised as `LidarrError` with a stable `kind`, except an abort
 * from the caller's signal, which is rethrown as an `AbortError`. Album lookups
 * retry a 5xx twice, after one then two seconds, as Lidarr's metadata server is often briefly busy. Unexpected response shapes are `bad-response`. Queue
 * and history records without a numeric album id, such as downloads Lidarr could not match to
 * an album, are skipped, as are queue records without a numeric id and history records without a
 * string event type or a valid date. A queue record's unparseable `added` time is read as null, and
 * its status message is the first non-empty message of any status entry, else the first non-empty
 * entry title, else its error message: Lidarr often heads the entries with a title and no messages.
 * `removeQueueItem` blocklists the download's release, leaves it in the download client and does
 * not search again.
 */
export const createLidarrClient = (
  config: { url: string; apiKey: string },
  { delay = sleep }: { delay?: (durationMs: number) => Promise<void> } = {},
): LidarrClient => {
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
      if (signal?.aborted) {
        throw new DOMException('The Lidarr request was aborted', 'AbortError')
      }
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
    lookupAlbums: async (term, signal): Promise<LidarrAlbum[]> => {
      const lookup = async (): Promise<LidarrAlbum[]> =>
        requireArray<LidarrAlbum>(await getJson<unknown>(`/album/lookup?term=${encodeURIComponent(term)}`, signal))

      for (const retryDelayMs of LOOKUP_RETRY_DELAYS_MS) {
        try {
          return await lookup()
        } catch (error) {
          if (!isTransientLookupFailure(error)) {
            throw error
          }
          await delay(retryDelayMs)
        }
      }

      return lookup()
    },

    getAlbum: async (albumId, signal): Promise<LidarrAlbum> =>
      requireAlbum(await getJson<unknown>(`/album/${albumId}`, signal)),

    addAlbum: async (album, target, signal): Promise<LidarrAlbum> =>
      requireAlbum(await sendJson<unknown>(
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
      )),

    setArtistMonitored: async (artistId, signal): Promise<void> => {
      const response = await send('/artist/editor', { method: 'PUT', body: { artistIds: [artistId], monitored: true } }, signal)
      await response.body?.cancel()
    },

    setAlbumMonitored: async (albumId, signal): Promise<void> => {
      const response = await send('/album/monitor', { method: 'PUT', body: { albumIds: [albumId], monitored: true } }, signal)
      await response.body?.cancel()
    },

    searchAlbum: async (albumId, signal): Promise<number> => {
      const command = await sendJson<unknown>('/command', 'POST', { name: 'AlbumSearch', albumIds: [albumId] }, signal)

      return requireNumber(isRecord(command) ? command.id : undefined)
    },

    getCommandStatus: async (commandId, signal): Promise<LidarrCommandStatus | null> => {
      try {
        const command = await getJson<unknown>(`/command/${commandId}`, signal)

        return toCommandStatus(requireString(isRecord(command) ? command.status : undefined))
      } catch (error) {
        if (error instanceof LidarrError && error.kind === 'not-found') {
          return null
        }
        throw error
      }
    },

    getQueue: async (signal): Promise<LidarrQueueItem[]> => {
      const body = await getJson<unknown>(`/queue?page=1&pageSize=${QUEUE_PAGE_SIZE}`, signal)
      const records = requireRecords(isRecord(body) ? body.records : undefined) as unknown as RawQueueRecord[]

      return records
        .filter(hasAlbum)
        .filter(hasQueueItemId)
        .map((record) => ({
          id: record.id,
          albumId: record.albumId,
          trackedDownloadState: record.trackedDownloadState ?? '',
          statusMessage: toStatusMessage(record),
          added: toTimestampOrNull(record.added),
        }))
    },

    removeQueueItem: async (queueItemId, signal): Promise<void> => {
      const response = await send(
        `/queue/${queueItemId}?blocklist=true&removeFromClient=false&skipRedownload=true`,
        { method: 'DELETE' },
        signal,
      )
      await response.body?.cancel()
    },

    getHistorySince: async (since, signal): Promise<LidarrHistoryEvent[]> => {
      const records = requireRecords(
        await getJson<unknown>(`/history/since?date=${encodeURIComponent(since)}`, signal),
      ) as unknown as RawHistoryRecord[]

      return records.flatMap(toHistoryEvent)
    },

    listArtists: async (signal): Promise<LidarrArtist[]> =>
      requireRecords(await getJson<unknown>('/artist', signal)).map(({ id, artistName, foreignArtistId }) => ({
        id: requireNumber(id),
        artistName: requireString(artistName),
        foreignArtistId: requireString(foreignArtistId),
      })),

    getAddOptions: async (signal): Promise<LidarrAddOptions> => {
      const [rootFolders, qualityProfiles, metadataProfiles] = await Promise.all([
        getJson<unknown>('/rootfolder', signal),
        getJson<unknown>('/qualityprofile', signal),
        getJson<unknown>('/metadataprofile', signal),
      ])
      const folders = requireRecords(rootFolders)
      const qualities = requireRecords(qualityProfiles)
      const metadata = requireRecords(metadataProfiles) as unknown as RawMetadataProfile[]

      return {
        rootFolders: folders.map(({ path }) => requireString(path)),
        qualityProfiles: qualities.map(({ id, name }) => ({ id: requireNumber(id), name: requireString(name) })),
        metadataProfiles: metadata.map((profile) => ({
          id: requireNumber(profile.id),
          name: requireString(profile.name),
          allowsSingles: allowsSingles(profile),
        })),
      }
    },
  }
}
