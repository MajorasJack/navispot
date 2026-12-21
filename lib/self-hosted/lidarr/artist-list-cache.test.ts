// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { ARTIST_LIST_TTL_MS, forgetListedArtists, listArtistsShared, withSharedArtistList } from './artist-list-cache'
import { LidarrError, type LidarrArtist } from './types'

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`

const buildArtist = (): LidarrArtist => ({
  id: Math.floor(Math.random() * 10_000) + 1,
  artistName: randomText('artist'),
  foreignArtistId: randomText('foreign-artist'),
})

type ListArtists = (signal?: AbortSignal) => Promise<LidarrArtist[]>

const createLidarr = (artists: LidarrArtist[] = [buildArtist()]): { listArtists: Mock<ListArtists> } => ({
  listArtists: vi.fn<ListArtists>(async () => artists),
})

describe('artist list cache', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    forgetListedArtists()
    vi.useRealTimers()
  })

  it('reads the artist list once for two callers within two minutes', async () => {
    const artists = [buildArtist(), buildArtist()]
    const lidarr = createLidarr(artists)

    await listArtistsShared(lidarr)
    await vi.advanceTimersByTimeAsync(ARTIST_LIST_TTL_MS - 1)
    const listed = await listArtistsShared(lidarr)

    expect({ listed, reads: lidarr.listArtists.mock.calls.length }).toEqual({ listed: artists, reads: 1 })
  })

  it('keeps the list for two minutes', () => {
    expect(ARTIST_LIST_TTL_MS).toBe(2 * 60 * 1000)
  })

  it('reads the artist list again once two minutes have passed', async () => {
    const lidarr = createLidarr()

    await listArtistsShared(lidarr)
    await vi.advanceTimersByTimeAsync(ARTIST_LIST_TTL_MS)
    await listArtistsShared(lidarr)

    expect(lidarr.listArtists).toHaveBeenCalledTimes(2)
  })

  it('shares one read between callers that ask while it is in flight', async () => {
    const lidarr = createLidarr()

    await Promise.all([listArtistsShared(lidarr), listArtistsShared(lidarr), listArtistsShared(lidarr)])

    expect(lidarr.listArtists).toHaveBeenCalledTimes(1)
  })

  it('does not keep a failed read', async () => {
    const artists = [buildArtist()]
    const lidarr = createLidarr(artists)
    lidarr.listArtists.mockRejectedValueOnce(new LidarrError('bad-response', 'status 500', 500))
    await expect(listArtistsShared(lidarr)).rejects.toMatchObject({ kind: 'bad-response' })

    const listed = await listArtistsShared(lidarr)

    expect({ listed, reads: lidarr.listArtists.mock.calls.length }).toEqual({ listed: artists, reads: 2 })
  })

  it('reads the artist list again after it is forgotten', async () => {
    const lidarr = createLidarr()

    await listArtistsShared(lidarr)
    forgetListedArtists()
    await listArtistsShared(lidarr)

    expect(lidarr.listArtists).toHaveBeenCalledTimes(2)
  })

  it('does not keep a read that was in flight when the list was forgotten', async () => {
    const lidarr = createLidarr()

    const inFlight = listArtistsShared(lidarr)
    forgetListedArtists()
    await inFlight
    await listArtistsShared(lidarr)

    expect(lidarr.listArtists).toHaveBeenCalledTimes(2)
  })

  it('does not share the list of a different Lidarr client', async () => {
    const firstLidarr = createLidarr()
    const secondLidarr = createLidarr()

    await listArtistsShared(firstLidarr)
    await listArtistsShared(secondLidarr)

    expect(secondLidarr.listArtists).toHaveBeenCalledTimes(1)
  })

  it('rejects at once when the caller aborts while the read is in flight', async () => {
    const lidarr = { listArtists: vi.fn<ListArtists>(() => new Promise(() => undefined)) }
    const controller = new AbortController()

    const listing = listArtistsShared(lidarr, controller.signal)
    const failure = expect(listing).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()

    await failure
  })

  it('does not end the shared read when one caller aborts', async () => {
    const artists = [buildArtist()]
    const lidarr = createLidarr(artists)
    const controller = new AbortController()

    const aborted = listArtistsShared(lidarr, controller.signal)
    const failure = expect(aborted).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    const listed = await listArtistsShared(lidarr)

    await failure
    expect({ listed, reads: lidarr.listArtists.mock.calls.length }).toEqual({ listed: artists, reads: 1 })
  })

  it('wraps a Lidarr client so its artist list is shared and everything else is untouched', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([])
    const lidarr = { ...createLidarr(), lookupAlbums }

    const shared = withSharedArtistList(lidarr)
    await shared.listArtists?.()
    await shared.listArtists?.()

    expect({ reads: lidarr.listArtists.mock.calls.length, lookupAlbums: shared.lookupAlbums }).toEqual({ reads: 1, lookupAlbums })
  })

  it('leaves a Lidarr client without an artist list as it is', () => {
    const lidarr: { lookupAlbums: Mock; listArtists?: ListArtists } = { lookupAlbums: vi.fn() }

    expect(withSharedArtistList(lidarr)).not.toHaveProperty('listArtists')
  })
})
