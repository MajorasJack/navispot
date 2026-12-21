// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { LidarrAddPreferences } from '@/lib/self-hosted/config'
import { openDatabase } from '@/lib/self-hosted/store/database'
import { recordTrackOutcomes, saveSnapshot } from '@/lib/self-hosted/sync/playlist-store'
import type { ReleaseRequestState, TrackState } from '@/lib/self-hosted/sync/types'
import { NO_GRAB_GRACE_MS, RETRY_DELAYS_MS } from './advance-request'
import { createFakeLidarr, type FakeLidarr } from './fake-lidarr'
import { createRequests } from './request-store'
import { createRequestTick } from './request-tick'

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`

const START = '2026-12-18T12:00:00.000Z'
const preferences: LidarrAddPreferences = { rootFolder: null, qualityProfile: null, metadataProfile: null }

interface RequestRow {
  state: ReleaseRequestState
  attempts: number
  next_check_at: string
  last_error: string | null
  queue_item_id: number | null
  attention_reason: string | null
}

describe('release request lifecycle against a fake Lidarr', () => {
  let database: DatabaseSync
  let lidarr: FakeLidarr
  let currentTime: string
  let foreignAlbumId: string
  let spotifyPlaylistId: string
  let requestId: number

  const advanceBy = (durationMs: number): void => {
    currentTime = new Date(Date.parse(currentTime) + durationMs).toISOString()
  }

  const readRequest = (): RequestRow =>
    database
      .prepare('SELECT state, attempts, next_check_at, last_error, queue_item_id, attention_reason FROM release_requests WHERE id = ?')
      .get(requestId) as unknown as RequestRow

  const readTrackState = (): TrackState =>
    (database.prepare('SELECT state FROM playlist_tracks WHERE spotify_playlist_id = ?').get(spotifyPlaylistId) as { state: TrackState })
      .state

  const runTick = async (): Promise<ReleaseRequestState> => {
    await createRequestTick({ database, lidarr: lidarr.client, preferences, secrets: [], now: () => currentTime })(
      new AbortController().signal,
    )
    return readRequest().state
  }

  const advanceToNextCheck = (): void => {
    currentTime = readRequest().next_check_at
  }

  const albumId = (): number => lidarr.albumIdOf(foreignAlbumId) as number

  beforeEach(() => {
    database = openDatabase(':memory:')
    currentTime = START
    foreignAlbumId = randomText('mb-album')
    spotifyPlaylistId = randomText('playlist')
    lidarr = createFakeLidarr({
      releases: [{ foreignAlbumId, title: randomText('title'), artistName: randomText('artist'), trackCount: 12 }],
      now: () => currentTime,
    })
    saveSnapshot(
      database,
      {
        spotifyPlaylistId,
        name: randomText('name'),
        spotifySnapshotId: randomText('snapshot'),
        isPublic: false,
        tracks: [
          {
            trackKey: randomText('key'),
            spotifyTrackId: randomText('track'),
            title: randomText('title'),
            artists: [randomText('artist')],
            album: randomText('album'),
            durationMs: 200_000,
            isrc: randomText('isrc'),
          },
        ],
      },
      START,
    )
    recordTrackOutcomes(database, spotifyPlaylistId, START, [{ position: 0, state: 'not-found', navidromeSongId: null }], START)
    requestId = createRequests(
      database,
      spotifyPlaylistId,
      [{ position: 0, foreignAlbumId, albumTitle: randomText('title'), artistName: randomText('artist'), mode: 'full-release' }],
      START,
    ).requestIds[0]
  })

  afterEach(() => {
    database.close()
  })

  const searchAndGrab = async (): Promise<ReleaseRequestState[]> => {
    const searchState = await runTick()
    advanceBy(30_000)
    lidarr.completeSearch(albumId(), { ran: true, grabbed: true })
    advanceToNextCheck()
    return [searchState, await runTick()]
  }

  const importDownload = async (): Promise<ReleaseRequestState[]> => {
    advanceBy(60_000)
    lidarr.finishDownload(albumId())
    advanceToNextCheck()
    const importState = await runTick()
    advanceBy(60_000)
    lidarr.importAlbum(albumId())
    advanceToNextCheck()
    return [importState, await runTick()]
  }

  const newestQueueItemId = async (): Promise<number> =>
    Math.max(...(await lidarr.client.getQueue()).filter((item) => item.albumId === albumId()).map(({ id }) => id))

  const holdDownload = async (reason: string): Promise<ReleaseRequestState> => {
    advanceBy(60_000)
    lidarr.failImport(albumId(), reason)
    advanceToNextCheck()
    return runTick()
  }

  it('follows a release from add through search, grab and import into the library', async () => {
    const states = [...(await searchAndGrab()), ...(await importDownload())]

    expect(states).toEqual(['searching', 'downloading', 'importing', 'in-library'])
  })

  it('retries a search that grabs nothing after each delay and then gives up', async () => {
    const retryDelays: number[] = []
    for (let failure = 0; failure <= RETRY_DELAYS_MS.length; failure++) {
      await runTick()
      lidarr.completeSearch(albumId(), { ran: true, grabbed: false })
      advanceBy(NO_GRAB_GRACE_MS)
      const failedAt = currentTime
      if ((await runTick()) === 'failed') retryDelays.push(Date.parse(readRequest().next_check_at) - Date.parse(failedAt))
      advanceToNextCheck()
    }

    expect([retryDelays, readRequest().state, readRequest().attempts, readTrackState()]).toEqual([
      RETRY_DELAYS_MS,
      'gave-up',
      5,
      'unavailable',
    ])
  })

  it('fails a search that never runs', async () => {
    await runTick()
    lidarr.completeSearch(albumId(), { ran: false, grabbed: false })
    advanceToNextCheck()

    await runTick()

    expect(readRequest()).toMatchObject({ state: 'failed', attempts: 1, last_error: "Lidarr's search did not run" })
  })

  it('retries a failed download and then imports the release', async () => {
    await searchAndGrab()
    advanceBy(60_000)
    lidarr.failDownload(albumId(), 'Connection reset by peer')
    advanceToNextCheck()
    const failedState = await runTick()
    advanceToNextCheck()

    const states = [failedState, ...(await searchAndGrab()), ...(await importDownload())]

    expect(states).toEqual(['failed', 'searching', 'downloading', 'importing', 'in-library'])
  })

  it('still reaches the library when Lidarr forgets the search command', async () => {
    await runTick()
    advanceBy(30_000)
    lidarr.completeSearch(albumId(), { ran: true, grabbed: true })
    lidarr.forgetCommands()
    advanceToNextCheck()
    const downloadingState = await runTick()

    const states = [downloadingState, ...(await importDownload())]

    expect(states).toEqual(['downloading', 'importing', 'in-library'])
  })

  it('holds a download Lidarr will not import for the user without searching again', async () => {
    await searchAndGrab()
    const { attempts } = readRequest()
    const reason = randomText('reason')

    await holdDownload(reason)

    expect([readRequest(), lidarr.calls.filter((call) => call === 'searchAlbum').length]).toEqual([
      expect.objectContaining({ state: 'needs-attention', attempts, queue_item_id: await newestQueueItemId(), attention_reason: reason }),
      1,
    ])
  })

  it('moves a held download to the library once its album has every file', async () => {
    await searchAndGrab()
    await holdDownload(randomText('reason'))
    lidarr.importAlbum(albumId())
    advanceToNextCheck()

    await runTick()

    expect(readRequest()).toMatchObject({ state: 'in-library', queue_item_id: null, attention_reason: null })
  })

  it('retries a held download that leaves the queue without files', async () => {
    await searchAndGrab()
    await holdDownload(randomText('reason'))
    await lidarr.client.removeQueueItem(await newestQueueItemId())
    advanceToNextCheck()
    const failedAt = currentTime

    await runTick()

    expect(readRequest()).toMatchObject({
      state: 'failed',
      attempts: 1,
      next_check_at: new Date(Date.parse(failedAt) + RETRY_DELAYS_MS[0]).toISOString(),
      queue_item_id: null,
      attention_reason: null,
    })
  })

  it('follows the newest download Lidarr will not import while the request is held', async () => {
    await searchAndGrab()
    await holdDownload(randomText('reason'))
    advanceBy(60_000)
    lidarr.grabAgain(albumId())
    const reason = randomText('reason')

    await holdDownload(reason)

    expect(readRequest()).toMatchObject({
      state: 'needs-attention',
      queue_item_id: await newestQueueItemId(),
      attention_reason: reason,
    })
  })
})
