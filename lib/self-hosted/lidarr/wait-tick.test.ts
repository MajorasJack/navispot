// @vitest-environment node
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openDatabase } from '@/lib/self-hosted/store/database'
import { recordTrackOutcomes, saveSnapshot } from '@/lib/self-hosted/sync/playlist-store'
import type { ReleaseMode, ResolvedTrack, SnapshotTrack, TrackState } from '@/lib/self-hosted/sync/types'
import type { LidarrAlbum } from './types'
import type { LidarrClient } from './client'
import { createFakeLidarr } from './fake-lidarr'
import * as resolveTracksModule from './resolve-tracks'
import { listWaits, startWait, WAIT_LIFETIME_MS, type ListedWait } from './wait-store'
import { createWaitTick, WAIT_BATCH_SIZE } from './wait-tick'

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`

const HOUR_MS = 3_600_000
const STARTED_AT = '2026-12-18T09:00:00.000Z'
const NOW = '2026-12-18T12:00:00.000Z'
const API_KEY = randomText('api-key')

const at = (offsetMs: number): string => new Date(Date.parse(NOW) + offsetMs).toISOString()

const buildTrack = (trackKey: string = `spotify:track:${randomText('track')}`): SnapshotTrack => ({
  trackKey,
  spotifyTrackId: trackKey.replace('spotify:track:', ''),
  title: randomText('title'),
  artists: [randomText('artist')],
  album: randomText('album'),
  durationMs: Math.floor(Math.random() * 300_000) + 1000,
  isrc: randomText('isrc'),
})

const buildRelease = (): NonNullable<ResolvedTrack['release']> => ({
  foreignAlbumId: randomText('release-group'),
  albumTitle: randomText('album'),
  artistName: randomText('artist'),
  releaseType: 'Album',
  year: 2026,
  inLidarr: false,
  complete: false,
  waitingForImport: false,
})

const found = (position: number, release = buildRelease()): ResolvedTrack => ({
  position,
  release,
  foundBy: 'text',
  fellBackToAlbum: false,
  error: null,
})

const failed = (position: number, error: string, errorKind: ResolvedTrack['errorKind']): ResolvedTrack => ({
  position,
  release: null,
  foundBy: null,
  fellBackToAlbum: false,
  error,
  errorKind,
})

interface TrackRow {
  state: TrackState
  release_request_id: number | null
}

describe('createWaitTick', () => {
  let database: DatabaseSync
  const lidarr = { lookupAlbums: vi.fn() } as unknown as LidarrClient

  beforeEach(() => {
    database = openDatabase(':memory:')
  })

  afterEach(() => {
    database.close()
    vi.restoreAllMocks()
  })

  const runTick = (client: LidarrClient | null = lidarr, signal = new AbortController().signal): Promise<void> =>
    createWaitTick({ database, lidarr: client, secrets: [API_KEY], now: () => NOW })(signal)

  const savePlaylist = (tracks: SnapshotTrack[], states: TrackState[] = tracks.map(() => 'not-found')): string => {
    const spotifyPlaylistId = randomText('playlist')
    saveSnapshot(
      database,
      { spotifyPlaylistId, name: randomText('name'), spotifySnapshotId: randomText('snapshot'), isPublic: false, tracks },
      STARTED_AT,
    )
    recordTrackOutcomes(
      database,
      spotifyPlaylistId,
      STARTED_AT,
      states.map((state, position) => ({ position, state, navidromeSongId: state === 'matched' ? randomText('song') : null })),
      STARTED_AT,
    )
    return spotifyPlaylistId
  }

  const waitFor = (mode: ReleaseMode = 'full-release', startedAt: string = STARTED_AT): string => {
    const track = buildTrack()
    savePlaylist([track])
    startWait(database, track.trackKey, mode, startedAt)
    return track.trackKey
  }

  const readWait = (trackKey: string): ListedWait | undefined => listWaits(database).find((wait) => wait.trackKey === trackKey)

  const readTrack = (spotifyPlaylistId: string, position: number): TrackRow =>
    database
      .prepare('SELECT state, release_request_id FROM playlist_tracks WHERE spotify_playlist_id = ? AND position = ?')
      .get(spotifyPlaylistId, position) as unknown as TrackRow

  const countRequests = (): number =>
    (database.prepare('SELECT COUNT(*) AS count FROM release_requests').get() as { count: number }).count

  it('requests the release for the song in every playlist and removes the wait when the release now resolves', async () => {
    const sharedTrack = buildTrack()
    const firstPlaylistId = savePlaylist([sharedTrack])
    const secondPlaylistId = savePlaylist([buildTrack(), sharedTrack])
    startWait(database, sharedTrack.trackKey, 'single', STARTED_AT)
    vi.spyOn(resolveTracksModule, 'resolveTracks').mockResolvedValue([found(0)])

    await runTick()

    const [firstTrack, secondTrack] = [readTrack(firstPlaylistId, 0), readTrack(secondPlaylistId, 1)]
    expect([firstTrack.state, secondTrack.state]).toEqual(['wanted', 'wanted'])
    expect(firstTrack.release_request_id).not.toBeNull()
    expect(secondTrack.release_request_id).toBe(firstTrack.release_request_id)
    expect(readWait(sharedTrack.trackKey)).toBeUndefined()
  })

  it('resolves the first waiting track in the wait mode with the tick signal', async () => {
    const track = buildTrack()
    savePlaylist([buildTrack(), track])
    startWait(database, track.trackKey, 'single', STARTED_AT)
    const resolveSpy = vi.spyOn(resolveTracksModule, 'resolveTracks').mockResolvedValue([failed(1, randomText('error'), 'permanent')])
    const signal = new AbortController().signal

    await runTick(lidarr, signal)

    const [dependencies, tracks, mode, passedSignal] = resolveSpy.mock.calls[0]
    expect(dependencies.lidarr).toBe(lidarr)
    expect(tracks.map(({ trackKey, position }) => ({ trackKey, position }))).toEqual([{ trackKey: track.trackKey, position: 1 }])
    expect(mode).toBe('single')
    expect(passedSignal).toBe(signal)
  })

  it('records a check, due six hours later, when the song is still missing', async () => {
    const trackKey = waitFor()
    vi.spyOn(resolveTracksModule, 'resolveTracks').mockResolvedValue([failed(0, 'No release found', 'permanent')])

    await runTick()

    expect(readWait(trackKey)).toMatchObject({ checks: 1, nextCheckAt: at(6 * HOUR_MS), lastError: 'No release found' })
  })

  it('records a check without requesting when the release clashes with another artist', async () => {
    const trackKey = waitFor()
    const blockedReason = randomText('clash')
    vi.spyOn(resolveTracksModule, 'resolveTracks').mockResolvedValue([found(0, { ...buildRelease(), blockedReason })])

    await runTick()

    expect(readWait(trackKey)).toMatchObject({ checks: 1, lastError: blockedReason })
    expect(countRequests()).toBe(0)
  })

  it('records a check without requesting when Lidarr has downloaded the release and failed to import it', async () => {
    const isrc = `GBABC${String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0')}`
    const track = { ...buildTrack(), isrc }
    savePlaylist([track])
    startWait(database, track.trackKey, 'full-release', STARTED_AT)
    const foreignAlbumId = randomText('release-group')
    const fakeLidarr = createFakeLidarr({
      releases: [{ foreignAlbumId, title: track.album, artistName: track.artists[0], trackCount: 10 }],
      now: () => NOW,
    })
    const [catalogueAlbum] = await fakeLidarr.client.lookupAlbums(`lidarr:${foreignAlbumId}`)
    const { id: albumId } = await fakeLidarr.client.addAlbum(catalogueAlbum as LidarrAlbum, { rootFolderPath: '/music', qualityProfileId: 1, metadataProfileId: 1 })
    fakeLidarr.grabAgain(albumId as number)
    fakeLidarr.failImport(albumId as number, 'Album duration is 0')
    const resolveTracks = resolveTracksModule.resolveTracks
    vi.spyOn(resolveTracksModule, 'resolveTracks').mockImplementation((dependencies, tracks, mode, signal) =>
      resolveTracks(
        {
          ...dependencies,
          lookupIsrcs: async () => new Map([[isrc, [{ id: foreignAlbumId, title: track.album, primaryType: 'Album' as const }]]]),
          searchRecordings: async () => [],
        },
        tracks,
        mode,
        signal,
      ),
    )

    await runTick(fakeLidarr.client)

    expect({ wait: readWait(track.trackKey), requests: countRequests() }).toEqual({
      wait: expect.objectContaining({ checks: 1, lastError: 'Downloaded, waiting for import in Lidarr' }),
      requests: 0,
    })
  })

  it('records a check instead of removing the wait when no song could be linked', async () => {
    const trackKey = waitFor()
    database.prepare('UPDATE playlist_tracks SET last_matched_at = NULL WHERE track_key = ?').run(trackKey)
    vi.spyOn(resolveTracksModule, 'resolveTracks').mockResolvedValue([found(0)])

    await runTick()

    expect(readWait(trackKey)).toMatchObject({ checks: 1 })
  })

  it('defers by fifteen minutes without counting a check when the resolve is busy', async () => {
    const trackKey = waitFor()
    vi.spyOn(resolveTracksModule, 'resolveTracks').mockResolvedValue([failed(0, 'MusicBrainz is busy', 'temporary')])

    await runTick()

    expect(readWait(trackKey)).toMatchObject({ checks: 0, nextCheckAt: at(15 * 60_000) })
  })

  it('asks MusicBrainz afresh instead of reusing cached answers', async () => {
    waitFor()
    const resolveSpy = vi.spyOn(resolveTracksModule, 'resolveTracks').mockResolvedValue([found(0)])

    await runTick()

    expect(resolveSpy.mock.calls[0][0]).toMatchObject({ fresh: true })
  })

  it('resolves with the default MusicBrainz retry budget', async () => {
    waitFor()
    const resolveSpy = vi.spyOn(resolveTracksModule, 'resolveTracks').mockResolvedValue([found(0)])

    await runTick()

    expect(resolveSpy.mock.calls[0][0]).not.toHaveProperty('retryBudgetMs')
  })

  it('stores the error redacted', async () => {
    const trackKey = waitFor()
    vi.spyOn(resolveTracksModule, 'resolveTracks').mockResolvedValue([failed(0, `Lidarr refused key ${API_KEY}`, 'permanent')])

    await runTick()

    expect(readWait(trackKey)?.lastError).toContain('Lidarr refused key')
    expect(readWait(trackKey)?.lastError).not.toContain(API_KEY)
  })

  it('records a check with the redacted error and carries on when the resolve throws', async () => {
    const failingKey = waitFor('full-release', at(-4 * HOUR_MS))
    const nextKey = waitFor()
    vi.spyOn(resolveTracksModule, 'resolveTracks')
      .mockRejectedValueOnce(new Error(`database locked near ${API_KEY}`))
      .mockResolvedValueOnce([found(0)])

    await runTick()

    expect(readWait(failingKey)).toMatchObject({ checks: 1, lastError: expect.stringContaining('database locked') })
    expect(readWait(failingKey)?.lastError).not.toContain(API_KEY)
    expect(readWait(nextKey)).toBeUndefined()
  })

  it('rethrows an abort from the resolve', async () => {
    const trackKey = waitFor()
    vi.spyOn(resolveTracksModule, 'resolveTracks').mockRejectedValue(new DOMException('The tick was aborted', 'AbortError'))

    await expect(runTick()).rejects.toMatchObject({ name: 'AbortError' })
    expect(readWait(trackKey)).toMatchObject({ checks: 0 })
  })

  it('removes the wait of a song that is no longer missing without resolving', async () => {
    const track = buildTrack()
    savePlaylist([track], ['matched'])
    startWait(database, track.trackKey, 'full-release', STARTED_AT)
    const resolveSpy = vi.spyOn(resolveTracksModule, 'resolveTracks')

    await runTick()

    expect(readWait(track.trackKey)).toBeUndefined()
    expect(resolveSpy).not.toHaveBeenCalled()
  })

  it('removes an expired wait without resolving', async () => {
    const trackKey = waitFor('full-release', at(-WAIT_LIFETIME_MS))
    const resolveSpy = vi.spyOn(resolveTracksModule, 'resolveTracks')

    await runTick()

    expect(readWait(trackKey)).toBeUndefined()
    expect(resolveSpy).not.toHaveBeenCalled()
  })

  it(`handles at most ${WAIT_BATCH_SIZE} due waits per tick`, async () => {
    Array.from({ length: WAIT_BATCH_SIZE + 1 }, () => waitFor())
    const resolveSpy = vi
      .spyOn(resolveTracksModule, 'resolveTracks')
      .mockResolvedValue([failed(0, 'No release found', 'permanent')])

    await runTick()

    expect(resolveSpy).toHaveBeenCalledTimes(WAIT_BATCH_SIZE)
    expect(listWaits(database).filter(({ checks }) => checks === 0)).toHaveLength(1)
  })

  it('does nothing when Lidarr is not configured', async () => {
    const trackKey = waitFor('full-release', at(-WAIT_LIFETIME_MS))
    const resolveSpy = vi.spyOn(resolveTracksModule, 'resolveTracks')

    await runTick(null)

    expect(resolveSpy).not.toHaveBeenCalled()
    expect(readWait(trackKey)).toBeDefined()
  })
})
