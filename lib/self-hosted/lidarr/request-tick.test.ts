// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LidarrAddPreferences } from '@/lib/self-hosted/config'
import { openDatabase } from '@/lib/self-hosted/store/database'
import { recordTrackOutcomes, saveSnapshot } from '@/lib/self-hosted/sync/playlist-store'
import type { ReleaseRequestState, SnapshotTrack, TrackState } from '@/lib/self-hosted/sync/types'
import { SEARCH_CHECK_MS, TRANSIENT_RETRY_MS } from './advance-request'
import { createLidarrClient, type LidarrQueueItem } from './client'
import { createFakeLidarr, type FakeLidarr } from './fake-lidarr'
import { createRequests, updateRequest, type RequestChanges } from './request-store'
import { createRequestTick } from './request-tick'
import { LidarrError, type LidarrAlbum } from './types'

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`

const SAVED_AT = '2026-12-18T09:00:00.000Z'
const NOW = '2026-12-18T12:00:00.000Z'
const LATER = '2026-12-18T18:00:00.000Z'
const API_KEY = randomText('api-key')
const preferences: LidarrAddPreferences = { rootFolder: null, qualityProfile: null, metadataProfile: null }

const at = (offsetMs: number): string => new Date(Date.parse(NOW) + offsetMs).toISOString()

const buildTrack = (): SnapshotTrack => {
  const spotifyTrackId = randomText('track')
  return {
    trackKey: `spotify:track:${spotifyTrackId}`,
    spotifyTrackId,
    title: randomText('title'),
    artists: [randomText('artist')],
    album: randomText('album'),
    durationMs: Math.floor(Math.random() * 300_000) + 1000,
    isrc: randomText('isrc'),
  }
}

interface RequestRow {
  state: ReleaseRequestState
  attempts: number
  next_check_at: string
  last_error: string | null
}

describe('createRequestTick', () => {
  let database: DatabaseSync
  let releaseIds: string[]
  let lidarr: FakeLidarr

  beforeEach(() => {
    database = openDatabase(':memory:')
    releaseIds = Array.from({ length: 4 }, () => randomText('mb-album'))
    lidarr = createFakeLidarr({
      releases: releaseIds.map((foreignAlbumId) => ({
        foreignAlbumId,
        title: randomText('title'),
        artistName: randomText('artist'),
        trackCount: 10,
      })),
      now: () => NOW,
    })
  })

  afterEach(() => {
    database.close()
    vi.unstubAllGlobals()
  })

  const runTick = (client: FakeLidarr['client'] | null = lidarr.client): Promise<void> =>
    createRequestTick({ database, lidarr: client, preferences, secrets: [API_KEY], now: () => NOW })(
      new AbortController().signal,
    )

  const savePlaylist = (): string => {
    const spotifyPlaylistId = randomText('playlist')
    saveSnapshot(
      database,
      { spotifyPlaylistId, name: randomText('name'), spotifySnapshotId: randomText('snapshot'), isPublic: false, tracks: [buildTrack()] },
      SAVED_AT,
    )
    recordTrackOutcomes(database, spotifyPlaylistId, SAVED_AT, [{ position: 0, state: 'not-found', navidromeSongId: null }], SAVED_AT)
    return spotifyPlaylistId
  }

  const createRequest = (
    foreignAlbumId: string,
    changes: Partial<RequestChanges> = {},
    spotifyPlaylistIds: string[] = [savePlaylist()],
  ): number => {
    const [requestId] = spotifyPlaylistIds.map(
      (spotifyPlaylistId) =>
        createRequests(
          database,
          spotifyPlaylistId,
          [{ position: 0, foreignAlbumId, albumTitle: randomText('title'), artistName: randomText('artist'), mode: 'full-release' }],
          SAVED_AT,
        ).requestIds[0],
    )
    updateRequest(database, requestId, changes, SAVED_AT)
    return requestId
  }

  const addToLibrary = async (foreignAlbumId: string): Promise<number> => {
    const [album] = await lidarr.client.lookupAlbums(`lidarr:${foreignAlbumId}`)
    return (await lidarr.client.addAlbum(album as LidarrAlbum, { rootFolderPath: '/music', qualityProfileId: 1, metadataProfileId: 1 })).id as number
  }

  const readRequest = (id: number): RequestRow =>
    database
      .prepare('SELECT state, attempts, next_check_at, last_error FROM release_requests WHERE id = ?')
      .get(id) as unknown as RequestRow

  const readQueueItemId = (id: number): number | null =>
    (database.prepare('SELECT queue_item_id FROM release_requests WHERE id = ?').get(id) as { queue_item_id: number | null })
      .queue_item_id

  const holdWithQueue = async (queue: (albumId: number) => LidarrQueueItem[]): Promise<number> => {
    const albumId = await addToLibrary(releaseIds[0])
    const requestId = createRequest(releaseIds[0], { state: 'downloading', lidarrAlbumId: albumId, lastSearchAt: at(-60_000) })
    await runTick({ ...lidarr.client, getQueue: async () => queue(albumId) })
    return readQueueItemId(requestId) as number
  }

  const queueItem = (
    albumId: number,
    id: number,
    trackedDownloadState: string,
    added: string | null,
  ): LidarrQueueItem => ({ id, albumId, trackedDownloadState, statusMessage: randomText('message'), added })

  const readTrackStates = (spotifyPlaylistIds: string[]): TrackState[] =>
    spotifyPlaylistIds.map(
      (spotifyPlaylistId) =>
        (
          database
            .prepare('SELECT state FROM playlist_tracks WHERE spotify_playlist_id = ? AND position = 0')
            .get(spotifyPlaylistId) as { state: TrackState }
        ).state,
    )

  const downloadingElsewhere = (count: number): void => {
    releaseIds.slice(1, count + 1).forEach((foreignAlbumId) =>
      createRequest(foreignAlbumId, { state: 'downloading', nextCheckAt: LATER, lastSearchAt: SAVED_AT }),
    )
  }

  it('postpones a due queued request without starting it while three requests are downloading', async () => {
    downloadingElsewhere(3)
    const requestId = createRequest(releaseIds[0])

    await runTick()

    expect(lidarr.calls).not.toContain('searchAlbum')
    expect(readRequest(requestId)).toMatchObject({ state: 'queued', attempts: 0, next_check_at: at(SEARCH_CHECK_MS) })
  })

  it('counts a request started in the same tick towards the limit', async () => {
    downloadingElsewhere(2)
    const startedId = createRequest(releaseIds[0])
    const postponedId = createRequest(releaseIds[3])

    await runTick()

    expect([readRequest(startedId).state, readRequest(postponedId)]).toEqual([
      'searching',
      expect.objectContaining({ state: 'queued', next_check_at: at(SEARCH_CHECK_MS) }),
    ])
  })

  it('postpones every due request by five minutes with attempts unchanged when the queue cannot be read', async () => {
    const queuedId = createRequest(releaseIds[0])
    const searchingId = createRequest(releaseIds[1], { state: 'searching', attempts: 2, lastSearchAt: SAVED_AT })
    lidarr.fail('getQueue', new LidarrError('unreachable', 'Lidarr could not be reached'))

    await runTick()

    expect([readRequest(queuedId), readRequest(searchingId)]).toEqual([
      { state: 'queued', attempts: 0, next_check_at: at(TRANSIENT_RETRY_MS), last_error: 'Lidarr: Lidarr could not be reached' },
      { state: 'searching', attempts: 2, next_check_at: at(TRANSIENT_RETRY_MS), last_error: 'Lidarr: Lidarr could not be reached' },
    ])
  })

  it('starts a queued request when the queue holds a download without an album', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        Response.json({ records: [{ albumId: null, trackedDownloadState: 'importFailed', title: randomText('download') }] }),
      ),
    )
    const queueReader = createLidarrClient({ url: 'http://lidarr:8686', apiKey: API_KEY })
    const requestId = createRequest(releaseIds[0])
    createRequest(releaseIds[1], { state: 'downloading', lastSearchAt: at(-60_000) })

    await runTick({ ...lidarr.client, getQueue: queueReader.getQueue })

    expect(readRequest(requestId).state).toBe('searching')
  })

  it('keeps earlier results and postpones the rest when one request hits a transient error', async () => {
    const albumId = await addToLibrary(releaseIds[0])
    const downloadingId = createRequest(releaseIds[0], {
      state: 'downloading',
      lidarrAlbumId: albumId,
      lastSearchAt: at(-60_000),
      nextCheckAt: SAVED_AT,
    })
    const searchingId = createRequest(releaseIds[1], {
      state: 'searching',
      lidarrAlbumId: albumId,
      lidarrCommandId: 1,
      lastSearchAt: at(-60_000),
      attempts: 1,
    })
    lidarr.fail('getCommandStatus', new LidarrError('unauthorised', 'Lidarr rejected the API key', 401))

    await runTick()

    expect([readRequest(downloadingId), readRequest(searchingId)]).toEqual([
      expect.objectContaining({ state: 'downloading', next_check_at: at(SEARCH_CHECK_MS) }),
      { state: 'searching', attempts: 1, next_check_at: at(TRANSIENT_RETRY_MS), last_error: 'Lidarr: Lidarr rejected the API key' },
    ])
  })

  it('marks the tracks in both playlists unavailable when a request gives up', async () => {
    const albumId = await addToLibrary(releaseIds[0])
    const spotifyPlaylistIds = [savePlaylist(), savePlaylist()]
    createRequest(
      releaseIds[0],
      { state: 'downloading', lidarrAlbumId: albumId, attempts: 4, lastSearchAt: at(-10 * 60_000) },
      spotifyPlaylistIds,
    )

    await runTick()

    expect(readTrackStates(spotifyPlaylistIds)).toEqual(['unavailable', 'unavailable'])
  })

  it('marks the tracks unavailable when Lidarr cannot find the release', async () => {
    const spotifyPlaylistIds = [savePlaylist()]
    const requestId = createRequest(randomText('unknown-album'), {}, spotifyPlaylistIds)

    await runTick()

    expect([readRequest(requestId).state, ...readTrackStates(spotifyPlaylistIds)]).toEqual(['not-found', 'unavailable'])
  })

  it('makes no Lidarr call when no request is due', async () => {
    createRequest(releaseIds[0], { nextCheckAt: LATER })

    await runTick()

    expect(lidarr.calls).toEqual([])
  })

  it('does nothing without a Lidarr client', async () => {
    const requestId = createRequest(releaseIds[0])

    await runTick(null)

    expect(readRequest(requestId)).toMatchObject({ state: 'queued', next_check_at: SAVED_AT })
  })

  it('reads the history since the earliest last search among the due requests', async () => {
    const getHistorySince = vi.spyOn(lidarr.client, 'getHistorySince')
    createRequest(releaseIds[0], { state: 'downloading', lastSearchAt: at(-60_000) })
    createRequest(releaseIds[1], { state: 'downloading', lastSearchAt: at(-120_000) })

    await runTick()

    expect(getHistorySince).toHaveBeenCalledWith(at(-120_000), expect.any(AbortSignal))
  })

  it('skips the history read when no due request has searched', async () => {
    createRequest(releaseIds[0])

    await runTick()

    expect(lidarr.calls).not.toContain('getHistorySince')
  })

  it('ignores the last search of a request waiting to retry when reading the history', async () => {
    const getHistorySince = vi.spyOn(lidarr.client, 'getHistorySince')
    createRequest(releaseIds[0], { state: 'failed', attempts: 3, lastSearchAt: at(-72 * 3_600_000) })
    createRequest(releaseIds[1], { state: 'downloading', lastSearchAt: at(-60_000) })

    await runTick()

    expect(getHistorySince).toHaveBeenCalledWith(at(-60_000), expect.any(AbortSignal))
  })

  it('redacts secrets in a postponed request error', async () => {
    const requestId = createRequest(releaseIds[0], { state: 'downloading', lastSearchAt: at(-60_000) })
    lidarr.fail('getQueue', new LidarrError('unreachable', `Lidarr at http://lidarr.test?apikey=${API_KEY} could not be reached`))

    await runTick()

    expect(readRequest(requestId).last_error).toBe('Lidarr: Lidarr at http://lidarr.test?apikey=[redacted] could not be reached')
  })

  it('fails a request on an unexpected error with the secrets redacted and carries on with the next', async () => {
    const albumId = await addToLibrary(releaseIds[0])
    const searchingId = createRequest(releaseIds[0], {
      state: 'searching',
      lidarrAlbumId: albumId,
      lidarrCommandId: 1,
      lastSearchAt: at(-60_000),
      nextCheckAt: SAVED_AT,
    })
    const queuedId = createRequest(releaseIds[1])
    lidarr.fail('getCommandStatus', new TypeError(`Cannot read status for key ${API_KEY}`))

    await runTick()

    expect([readRequest(searchingId), readRequest(queuedId).state]).toEqual([
      { state: 'failed', attempts: 1, next_check_at: at(3_600_000), last_error: 'Cannot read status for key [redacted]' },
      'searching',
    ])
  })

  it('rethrows an abort and leaves the requests unchanged', async () => {
    const queuedId = createRequest(releaseIds[0])
    const downloadingId = createRequest(releaseIds[1], { state: 'downloading', lastSearchAt: at(-60_000) })
    lidarr.fail('getQueue', new DOMException('The Lidarr request was aborted', 'AbortError'))

    await expect(runTick()).rejects.toMatchObject({ name: 'AbortError' })
    expect([readRequest(queuedId), readRequest(downloadingId)]).toEqual([
      expect.objectContaining({ state: 'queued', next_check_at: SAVED_AT, last_error: null }),
      expect.objectContaining({ state: 'downloading', next_check_at: SAVED_AT, last_error: null }),
    ])
  })

  it('reads neither the queue nor the history when no due request is being followed', async () => {
    createRequest(releaseIds[0])
    createRequest(releaseIds[1], { state: 'failed', attempts: 1, lastSearchAt: at(-2 * 3_600_000) })

    await runTick()

    expect(lidarr.calls.filter((call) => call === 'getQueue' || call === 'getHistorySince')).toEqual([])
  })

  it('holds a request on the newest download Lidarr will not import', async () => {
    const queueItemId = await holdWithQueue((albumId) => [
      queueItem(albumId, 52, 'importFailed', at(-60_000)),
      queueItem(albumId, 51, 'importBlocked', at(-30_000)),
    ])

    expect(queueItemId).toBe(51)
  })

  it('holds a request on the download Lidarr will not import over a newer download', async () => {
    const queueItemId = await holdWithQueue((albumId) => [
      queueItem(albumId, 61, 'importFailed', at(-60_000)),
      queueItem(albumId, 62, 'downloading', at(-30_000)),
    ])

    expect(queueItemId).toBe(61)
  })

  it('takes the higher id as the newest download when Lidarr gives no added time', async () => {
    const queueItemId = await holdWithQueue((albumId) => [
      queueItem(albumId, 72, 'importFailed', null),
      queueItem(albumId, 71, 'importFailed', at(-30_000)),
    ])

    expect(queueItemId).toBe(72)
  })

  it('reads the queue but no history when only a request needing attention is due', async () => {
    createRequest(releaseIds[0], { state: 'needs-attention', lidarrAlbumId: 1, lastSearchAt: at(-5 * 3_600_000) })

    await runTick()

    expect(lidarr.calls.filter((call) => call === 'getQueue' || call === 'getHistorySince')).toEqual(['getQueue'])
  })

  it('reads the history of an importing request from an hour before it started importing', async () => {
    const getHistorySince = vi.spyOn(lidarr.client, 'getHistorySince')
    createRequest(releaseIds[0], { state: 'importing', lastSearchAt: at(-5 * 3_600_000) })

    await runTick()

    expect(getHistorySince).toHaveBeenCalledWith(at(-4 * 3_600_000), expect.any(AbortSignal))
  })

  it('leaves an artist unmonitored on later checks of a searching request', async () => {
    const albumId = await addToLibrary(releaseIds[0])
    lidarr.unmonitorArtist(albumId)
    createRequest(releaseIds[0], { state: 'searching', lidarrAlbumId: albumId, lidarrCommandId: 1, lastSearchAt: at(-60_000) })

    await runTick()

    expect(lidarr.calls.filter((call) => call === 'setArtistMonitored')).toHaveLength(0)
  })

  const withHookOnLookup = (hook: () => void, failure?: Error): FakeLidarr['client'] => ({
    ...lidarr.client,
    lookupAlbums: async (term, signal) => {
      hook()
      if (failure !== undefined) throw failure
      return lidarr.client.lookupAlbums(term, signal)
    },
  })

  const requestFromAnotherPlaylist = (foreignAlbumId: string, spotifyPlaylistId: string): void => {
    createRequests(
      database,
      spotifyPlaylistId,
      [{ position: 0, foreignAlbumId, albumTitle: randomText('title'), artistName: randomText('artist'), mode: 'full-release' }],
      NOW,
    )
  }

  it('does not overwrite a request reset by a new request while the tick was deciding', async () => {
    const otherPlaylistId = savePlaylist()
    const requestId = createRequest(releaseIds[0], { state: 'failed', attempts: 1, lastSearchAt: at(-2 * 3_600_000) })

    await runTick(withHookOnLookup(() => requestFromAnotherPlaylist(releaseIds[0], otherPlaylistId)))

    expect(readRequest(requestId)).toMatchObject({ state: 'queued', attempts: 0 })
  })

  it('does not mark tracks linked after the read unavailable when the request gives up', async () => {
    const otherPlaylistId = savePlaylist()
    createRequest(releaseIds[0], { state: 'failed', attempts: 4, lastSearchAt: at(-72 * 3_600_000) })

    await runTick(
      withHookOnLookup(
        () => requestFromAnotherPlaylist(releaseIds[0], otherPlaylistId),
        new LidarrError('bad-response', 'Lidarr responded with status 500', 500),
      ),
    )

    expect(readTrackStates([otherPlaylistId])).toEqual(['wanted'])
  })
})
