import type {
  LidarrAddOptions,
  LidarrClient,
  LidarrCommandStatus,
  LidarrHistoryEvent,
  LidarrQueueItem,
} from './client'
import { LidarrError, type LidarrAlbum, type LidarrArtist } from './types'

export interface FakeRelease {
  foreignAlbumId: string
  title: string
  artistName: string
  trackCount: number
}

export interface FakeLidarr {
  client: LidarrClient
  /** Marks the album's latest search command completed. A search that ran stamps the album's `lastSearchTime`; one that grabbed puts a download in the queue. */
  completeSearch(albumId: number, outcome: { ran: boolean; grabbed: boolean }): void
  /** Marks the album's latest search command failed. */
  failSearch(albumId: number): void
  /** Makes Lidarr forget every command it was given, as it does after a while or a restart. */
  forgetCommands(): void
  /** Puts another download for the album in the queue, as a grab by hand in Lidarr does. */
  grabAgain(albumId: number): void
  /** Marks the album's newest download as one Lidarr will not import, with the status message. Throws not-found when the album has no download. */
  failImport(albumId: number, message: string | null): void
  /** Moves the album's downloads out of the queue and records that they were handed to import. */
  finishDownload(albumId: number): void
  /** Moves the album's downloads out of the queue and records the failure. */
  failDownload(albumId: number, message: string | null): void
  /** Gives the album a file for every track and records the import. */
  importAlbum(albumId: number): void
  /** Turns off monitoring for the album's artist, as Lidarr's refresh after adding an artist can. */
  unmonitorArtist(albumId: number): void
  /** Makes every call to the method throw the error until `recover` is called. */
  fail(method: keyof LidarrClient, error: Error): void
  recover(method: keyof LidarrClient): void
  albumIdOf(foreignAlbumId: string): number | undefined
  calls: (keyof LidarrClient)[]
}

const ADD_OPTIONS: LidarrAddOptions = {
  rootFolders: ['/music'],
  qualityProfiles: [{ id: 1, name: 'Any' }],
  metadataProfiles: [{ id: 1, name: 'Standard', allowsSingles: true }],
}

const notFound = (): LidarrError =>
  new LidarrError('not-found', 'Lidarr could not find the requested resource', 404)

/**
 * Creates an in-memory model of the parts of Lidarr NaviSpot drives: a catalogue to look releases
 * up in, a library to add them to, search commands, a download queue that can hold several
 * downloads for an album, history and imports. Time
 * comes from `now`, so tests move the world forward with the same clock they give the request tick.
 * For tests only.
 */
export const createFakeLidarr = ({ releases, now }: { releases: FakeRelease[]; now: () => string }): FakeLidarr => {
  const library = new Map<number, LidarrAlbum>()
  const commands = new Map<number, { albumId: number; status: LidarrCommandStatus }>()
  const latestCommandByAlbum = new Map<number, number>()
  const queue = new Map<number, LidarrQueueItem>()
  const history: LidarrHistoryEvent[] = []
  const failures = new Map<keyof LidarrClient, Error>()
  const calls: (keyof LidarrClient)[] = []
  let nextId = 100

  const record = (method: keyof LidarrClient): void => {
    calls.push(method)
    const failure = failures.get(method)
    if (failure) {
      throw failure
    }
  }

  const findLibraryAlbum = (foreignAlbumId: string): LidarrAlbum | undefined =>
    [...library.values()].find((album) => album.foreignAlbumId === foreignAlbumId)

  const toCatalogueAlbum = (release: FakeRelease): LidarrAlbum => ({
    title: release.title,
    foreignAlbumId: release.foreignAlbumId,
    albumType: 'Album',
    monitored: false,
    artist: { artistName: release.artistName, foreignArtistId: `artist-${release.foreignAlbumId}` },
  })

  const requireAlbum = (albumId: number): LidarrAlbum => {
    const album = library.get(albumId)
    if (!album) {
      throw notFound()
    }

    return album
  }

  const addEvent = (albumId: number, eventType: string, message: string | null = null): void => {
    history.push({ albumId, eventType, date: now(), message })
  }

  const enqueue = (albumId: number): void => {
    const id = nextId++
    queue.set(id, { id, albumId, trackedDownloadState: 'downloading', statusMessage: null, added: now() })
  }

  const dequeueAlbum = (albumId: number): void => {
    queue.forEach((item, id) => {
      if (item.albumId === albumId) queue.delete(id)
    })
  }

  const newestQueueItem = (albumId: number): LidarrQueueItem | undefined =>
    [...queue.values()].filter((item) => item.albumId === albumId).at(-1)

  const setLatestCommandStatus = (albumId: number, status: LidarrCommandStatus): void => {
    const commandId = latestCommandByAlbum.get(albumId)
    const command = commandId === undefined ? undefined : commands.get(commandId)
    if (command) {
      command.status = status
    }
  }

  const client: LidarrClient = {
    lookupAlbums: async (term): Promise<LidarrAlbum[]> => {
      record('lookupAlbums')
      const foreignAlbumId = term.replace(/^lidarr:/, '')
      const release = releases.find((candidate) => candidate.foreignAlbumId === foreignAlbumId)

      return release ? [structuredClone(findLibraryAlbum(foreignAlbumId) ?? toCatalogueAlbum(release))] : []
    },

    getAlbum: async (albumId): Promise<LidarrAlbum> => {
      record('getAlbum')
      return structuredClone(requireAlbum(albumId))
    },

    addAlbum: async (album): Promise<LidarrAlbum> => {
      record('addAlbum')
      const release = releases.find((candidate) => candidate.foreignAlbumId === album.foreignAlbumId)
      if (!release) {
        throw notFound()
      }
      const albumId = nextId++
      const artistId = nextId++
      const added: LidarrAlbum = {
        ...album,
        id: albumId,
        artistId,
        monitored: true,
        lastSearchTime: null,
        statistics: { trackFileCount: 0, trackCount: release.trackCount, percentOfTracks: 0 },
        artist: { ...album.artist, id: artistId, monitored: true },
      }
      library.set(albumId, added)

      return structuredClone(added)
    },

    setArtistMonitored: async (artistId): Promise<void> => {
      record('setArtistMonitored')
      library.forEach((album) => {
        if (album.artist.id === artistId) album.artist.monitored = true
      })
    },

    setAlbumMonitored: async (albumId): Promise<void> => {
      record('setAlbumMonitored')
      requireAlbum(albumId).monitored = true
    },

    searchAlbum: async (albumId): Promise<number> => {
      record('searchAlbum')
      requireAlbum(albumId)
      const commandId = nextId++
      commands.set(commandId, { albumId, status: 'queued' })
      latestCommandByAlbum.set(albumId, commandId)

      return commandId
    },

    getCommandStatus: async (commandId): Promise<LidarrCommandStatus | null> => {
      record('getCommandStatus')
      return commands.get(commandId)?.status ?? null
    },

    getQueue: async (): Promise<LidarrQueueItem[]> => {
      record('getQueue')
      return [...queue.values()].map((item) => ({ ...item }))
    },

    removeQueueItem: async (queueItemId): Promise<void> => {
      record('removeQueueItem')
      if (!queue.delete(queueItemId)) {
        throw notFound()
      }
    },

    getHistorySince: async (since): Promise<LidarrHistoryEvent[]> => {
      record('getHistorySince')
      return history.filter(({ date }) => Date.parse(date) >= Date.parse(since)).map((event) => ({ ...event }))
    },

    listArtists: async (): Promise<LidarrArtist[]> => {
      record('listArtists')
      const artists = new Map([...library.values()].map(({ artist }) => [artist.foreignArtistId, artist]))

      return [...artists.values()].map(({ id, artistName, foreignArtistId }) => ({ id, artistName, foreignArtistId }))
    },

    getAddOptions: async (): Promise<LidarrAddOptions> => {
      record('getAddOptions')
      return structuredClone(ADD_OPTIONS)
    },
  }

  return {
    client,
    calls,
    completeSearch: (albumId, { ran, grabbed }): void => {
      setLatestCommandStatus(albumId, 'completed')
      if (ran) {
        requireAlbum(albumId).lastSearchTime = now()
      }
      if (ran && grabbed) {
        enqueue(albumId)
        addEvent(albumId, 'grabbed')
      }
    },
    grabAgain: (albumId): void => {
      enqueue(albumId)
      addEvent(albumId, 'grabbed')
    },
    failImport: (albumId, message): void => {
      const item = newestQueueItem(albumId)
      if (!item) {
        throw notFound()
      }
      item.trackedDownloadState = 'importFailed'
      item.statusMessage = message
    },
    failSearch: (albumId): void => setLatestCommandStatus(albumId, 'failed'),
    forgetCommands: (): void => commands.clear(),
    finishDownload: (albumId): void => {
      dequeueAlbum(albumId)
      addEvent(albumId, 'downloadImported')
    },
    failDownload: (albumId, message): void => {
      dequeueAlbum(albumId)
      addEvent(albumId, 'downloadFailed', message)
    },
    importAlbum: (albumId): void => {
      const album = requireAlbum(albumId)
      const trackCount = album.statistics?.trackCount ?? 0
      album.statistics = { trackFileCount: trackCount, trackCount, percentOfTracks: 100 }
      addEvent(albumId, 'trackFileImported')
    },
    unmonitorArtist: (albumId): void => {
      requireAlbum(albumId).artist.monitored = false
    },
    fail: (method, error): void => {
      failures.set(method, error)
    },
    recover: (method): void => {
      failures.delete(method)
    },
    albumIdOf: (foreignAlbumId): number | undefined => findLibraryAlbum(foreignAlbumId)?.id,
  }
}
