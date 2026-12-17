import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MIGRATIONS } from './migrations'

export const DATABASE_FILE_NAME = 'navispot.db'

const IN_MEMORY_PATH = ':memory:'

const readUserVersion = (database: DatabaseSync): number =>
  (database.prepare('PRAGMA user_version').get() as { user_version: number }).user_version

const applyMigrations = (database: DatabaseSync): void => {
  const currentVersion = readUserVersion(database)
  if (currentVersion >= MIGRATIONS.length) return

  database.exec('BEGIN')
  try {
    MIGRATIONS.slice(currentVersion).forEach((migration) => database.exec(migration))
    database.exec(`PRAGMA user_version = ${MIGRATIONS.length}`)
    database.exec('COMMIT')
  } catch (error) {
    database.exec('ROLLBACK')
    throw error
  }
}

export const openDatabase = (filePath: string): DatabaseSync => {
  if (filePath !== IN_MEMORY_PATH) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
  }

  const database = new DatabaseSync(filePath)
  try {
    database.exec('PRAGMA journal_mode = WAL')
    database.exec('PRAGMA foreign_keys = ON')
    database.exec('PRAGMA busy_timeout = 5000')
    applyMigrations(database)
  } catch (error) {
    database.close()
    throw error
  }

  return database
}
