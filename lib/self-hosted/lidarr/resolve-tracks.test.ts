// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MbReleaseGroup } from '@/lib/musicbrainz/server-client'
import type { StoredTrack } from '@/lib/self-hosted/sync/playlist-store'
import { resolveTracks } from './resolve-tracks'
import { LidarrError, type LidarrAlbum } from './types'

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

    expect(lookupIsrcs).toHaveBeenCalledWith([isrc])
    expect(lookupAlbums).toHaveBeenCalledWith(`lidarr:${album.foreignAlbumId}`)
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

    expect(lookupAlbums).toHaveBeenCalledWith(`${track.artists[0]} ${track.album}`)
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

    expect(searchRecordings).toHaveBeenCalledWith(track.artists[0], track.title)
    expect(result).toMatchObject({ foundBy: 'text', error: null, release: { foreignAlbumId: album.foreignAlbumId } })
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
})
