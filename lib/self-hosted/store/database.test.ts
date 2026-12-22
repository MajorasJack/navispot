// @vitest-environment node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyMigrations, DATABASE_FILE_NAME, openDatabase } from './database'
import { MIGRATIONS } from './migrations'

describe('openDatabase', () => {
  let temporaryDirectory: string
  const openDatabases: DatabaseSync[] = []

  const open = (filePath: string): DatabaseSync => {
    const database = openDatabase(filePath)
    openDatabases.push(database)
    return database
  }

  beforeEach(() => {
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'navispot-store-'))
  })

  afterEach(() => {
    openDatabases.splice(0).forEach((database) => {
      if (database.isOpen) database.close()
    })
    fs.rmSync(temporaryDirectory, { recursive: true, force: true })
  })

  const insertPlaylist = (database: DatabaseSync, playlistId: string): void => {
    database
      .prepare('INSERT INTO synced_playlists (spotify_playlist_id, name, snapshot_at) VALUES (?, ?, ?)')
      .run(playlistId, 'Playlist', new Date().toISOString())
  }

  const insertTrack = (database: DatabaseSync, playlistId: string, state: string): void => {
    database
      .prepare(
        'INSERT INTO playlist_tracks (spotify_playlist_id, position, spotify_track_id, title, artist, album, duration_ms, state) VALUES (?, 0, ?, ?, ?, ?, ?, ?)'
      )
      .run(playlistId, 'track-1', 'Title', 'Artist', 'Album', 1000, state)
  }

  it('creates every table on a new database', () => {
    const database = open(':memory:')

    const tableNames = (
      database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((row) => row.name)

    expect(tableNames).toEqual(
      expect.arrayContaining(['synced_playlists', 'release_requests', 'playlist_tracks'])
    )
  })

  it('sets user_version to the number of migrations', () => {
    const database = open(':memory:')

    const row = database.prepare('PRAGMA user_version').get() as { user_version: number }

    expect(row.user_version).toBe(MIGRATIONS.length)
  })

  it('brings a new store to schema version 5', () => {
    const database = open(':memory:')

    const row = database.prepare('PRAGMA user_version').get() as { user_version: number }

    expect(row.user_version).toBe(5)
  })

  it('upgrades a version 1 store to version 5 and keeps its rows', () => {
    const database = new DatabaseSync(':memory:')
    openDatabases.push(database)
    applyMigrations(database, MIGRATIONS.slice(0, 1))
    insertPlaylist(database, 'playlist-1')
    insertTrack(database, 'playlist-1', 'matched')

    applyMigrations(database)

    const version = database.prepare('PRAGMA user_version').get() as { user_version: number }
    const playlist = database
      .prepare('SELECT spotify_playlist_id, spotify_snapshot_id, last_error FROM synced_playlists')
      .get()
    const track = database.prepare('SELECT spotify_track_id, state, track_key, artists_json FROM playlist_tracks').get()
    expect(version.user_version).toBe(5)
    expect({ ...playlist }).toEqual({ spotify_playlist_id: 'playlist-1', spotify_snapshot_id: '', last_error: null })
    expect({ ...track }).toEqual({ spotify_track_id: 'track-1', state: 'matched', track_key: '', artists_json: '[]' })
  })

  it('upgrades a version 2 store to version 5 with no attempt time on its playlists', () => {
    const database = new DatabaseSync(':memory:')
    openDatabases.push(database)
    applyMigrations(database, MIGRATIONS.slice(0, 2))
    insertPlaylist(database, 'playlist-1')

    applyMigrations(database)

    const version = database.prepare('PRAGMA user_version').get() as { user_version: number }
    const playlist = database.prepare('SELECT spotify_playlist_id, last_attempted_at FROM synced_playlists').get()
    expect(version.user_version).toBe(5)
    expect({ ...playlist }).toEqual({ spotify_playlist_id: 'playlist-1', last_attempted_at: null })
  })

  it('upgrades a version 3 store to version 5 and keeps its release requests', () => {
    const database = new DatabaseSync(':memory:')
    openDatabases.push(database)
    applyMigrations(database, MIGRATIONS.slice(0, 3))
    database
      .prepare("INSERT INTO release_requests (foreign_album_id, mode, state, next_check_at) VALUES (?, 'single', 'queued', ?)")
      .run('album-1', '2026-12-01T10:00:00.000Z')

    applyMigrations(database)

    const version = database.prepare('PRAGMA user_version').get() as { user_version: number }
    const request = database
      .prepare(
        'SELECT foreign_album_id, album_title, artist_name, lidarr_artist_id, lidarr_command_id, search_baseline, state_changed_at, created_at FROM release_requests'
      )
      .get()
    expect(version.user_version).toBe(5)
    expect({ ...request }).toEqual({
      foreign_album_id: 'album-1',
      album_title: '',
      artist_name: '',
      lidarr_artist_id: null,
      lidarr_command_id: null,
      search_baseline: null,
      state_changed_at: '',
      created_at: '',
    })
  })

  describe('upgrading a version 4 store to version 5', () => {
    const REQUEST_STATES = [
      'queued',
      'searching',
      'downloading',
      'importing',
      'in-library',
      'failed',
      'gave-up',
      'not-found',
    ]

    const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`

    const randomInteger = (): number => Math.floor(Math.random() * 100_000) + 1

    const openVersionFourStore = (): DatabaseSync => {
      const database = new DatabaseSync(':memory:')
      openDatabases.push(database)
      database.exec('PRAGMA foreign_keys = ON')
      applyMigrations(database, MIGRATIONS.slice(0, 4))
      return database
    }

    const insertRequest = (database: DatabaseSync, state: string): number =>
      Number(
        database
          .prepare(
            `INSERT INTO release_requests (
               foreign_album_id, lidarr_album_id, mode, state, attempts, last_search_at, next_check_at, last_error,
               album_title, artist_name, lidarr_artist_id, lidarr_command_id, search_baseline, state_changed_at, created_at
             ) VALUES (?, ?, 'full-release', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            randomText('album'),
            randomInteger(),
            state,
            randomInteger(),
            new Date().toISOString(),
            new Date().toISOString(),
            randomText('error'),
            randomText('title'),
            randomText('artist'),
            randomInteger(),
            randomInteger(),
            randomText('baseline'),
            new Date().toISOString(),
            new Date().toISOString()
          ).lastInsertRowid
      )

    const insertLinkedTrack = (
      database: DatabaseSync,
      playlistId: string,
      position: number,
      requestId: number | null
    ): void => {
      database
        .prepare(
          `INSERT INTO playlist_tracks (
             spotify_playlist_id, position, spotify_track_id, title, artist, album, duration_ms, state, release_request_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'wanted', ?)`
        )
        .run(
          playlistId,
          position,
          randomText('track'),
          randomText('title'),
          randomText('artist'),
          randomText('album'),
          randomInteger(),
          requestId
        )
    }

    const seedVersionFourStore = (): DatabaseSync => {
      const database = openVersionFourStore()
      const playlistId = randomText('playlist')
      insertPlaylist(database, playlistId)
      REQUEST_STATES.map((state) => insertRequest(database, state)).forEach((requestId, position) =>
        insertLinkedTrack(database, playlistId, position, requestId)
      )
      insertLinkedTrack(database, playlistId, REQUEST_STATES.length, null)
      return database
    }

    const readRequests = (database: DatabaseSync): Record<string, unknown>[] =>
      database
        .prepare(
          `SELECT id, foreign_album_id, lidarr_album_id, mode, state, attempts, last_search_at, next_check_at, last_error,
             album_title, artist_name, lidarr_artist_id, lidarr_command_id, search_baseline, state_changed_at, created_at
           FROM release_requests ORDER BY id`
        )
        .all()
        .map((row) => ({ ...row }))

    const readLinks = (database: DatabaseSync): Record<string, unknown>[] =>
      database
        .prepare('SELECT spotify_playlist_id, position, release_request_id FROM playlist_tracks ORDER BY position')
        .all()
        .map((row) => ({ ...row }))

    it('keeps every release request unchanged', () => {
      const database = seedVersionFourStore()
      const before = readRequests(database)

      applyMigrations(database)

      expect(readRequests(database)).toEqual(before)
    })

    it('keeps every track linked to its release request', () => {
      const database = seedVersionFourStore()
      const before = readLinks(database)

      applyMigrations(database)

      expect(readLinks(database)).toEqual(before)
    })

    it('leaves no queue item or attention reason on existing requests', () => {
      const database = seedVersionFourStore()

      applyMigrations(database)

      const rows = database.prepare('SELECT queue_item_id, attention_reason FROM release_requests').all()
      expect(rows.map((row) => ({ ...row }))).toEqual(
        REQUEST_STATES.map(() => ({ queue_item_id: null, attention_reason: null }))
      )
    })

    it('accepts a request that needs attention', () => {
      const database = seedVersionFourStore()

      applyMigrations(database)

      expect(() => insertRequest(database, 'needs-attention')).not.toThrow()
    })

    it('still rejects a request state outside the allowed values', () => {
      const database = seedVersionFourStore()

      applyMigrations(database)

      expect(() => insertRequest(database, 'bogus')).toThrow(/CHECK constraint failed/)
    })

    it('keeps the release request indexes', () => {
      const database = seedVersionFourStore()

      applyMigrations(database)

      const indexNames = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'release_requests' AND sql IS NOT NULL")
        .all()
        .map((row) => (row as { name: string }).name)
      expect(indexNames.sort()).toEqual(['idx_release_requests_next_check_at', 'idx_release_requests_state'])
    })

    it('still clears the link when a linked request is deleted', () => {
      const database = seedVersionFourStore()
      applyMigrations(database)
      const [{ id }] = readRequests(database) as { id: number }[]

      database.prepare('DELETE FROM release_requests WHERE id = ?').run(id)

      const track = database.prepare('SELECT release_request_id FROM playlist_tracks WHERE position = 0').get()
      expect({ ...track }).toEqual({ release_request_id: null })
    })

    it('leaves no temporary tables behind', () => {
      const database = seedVersionFourStore()

      applyMigrations(database)

      expect(database.prepare("SELECT name FROM sqlite_temp_master WHERE type = 'table'").all()).toEqual([])
    })
  })

  describe('MusicBrainz waits', () => {
    const insertWait = (database: DatabaseSync, mode: string): void => {
      database
        .prepare('INSERT INTO musicbrainz_waits (track_key, mode, started_at, next_check_at) VALUES (?, ?, ?, ?)')
        .run(`spotify:track:${Math.random().toString(36).slice(2)}`, mode, new Date().toISOString(), new Date().toISOString())
    }

    it('stores a wait with no checks and no error', () => {
      const database = open(':memory:')

      insertWait(database, 'single')

      const wait = database.prepare('SELECT mode, checks, last_error FROM musicbrainz_waits').get()
      expect({ ...wait }).toEqual({ mode: 'single', checks: 0, last_error: null })
    })

    it('rejects a wait mode outside the allowed values', () => {
      const database = open(':memory:')

      expect(() => insertWait(database, 'bogus')).toThrow(/CHECK constraint failed/)
    })

    it('indexes waits by next check time', () => {
      const database = open(':memory:')

      const index = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_musicbrainz_waits_next_check_at'")
        .get()

      expect(index).toBeDefined()
    })
  })

  it('indexes release requests by state', () => {
    const database = open(':memory:')

    const index = database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_release_requests_state'")
      .get()

    expect(index).toBeDefined()
  })

  it('does not re-run migrations when reopened', () => {
    const filePath = path.join(temporaryDirectory, DATABASE_FILE_NAME)
    const firstConnection = open(filePath)
    insertPlaylist(firstConnection, 'playlist-1')
    firstConnection.close()

    const secondConnection = open(filePath)

    const count = secondConnection.prepare('SELECT COUNT(*) AS total FROM synced_playlists').get() as {
      total: number
    }
    expect(count.total).toBe(1)
  })

  it('creates the parent directory when missing', () => {
    const filePath = path.join(temporaryDirectory, 'nested', 'data', DATABASE_FILE_NAME)

    open(filePath)

    expect(fs.existsSync(filePath)).toBe(true)
  })

  it('rejects a track state outside the allowed values', () => {
    const database = open(':memory:')
    insertPlaylist(database, 'playlist-1')

    expect(() => insertTrack(database, 'playlist-1', 'bogus')).toThrow(/CHECK constraint failed/)
  })

  it("deletes a playlist's tracks when the playlist is deleted", () => {
    const database = open(':memory:')
    insertPlaylist(database, 'playlist-1')
    insertTrack(database, 'playlist-1', 'matched')

    database.prepare('DELETE FROM synced_playlists WHERE spotify_playlist_id = ?').run('playlist-1')

    const count = database.prepare('SELECT COUNT(*) AS total FROM playlist_tracks').get() as {
      total: number
    }
    expect(count.total).toBe(0)
  })

  it('refuses a store created by a newer version of NaviSpot', () => {
    const filePath = path.join(temporaryDirectory, DATABASE_FILE_NAME)
    const newerVersion = MIGRATIONS.length + 1
    const rawDatabase = new DatabaseSync(filePath)
    rawDatabase.exec(`PRAGMA user_version = ${newerVersion}`)
    rawDatabase.close()

    expect(() => open(filePath)).toThrow(
      `The NaviSpot store was created by a newer version of NaviSpot (schema ${newerVersion}, this version supports ${MIGRATIONS.length}).`
    )
  })

  it('rethrows the original migration error when the rollback also fails', () => {
    const database = new DatabaseSync(':memory:')
    openDatabases.push(database)

    expect(() => applyMigrations(database, ['COMMIT; SELECT * FROM missing_table'])).toThrow(
      /no such table: missing_table/
    )
  })

  it('rolls back every migration when one fails', () => {
    const database = new DatabaseSync(':memory:')
    openDatabases.push(database)

    expect(() => applyMigrations(database, ['CREATE TABLE first_table (id INTEGER)', 'NOT VALID SQL'])).toThrow()

    const tableNames = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    const row = database.prepare('PRAGMA user_version').get() as { user_version: number }
    expect(tableNames).toEqual([])
    expect(row.user_version).toBe(0)
  })
})
