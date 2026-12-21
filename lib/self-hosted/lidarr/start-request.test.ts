import { afterEach, describe, expect, it, vi } from 'vitest'
import type { LidarrAddPreferences } from '@/lib/self-hosted/config'
import { forgetListedArtists, listArtistsShared } from './artist-list-cache'
import type { AddTarget, LidarrAddOptions, LidarrClient } from './client'
import type { StoredRequest } from './request-store'
import { createFakeLidarr as createSimulatedLidarr } from './fake-lidarr'
import { startRequest } from './start-request'
import { LidarrError, type LidarrAlbum, type LidarrArtist } from './types'

const noPreferences: LidarrAddPreferences = { rootFolder: null, qualityProfile: null, metadataProfile: null }
const now = '2026-12-18T12:00:00.000Z'

const addOptions: LidarrAddOptions = {
  rootFolders: ['/music'],
  qualityProfiles: [{ id: 3, name: 'Any' }],
  metadataProfiles: [{ id: 7, name: 'Standard', allowsSingles: true }],
}

const buildRequest = (overrides: Partial<StoredRequest> = {}): StoredRequest => ({
  id: 1,
  foreignAlbumId: 'mb-album',
  albumTitle: 'Discovery',
  artistName: 'Daft Punk',
  mode: 'full-release',
  state: 'queued',
  lidarrAlbumId: null,
  lidarrArtistId: null,
  lidarrCommandId: null,
  searchBaseline: null,
  attempts: 0,
  lastSearchAt: null,
  nextCheckAt: now,
  lastError: null,
  stateChangedAt: now,
  createdAt: now,
  queueItemId: null,
  attentionReason: null,
  ...overrides,
})

const buildAlbum = (overrides: Partial<LidarrAlbum> = {}): LidarrAlbum => ({
  title: 'Discovery',
  foreignAlbumId: 'mb-album',
  albumType: 'Album',
  monitored: true,
  artist: { artistName: 'Daft Punk', foreignArtistId: 'mb-artist' },
  ...overrides,
})

const libraryAlbum = (overrides: Partial<LidarrAlbum> = {}): LidarrAlbum =>
  buildAlbum({
    id: 42,
    artistId: 9,
    lastSearchTime: null,
    statistics: { trackFileCount: 0, trackCount: 14, percentOfTracks: 0 },
    ...overrides,
  })

interface FakeLidarr {
  client: LidarrClient
  added: { album: LidarrAlbum; target: AddTarget }[]
  monitoredArtists: number[]
  monitoredAlbums: number[]
  searchedAlbums: number[]
}

const createFakeLidarr = ({
  lookup = [buildAlbum()],
  stored = libraryAlbum(),
  created = buildAlbum({ id: 42, artistId: 9 }),
  options = addOptions,
  commandId = 501,
  artists = [],
  failures = {},
}: {
  lookup?: LidarrAlbum[]
  stored?: LidarrAlbum
  created?: LidarrAlbum
  options?: LidarrAddOptions
  commandId?: number
  artists?: LidarrArtist[]
  failures?: Partial<Record<keyof LidarrClient, Error>>
} = {}): FakeLidarr => {
  const added: FakeLidarr['added'] = []
  const monitoredArtists: number[] = []
  const monitoredAlbums: number[] = []
  const searchedAlbums: number[] = []
  const failIfConfigured = (method: keyof LidarrClient): void => {
    const failure = failures[method]
    if (failure) {
      throw failure
    }
  }

  const client: LidarrClient = {
    lookupAlbums: vi.fn(async (): Promise<LidarrAlbum[]> => {
      failIfConfigured('lookupAlbums')
      return lookup
    }),
    getAlbum: vi.fn(async (): Promise<LidarrAlbum> => {
      failIfConfigured('getAlbum')
      return stored
    }),
    addAlbum: vi.fn(async (album: LidarrAlbum, target: AddTarget): Promise<LidarrAlbum> => {
      failIfConfigured('addAlbum')
      added.push({ album, target })
      return created
    }),
    setArtistMonitored: vi.fn(async (artistId: number): Promise<void> => {
      failIfConfigured('setArtistMonitored')
      monitoredArtists.push(artistId)
    }),
    setAlbumMonitored: vi.fn(async (albumId: number): Promise<void> => {
      failIfConfigured('setAlbumMonitored')
      monitoredAlbums.push(albumId)
    }),
    searchAlbum: vi.fn(async (albumId: number): Promise<number> => {
      failIfConfigured('searchAlbum')
      searchedAlbums.push(albumId)
      return commandId
    }),
    getCommandStatus: vi.fn(async () => null),
    getQueue: vi.fn(async () => []),
    removeQueueItem: vi.fn(async () => undefined),
    getHistorySince: vi.fn(async () => []),
    getAddOptions: vi.fn(async (): Promise<LidarrAddOptions> => {
      failIfConfigured('getAddOptions')
      return options
    }),
    listArtists: vi.fn(async (): Promise<LidarrArtist[]> => {
      failIfConfigured('listArtists')
      return artists
    }),
  }

  return { client, added, monitoredArtists, monitoredAlbums, searchedAlbums }
}

const start = (lidarr: FakeLidarr, request = buildRequest(), preferences = noPreferences) =>
  startRequest(lidarr.client, request, preferences, new AbortController().signal)

describe('startRequest', () => {
  afterEach(() => {
    forgetListedArtists()
  })

  describe('with the shared artist list', () => {
    it('reads the artist list live before adding a new artist even when the shared list is fresh', async () => {
      const lidarr = createFakeLidarr()
      await listArtistsShared(lidarr.client)

      await start(lidarr)

      expect(lidarr.client.listArtists).toHaveBeenCalledTimes(2)
    })

    it('forgets the shared artist list once it adds a new artist', async () => {
      const lidarr = createFakeLidarr()
      await listArtistsShared(lidarr.client)
      await start(lidarr)

      await listArtistsShared(lidarr.client)

      expect(lidarr.client.listArtists).toHaveBeenCalledTimes(3)
    })

    it('forgets the shared artist list when adding a new artist fails', async () => {
      const lidarr = createFakeLidarr({ failures: { addAlbum: new LidarrError('bad-response', 'status 500', 500) } })
      await listArtistsShared(lidarr.client)
      await start(lidarr)

      await listArtistsShared(lidarr.client)

      expect(lidarr.client.listArtists).toHaveBeenCalledTimes(3)
    })

    it('keeps the shared artist list when the artist is already in Lidarr', async () => {
      const lidarr = createFakeLidarr({ lookup: [buildAlbum({ artist: { id: 9, artistName: 'Daft Punk', foreignArtistId: 'mb-artist' } })] })
      await listArtistsShared(lidarr.client)
      await start(lidarr)

      await listArtistsShared(lidarr.client)

      expect(lidarr.client.listArtists).toHaveBeenCalledTimes(1)
    })
  })

  describe('with a new artist and album', () => {
    it('adds the album with the target chosen from the add options', async () => {
      const lidarr = createFakeLidarr()

      await start(lidarr)

      expect(lidarr.added).toEqual([
        { album: buildAlbum(), target: { rootFolderPath: '/music', qualityProfileId: 3, metadataProfileId: 7 } },
      ])
    })

    it('looks the album up by its MusicBrainz id', async () => {
      const lidarr = createFakeLidarr()

      await start(lidarr)

      expect(lidarr.client.lookupAlbums).toHaveBeenCalledWith('lidarr:mb-album', expect.any(AbortSignal))
    })

    it('monitors the newly added artist', async () => {
      const lidarr = createFakeLidarr()

      await start(lidarr)

      expect(lidarr.monitoredArtists).toEqual([9])
    })

    it('searches and returns searching with the command id and no baseline', async () => {
      const lidarr = createFakeLidarr()

      const outcome = await start(lidarr)

      expect(outcome).toEqual({
        kind: 'searching',
        lidarrAlbumId: 42,
        lidarrArtistId: 9,
        commandId: 501,
        searchBaseline: null,
      })
    })

    it('takes the artist id from the created artist when the album lacks one', async () => {
      const lidarr = createFakeLidarr({
        created: buildAlbum({ id: 42, artist: { id: 12, artistName: 'Daft Punk', foreignArtistId: 'mb-artist' } }),
      })

      await start(lidarr)

      expect(lidarr.monitoredArtists).toEqual([12])
    })

    it('fails when the created album has no artist id', async () => {
      const lidarr = createFakeLidarr({ created: buildAlbum({ id: 42 }) })

      const outcome = await start(lidarr)

      expect(outcome).toEqual({ kind: 'failed', message: 'Lidarr did not return the artist for this album' })
    })

    it('gives up without adding when Lidarr has a different artist of the same name', async () => {
      const namesake: LidarrArtist = { id: 77, artistName: 'Daft Punk', foreignArtistId: `mb-${Math.random().toString(36).slice(2)}` }
      const lidarr = createFakeLidarr({ artists: [namesake] })

      const outcome = await start(lidarr)

      expect({ outcome, added: lidarr.added }).toEqual({
        outcome: {
          kind: 'blocked',
          message: 'Lidarr already has a different artist called "Daft Punk"; adding another would block its imports',
        },
        added: [],
      })
    })

    it('gives up on a second artist of the same name added just after the first', async () => {
      const artistName = `Artist ${Math.random().toString(36).slice(2)}`
      const releases = ['first', 'second'].map((label) => ({
        foreignAlbumId: `mb-${label}-${Math.random().toString(36).slice(2)}`,
        title: `${label} album`,
        artistName,
        trackCount: 10,
      }))
      const simulated = createSimulatedLidarr({ releases, now: () => now })
      const requestFor = (foreignAlbumId: string): StoredRequest => buildRequest({ foreignAlbumId, artistName })

      const firstOutcome = await startRequest(simulated.client, requestFor(releases[0].foreignAlbumId), noPreferences, new AbortController().signal)
      const secondOutcome = await startRequest(simulated.client, requestFor(releases[1].foreignAlbumId), noPreferences, new AbortController().signal)

      expect([firstOutcome.kind, secondOutcome]).toEqual([
        'searching',
        { kind: 'blocked', message: `Lidarr already has a different artist called "${artistName}"; adding another would block its imports` },
      ])
    })

    it('adds the album when the only artist of that name in Lidarr is the same artist', async () => {
      const lidarr = createFakeLidarr({ artists: [{ id: 9, artistName: 'Daft Punk', foreignArtistId: 'mb-artist' }] })

      await start(lidarr)

      expect(lidarr.added).toHaveLength(1)
    })

    it('does not list the artists when the album comes with an artist already in Lidarr', async () => {
      const lidarr = createFakeLidarr({
        lookup: [buildAlbum({ artist: { id: 9, artistName: 'Daft Punk', foreignArtistId: 'mb-artist' } })],
      })

      await start(lidarr)

      expect(lidarr.client.listArtists).not.toHaveBeenCalled()
    })

    it('fails when the created album has no id', async () => {
      const lidarr = createFakeLidarr({ created: buildAlbum({ artistId: 9 }) })

      const outcome = await start(lidarr)

      expect(outcome).toEqual({ kind: 'failed', message: 'Lidarr did not return the added album' })
    })
  })

  describe('with an existing album', () => {
    it('does not list the artists', async () => {
      const lidarr = createFakeLidarr({ lookup: [libraryAlbum()] })

      await start(lidarr)

      expect(lidarr.client.listArtists).not.toHaveBeenCalled()
    })

    it('monitors an unmonitored album before searching', async () => {
      const lidarr = createFakeLidarr({
        lookup: [libraryAlbum({ monitored: false })],
        stored: libraryAlbum({ monitored: false }),
      })

      await start(lidarr)

      expect(lidarr.monitoredAlbums).toEqual([42])
      expect(lidarr.searchedAlbums).toEqual([42])
      expect(vi.mocked(lidarr.client.setAlbumMonitored).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(lidarr.client.searchAlbum).mock.invocationCallOrder[0],
      )
    })

    it('does not monitor an album that is already monitored', async () => {
      const lidarr = createFakeLidarr({ lookup: [libraryAlbum()] })

      await start(lidarr)

      expect(lidarr.monitoredAlbums).toEqual([])
    })

    it('monitors the existing artist', async () => {
      const lidarr = createFakeLidarr({ lookup: [libraryAlbum()] })

      await start(lidarr)

      expect(lidarr.monitoredArtists).toEqual([9])
    })

    it('reads the artist id from Lidarr when the lookup omits it', async () => {
      const lidarr = createFakeLidarr({ lookup: [libraryAlbum({ artistId: undefined })], stored: libraryAlbum({ artistId: 15 }) })

      await start(lidarr)

      expect(lidarr.monitoredArtists).toEqual([15])
    })

    it('returns in-library for a complete album without adding or searching', async () => {
      const complete = libraryAlbum({ statistics: { trackFileCount: 14, trackCount: 14, percentOfTracks: 100 } })
      const lidarr = createFakeLidarr({ lookup: [complete], stored: complete })

      const outcome = await start(lidarr)

      expect(outcome).toEqual({ kind: 'in-library', lidarrAlbumId: 42, lidarrArtistId: 9 })
      expect(lidarr.client.searchAlbum).not.toHaveBeenCalled()
      expect(lidarr.client.addAlbum).not.toHaveBeenCalled()
    })

    it('searches an album with no tracks rather than treating it as complete', async () => {
      const empty = libraryAlbum({ statistics: { trackFileCount: 0, trackCount: 0, percentOfTracks: 0 } })
      const lidarr = createFakeLidarr({ lookup: [empty], stored: empty })

      const outcome = await start(lidarr)

      expect(outcome).toMatchObject({ kind: 'searching' })
    })

    it('uses the normalised last search time as the baseline', async () => {
      const searched = libraryAlbum({ lastSearchTime: '2026-12-01T08:30:00Z' })
      const lidarr = createFakeLidarr({ lookup: [searched], stored: searched })

      const outcome = await start(lidarr)

      expect(outcome).toMatchObject({ kind: 'searching', searchBaseline: '2026-12-01T08:30:00.000Z' })
    })

    it('fails when Lidarr returns an unreadable last search time', async () => {
      const searched = libraryAlbum({ lastSearchTime: 'not a date' })
      const lidarr = createFakeLidarr({ lookup: [searched], stored: searched })

      const outcome = await start(lidarr)

      expect(outcome).toEqual({ kind: 'failed', message: 'Lidarr returned an invalid date' })
    })
  })

  it('returns not-found when the lookup has no matching album', async () => {
    const lidarr = createFakeLidarr({ lookup: [buildAlbum({ foreignAlbumId: 'another-album' })] })

    const outcome = await start(lidarr)

    expect(outcome).toEqual({ kind: 'not-found', message: 'Lidarr could not find this release' })
  })

  it('fails without adding when the preferred quality profile is missing', async () => {
    const lidarr = createFakeLidarr()

    const outcome = await start(lidarr, buildRequest(), { ...noPreferences, qualityProfile: 'Lossless' })

    expect(outcome).toEqual({ kind: 'failed', message: 'Lidarr has no quality profile called "Lossless"' })
    expect(lidarr.client.addAlbum).not.toHaveBeenCalled()
  })

  it('rejects with an unreachable error instead of failing the attempt', async () => {
    const unreachable = new LidarrError('unreachable', 'Lidarr could not be reached')
    const lidarr = createFakeLidarr({ failures: { searchAlbum: unreachable } })

    await expect(start(lidarr)).rejects.toBe(unreachable)
  })

  it('rejects with an unauthorised error instead of failing the attempt', async () => {
    const unauthorised = new LidarrError('unauthorised', 'Lidarr rejected the API key', 401)
    const lidarr = createFakeLidarr({ failures: { lookupAlbums: unauthorised } })

    await expect(start(lidarr)).rejects.toBe(unauthorised)
  })

  it('returns failed when Lidarr gives a bad response', async () => {
    const lidarr = createFakeLidarr({
      failures: { getAlbum: new LidarrError('bad-response', 'Lidarr responded with status 500', 500) },
    })

    const outcome = await start(lidarr)

    expect(outcome).toEqual({ kind: 'failed', message: 'Lidarr responded with status 500' })
  })

  it('returns failed when Lidarr cannot find a resource', async () => {
    const lidarr = createFakeLidarr({
      failures: { setArtistMonitored: new LidarrError('not-found', 'Lidarr could not find the requested resource', 404) },
    })

    const outcome = await start(lidarr)

    expect(outcome).toEqual({ kind: 'failed', message: 'Lidarr could not find the requested resource' })
  })

  it('lets a caller abort propagate', async () => {
    const aborted = new DOMException('The Lidarr request was aborted', 'AbortError')
    const lidarr = createFakeLidarr({ failures: { addAlbum: aborted } })

    await expect(start(lidarr)).rejects.toBe(aborted)
  })
})
