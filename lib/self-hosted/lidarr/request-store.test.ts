// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase } from '@/lib/self-hosted/store/database'
import { recordTrackOutcomes, saveSnapshot } from '@/lib/self-hosted/sync/playlist-store'
import type { RequestItem, SnapshotTrack, TrackState } from '@/lib/self-hosted/sync/types'
import {
  countActiveSearches,
  createRequests,
  findDueRequests,
  findRequest,
  findRequestSummary,
  listAttentionRequests,
  listRequests,
  markRequestTracks,
  retryRequest,
  updateRequest,
} from './request-store'

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`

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

const SAVED_AT = '2026-12-01T10:00:00.000Z'
const MATCHED_AT = '2026-12-01T11:00:00.000Z'
const NOW = '2026-12-02T10:00:00.000Z'
const LATER = '2026-12-02T12:00:00.000Z'

interface LinkedTrackRow {
  state: TrackState
  release_request_id: number | null
}

describe('request store', () => {
  let database: DatabaseSync

  beforeEach(() => {
    database = openDatabase(':memory:')
  })

  afterEach(() => {
    database.close()
  })

  const savePlaylist = (states: TrackState[]): string => {
    const spotifyPlaylistId = randomText('playlist')
    saveSnapshot(
      database,
      {
        spotifyPlaylistId,
        name: randomText('name'),
        spotifySnapshotId: randomText('snapshot'),
        isPublic: false,
        tracks: states.map(buildTrack),
      },
      SAVED_AT,
    )
    recordTrackOutcomes(
      database,
      spotifyPlaylistId,
      SAVED_AT,
      states.map((state, position) => ({
        position,
        state,
        navidromeSongId: state === 'matched' ? randomText('song') : null,
      })),
      MATCHED_AT,
    )
    return spotifyPlaylistId
  }

  const buildItem = (position: number, overrides: Partial<RequestItem> = {}): RequestItem => ({
    position,
    foreignAlbumId: randomText('album'),
    albumTitle: randomText('title'),
    artistName: randomText('artist'),
    mode: 'full-release',
    ...overrides,
  })

  const readTrack = (spotifyPlaylistId: string, position: number): LinkedTrackRow =>
    ({
      ...(database
        .prepare('SELECT state, release_request_id FROM playlist_tracks WHERE spotify_playlist_id = ? AND position = ?')
        .get(spotifyPlaylistId, position) as unknown as LinkedTrackRow),
    })

  const readRequest = (id: number): Record<string, unknown> => ({
    ...(database.prepare('SELECT * FROM release_requests WHERE id = ?').get(id) as Record<string, unknown>),
  })

  const setRequestState = (id: number, state: string, attempts = 0): void => {
    database.prepare('UPDATE release_requests SET state = ?, attempts = ? WHERE id = ?').run(state, attempts, id)
  }

  const countRequestRows = (): number =>
    (database.prepare('SELECT COUNT(*) AS total FROM release_requests').get() as { total: number }).total

  const savePendingPlaylist = (): string => {
    const spotifyPlaylistId = randomText('playlist')
    saveSnapshot(
      database,
      {
        spotifyPlaylistId,
        name: randomText('name'),
        spotifySnapshotId: randomText('snapshot'),
        isPublic: false,
        tracks: [buildTrack()],
      },
      SAVED_AT,
    )
    return spotifyPlaylistId
  }

  const createSingleRequest = (nextCheckAt = NOW): number => {
    const spotifyPlaylistId = savePlaylist(['not-found'])
    const [requestId] = createRequests(database, spotifyPlaylistId, [buildItem(0)], nextCheckAt).requestIds
    return requestId
  }

  describe('createRequests', () => {
    it('stores a new request as queued and due now', () => {
      const spotifyPlaylistId = savePlaylist(['not-found'])
      const item = buildItem(0, { mode: 'single' })

      const { requestIds } = createRequests(database, spotifyPlaylistId, [item], NOW)

      expect(readRequest(requestIds[0])).toMatchObject({
        foreign_album_id: item.foreignAlbumId,
        album_title: item.albumTitle,
        artist_name: item.artistName,
        mode: 'single',
        state: 'queued',
        attempts: 0,
        next_check_at: NOW,
        state_changed_at: NOW,
        created_at: NOW,
      })
    })

    it('shares one request between two tracks from the same album', () => {
      const spotifyPlaylistId = savePlaylist(['not-found', 'not-found'])
      const foreignAlbumId = randomText('album')

      const result = createRequests(
        database,
        spotifyPlaylistId,
        [buildItem(0, { foreignAlbumId }), buildItem(1, { foreignAlbumId })],
        NOW,
      )

      expect(result.requestIds).toHaveLength(1)
      expect(result.linkedTracks).toBe(2)
      expect([readTrack(spotifyPlaylistId, 0), readTrack(spotifyPlaylistId, 1)]).toEqual([
        { state: 'wanted', release_request_id: result.requestIds[0] },
        { state: 'wanted', release_request_id: result.requestIds[0] },
      ])
    })

    it('reuses the request when a second playlist wants the same album', () => {
      const firstPlaylistId = savePlaylist(['not-found'])
      const secondPlaylistId = savePlaylist(['not-found'])
      const foreignAlbumId = randomText('album')
      const [requestId] = createRequests(database, firstPlaylistId, [buildItem(0, { foreignAlbumId })], NOW).requestIds

      const { requestIds } = createRequests(database, secondPlaylistId, [buildItem(0, { foreignAlbumId })], LATER)

      expect(requestIds).toEqual([requestId])
      expect(listRequests(database)).toMatchObject([{ id: requestId, trackCount: 2, playlistCount: 2 }])
    })

    it('resets a reused request that gave up', () => {
      const firstPlaylistId = savePlaylist(['not-found'])
      const secondPlaylistId = savePlaylist(['not-found'])
      const foreignAlbumId = randomText('album')
      const [requestId] = createRequests(database, firstPlaylistId, [buildItem(0, { foreignAlbumId })], NOW).requestIds
      setRequestState(requestId, 'gave-up', 4)
      database.prepare('UPDATE release_requests SET last_error = ? WHERE id = ?').run(randomText('error'), requestId)

      createRequests(database, secondPlaylistId, [buildItem(0, { foreignAlbumId })], LATER)

      expect(readRequest(requestId)).toMatchObject({
        state: 'queued',
        attempts: 0,
        next_check_at: LATER,
        last_error: null,
        state_changed_at: LATER,
      })
    })

    it('resets a reused request that is in the library', () => {
      const firstPlaylistId = savePlaylist(['not-found'])
      const secondPlaylistId = savePlaylist(['not-found'])
      const foreignAlbumId = randomText('album')
      const [requestId] = createRequests(database, firstPlaylistId, [buildItem(0, { foreignAlbumId })], NOW).requestIds
      setRequestState(requestId, 'in-library', 1)

      createRequests(database, secondPlaylistId, [buildItem(0, { foreignAlbumId })], LATER)

      expect(readRequest(requestId)).toMatchObject({
        state: 'queued',
        attempts: 0,
        next_check_at: LATER,
        state_changed_at: LATER,
      })
    })

    it('leaves a reused request that is downloading unchanged', () => {
      const firstPlaylistId = savePlaylist(['not-found'])
      const secondPlaylistId = savePlaylist(['not-found'])
      const foreignAlbumId = randomText('album')
      const [requestId] = createRequests(database, firstPlaylistId, [buildItem(0, { foreignAlbumId })], NOW).requestIds
      setRequestState(requestId, 'downloading', 2)
      const before = readRequest(requestId)

      createRequests(database, secondPlaylistId, [buildItem(0, { foreignAlbumId })], LATER)

      expect(readRequest(requestId)).toEqual(before)
    })

    it('leaves a reused request that needs attention unchanged', () => {
      const firstPlaylistId = savePlaylist(['not-found'])
      const secondPlaylistId = savePlaylist(['not-found'])
      const foreignAlbumId = randomText('album')
      const [requestId] = createRequests(database, firstPlaylistId, [buildItem(0, { foreignAlbumId })], NOW).requestIds
      setRequestState(requestId, 'needs-attention', 1)
      const before = readRequest(requestId)

      createRequests(database, secondPlaylistId, [buildItem(0, { foreignAlbumId })], LATER)

      expect(readRequest(requestId)).toEqual(before)
    })

    it('does not link a matched track', () => {
      const spotifyPlaylistId = savePlaylist(['matched'])

      const { linkedTracks } = createRequests(database, spotifyPlaylistId, [buildItem(0)], NOW)

      expect(linkedTracks).toBe(0)
      expect(readTrack(spotifyPlaylistId, 0)).toEqual({ state: 'matched', release_request_id: null })
    })

    it('creates no request for an album whose only item is a matched track', () => {
      const spotifyPlaylistId = savePlaylist(['matched'])

      const { requestIds } = createRequests(database, spotifyPlaylistId, [buildItem(0)], NOW)

      expect(requestIds).toEqual([])
      expect(countRequestRows()).toBe(0)
    })

    it('neither links nor requests a track that was never matched', () => {
      const spotifyPlaylistId = savePendingPlaylist()

      const result = createRequests(database, spotifyPlaylistId, [buildItem(0)], NOW)

      expect(result).toEqual({ requestIds: [], linkedTracks: 0 })
      expect(countRequestRows()).toBe(0)
      expect(readTrack(spotifyPlaylistId, 0)).toEqual({ state: 'not-found', release_request_id: null })
    })

    it('requests only the albums of a mixed batch that link a track', () => {
      const spotifyPlaylistId = savePlaylist(['matched', 'not-found'])
      const eligibleItem = buildItem(1)

      const { requestIds } = createRequests(
        database,
        spotifyPlaylistId,
        [buildItem(0), eligibleItem, buildItem(9)],
        NOW,
      )

      expect(requestIds).toHaveLength(1)
      expect(listRequests(database).map(({ foreignAlbumId }) => foreignAlbumId)).toEqual([eligibleItem.foreignAlbumId])
    })

    it('leaves a request that gave up alone when no item links a track', () => {
      const firstPlaylistId = savePlaylist(['not-found'])
      const secondPlaylistId = savePlaylist(['matched'])
      const foreignAlbumId = randomText('album')
      const [requestId] = createRequests(database, firstPlaylistId, [buildItem(0, { foreignAlbumId })], NOW).requestIds
      setRequestState(requestId, 'gave-up', 4)

      const { requestIds } = createRequests(database, secondPlaylistId, [buildItem(0, { foreignAlbumId })], LATER)

      expect(requestIds).toEqual([])
      expect(readRequest(requestId)).toMatchObject({ state: 'gave-up', attempts: 4 })
    })

    it('links an unavailable track again as wanted', () => {
      const spotifyPlaylistId = savePlaylist(['unavailable'])

      const { requestIds, linkedTracks } = createRequests(database, spotifyPlaylistId, [buildItem(0)], NOW)

      expect(linkedTracks).toBe(1)
      expect(readTrack(spotifyPlaylistId, 0)).toEqual({ state: 'wanted', release_request_id: requestIds[0] })
    })

    it('skips a position the playlist does not have', () => {
      const spotifyPlaylistId = savePlaylist(['not-found'])

      const result = createRequests(database, spotifyPlaylistId, [buildItem(5)], NOW)

      expect(result).toEqual({ requestIds: [], linkedTracks: 0 })
      expect(countRequestRows()).toBe(0)
    })
  })

  describe('listRequests', () => {
    it('lists active requests first, then by next check time', () => {
      const waitingId = createSingleRequest('2026-12-02T08:00:00.000Z')
      const searchingId = createSingleRequest('2026-12-03T08:00:00.000Z')
      const queuedId = createSingleRequest('2026-12-02T09:00:00.000Z')
      setRequestState(waitingId, 'in-library')
      setRequestState(searchingId, 'searching')

      expect(listRequests(database).map(({ id }) => id)).toEqual([queuedId, searchingId, waitingId])
    })

    it('lists a request that needs attention with the active requests', () => {
      const waitingId = createSingleRequest('2026-12-02T08:00:00.000Z')
      const attentionId = createSingleRequest('2026-12-03T08:00:00.000Z')
      setRequestState(waitingId, 'in-library')
      setRequestState(attentionId, 'needs-attention')

      expect(listRequests(database).map(({ id }) => id)).toEqual([attentionId, waitingId])
    })
  })

  describe('listAttentionRequests', () => {
    const holdForUser = (requestId: number, attentionReason: string, lastError: string | null = null): void => {
      updateRequest(
        database,
        requestId,
        { state: 'needs-attention', queueItemId: Math.floor(Math.random() * 10_000) + 1, attentionReason, lastError },
        NOW,
      )
    }

    const readSpotifyTrackId = (spotifyPlaylistId: string, position: number): string =>
      (
        database
          .prepare('SELECT spotify_track_id FROM playlist_tracks WHERE spotify_playlist_id = ? AND position = ?')
          .get(spotifyPlaylistId, position) as { spotify_track_id: string }
      ).spotify_track_id

    it('lists only the requests that need attention', () => {
      const attentionId = createSingleRequest()
      const searchingId = createSingleRequest()
      createSingleRequest()
      holdForUser(attentionId, randomText('reason'))
      setRequestState(searchingId, 'searching')

      expect(listAttentionRequests(database).map(({ id }) => id)).toEqual([attentionId])
    })

    it('lists the album, artist, reason and last error of a request', () => {
      const spotifyPlaylistId = savePlaylist(['not-found'])
      const item = buildItem(0)
      const [requestId] = createRequests(database, spotifyPlaylistId, [item], NOW).requestIds
      const attentionReason = randomText('reason')
      const lastError = randomText('error')
      holdForUser(requestId, attentionReason, lastError)

      expect(listAttentionRequests(database)).toEqual([
        {
          id: requestId,
          albumTitle: item.albumTitle,
          artistName: item.artistName,
          attentionReason,
          lastError,
          spotifyPlaylistIds: [spotifyPlaylistId],
          spotifyTrackId: readSpotifyTrackId(spotifyPlaylistId, 0),
        },
      ])
    })

    it('lists every playlist with a track linked to the request once', () => {
      const firstPlaylistId = savePlaylist(['not-found', 'not-found'])
      const secondPlaylistId = savePlaylist(['not-found'])
      const foreignAlbumId = randomText('album')
      const [requestId] = createRequests(
        database,
        firstPlaylistId,
        [buildItem(0, { foreignAlbumId }), buildItem(1, { foreignAlbumId })],
        NOW,
      ).requestIds
      createRequests(database, secondPlaylistId, [buildItem(0, { foreignAlbumId })], NOW)
      holdForUser(requestId, randomText('reason'))

      expect(listAttentionRequests(database)[0].spotifyPlaylistIds.toSorted()).toEqual(
        [firstPlaylistId, secondPlaylistId].toSorted(),
      )
    })

    it('gives the first linked track that has a Spotify id', () => {
      const spotifyPlaylistId = randomText('playlist')
      const localTrack = { ...buildTrack(), spotifyTrackId: null, trackKey: `local:${randomText('local')}` }
      saveSnapshot(
        database,
        {
          spotifyPlaylistId,
          name: randomText('name'),
          spotifySnapshotId: randomText('snapshot'),
          isPublic: false,
          tracks: [localTrack, buildTrack()],
        },
        SAVED_AT,
      )
      recordTrackOutcomes(
        database,
        spotifyPlaylistId,
        SAVED_AT,
        [0, 1].map((position) => ({ position, state: 'not-found', navidromeSongId: null })),
        MATCHED_AT,
      )
      const foreignAlbumId = randomText('album')
      const [requestId] = createRequests(
        database,
        spotifyPlaylistId,
        [buildItem(0, { foreignAlbumId }), buildItem(1, { foreignAlbumId })],
        NOW,
      ).requestIds
      holdForUser(requestId, randomText('reason'))

      expect(listAttentionRequests(database)[0].spotifyTrackId).toBe(readSpotifyTrackId(spotifyPlaylistId, 1))
    })

    it('gives no Spotify track when no linked track has a Spotify id', () => {
      const spotifyPlaylistId = randomText('playlist')
      saveSnapshot(
        database,
        {
          spotifyPlaylistId,
          name: randomText('name'),
          spotifySnapshotId: randomText('snapshot'),
          isPublic: false,
          tracks: [{ ...buildTrack(), spotifyTrackId: null, trackKey: `local:${randomText('local')}` }],
        },
        SAVED_AT,
      )
      recordTrackOutcomes(
        database,
        spotifyPlaylistId,
        SAVED_AT,
        [{ position: 0, state: 'not-found', navidromeSongId: null }],
        MATCHED_AT,
      )
      const [requestId] = createRequests(database, spotifyPlaylistId, [buildItem(0)], NOW).requestIds
      holdForUser(requestId, randomText('reason'))

      expect(listAttentionRequests(database)[0].spotifyTrackId).toBeNull()
    })
  })

  describe('findRequest', () => {
    it('returns the stored request with its attention details', () => {
      const requestId = createSingleRequest()
      const queueItemId = Math.floor(Math.random() * 10_000) + 1
      const attentionReason = randomText('reason')
      updateRequest(database, requestId, { state: 'needs-attention', queueItemId, attentionReason }, NOW)

      expect(findRequest(database, requestId)).toMatchObject({
        id: requestId,
        state: 'needs-attention',
        queueItemId,
        attentionReason,
      })
    })

    it('returns null for an unknown id', () => {
      expect(findRequest(database, Math.floor(Math.random() * 10_000) + 1)).toBeNull()
    })
  })

  describe('findRequestSummary', () => {
    it('returns the request as listed', () => {
      const requestId = createSingleRequest()
      createSingleRequest()

      expect(findRequestSummary(database, requestId)).toEqual(listRequests(database).find(({ id }) => id === requestId))
    })

    it('returns null for an unknown id', () => {
      expect(findRequestSummary(database, Math.floor(Math.random() * 10_000) + 1)).toBeNull()
    })
  })

  describe('findDueRequests', () => {
    it('leaves out requests in a terminal state', () => {
      const queuedId = createSingleRequest()
      const terminalIds = [createSingleRequest(), createSingleRequest(), createSingleRequest()]
      ;['in-library', 'gave-up', 'not-found'].forEach((state, index) => setRequestState(terminalIds[index], state))

      expect(findDueRequests(database, NOW, 10).map(({ id }) => id)).toEqual([queuedId])
    })

    it('includes a request that needs attention once it is due', () => {
      const attentionId = createSingleRequest()
      setRequestState(attentionId, 'needs-attention')

      expect(findDueRequests(database, NOW, 10).map(({ id }) => id)).toEqual([attentionId])
    })

    it('leaves out requests not yet due', () => {
      const dueId = createSingleRequest(NOW)
      createSingleRequest(LATER)

      expect(findDueRequests(database, NOW, 10).map(({ id }) => id)).toEqual([dueId])
    })

    it('returns at most the limit, earliest first', () => {
      const laterId = createSingleRequest('2026-12-02T09:00:00.000Z')
      const earliestId = createSingleRequest('2026-12-02T08:00:00.000Z')
      createSingleRequest('2026-12-02T09:30:00.000Z')

      expect(findDueRequests(database, NOW, 2).map(({ id }) => id)).toEqual([earliestId, laterId])
    })

    it('returns the full stored row', () => {
      const spotifyPlaylistId = savePlaylist(['not-found'])
      const item = buildItem(0)
      const [requestId] = createRequests(database, spotifyPlaylistId, [item], NOW).requestIds

      expect(findDueRequests(database, NOW, 1)).toEqual([
        {
          id: requestId,
          foreignAlbumId: item.foreignAlbumId,
          albumTitle: item.albumTitle,
          artistName: item.artistName,
          mode: item.mode,
          state: 'queued',
          lidarrAlbumId: null,
          lidarrArtistId: null,
          lidarrCommandId: null,
          searchBaseline: null,
          attempts: 0,
          lastSearchAt: null,
          nextCheckAt: NOW,
          lastError: null,
          stateChangedAt: NOW,
          createdAt: NOW,
          queueItemId: null,
          attentionReason: null,
        },
      ])
    })
  })

  describe('countActiveSearches', () => {
    it('counts only searching and downloading requests', () => {
      const states = ['searching', 'downloading', 'downloading', 'importing', 'queued', 'failed']
      states.forEach((state) => setRequestState(createSingleRequest(), state))

      expect(countActiveSearches(database)).toBe(3)
    })

    it('does not count requests that need attention', () => {
      setRequestState(createSingleRequest(), 'needs-attention')

      expect(countActiveSearches(database)).toBe(0)
    })
  })

  describe('updateRequest', () => {
    it('stores the queue item and the attention reason', () => {
      const requestId = createSingleRequest()
      const queueItemId = Math.floor(Math.random() * 100_000) + 1
      const attentionReason = randomText('reason')

      updateRequest(database, requestId, { state: 'needs-attention', queueItemId, attentionReason }, LATER)

      expect(findDueRequests(database, LATER, 10)).toEqual([
        expect.objectContaining({ id: requestId, state: 'needs-attention', queueItemId, attentionReason }),
      ])
    })

    it('clears the queue item and the attention reason', () => {
      const requestId = createSingleRequest()
      updateRequest(database, requestId, { queueItemId: 7, attentionReason: randomText('reason') }, LATER)

      updateRequest(database, requestId, { queueItemId: null, attentionReason: null }, LATER)

      expect(findDueRequests(database, LATER, 10)).toEqual([
        expect.objectContaining({ id: requestId, queueItemId: null, attentionReason: null }),
      ])
    })

    it('sets the state change time when the state changes', () => {
      const requestId = createSingleRequest()

      updateRequest(database, requestId, { state: 'searching', lidarrCommandId: 42, attempts: 1 }, LATER)

      expect(readRequest(requestId)).toMatchObject({
        state: 'searching',
        lidarr_command_id: 42,
        attempts: 1,
        state_changed_at: LATER,
      })
    })

    it('keeps the state change time when the state stays the same', () => {
      const requestId = createSingleRequest()

      updateRequest(database, requestId, { state: 'queued', nextCheckAt: LATER, lastError: 'Lidarr is down' }, LATER)

      expect(readRequest(requestId)).toMatchObject({
        state: 'queued',
        next_check_at: LATER,
        last_error: 'Lidarr is down',
        state_changed_at: NOW,
      })
    })
    it('applies the changes when the row still has the expected state and attempts', () => {
      const requestId = createSingleRequest()

      const applied = updateRequest(
        database,
        requestId,
        { state: 'searching', attempts: 1 },
        LATER,
        { state: 'queued', attempts: 0 },
      )

      expect({ applied, request: readRequest(requestId) }).toMatchObject({
        applied: true,
        request: { state: 'searching', attempts: 1 },
      })
    })

    it('changes nothing when the row no longer has the expected state', () => {
      const requestId = createSingleRequest()
      setRequestState(requestId, 'failed', 1)
      const before = readRequest(requestId)

      const applied = updateRequest(
        database,
        requestId,
        { state: 'gave-up', attempts: 2 },
        LATER,
        { state: 'searching', attempts: 1 },
      )

      expect({ applied, request: readRequest(requestId) }).toEqual({ applied: false, request: before })
    })

    it('changes nothing when the row no longer has the expected attempts', () => {
      const requestId = createSingleRequest()
      setRequestState(requestId, 'failed', 0)
      const before = readRequest(requestId)

      const applied = updateRequest(
        database,
        requestId,
        { nextCheckAt: LATER },
        LATER,
        { state: 'failed', attempts: 3 },
      )

      expect({ applied, request: readRequest(requestId) }).toEqual({ applied: false, request: before })
    })
  })

  describe('markRequestTracks', () => {
    it('moves wanted tracks to unavailable across two playlists', () => {
      const firstPlaylistId = savePlaylist(['not-found'])
      const secondPlaylistId = savePlaylist(['not-found', 'matched'])
      const foreignAlbumId = randomText('album')
      const [requestId] = createRequests(database, firstPlaylistId, [buildItem(0, { foreignAlbumId })], NOW).requestIds
      createRequests(database, secondPlaylistId, [buildItem(0, { foreignAlbumId })], NOW)

      const moved = markRequestTracks(database, requestId, 'wanted', 'unavailable')

      expect(moved).toBe(2)
      expect([readTrack(firstPlaylistId, 0), readTrack(secondPlaylistId, 0), readTrack(secondPlaylistId, 1)]).toEqual([
        { state: 'unavailable', release_request_id: requestId },
        { state: 'unavailable', release_request_id: requestId },
        { state: 'matched', release_request_id: null },
      ])
    })
  })

  describe('retryRequest', () => {
    it('resets a request that gave up and wants its tracks again', () => {
      const spotifyPlaylistId = savePlaylist(['not-found'])
      const [requestId] = createRequests(database, spotifyPlaylistId, [buildItem(0)], NOW).requestIds
      setRequestState(requestId, 'gave-up', 4)
      markRequestTracks(database, requestId, 'wanted', 'unavailable')

      const retried = retryRequest(database, requestId, LATER)

      expect(retried).toBe(true)
      expect(readRequest(requestId)).toMatchObject({
        state: 'queued',
        attempts: 0,
        next_check_at: LATER,
        last_error: null,
      })
      expect(readTrack(spotifyPlaylistId, 0)).toEqual({ state: 'wanted', release_request_id: requestId })
    })

    it('refuses a request that needs attention and changes nothing', () => {
      const requestId = createSingleRequest()
      setRequestState(requestId, 'needs-attention', 1)
      const before = readRequest(requestId)

      const retried = retryRequest(database, requestId, LATER)

      expect({ retried, request: readRequest(requestId) }).toEqual({ retried: false, request: before })
    })

    it('refuses a request that is downloading and changes nothing', () => {
      const spotifyPlaylistId = savePlaylist(['not-found'])
      const [requestId] = createRequests(database, spotifyPlaylistId, [buildItem(0)], NOW).requestIds
      setRequestState(requestId, 'downloading', 2)
      markRequestTracks(database, requestId, 'wanted', 'unavailable')
      const before = readRequest(requestId)

      const retried = retryRequest(database, requestId, LATER)

      expect(retried).toBe(false)
      expect(readRequest(requestId)).toEqual(before)
      expect(readTrack(spotifyPlaylistId, 0)).toEqual({ state: 'unavailable', release_request_id: requestId })
    })
  })
})
