// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase } from '@/lib/self-hosted/store/database'
import { recordTrackOutcomes, saveSnapshot } from '@/lib/self-hosted/sync/playlist-store'
import type { SnapshotTrack, TrackState } from '@/lib/self-hosted/sync/types'
import {
  cancelWait,
  deferWait,
  findDueWaits,
  findWait,
  findWaitTracks,
  isWaitExpired,
  listWaits,
  recordWaitCheck,
  startWait,
  WAIT_LIFETIME_MS,
} from './wait-store'

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`

const HOUR_MS = 3_600_000
const START = '2026-12-01T10:00:00.000Z'
const MATCHED_AT = '2026-12-01T11:00:00.000Z'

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

const offset = (from: string, durationMs: number): string => new Date(Date.parse(from) + durationMs).toISOString()

describe('wait store', () => {
  let database: DatabaseSync

  beforeEach(() => {
    database = openDatabase(':memory:')
  })

  afterEach(() => {
    database.close()
  })

  const readWait = (trackKey: string): Record<string, unknown> => ({
    ...(database.prepare('SELECT * FROM musicbrainz_waits WHERE track_key = ?').get(trackKey) as Record<
      string,
      unknown
    >),
  })

  const savePlaylist = (tracks: SnapshotTrack[], states: TrackState[]): string => {
    const spotifyPlaylistId = randomText('playlist')
    saveSnapshot(
      database,
      { spotifyPlaylistId, name: randomText('name'), spotifySnapshotId: randomText('snapshot'), isPublic: false, tracks },
      START,
    )
    recordTrackOutcomes(
      database,
      spotifyPlaylistId,
      START,
      states.map((state, position) => ({ position, state, navidromeSongId: null })),
      MATCHED_AT,
    )
    return spotifyPlaylistId
  }

  it('starts a wait with its first check an hour later', () => {
    const trackKey = randomText('key')

    startWait(database, trackKey, 'single', START)

    expect(readWait(trackKey)).toMatchObject({
      mode: 'single',
      started_at: START,
      next_check_at: offset(START, HOUR_MS),
      checks: 0,
    })
  })

  it('restarts an existing wait from now with no checks', () => {
    const trackKey = randomText('key')
    startWait(database, trackKey, 'single', START)
    recordWaitCheck(database, trackKey, START, randomText('error'))
    const restartedAt = offset(START, 5 * HOUR_MS)

    startWait(database, trackKey, 'full-release', restartedAt)

    expect(readWait(trackKey)).toMatchObject({
      mode: 'full-release',
      started_at: restartedAt,
      next_check_at: offset(restartedAt, HOUR_MS),
      checks: 0,
      last_error: null,
    })
  })

  it('spaces checks an hour, then 6 hours, then 24 hours apart', () => {
    const trackKey = randomText('key')
    startWait(database, trackKey, 'single', START)

    const nextChecks = [0, 1, 2, 3].map(() => {
      recordWaitCheck(database, trackKey, START, null)
      return readWait(trackKey).next_check_at
    })

    expect(nextChecks).toEqual([6 * HOUR_MS, 24 * HOUR_MS, 24 * HOUR_MS, 24 * HOUR_MS].map((ms) => offset(START, ms)))
  })

  it('counts each recorded check and keeps its error', () => {
    const trackKey = randomText('key')
    const lastError = randomText('error')
    startWait(database, trackKey, 'single', START)

    recordWaitCheck(database, trackKey, START, lastError)

    expect(readWait(trackKey)).toMatchObject({ checks: 1, last_error: lastError })
  })

  it('defers a wait without counting a check', () => {
    const trackKey = randomText('key')
    startWait(database, trackKey, 'single', START)
    const delayMs = Math.floor(Math.random() * HOUR_MS) + 1

    deferWait(database, trackKey, delayMs, START)

    expect(readWait(trackKey)).toMatchObject({ checks: 0, next_check_at: offset(START, delayMs) })
  })

  it('finds only the waits due, earliest first, up to the limit', () => {
    const [early, late, notDue] = [randomText('a'), randomText('b'), randomText('c')]
    startWait(database, late, 'single', offset(START, HOUR_MS))
    startWait(database, early, 'single', START)
    startWait(database, notDue, 'single', offset(START, 10 * HOUR_MS))

    const due = findDueWaits(database, offset(START, 3 * HOUR_MS), 10)
    const limited = findDueWaits(database, offset(START, 3 * HOUR_MS), 1)

    expect(due.map(({ trackKey }) => trackKey)).toEqual([early, late])
    expect(limited.map(({ trackKey }) => trackKey)).toEqual([early])
  })

  it('cancels a wait and reports whether one existed', () => {
    const trackKey = randomText('key')
    startWait(database, trackKey, 'single', START)

    expect([cancelWait(database, trackKey), cancelWait(database, trackKey)]).toEqual([true, false])
  })

  it('expires a wait at exactly 30 days after it started', () => {
    const trackKey = randomText('key')
    startWait(database, trackKey, 'single', START)
    const [wait] = findDueWaits(database, offset(START, 2 * HOUR_MS), 1)

    expect([
      isWaitExpired(wait, offset(START, WAIT_LIFETIME_MS - 1)),
      isWaitExpired(wait, offset(START, WAIT_LIFETIME_MS)),
    ]).toEqual([false, true])
  })

  it('finds the not-found tracks of a key across playlists and leaves out matched ones', () => {
    const waitingTrack = buildTrack()
    const firstPlaylist = savePlaylist([waitingTrack], ['not-found'])
    const secondPlaylist = savePlaylist([buildTrack(), waitingTrack], ['matched', 'unavailable'])
    savePlaylist([waitingTrack], ['matched'])

    const tracks = findWaitTracks(database, waitingTrack.trackKey)

    expect(tracks.map(({ spotifyPlaylistId, position }) => [spotifyPlaylistId, position]).sort()).toEqual(
      [
        [firstPlaylist, 0],
        [secondPlaylist, 1],
      ].sort(),
    )
    expect(tracks[0]).toMatchObject({ trackKey: waitingTrack.trackKey, title: waitingTrack.title })
  })

  it('lists each wait with the tracks waiting on it', () => {
    const waitingTrack = buildTrack()
    const spotifyPlaylistId = savePlaylist([waitingTrack], ['not-found'])
    startWait(database, waitingTrack.trackKey, 'single', START)

    expect(listWaits(database)).toEqual([
      expect.objectContaining({
        trackKey: waitingTrack.trackKey,
        tracks: [
          {
            spotifyPlaylistId,
            position: 0,
            title: waitingTrack.title,
            artists: waitingTrack.artists,
            spotifyTrackId: waitingTrack.spotifyTrackId,
          },
        ],
      }),
    ])
  })

  it('finds one wait with the tracks waiting on it', () => {
    const waitingTrack = buildTrack()
    const spotifyPlaylistId = savePlaylist([waitingTrack], ['not-found'])
    startWait(database, buildTrack().trackKey, 'full-release', START)
    startWait(database, waitingTrack.trackKey, 'single', START)

    expect(findWait(database, waitingTrack.trackKey)).toEqual({
      trackKey: waitingTrack.trackKey,
      mode: 'single',
      startedAt: START,
      nextCheckAt: offset(START, HOUR_MS),
      checks: 0,
      lastError: null,
      tracks: [
        {
          spotifyPlaylistId,
          position: 0,
          title: waitingTrack.title,
          artists: waitingTrack.artists,
          spotifyTrackId: waitingTrack.spotifyTrackId,
        },
      ],
    })
  })

  it('finds no wait for a song that is not waiting', () => {
    expect(findWait(database, buildTrack().trackKey)).toBeNull()
  })

  it('keeps a wait when its playlist is saved again', () => {
    const waitingTrack = buildTrack()
    const spotifyPlaylistId = savePlaylist([waitingTrack], ['not-found'])
    startWait(database, waitingTrack.trackKey, 'single', START)

    saveSnapshot(
      database,
      { spotifyPlaylistId, name: randomText('name'), spotifySnapshotId: randomText('snapshot'), isPublic: false, tracks: [waitingTrack] },
      offset(START, HOUR_MS),
    )

    expect(readWait(waitingTrack.trackKey)).toMatchObject({ started_at: START, checks: 0 })
  })
})
