import 'server-only'
import type { ReleaseMode, RequestItem } from '@/lib/self-hosted/sync/types'

export const MAX_RESOLVE_POSITIONS = 20

export const MAX_REQUEST_ITEMS = 200

export type ResolveBodyParseResult =
  | { ok: true; spotifyPlaylistId: string; positions: number[]; mode: ReleaseMode }
  | { ok: false; error: string }

export type RequestBodyParseResult =
  | { ok: true; spotifyPlaylistId: string; items: RequestItem[] }
  | { ok: false; error: string }

const RELEASE_MODES: readonly unknown[] = ['full-release', 'single'] satisfies ReleaseMode[]

const REQUEST_ID_PATTERN = /^[1-9]\d*$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== ''

const isPosition = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0

const isReleaseMode = (value: unknown): value is ReleaseMode => RELEASE_MODES.includes(value)

const parseItem = (value: unknown): RequestItem | null => {
  if (!isRecord(value)) return null

  const { position, foreignAlbumId, albumTitle, artistName, mode } = value
  const isValid =
    isPosition(position) &&
    isNonEmptyString(foreignAlbumId) &&
    isNonEmptyString(albumTitle) &&
    isNonEmptyString(artistName) &&
    isReleaseMode(mode)

  return isValid ? { position, foreignAlbumId, albumTitle, artistName, mode } : null
}

/**
 * Validates an untrusted body asking to resolve a playlist's missing songs to Lidarr releases.
 *
 * Returns the playlist id, the positions with repeats dropped and the release mode, or the first problem
 * found as a message safe to return to the browser. At most `MAX_RESOLVE_POSITIONS` positions are allowed.
 */
export const parseResolveBody = (body: unknown): ResolveBodyParseResult => {
  if (!isRecord(body) || !isNonEmptyString(body.spotifyPlaylistId)) {
    return { ok: false, error: 'spotifyPlaylistId is required' }
  }

  const { spotifyPlaylistId, positions, mode } = body

  if (!isReleaseMode(mode)) return { ok: false, error: 'mode must be full-release or single' }
  if (!Array.isArray(positions) || !positions.every(isPosition)) {
    return { ok: false, error: 'positions must be a list of track positions' }
  }
  if (positions.length > MAX_RESOLVE_POSITIONS) {
    return { ok: false, error: `Resolve at most ${MAX_RESOLVE_POSITIONS} songs at a time` }
  }

  return { ok: true, spotifyPlaylistId, positions: [...new Set(positions)], mode }
}

/**
 * Validates an untrusted body confirming release requests for a playlist's missing songs.
 *
 * Returns the playlist id and new items built only from the known fields, or the first problem found as a
 * message safe to return to the browser. At most `MAX_REQUEST_ITEMS` items are allowed.
 */
export const parseRequestBody = (body: unknown): RequestBodyParseResult => {
  if (!isRecord(body) || !isNonEmptyString(body.spotifyPlaylistId)) {
    return { ok: false, error: 'spotifyPlaylistId is required' }
  }

  const { spotifyPlaylistId, items } = body

  if (!Array.isArray(items)) return { ok: false, error: 'items must be a list' }
  if (items.length > MAX_REQUEST_ITEMS) {
    return { ok: false, error: `Request at most ${MAX_REQUEST_ITEMS} releases at a time` }
  }

  const parsedItems = items.map(parseItem)
  const invalidIndex = parsedItems.indexOf(null)
  if (invalidIndex !== -1) return { ok: false, error: `Item ${invalidIndex} is invalid` }

  return { ok: true, spotifyPlaylistId, items: parsedItems as RequestItem[] }
}

/**
 * Reads a release request id from a route segment, or returns null unless it is a positive whole number.
 */
export const parseRequestId = (value: string): number | null =>
  REQUEST_ID_PATTERN.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null
