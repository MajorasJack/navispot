import 'server-only'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MIGRATIONS } from './migrations'

export const DATABASE_FILE_NAME = 'navispot.db'

const IN_MEMORY_PATH = ':memory:'

const readUserVersion = (database: DatabaseSync): number =>
  (database.prepare('PRAGMA user_version').get() as { user_version: number }).user_version

const assertSupportedVersion = (version: number, supportedVersion: number): void => {
  if (version > supportedVersion) {
    throw new Error(
      `The NaviSpot store was created by a newer version of NaviSpot (schema ${version}, this version supports ${supportedVersion}).`
    )
  }
}

/**
 * Runs `work` inside one immediate transaction and returns its result.
 *
 * The write lock is taken before `work` runs. When `work` throws, the transaction is rolled back
 * and the original error is rethrown, even when the rollback itself fails.
 */
export const runInTransaction = <Result>(database: DatabaseSync, work: () => Result): Result => {
  database.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    database.exec('COMMIT')
    return result
  } catch (error) {
    try {
      database.exec('ROLLBACK')
    } catch {}
    throw error
  }
}

/**
 * Brings the database up to the latest schema version inside one immediate transaction.
 *
 * Throws when the store was created by a newer version of NaviSpot. The version is re-read once
 * the write lock is held, so two processes opening the same file never apply a migration twice.
 * When a migration fails, every migration in the batch is rolled back and the original error is
 * rethrown.
 */
export const applyMigrations = (database: DatabaseSync, migrations: readonly string[] = MIGRATIONS): void => {
  const supportedVersion = migrations.length
  const initialVersion = readUserVersion(database)
  assertSupportedVersion(initialVersion, supportedVersion)
  if (initialVersion === supportedVersion) return

  runInTransaction(database, () => {
    const currentVersion = readUserVersion(database)
    assertSupportedVersion(currentVersion, supportedVersion)
    migrations.slice(currentVersion).forEach((migration) => database.exec(migration))
    database.exec(`PRAGMA user_version = ${supportedVersion}`)
  })
}

export const openDatabase = (filePath: string): DatabaseSync => {
  if (filePath !== IN_MEMORY_PATH) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
  }

  const database = new DatabaseSync(filePath)
  try {
    database.exec('PRAGMA busy_timeout = 5000')
    database.exec('PRAGMA journal_mode = WAL')
    database.exec('PRAGMA foreign_keys = ON')
    applyMigrations(database)
  } catch (error) {
    database.close()
    throw error
  }

  return database
}
