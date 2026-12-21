import { describe, expect, it, vi } from 'vitest'
import {
  advanceRequest,
  attentionActionsFor,
  failedChanges,
  historyWindowStart,
  IMPORT_TIMEOUT_MS,
  NO_GRAB_GRACE_MS,
  RETRY_DELAYS_MS,
  SEARCH_CHECK_MS,
  SEARCH_UNVERIFIED_TIMEOUT_MS,
  startChanges,
  STATUS_CHECK_MS,
  type LidarrSnapshot,
} from './advance-request'
import type { LidarrClient, LidarrCommandStatus, LidarrHistoryEvent, LidarrQueueItem } from './client'
import type { StoredRequest } from './request-store'
import { LidarrError, type LidarrAlbum } from './types'

const NOW = '2026-12-18T12:00:00.000Z'
const ALBUM_ID = 42
const QUEUE_ITEM_ID = 314
const HOUR_MS = 3_600_000

const at = (offsetMs: number): string => new Date(Date.parse(NOW) + offsetMs).toISOString()

const SEARCHED_AT = at(-5 * 60_000)
const BASELINE = at(-3 * 24 * HOUR_MS)

const buildRequest = (overrides: Partial<StoredRequest> = {}): StoredRequest => ({
  id: 7,
  foreignAlbumId: 'mb-album',
  albumTitle: 'Discovery',
  artistName: 'Daft Punk',
  mode: 'full-release',
  state: 'searching',
  lidarrAlbumId: ALBUM_ID,
  lidarrArtistId: 9,
  lidarrCommandId: 501,
  searchBaseline: BASELINE,
  attempts: 1,
  lastSearchAt: SEARCHED_AT,
  nextCheckAt: NOW,
  lastError: 'Lidarr found no release to download',
  stateChangedAt: SEARCHED_AT,
  createdAt: at(-4 * 24 * HOUR_MS),
  queueItemId: null,
  attentionReason: null,
  ...overrides,
})

const buildAlbum = (overrides: Partial<LidarrAlbum> = {}): LidarrAlbum => ({
  id: ALBUM_ID,
  artistId: 9,
  title: 'Discovery',
  foreignAlbumId: 'mb-album',
  albumType: 'Album',
  monitored: true,
  lastSearchTime: at(-4 * 60_000),
  statistics: { trackFileCount: 3, trackCount: 14, percentOfTracks: 21 },
  artist: { artistName: 'Daft Punk', foreignArtistId: 'mb-artist' },
  ...overrides,
})

const completeAlbum = (): LidarrAlbum =>
  buildAlbum({ statistics: { trackFileCount: 14, trackCount: 14, percentOfTracks: 100 } })

const event = (eventType: string, offsetMs: number, message: string | null = null): LidarrHistoryEvent => ({
  albumId: ALBUM_ID,
  eventType,
  date: at(offsetMs),
  message,
})

const queued = (
  trackedDownloadState: string,
  statusMessage: string | null = null,
  id = QUEUE_ITEM_ID,
): LidarrQueueItem => ({
  id,
  albumId: ALBUM_ID,
  trackedDownloadState,
  statusMessage,
  added: at(-10 * 60_000),
})

interface Scenario {
  album?: LidarrAlbum | Error | DOMException
  status?: LidarrCommandStatus | null
  queue?: LidarrQueueItem[]
  history?: LidarrHistoryEvent[]
  monitorArtist?: Error
}

const buildSnapshot = (queue: LidarrQueueItem[], history: LidarrHistoryEvent[]): LidarrSnapshot => ({
  queueByAlbum: new Map(queue.map((item) => [item.albumId, item])),
  historyByAlbum: new Map(history.length > 0 ? [[ALBUM_ID, history]] : []),
})

const buildClient = ({ album = buildAlbum(), status = 'completed', monitorArtist }: Scenario): LidarrClient =>
  ({
    getAlbum: vi.fn(async (): Promise<LidarrAlbum> => {
      if (!('foreignAlbumId' in album)) throw album
      return album
    }),
    getCommandStatus: vi.fn(async (): Promise<LidarrCommandStatus | null> => status),
    setArtistMonitored: vi.fn(async (): Promise<void> => {
      if (monitorArtist !== undefined) throw monitorArtist
    }),
  }) as unknown as LidarrClient

const advanceWith = (client: LidarrClient, request: StoredRequest, scenario: Scenario = {}) =>
  advanceRequest(
    client,
    request,
    buildSnapshot(scenario.queue ?? [], scenario.history ?? []),
    NOW,
    new AbortController().signal,
  )

const advance = (request: StoredRequest, scenario: Scenario = {}) => advanceWith(buildClient(scenario), request, scenario)

const unmonitoredArtistAlbum = (): LidarrAlbum =>
  buildAlbum({ artist: { artistName: 'Daft Punk', foreignArtistId: 'mb-artist', monitored: false } })

const downloading = (overrides: Partial<StoredRequest> = {}): StoredRequest =>
  buildRequest({ state: 'downloading', ...overrides })

const importing = (overrides: Partial<StoredRequest> = {}): StoredRequest =>
  buildRequest({ state: 'importing', ...overrides })

const needingAttention = (overrides: Partial<StoredRequest> = {}): StoredRequest =>
  buildRequest({
    state: 'needs-attention',
    lastError: null,
    queueItemId: QUEUE_ITEM_ID,
    attentionReason: 'No files found are eligible for import',
    ...overrides,
  })

describe('failedChanges', () => {
  it.each([
    [0, HOUR_MS],
    [1, 6 * HOUR_MS],
    [2, 24 * HOUR_MS],
    [3, 72 * HOUR_MS],
  ])('schedules the retry after %i attempts %i ms later', (attempts, delayMs) => {
    expect(failedChanges(buildRequest({ attempts }), 'The download failed', NOW)).toMatchObject({
      state: 'failed',
      attempts: attempts + 1,
      nextCheckAt: at(delayMs),
      lastError: 'The download failed',
    })
  })

  it('gives up after the fourth retry', () => {
    expect(failedChanges(buildRequest({ attempts: 4 }), 'The download failed', NOW)).toMatchObject({
      state: 'gave-up',
      attempts: 5,
      lastError: 'The download failed',
    })
  })

  it('keeps the Lidarr ids and search details', () => {
    expect(failedChanges(buildRequest(), 'The download failed', NOW)).toMatchObject({
      lidarrAlbumId: ALBUM_ID,
      lidarrArtistId: 9,
      lidarrCommandId: 501,
      searchBaseline: BASELINE,
      lastSearchAt: SEARCHED_AT,
    })
  })
})

describe('startChanges', () => {
  const queuedRequest = buildRequest({
    state: 'queued',
    attempts: 0,
    lidarrAlbumId: null,
    lidarrArtistId: null,
    lidarrCommandId: null,
    searchBaseline: null,
    lastSearchAt: null,
    lastError: null,
  })

  it('records a release Lidarr already holds as in the library', () => {
    expect(startChanges(queuedRequest, { kind: 'in-library', lidarrAlbumId: ALBUM_ID, lidarrArtistId: 9 }, NOW)).toMatchObject({
      state: 'in-library',
      lidarrAlbumId: ALBUM_ID,
      lidarrArtistId: 9,
      lastError: null,
    })
  })

  it('records a started search with its command, baseline and next check', () => {
    expect(
      startChanges(
        queuedRequest,
        { kind: 'searching', lidarrAlbumId: ALBUM_ID, lidarrArtistId: 9, commandId: 501, searchBaseline: BASELINE },
        NOW,
      ),
    ).toEqual({
      state: 'searching',
      lidarrAlbumId: ALBUM_ID,
      lidarrArtistId: 9,
      lidarrCommandId: 501,
      searchBaseline: BASELINE,
      attempts: 0,
      lastSearchAt: NOW,
      nextCheckAt: at(SEARCH_CHECK_MS),
      lastError: null,
      queueItemId: null,
      attentionReason: null,
    })
  })

  it('records a release Lidarr cannot find as not found', () => {
    expect(startChanges(queuedRequest, { kind: 'not-found', message: 'Lidarr could not find this release' }, NOW)).toMatchObject({
      state: 'not-found',
      lastError: 'Lidarr could not find this release',
    })
  })

  it('counts a failed start as an attempt', () => {
    expect(startChanges(queuedRequest, { kind: 'failed', message: 'Lidarr has no root folder' }, NOW)).toMatchObject({
      state: 'failed',
      attempts: 1,
      nextCheckAt: at(HOUR_MS),
      lastError: 'Lidarr has no root folder',
    })
  })

  it('gives up at once on a blocked start without scheduling a retry', () => {
    const message = `Lidarr already has a different artist called "${Math.random().toString(36).slice(2)}"`

    expect(startChanges(queuedRequest, { kind: 'blocked', message }, NOW)).toMatchObject({
      state: 'gave-up',
      attempts: 1,
      nextCheckAt: NOW,
      lastError: message,
    })
  })
})

describe('advanceRequest', () => {
  describe('while searching', () => {
    it('moves to the library once the album has all its files', async () => {
      await expect(advance(buildRequest(), { album: completeAlbum(), status: 'started' })).resolves.toMatchObject({
        state: 'in-library',
        lastError: null,
      })
    })

    it.each<LidarrCommandStatus>(['queued', 'started'])('rechecks soon while the command is %s', async (status) => {
      await expect(advance(buildRequest(), { status })).resolves.toMatchObject({
        state: 'searching',
        nextCheckAt: at(SEARCH_CHECK_MS),
        attempts: 1,
      })
    })

    it("fails when Lidarr's search failed", async () => {
      await expect(advance(buildRequest(), { status: 'failed' })).resolves.toMatchObject({
        state: 'failed',
        attempts: 2,
        lastError: "Lidarr's search failed",
      })
    })

    it('fails when the command completed but the search time did not change', async () => {
      await expect(
        advance(buildRequest(), { status: 'completed', album: buildAlbum({ lastSearchTime: BASELINE }) }),
      ).resolves.toMatchObject({ state: 'failed', lastError: "Lidarr's search did not run" })
    })

    it('fails when the command completed but the album was never searched', async () => {
      await expect(
        advance(buildRequest({ searchBaseline: null }), { status: 'completed', album: buildAlbum({ lastSearchTime: null }) }),
      ).resolves.toMatchObject({ state: 'failed', lastError: "Lidarr's search did not run" })
    })

    it('treats a forgotten command with a changed search time as having run', async () => {
      await expect(
        advance(buildRequest(), { status: null, queue: [queued('downloading')] }),
      ).resolves.toMatchObject({ state: 'downloading', nextCheckAt: at(STATUS_CHECK_MS) })
    })

    it('rechecks a forgotten command with an unchanged search time before the timeout', async () => {
      await expect(
        advance(buildRequest(), { status: null, album: buildAlbum({ lastSearchTime: BASELINE }) }),
      ).resolves.toMatchObject({ state: 'searching', nextCheckAt: at(SEARCH_CHECK_MS) })
    })

    it('fails a forgotten command with an unchanged search time after the timeout', async () => {
      await expect(
        advance(buildRequest({ lastSearchAt: at(-SEARCH_UNVERIFIED_TIMEOUT_MS) }), {
          status: null,
          album: buildAlbum({ lastSearchTime: BASELINE }),
        }),
      ).resolves.toMatchObject({ state: 'failed', lastError: "Lidarr's search did not run" })
    })

    it('applies the outcome rule once the search ran', async () => {
      await expect(
        advance(buildRequest(), { status: 'completed', history: [event('grabbed', -60_000)] }),
      ).resolves.toMatchObject({ state: 'importing', nextCheckAt: at(STATUS_CHECK_MS) })
    })

    it('rechecks soon while it is still searching within the grace period', async () => {
      await expect(
        advance(buildRequest({ lastSearchAt: at(-NO_GRAB_GRACE_MS + 1) }), { status: 'completed' }),
      ).resolves.toMatchObject({ state: 'searching', nextCheckAt: at(SEARCH_CHECK_MS) })
    })
  })

  describe('while downloading', () => {
    it('moves to the library once the album has all its files', async () => {
      await expect(advance(downloading(), { album: completeAlbum(), queue: [queued('downloading')] })).resolves.toMatchObject({
        state: 'in-library',
        lastError: null,
      })
    })

    it('holds a download Lidarr will not import for the user without counting an attempt', async () => {
      await expect(
        advance(downloading(), { queue: [queued('importFailed', 'No files found are eligible for import')] }),
      ).resolves.toEqual({
        state: 'needs-attention',
        lidarrAlbumId: ALBUM_ID,
        lidarrArtistId: 9,
        lidarrCommandId: 501,
        searchBaseline: BASELINE,
        attempts: 1,
        lastSearchAt: SEARCHED_AT,
        nextCheckAt: at(STATUS_CHECK_MS),
        lastError: null,
        queueItemId: QUEUE_ITEM_ID,
        attentionReason: 'No files found are eligible for import',
      })
    })

    it('gives the default reason when the import is blocked without a message', async () => {
      await expect(advance(downloading(), { queue: [queued('importBlocked')] })).resolves.toMatchObject({
        state: 'needs-attention',
        attentionReason: 'Lidarr downloaded the release but could not import it',
      })
    })

    it('stays downloading while the release is in the queue', async () => {
      await expect(advance(downloading(), { queue: [queued('downloading')] })).resolves.toMatchObject({
        state: 'downloading',
        nextCheckAt: at(STATUS_CHECK_MS),
        attempts: 1,
      })
    })

    it('fails with the history message when the download failed', async () => {
      await expect(
        advance(downloading(), { history: [event('downloadFailed', -60_000, 'Connection reset')] }),
      ).resolves.toMatchObject({ state: 'failed', lastError: 'Connection reset' })
    })

    it('fails with the default message when the download failed without a message', async () => {
      await expect(advance(downloading(), { history: [event('downloadFailed', -60_000)] })).resolves.toMatchObject({
        state: 'failed',
        lastError: 'The download failed',
      })
    })

    it('fails when Lidarr imported only part of the release', async () => {
      await expect(advance(downloading(), { history: [event('albumImportIncomplete', -60_000)] })).resolves.toMatchObject({
        state: 'failed',
        lastError: 'Lidarr imported only part of the release',
      })
    })

    it.each(['downloadImported', 'trackFileImported', 'grabbed'])('moves to importing after %s', async (eventType) => {
      await expect(advance(downloading(), { history: [event(eventType, -60_000)] })).resolves.toMatchObject({
        state: 'importing',
        nextCheckAt: at(STATUS_CHECK_MS),
      })
    })

    it('decides by the latest relevant event', async () => {
      await expect(
        advance(downloading(), {
          history: [event('downloadImported', -60_000), event('downloadFailed', -120_000), event('trackFileRetagged', -1_000)],
        }),
      ).resolves.toMatchObject({ state: 'importing' })
    })

    it('ignores events dated before the latest search', async () => {
      await expect(
        advance(downloading(), { history: [event('downloadImported', -6 * 60_000)] }),
      ).resolves.toMatchObject({ state: 'failed', lastError: 'Lidarr found no release to download' })
    })

    it('rechecks soon with no events within the grace period', async () => {
      await expect(advance(downloading({ lastSearchAt: at(-60_000) }))).resolves.toMatchObject({
        state: 'downloading',
        nextCheckAt: at(SEARCH_CHECK_MS),
      })
    })

    it('fails with no events after the grace period', async () => {
      await expect(advance(downloading())).resolves.toMatchObject({
        state: 'failed',
        lastError: 'Lidarr found no release to download',
      })
    })
  })

  describe('while importing', () => {
    it('moves to the library once the album has all its files', async () => {
      await expect(advance(importing(), { album: completeAlbum() })).resolves.toMatchObject({
        state: 'in-library',
        lastError: null,
      })
    })

    it('holds a download Lidarr will not import for the user', async () => {
      await expect(
        advance(importing(), { queue: [queued('importFailed', 'Album match is not close enough')] }),
      ).resolves.toMatchObject({
        state: 'needs-attention',
        attempts: 1,
        queueItemId: QUEUE_ITEM_ID,
        attentionReason: 'Album match is not close enough',
      })
    })

    it('fails with the history message when the import was incomplete', async () => {
      await expect(
        advance(importing(), { history: [event('albumImportIncomplete', -60_000, 'Missing tracks 3 and 9')] }),
      ).resolves.toMatchObject({ state: 'failed', lastError: 'Missing tracks 3 and 9' })
    })

    it('fails when the import takes longer than the timeout', async () => {
      await expect(advance(importing({ stateChangedAt: at(-IMPORT_TIMEOUT_MS - 1) }))).resolves.toMatchObject({
        state: 'failed',
        lastError: 'Lidarr did not finish importing the download',
      })
    })

    it('rechecks later while the import is in progress', async () => {
      await expect(advance(importing())).resolves.toEqual({
        state: 'importing',
        lidarrAlbumId: ALBUM_ID,
        lidarrArtistId: 9,
        lidarrCommandId: 501,
        searchBaseline: BASELINE,
        attempts: 1,
        lastSearchAt: SEARCHED_AT,
        nextCheckAt: at(STATUS_CHECK_MS),
        lastError: null,
        queueItemId: null,
        attentionReason: null,
      })
    })

    it('ignores events older than an hour before it started importing', async () => {
      await expect(
        advance(importing({ lastSearchAt: at(-5 * HOUR_MS), stateChangedAt: at(-30 * 60_000) }), {
          history: [event('albumImportIncomplete', -2 * HOUR_MS, 'Missing tracks 3 and 9')],
        }),
      ).resolves.toMatchObject({ state: 'importing' })
    })

    it('still sees events within an hour before it started importing', async () => {
      await expect(
        advance(importing({ lastSearchAt: at(-5 * HOUR_MS), stateChangedAt: at(-30 * 60_000) }), {
          history: [event('albumImportIncomplete', -80 * 60_000, 'Missing tracks 3 and 9')],
        }),
      ).resolves.toMatchObject({ state: 'failed', lastError: 'Missing tracks 3 and 9' })
    })
  })

  describe('while needing attention', () => {
    it('moves to the library once the album has all its files and clears the attention', async () => {
      await expect(
        advance(needingAttention(), { album: completeAlbum(), queue: [queued('importFailed', 'No files found')] }),
      ).resolves.toMatchObject({ state: 'in-library', queueItemId: null, attentionReason: null })
    })

    it('fails with a retry when the download left the queue without files and clears the attention', async () => {
      await expect(advance(needingAttention())).resolves.toMatchObject({
        state: 'failed',
        attempts: 2,
        nextCheckAt: at(RETRY_DELAYS_MS[1]),
        lastError: 'The download left the Lidarr queue without being imported',
        queueItemId: null,
        attentionReason: null,
      })
    })

    it('stays needing attention with the newest failing download and its reason', async () => {
      await expect(
        advance(needingAttention(), { queue: [queued('importBlocked', 'Album duration is 0', QUEUE_ITEM_ID + 1)] }),
      ).resolves.toMatchObject({
        state: 'needs-attention',
        attempts: 1,
        nextCheckAt: at(STATUS_CHECK_MS),
        queueItemId: QUEUE_ITEM_ID + 1,
        attentionReason: 'Album duration is 0',
      })
    })

    it.each(['importPending', 'importing'])(
      'moves to importing and clears the attention once the download is %s',
      async (trackedDownloadState) => {
        await expect(advance(needingAttention(), { queue: [queued(trackedDownloadState)] })).resolves.toMatchObject({
          state: 'importing',
          nextCheckAt: at(STATUS_CHECK_MS),
          queueItemId: null,
          attentionReason: null,
        })
      },
    )

    it('fails with a retry and clears the attention when the download is left in another state', async () => {
      await expect(advance(needingAttention(), { queue: [queued('failedPending')] })).resolves.toMatchObject({
        state: 'failed',
        attempts: 2,
        nextCheckAt: at(RETRY_DELAYS_MS[1]),
        lastError: 'The download left the Lidarr queue without being imported',
        queueItemId: null,
        attentionReason: null,
      })
    })

    it('moves to downloading and clears the attention once Lidarr is downloading again', async () => {
      await expect(advance(needingAttention(), { queue: [queued('downloading')] })).resolves.toMatchObject({
        state: 'downloading',
        queueItemId: null,
        attentionReason: null,
      })
    })

    it('fails and clears the attention when Lidarr no longer has the album', async () => {
      await expect(
        advance(needingAttention(), { album: new LidarrError('not-found', 'Lidarr could not find the requested resource', 404) }),
      ).resolves.toMatchObject({ state: 'failed', queueItemId: null, attentionReason: null })
    })
  })

  describe('rechecks', () => {
    it('clears the last error while searching', async () => {
      await expect(advance(buildRequest({ lastError: 'Lidarr: Lidarr could not be reached' }), { status: 'started' })).resolves.toMatchObject({
        state: 'searching',
        lastError: null,
      })
    })

    it('clears the last error while downloading', async () => {
      await expect(
        advance(downloading({ lastError: 'Lidarr: Lidarr could not be reached' }), { queue: [queued('downloading')] }),
      ).resolves.toMatchObject({ state: 'downloading', lastError: null })
    })
  })

  describe('artist monitoring', () => {
    it.each<[string, StoredRequest]>([
      ['searching', buildRequest()],
      ['downloading', downloading()],
      ['importing', importing()],
    ])('monitors an unmonitored artist again while %s', async (_state, request) => {
      const client = buildClient({ album: unmonitoredArtistAlbum(), queue: [queued('downloading')] })

      await advanceWith(client, request, { queue: [queued('downloading')] })

      expect(vi.mocked(client.setArtistMonitored).mock.calls).toEqual([[9, expect.any(AbortSignal)]])
    })

    it('leaves a monitored artist alone', async () => {
      const client = buildClient({
        album: buildAlbum({ artist: { artistName: 'Daft Punk', foreignArtistId: 'mb-artist', monitored: true } }),
      })

      await advanceWith(client, buildRequest())

      expect(client.setArtistMonitored).not.toHaveBeenCalled()
    })

    it('falls back to the album artist id when the request has none', async () => {
      const client = buildClient({ album: buildAlbum({ artistId: 11, artist: { artistName: 'Daft Punk', foreignArtistId: 'mb-artist', monitored: false } }) })

      await advanceWith(client, buildRequest({ lidarrArtistId: null }))

      expect(vi.mocked(client.setArtistMonitored).mock.calls).toEqual([[11, expect.any(AbortSignal)]])
    })

    it('still decides when monitoring the artist fails with a non-transient error', async () => {
      await expect(
        advance(downloading(), {
          album: unmonitoredArtistAlbum(),
          queue: [queued('downloading')],
          monitorArtist: new LidarrError('bad-response', 'Lidarr responded with status 500', 500),
        }),
      ).resolves.toMatchObject({ state: 'downloading' })
    })

    it('throws when monitoring the artist fails with a transient error', async () => {
      const unreachable = new LidarrError('unreachable', 'Lidarr could not be reached')

      await expect(
        advance(downloading(), { album: unmonitoredArtistAlbum(), queue: [queued('downloading')], monitorArtist: unreachable }),
      ).rejects.toBe(unreachable)
    })
  })

  describe('with Lidarr errors', () => {
    it('throws a transient error', async () => {
      const unreachable = new LidarrError('unreachable', 'Lidarr could not be reached')

      await expect(advance(buildRequest(), { album: unreachable })).rejects.toBe(unreachable)
    })

    it('throws an abort', async () => {
      const abort = new DOMException('The Lidarr request was aborted', 'AbortError')

      await expect(advance(buildRequest(), { album: abort })).rejects.toBe(abort)
    })

    it('fails when Lidarr no longer has the album', async () => {
      await expect(
        advance(buildRequest(), { album: new LidarrError('not-found', 'Lidarr could not find the requested resource', 404) }),
      ).resolves.toMatchObject({ state: 'failed', lastError: 'Lidarr could not find the requested resource' })
    })

    it('fails when Lidarr returns an invalid search time', async () => {
      await expect(advance(buildRequest(), { album: buildAlbum({ lastSearchTime: 'not a date' }) })).resolves.toMatchObject({
        state: 'failed',
        lastError: 'Lidarr returned an invalid date',
      })
    })

    it('fails when the request has no Lidarr album', async () => {
      await expect(advance(downloading({ lidarrAlbumId: null }))).resolves.toMatchObject({
        state: 'failed',
        lastError: 'NaviSpot lost track of the album in Lidarr',
      })
    })
  })

  it('rejects a request the tick starts instead', async () => {
    await expect(advance(buildRequest({ state: 'queued' }))).rejects.toThrow('queued')
  })
})

describe('historyWindowStart', () => {
  it('reads no history for a request needing attention', () => {
    expect(historyWindowStart(needingAttention())).toBeNull()
  })
})

describe('attentionActionsFor', () => {
  it('offers adding the release to MusicBrainz when Lidarr sees an album with no duration', () => {
    expect(attentionActionsFor('Album duration is 0, cannot match')).toEqual([
      'different-download',
      'import-by-hand',
      'add-to-musicbrainz',
    ])
  })

  it.each(['No files found are eligible for import', 'Album match is not close enough', ''])(
    'offers a different download or an import by hand for "%s"',
    (message) => {
      expect(attentionActionsFor(message)).toEqual(['different-download', 'import-by-hand'])
    },
  )
})
