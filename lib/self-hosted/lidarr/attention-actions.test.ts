// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { LidarrAddPreferences } from '@/lib/self-hosted/config'
import { openDatabase } from '@/lib/self-hosted/store/database'
import { recordTrackOutcomes, saveSnapshot } from '@/lib/self-hosted/sync/playlist-store'
import type { ReleaseRequestState, TrackState } from '@/lib/self-hosted/sync/types'
import { RETRY_DELAYS_MS, TRANSIENT_RETRY_MS } from './advance-request'
import { stopRequest, tryDifferentDownload } from './attention-actions'
import type { LidarrClient } from './client'
import { createFakeLidarr, type FakeLidarr } from './fake-lidarr'
import { createRequests, updateRequest } from './request-store'
import { createRequestTick } from './request-tick'
import { LidarrError, type LidarrErrorKind } from './types'

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`

const START = '2026-12-18T12:00:00.000Z'
const API_KEY = randomText('api-key')
const preferences: LidarrAddPreferences = { rootFolder: null, qualityProfile: null, metadataProfile: null }

interface RequestRow {
  state: ReleaseRequestState
  attempts: number
  last_error: string | null
  queue_item_id: number | null
  attention_reason: string | null
}

describe('attention actions', () => {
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
      .prepare('SELECT state, attempts, last_error, queue_item_id, attention_reason FROM release_requests WHERE id = ?')
      .get(requestId) as unknown as RequestRow

  const readTrackState = (): TrackState =>
    (database.prepare('SELECT state FROM playlist_tracks WHERE spotify_playlist_id = ?').get(spotifyPlaylistId) as { state: TrackState })
      .state

  const runTick = async (): Promise<void> => {
    await createRequestTick({ database, lidarr: lidarr.client, preferences, secrets: [API_KEY], now: () => currentTime })(
      new AbortController().signal,
    )
  }

  const readNextCheckAt = (): string =>
    (database.prepare('SELECT next_check_at FROM release_requests WHERE id = ?').get(requestId) as { next_check_at: string })
      .next_check_at

  const advanceToNextCheck = (): void => {
    currentTime = readNextCheckAt()
  }

  const albumId = (): number => lidarr.albumIdOf(foreignAlbumId) as number

  const holdDownload = async (): Promise<void> => {
    await runTick()
    advanceBy(30_000)
    lidarr.completeSearch(albumId(), { ran: true, grabbed: true })
    advanceToNextCheck()
    await runTick()
    advanceBy(60_000)
    lidarr.failImport(albumId(), randomText('reason'))
    advanceToNextCheck()
    await runTick()
  }

  const tryAgain = (client: LidarrClient = lidarr.client, id: number = requestId): ReturnType<typeof tryDifferentDownload> =>
    tryDifferentDownload(database, client, preferences, id, currentTime, new AbortController().signal, [API_KEY])

  beforeEach(async () => {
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
            durationMs: Math.floor(Math.random() * 300_000) + 1000,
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
    await holdDownload()
    lidarr.calls.length = 0
  })

  afterEach(() => {
    database.close()
  })

  describe('tryDifferentDownload', () => {
    it('removes the held download before searching again', async () => {
      await tryAgain()

      expect(lidarr.calls.filter((call) => call === 'removeQueueItem' || call === 'searchAlbum')).toEqual([
        'removeQueueItem',
        'searchAlbum',
      ])
    })

    it('moves the request to searching without its attention details', async () => {
      const result = await tryAgain()

      expect(result).toEqual({ ok: true })
      expect(readRequest()).toMatchObject({ state: 'searching', last_error: null, queue_item_id: null, attention_reason: null })
    })

    it('counts one attempt', async () => {
      const { attempts } = readRequest()

      await tryAgain()

      expect(readRequest().attempts).toBe(attempts + 1)
    })

    it('searches again at the retry limit without giving up', async () => {
      database.prepare('UPDATE release_requests SET attempts = ? WHERE id = ?').run(RETRY_DELAYS_MS.length, requestId)

      await tryAgain()

      expect(readRequest()).toMatchObject({ state: 'searching', attempts: RETRY_DELAYS_MS.length + 1 })
    })

    it('changes nothing and answers 502 when the delete fails', async () => {
      const message = randomText('delete failed')
      lidarr.fail('removeQueueItem', new LidarrError('bad-response', message, 500))
      const before = readRequest()

      const result = await tryAgain()

      expect(result).toEqual({ ok: false, status: 502, error: message })
      expect(readRequest()).toEqual(before)
      expect(lidarr.calls).not.toContain('searchAlbum')
    })

    it.each<LidarrErrorKind>(['bad-response', 'unreachable'])(
      'fails the attempt with the error when the search fails with %s',
      async (kind) => {
        const message = randomText('search failed')
        lidarr.fail('searchAlbum', new LidarrError(kind, message))
        const { attempts } = readRequest()

        const result = await tryAgain()

        expect(result).toEqual({ ok: false, status: 502, error: message })
        expect(readRequest()).toEqual({
          state: 'failed',
          attempts: attempts + 1,
          last_error: message,
          queue_item_id: null,
          attention_reason: null,
        })
      },
    )

    it('schedules the retry after the delay for the attempt when the search fails', async () => {
      lidarr.fail('searchAlbum', new LidarrError('bad-response', randomText('search failed')))
      const { attempts } = readRequest()

      await tryAgain()

      expect(readNextCheckAt()).toBe(new Date(Date.parse(currentTime) + RETRY_DELAYS_MS[attempts]).toISOString())
    })

    it('fails without giving up at the retry limit when the search fails', async () => {
      database.prepare('UPDATE release_requests SET attempts = ? WHERE id = ?').run(RETRY_DELAYS_MS.length, requestId)
      lidarr.fail('searchAlbum', new LidarrError('bad-response', randomText('search failed')))

      await tryAgain()

      expect({ state: readRequest().state, nextCheckAt: readNextCheckAt() }).toEqual({
        state: 'failed',
        nextCheckAt: new Date(Date.parse(currentTime) + TRANSIENT_RETRY_MS).toISOString(),
      })
    })

    it('lets the next tick retry a failed search without counting a second attempt', async () => {
      lidarr.fail('searchAlbum', new LidarrError('bad-response', randomText('search failed')))
      const { attempts } = readRequest()
      await tryAgain()
      lidarr.recover('searchAlbum')
      advanceToNextCheck()

      await runTick()

      expect(readRequest()).toMatchObject({ state: 'searching', attempts: attempts + 1 })
    })

    it('fails the attempt when Lidarr no longer finds the release', async () => {
      const result = await tryAgain({ ...lidarr.client, lookupAlbums: async () => [] })

      expect(result).toEqual({ ok: false, status: 502, error: 'Lidarr could not find this release' })
      expect(readRequest().state).toBe('failed')
    })

    it('fails the attempt without giving up when adding the artist would clash with another', async () => {
      const artistName = randomText('artist')
      const clashingClient: LidarrClient = {
        ...lidarr.client,
        lookupAlbums: async () => [
          {
            title: randomText('title'),
            foreignAlbumId,
            albumType: 'Album',
            monitored: false,
            artist: { artistName, foreignArtistId: randomText('new-artist') },
          },
        ],
        listArtists: async () => [{ id: 1, artistName, foreignArtistId: randomText('library-artist') }],
      }

      const result = await tryAgain(clashingClient)

      expect({ result, state: readRequest().state }).toEqual({
        result: { ok: false, status: 502, error: expect.stringContaining(artistName) },
        state: 'failed',
      })
    })

    it('redacts secrets from the stored and returned search error', async () => {
      lidarr.fail('searchAlbum', new LidarrError('bad-response', `rejected ${API_KEY}`))

      const result = await tryAgain()

      expect({ result, lastError: readRequest().last_error }).toEqual({
        result: { ok: false, status: 502, error: 'rejected [redacted]' },
        lastError: 'rejected [redacted]',
      })
    })

    it('redacts secrets from the returned delete error', async () => {
      lidarr.fail('removeQueueItem', new LidarrError('bad-response', `refused ${API_KEY}`, 500))

      const result = await tryAgain()

      expect(result).toEqual({ ok: false, status: 502, error: 'refused [redacted]' })
    })

    it('answers 409 when the request has no stored download', async () => {
      database.prepare('UPDATE release_requests SET queue_item_id = NULL WHERE id = ?').run(requestId)

      const result = await tryAgain()

      expect(result).toEqual({ ok: false, status: 409, error: 'There is no download to remove' })
      expect(lidarr.calls).toEqual([])
    })

    it('answers 409 for a second press after the search failed', async () => {
      lidarr.fail('searchAlbum', new LidarrError('bad-response', randomText('search failed')))
      await tryAgain()
      lidarr.recover('searchAlbum')
      lidarr.calls.length = 0

      const result = await tryAgain()

      expect(result).toEqual({ ok: false, status: 409, error: 'Only a request that needs attention can try a different download' })
      expect(lidarr.calls).toEqual([])
    })

    it.each<ReleaseRequestState>(['searching', 'failed', 'gave-up'])('answers 409 for a %s request', async (state) => {
      database.prepare('UPDATE release_requests SET state = ? WHERE id = ?').run(state, requestId)

      const result = await tryAgain()

      expect(result).toEqual({ ok: false, status: 409, error: 'Only a request that needs attention can try a different download' })
      expect(lidarr.calls).toEqual([])
    })

    it('answers 404 for an unknown request', async () => {
      const result = await tryAgain(lidarr.client, requestId + Math.floor(Math.random() * 1000) + 1)

      expect(result).toEqual({ ok: false, status: 404, error: 'Request not found' })
    })

    it('answers 409 and keeps the change made by a tick running at the same time', async () => {
      const racingClient: LidarrClient = {
        ...lidarr.client,
        removeQueueItem: async (queueItemId, signal) => {
          await lidarr.client.removeQueueItem(queueItemId, signal)
          updateRequest(database, requestId, { state: 'failed', attempts: readRequest().attempts + 1 }, currentTime)
        },
      }

      const result = await tryAgain(racingClient)

      expect(result).toEqual({ ok: false, status: 409, error: 'The request changed meanwhile; refresh and try again' })
      expect(readRequest().state).toBe('failed')
    })
  })

  describe('stopRequest', () => {
    it('gives up a request that needs attention and makes its songs unavailable', () => {
      const stopped = stopRequest(database, requestId, currentTime)

      expect(stopped).toBe(true)
      expect(readRequest()).toMatchObject({ state: 'gave-up', queue_item_id: null, attention_reason: null })
      expect(readTrackState()).toBe('unavailable')
    })

    it.each<ReleaseRequestState>(['searching', 'failed', 'in-library'])('refuses a %s request and changes nothing', (state) => {
      database.prepare('UPDATE release_requests SET state = ? WHERE id = ?').run(state, requestId)
      const before = readRequest()

      const stopped = stopRequest(database, requestId, currentTime)

      expect({ stopped, request: readRequest(), track: readTrackState() }).toEqual({ stopped: false, request: before, track: 'wanted' })
    })

    it('refuses an unknown request', () => {
      expect(stopRequest(database, requestId + Math.floor(Math.random() * 1000) + 1, currentTime)).toBe(false)
    })
  })
})
