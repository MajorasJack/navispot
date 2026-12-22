// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as musicBrainzClient from '@/lib/musicbrainz/server-client'
import type { MbReleaseGroup } from '@/lib/musicbrainz/server-client'
import type { StoredTrack } from '@/lib/self-hosted/sync/playlist-store'
import { resolveTracks, resolveTracksAsRelease, warmIsrcCache } from './resolve-tracks'
import type { LidarrQueueItem } from './client'
import { LidarrError, type LidarrAlbum, type LidarrArtist } from './types'

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`

const randomIsrc = (): string => `GB${Math.random().toString(36).slice(2, 5).toUpperCase()}${String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0')}`

const buildTrack = (position: number, overrides: Partial<StoredTrack> = {}): StoredTrack => {
  const spotifyTrackId = randomText('track')
  return {
    trackKey: `spotify:track:${spotifyTrackId}`,
    spotifyTrackId,
    title: randomText('title'),
    artists: [randomText('artist'), randomText('artist')],
    album: randomText('album'),
    durationMs: Math.floor(Math.random() * 300_000) + 1000,
    isrc: null,
    position,
    state: 'not-found',
    navidromeSongId: null,
    lastMatchedAt: null,
    ...overrides,
  }
}

const albumFor = (track: StoredTrack, overrides: Partial<LidarrAlbum> = {}): LidarrAlbum => ({
  title: track.album,
  foreignAlbumId: randomText('release-group'),
  albumType: 'Album',
  monitored: false,
  artist: { artistName: track.artists[0], foreignArtistId: randomText('artist-id') },
  ...overrides,
})

const groupFor = (album: LidarrAlbum): MbReleaseGroup => ({
  id: album.foreignAlbumId,
  title: album.title,
  primaryType: 'Album',
  firstReleaseDate: album.releaseDate,
})

const noRecordings = vi.fn().mockResolvedValue([])

const queueItemFor = (albumId: number, trackedDownloadState: string): LidarrQueueItem => ({
  id: Math.floor(Math.random() * 1000) + 1,
  albumId,
  trackedDownloadState,
  statusMessage: null,
  added: null,
})

describe('resolveTracks', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('maps a release found by ISRC that Lidarr holds in full', async () => {
    const isrc = randomIsrc()
    const track = buildTrack(Math.floor(Math.random() * 100), { isrc })
    const year = 1990 + Math.floor(Math.random() * 30)
    const trackCount = Math.floor(Math.random() * 10) + 1
    const album = albumFor(track, {
      id: Math.floor(Math.random() * 1000) + 1,
      releaseDate: `${year}-05-01T00:00:00Z`,
      statistics: { trackCount, trackFileCount: trackCount, percentOfTracks: 100 },
    })
    const lookupAlbums = vi.fn().mockResolvedValue([album])
    const lookupIsrcs = vi.fn().mockResolvedValue(new Map([[isrc, [groupFor(album)]]]))

    const results = await resolveTracks({ lidarr: { lookupAlbums }, lookupIsrcs, searchRecordings: noRecordings }, [track], 'full-release')

    expect(lookupIsrcs).toHaveBeenCalledWith([isrc], undefined, { retryBudgetMs: 30_000 })
    expect(lookupAlbums).toHaveBeenCalledWith(`lidarr:${album.foreignAlbumId}`, undefined)
    expect(results).toEqual([
      {
        position: track.position,
        release: {
          foreignAlbumId: album.foreignAlbumId,
          albumTitle: album.title,
          artistName: track.artists[0],
          releaseType: 'Album',
          year,
          inLidarr: true,
          complete: true,
          waitingForImport: false,
        },
        foundBy: 'isrc',
        fellBackToAlbum: false,
        error: null,
      },
    ])
  })

  it('marks a release Lidarr holds without every file as incomplete', async () => {
    const track = buildTrack(0)
    const trackCount = Math.floor(Math.random() * 10) + 2
    const album = albumFor(track, {
      id: Math.floor(Math.random() * 1000) + 1,
      statistics: { trackCount, trackFileCount: trackCount - 1, percentOfTracks: 50 },
    })

    const [result] = await resolveTracks(
      { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([album]) }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings },
      [track],
      'full-release',
    )

    expect(result.release).toMatchObject({ inLidarr: true, complete: false })
  })

  it('maps a release found by text that Lidarr does not hold, without a year', async () => {
    const track = buildTrack(0)
    const album = albumFor(track)
    const lookupIsrcs = vi.fn()

    const [result] = await resolveTracks(
      { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([album]) }, lookupIsrcs, searchRecordings: noRecordings },
      [track],
      'full-release',
    )

    expect(lookupIsrcs).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      foundBy: 'text',
      release: { foreignAlbumId: album.foreignAlbumId, year: null, inLidarr: false, complete: false },
      error: null,
    })
  })

  it('searches with the first artist only', async () => {
    const track = buildTrack(0)
    const lookupAlbums = vi.fn().mockResolvedValue([])

    await resolveTracks({ lidarr: { lookupAlbums }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings }, [track], 'full-release')

    expect(lookupAlbums).toHaveBeenCalledWith(`${track.artists[0]} ${track.album}`, undefined)
    expect(lookupAlbums.mock.calls.flat().join(' ')).not.toContain(track.artists[1])
  })

  it('returns no release and no error when nothing matches', async () => {
    const track = buildTrack(0)

    const results = await resolveTracks(
      { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([]) }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings },
      [track],
      'full-release',
    )

    expect(results).toEqual([{ position: 0, release: null, foundBy: null, fellBackToAlbum: false, error: null }])
  })

  it('keeps resolving the other songs when one fails', async () => {
    const failingTrack = buildTrack(0)
    const resolvingTrack = buildTrack(1)
    const album = albumFor(resolvingTrack)
    const lookupAlbums = vi.fn((term: string) =>
      term.includes(failingTrack.artists[0])
        ? Promise.reject(new LidarrError('unreachable', 'Lidarr could not be reached'))
        : Promise.resolve([album]),
    )

    const results = await resolveTracks(
      { lidarr: { lookupAlbums }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings },
      [failingTrack, resolvingTrack],
      'full-release',
    )

    expect(results).toEqual([
      {
        position: 0,
        release: null,
        foundBy: null,
        fellBackToAlbum: false,
        error: 'Lidarr could not be reached',
        errorKind: 'temporary',
      },
      expect.objectContaining({ position: 1, foundBy: 'text', error: null }),
    ])
  })

  it('searches again after a search that failed straight away', async () => {
    const sharedTrack = buildTrack(0)
    const tracks = Array.from({ length: 5 }, (_, position) => ({ ...sharedTrack, position }))
    const album = albumFor(sharedTrack)
    const lookupAlbums = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new LidarrError('unreachable', 'Lidarr could not be reached')
      })
      .mockResolvedValue([album])

    const results = await resolveTracks({ lidarr: { lookupAlbums }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings }, tracks, 'full-release')

    expect(results.at(-1)).toMatchObject({ foundBy: 'text', release: { foreignAlbumId: album.foreignAlbumId }, error: null })
  })

  it('returns the results in the order of the tracks given', async () => {
    const tracks = [buildTrack(7), buildTrack(2), buildTrack(5)]

    const results = await resolveTracks(
      { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([]) }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings },
      tracks,
      'full-release',
    )

    expect(results.map(({ position }) => position)).toEqual([7, 2, 5])
  })

  it('reports a single resolved to its album as a fall back', async () => {
    const track = buildTrack(0)
    const album = albumFor(track)

    const [result] = await resolveTracks(
      { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([album]) }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings },
      [track],
      'single',
    )

    expect(result).toMatchObject({ fellBackToAlbum: true, release: { foreignAlbumId: album.foreignAlbumId } })
  })

  it('falls back to the MusicBrainz recording search and reports the release as found by text', async () => {
    const track = buildTrack(Math.floor(Math.random() * 100))
    const album = albumFor(track, { albumType: 'EP' })
    const lookupAlbums = vi.fn(async (term: string) => (term === `lidarr:${album.foreignAlbumId}` ? [album] : []))
    const searchRecordings = vi.fn().mockResolvedValue([{ ...groupFor(album), primaryType: 'EP' }])

    const [result] = await resolveTracks({ lidarr: { lookupAlbums }, lookupIsrcs: vi.fn(), searchRecordings }, [track], 'full-release')

    expect(searchRecordings).toHaveBeenCalledWith(track.artists[0], track.title, undefined, { retryBudgetMs: 30_000 })
    expect(result).toMatchObject({ foundBy: 'text', error: null, release: { foreignAlbumId: album.foreignAlbumId } })
  })

  it('asks MusicBrainz for fresh ISRC answers when told to', async () => {
    const isrc = randomIsrc()
    const track = buildTrack(Math.floor(Math.random() * 100), { isrc })
    const lookupIsrcs = vi.fn().mockResolvedValue(new Map([[isrc, []]]))

    await resolveTracks(
      { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([]) }, lookupIsrcs, searchRecordings: noRecordings, fresh: true },
      [track],
      'full-release',
    )

    expect(lookupIsrcs).toHaveBeenCalledWith([isrc], undefined, { retryBudgetMs: 30_000, fresh: true })
  })

  it('asks MusicBrainz for a fresh recording search when told to', async () => {
    const track = buildTrack(Math.floor(Math.random() * 100))
    const searchRecordings = vi.fn().mockResolvedValue([])

    await resolveTracks(
      { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([]) }, lookupIsrcs: vi.fn(), searchRecordings, fresh: true },
      [track],
      'full-release',
    )

    expect(searchRecordings).toHaveBeenCalledWith(track.artists[0], track.title, undefined, { retryBudgetMs: 30_000, fresh: true })
  })

  it('searches MusicBrainz recordings by default', async () => {
    const track = buildTrack(Math.floor(Math.random() * 100))
    const album = albumFor(track, { albumType: 'EP' })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({
          recordings: [
            {
              title: track.title,
              'artist-credit': [{ name: track.artists[0], joinphrase: '' }],
              releases: [{ 'release-group': { id: album.foreignAlbumId, title: album.title, 'primary-type': 'EP' } }],
            },
          ],
        }),
      ),
    )
    const lookupAlbums = vi.fn(async (term: string) => (term === `lidarr:${album.foreignAlbumId}` ? [album] : []))

    const [result] = await resolveTracks({ lidarr: { lookupAlbums }, lookupIsrcs: vi.fn() }, [track], 'full-release')

    expect(result.release?.foreignAlbumId).toBe(album.foreignAlbumId)
  })

  describe('artist name clashes', () => {
    const namesakeOf = (album: LidarrAlbum): LidarrArtist => ({
      id: Math.floor(Math.random() * 1000) + 1,
      artistName: album.artist.artistName,
      foreignArtistId: randomText('other-artist-id'),
    })

    it('still blocks a release found without the artist qualifier when Lidarr has a different artist of that name', async () => {
      const track = buildTrack(0, { artists: ['Irate (NYC)'], album: '1134' })
      const album = albumFor(track, {
        title: '11:34',
        artist: { artistName: 'Irate', foreignArtistId: '2384603e-edc6-475e-b997-4570258d5931' },
      })
      const otherIrate: LidarrArtist = { id: Math.floor(Math.random() * 1000) + 1, artistName: 'Irate', foreignArtistId: randomText('other-irate') }
      const lookupAlbums = vi.fn(async (term: string): Promise<LidarrAlbum[]> => (term === 'Irate 1134' ? [album] : []))

      const [result] = await resolveTracks(
        { lidarr: { lookupAlbums, listArtists: vi.fn().mockResolvedValue([otherIrate]) }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings },
        [track],
        'full-release',
      )

      expect(result.release).toMatchObject({
        foreignAlbumId: album.foreignAlbumId,
        blockedReason: 'Lidarr already has a different artist called "Irate"; adding another would block its imports',
      })
    })

    it('marks a release as blocked when its new artist shares a name with a different library artist', async () => {
      const track = buildTrack(0)
      const album = albumFor(track)
      const namesake = namesakeOf(album)
      const listArtists = vi.fn().mockResolvedValue([namesake])

      const [result] = await resolveTracks(
        { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([album]), listArtists }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings },
        [track],
        'full-release',
      )

      expect(result.release?.blockedReason).toBe(
        `Lidarr already has a different artist called "${namesake.artistName}"; adding another would block its imports`,
      )
    })

    it('marks both releases as blocked when two different new artists share a name', async () => {
      const tracks = [buildTrack(0), buildTrack(1)]
      const sharedName = randomText('Shared Artist')
      const albums = tracks.map((track) => albumFor(track, { artist: { artistName: sharedName, foreignArtistId: randomText('artist-id') } }))
      const lookupAlbums = vi.fn(async (term: string) => albums.filter((_, index) => term.includes(tracks[index].album)))

      const results = await resolveTracks(
        { lidarr: { lookupAlbums, listArtists: vi.fn().mockResolvedValue([]) }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings },
        tracks.map((track) => ({ ...track, artists: [sharedName] })),
        'full-release',
      )

      expect(results.map((result) => result.release?.blockedReason)).toEqual([
        `Another release here is by a different artist called "${sharedName}"; requesting both would block Lidarr's imports`,
        `Another release here is by a different artist called "${sharedName}"; requesting both would block Lidarr's imports`,
      ])
    })

    it('does not list the artists when every release has its artist in Lidarr', async () => {
      const track = buildTrack(0)
      const album = albumFor(track)
      const listArtists = vi.fn().mockResolvedValue([namesakeOf(album)])
      const inLibrary = { ...album, artist: { ...album.artist, id: Math.floor(Math.random() * 1000) + 1 } }

      await resolveTracks(
        { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([inLibrary]), listArtists }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings },
        [track],
        'full-release',
      )

      expect(listArtists).not.toHaveBeenCalled()
    })

    it('lists the artists once for several releases', async () => {
      const tracks = [buildTrack(0), buildTrack(1)]
      const albums = tracks.map((track) => albumFor(track))
      const listArtists = vi.fn().mockResolvedValue([])
      const lookupAlbums = vi.fn(async (term: string) => albums.filter(({ artist }) => term.includes(artist.artistName)))

      await resolveTracks({ lidarr: { lookupAlbums, listArtists }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings }, tracks, 'full-release')

      expect(listArtists).toHaveBeenCalledTimes(1)
    })

    it('still resolves the songs when the artists cannot be listed', async () => {
      const track = buildTrack(0)
      const album = albumFor(track)
      const listArtists = vi.fn().mockRejectedValue(new LidarrError('bad-response', 'status 500', 500))

      const [result] = await resolveTracks(
        { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([album]), listArtists }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings },
        [track],
        'full-release',
      )

      expect(result.release).toMatchObject({ foreignAlbumId: album.foreignAlbumId })
      expect(result.release?.blockedReason).toBeUndefined()
    })
  })

  describe('downloads waiting for import', () => {
    const resolveHeldAlbum = async (getQueue: () => Promise<LidarrQueueItem[]>, albumId: number) => {
      const track = buildTrack(0)
      const album = albumFor(track, { id: albumId })

      const [result] = await resolveTracks(
        { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([album]), getQueue }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings },
        [track],
        'full-release',
      )
      return result
    }

    it('marks a release whose Lidarr album has a download Lidarr failed to import as waiting for import', async () => {
      const albumId = Math.floor(Math.random() * 1000) + 1

      const result = await resolveHeldAlbum(vi.fn().mockResolvedValue([queueItemFor(albumId, 'importFailed')]), albumId)

      expect(result.release?.waitingForImport).toBe(true)
    })

    it('does not mark a release whose Lidarr album is still downloading', async () => {
      const albumId = Math.floor(Math.random() * 1000) + 1

      const result = await resolveHeldAlbum(vi.fn().mockResolvedValue([queueItemFor(albumId, 'downloading')]), albumId)

      expect(result.release?.waitingForImport).toBe(false)
    })

    it('does not mark a release whose Lidarr album has no queue record', async () => {
      const albumId = Math.floor(Math.random() * 1000) + 1

      const result = await resolveHeldAlbum(vi.fn().mockResolvedValue([queueItemFor(albumId + 1, 'importPending')]), albumId)

      expect(result.release?.waitingForImport).toBe(false)
    })

    it('still resolves the songs when the queue cannot be read', async () => {
      const albumId = Math.floor(Math.random() * 1000) + 1

      const result = await resolveHeldAlbum(vi.fn().mockRejectedValue(new LidarrError('bad-response', 'status 500', 500)), albumId)

      expect(result.release).toMatchObject({ inLidarr: true, waitingForImport: false })
    })

    it('reads the queue once for several releases', async () => {
      const tracks = [buildTrack(0), buildTrack(1)]
      const albums = tracks.map((track, index) => albumFor(track, { id: index + 1 }))
      const lookupAlbums = vi.fn((term: string) => Promise.resolve(albums.filter((album) => term.includes(album.artist.artistName))))
      const getQueue = vi.fn().mockResolvedValue([])

      await resolveTracks({ lidarr: { lookupAlbums, getQueue }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings }, tracks, 'full-release')

      expect(getQueue).toHaveBeenCalledTimes(1)
    })
  })

  describe('with a MusicBrainz retry budget', () => {
    const resolveWithBudget = async (retryBudgetMs?: number): Promise<{ isrcs: unknown; recordings: unknown }> => {
      const lookupIsrcs = vi.fn().mockResolvedValue(new Map())
      const searchRecordings = vi.fn().mockResolvedValue([])
      const track = buildTrack(0, { isrc: randomIsrc() })

      await resolveTracks(
        { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([]) }, lookupIsrcs, searchRecordings, ...(retryBudgetMs === undefined ? {} : { retryBudgetMs }) },
        [track],
        'full-release',
      )

      return { isrcs: lookupIsrcs.mock.calls[0][2], recordings: searchRecordings.mock.calls[0][3] }
    }

    it('gives every MusicBrainz call the budget it is passed', async () => {
      const retryBudgetMs = Math.floor(Math.random() * 20_000) + 1000

      expect(await resolveWithBudget(retryBudgetMs)).toEqual({ isrcs: { retryBudgetMs }, recordings: { retryBudgetMs } })
    })

    it('gives every MusicBrainz call the default thirty second budget when none is passed', async () => {
      expect(await resolveWithBudget()).toEqual({ isrcs: { retryBudgetMs: 30_000 }, recordings: { retryBudgetMs: 30_000 } })
    })
  })

  describe('with a caller signal', () => {
    it('passes the signal to every Lidarr and MusicBrainz call', async () => {
      const isrc = randomIsrc()
      const track = buildTrack(0, { isrc })
      const signal = new AbortController().signal
      const lookupAlbums = vi.fn().mockResolvedValue([])
      const listArtists = vi.fn().mockResolvedValue([])
      const lookupIsrcs = vi.fn().mockResolvedValue(new Map())
      const searchRecordings = vi.fn().mockResolvedValue([])

      await resolveTracks({ lidarr: { lookupAlbums, listArtists }, lookupIsrcs, searchRecordings }, [track], 'full-release', signal)

      expect({
        lidarr: lookupAlbums.mock.calls.every(([, passed]) => passed === signal),
        isrcs: lookupIsrcs.mock.calls[0][1],
        recordings: searchRecordings.mock.calls[0][2],
      }).toEqual({ lidarr: true, isrcs: signal, recordings: signal })
    })

    it('rejects when the caller aborts', async () => {
      const controller = new AbortController()
      const lookupAlbums = vi.fn(async (): Promise<LidarrAlbum[]> => {
        controller.abort()
        throw new DOMException('The operation was aborted.', 'AbortError')
      })

      const resolving = resolveTracks({ lidarr: { lookupAlbums }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings }, [buildTrack(0)], 'full-release', controller.signal)

      await expect(resolving).rejects.toMatchObject({ name: 'AbortError' })
    })

    it('passes the signal when listing the artists', async () => {
      const track = buildTrack(0)
      const signal = new AbortController().signal
      const listArtists = vi.fn().mockResolvedValue([])

      await resolveTracks(
        { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([albumFor(track)]), listArtists }, lookupIsrcs: vi.fn(), searchRecordings: noRecordings },
        [track],
        'full-release',
        signal,
      )

      expect(listArtists).toHaveBeenCalledWith(signal)
    })
  })
})

describe('warmIsrcCache', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('warms the ISRCs of the tracks that have one under the given key and retry budget', async () => {
    const warmSpy = vi.spyOn(musicBrainzClient, 'warmReleaseGroupsByIsrcs').mockResolvedValue(undefined)
    const isrcs = [randomIsrc(), randomIsrc()]
    const warmKey = randomText('playlist')
    const retryBudgetMs = Math.floor(Math.random() * 20_000) + 1000

    await warmIsrcCache(warmKey, [buildTrack(0, { isrc: isrcs[0] }), buildTrack(1), buildTrack(2, { isrc: isrcs[1] })], retryBudgetMs)

    expect(warmSpy).toHaveBeenCalledWith(warmKey, isrcs, { retryBudgetMs })
  })
})

describe('resolveTracksAsRelease', () => {
  it('resolves every track to the chosen release with one Lidarr lookup', async () => {
    const tracks = [buildTrack(0), buildTrack(1)]
    const album = albumFor(tracks[0])
    const lookupAlbums = vi.fn().mockResolvedValue([album])

    const results = await resolveTracksAsRelease({ lidarr: { lookupAlbums } }, tracks, album.foreignAlbumId, 'full-release')

    expect({
      lookups: lookupAlbums.mock.calls.map(([term]) => term),
      releases: results.map((result) => [result.position, result.release?.foreignAlbumId, result.error]),
    }).toEqual({
      lookups: [`lidarr:${album.foreignAlbumId}`],
      releases: [
        [0, album.foreignAlbumId, null],
        [1, album.foreignAlbumId, null],
      ],
    })
  })

  it('accepts no release that Lidarr does not return for the id', async () => {
    const track = buildTrack(0)
    const lookupAlbums = vi.fn().mockResolvedValue([albumFor(track)])

    const [result] = await resolveTracksAsRelease({ lidarr: { lookupAlbums } }, [track], randomText('unknown-release'), 'full-release')

    expect(result).toMatchObject({ release: null, error: "Lidarr doesn't have this release yet — try again later, or it may still be syncing from MusicBrainz", errorKind: 'permanent' })
  })

  it('blocks a chosen release whose new artist shares a name with a different library artist', async () => {
    const track = buildTrack(0)
    const album = albumFor(track)
    const namesake: LidarrArtist = { id: 7, artistName: album.artist.artistName, foreignArtistId: randomText('other-artist') }

    const [result] = await resolveTracksAsRelease(
      { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([album]), listArtists: vi.fn().mockResolvedValue([namesake]) } },
      [track],
      album.foreignAlbumId,
      'full-release',
    )

    expect(result.release?.blockedReason).toBe(
      `Lidarr already has a different artist called "${namesake.artistName}"; adding another would block its imports`,
    )
  })

  it('marks a chosen release Lidarr already holds in full as complete', async () => {
    const track = buildTrack(0)
    const album = albumFor(track, { id: 12, statistics: { trackCount: 4, trackFileCount: 4, percentOfTracks: 100 } })

    const [result] = await resolveTracksAsRelease({ lidarr: { lookupAlbums: vi.fn().mockResolvedValue([album]) } }, [track], album.foreignAlbumId, 'single')

    expect(result.release).toMatchObject({ inLidarr: true, complete: true })
  })

  it('marks a chosen release whose download waits for import', async () => {
    const track = buildTrack(0)
    const album = albumFor(track, { id: 13 })
    const getQueue = vi.fn().mockResolvedValue([queueItemFor(13, 'importPending')])

    const [result] = await resolveTracksAsRelease(
      { lidarr: { lookupAlbums: vi.fn().mockResolvedValue([album]), getQueue } },
      [track],
      album.foreignAlbumId,
      'full-release',
    )

    expect(result.release?.waitingForImport).toBe(true)
  })

  it('reports a Lidarr outage as a temporary failure', async () => {
    const track = buildTrack(0)
    const lookupAlbums = vi.fn().mockRejectedValue(new LidarrError('unreachable', 'Lidarr could not be reached'))

    const [result] = await resolveTracksAsRelease({ lidarr: { lookupAlbums } }, [track], randomText('release'), 'full-release')

    expect(result).toMatchObject({ release: null, error: 'Lidarr could not be reached', errorKind: 'temporary' })
  })
})

