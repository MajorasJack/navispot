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

export type WaitBodyParseResult =
  | { ok: true; spotifyPlaylistId: string; position: number; mode: ReleaseMode }
  | { ok: false; error: string }

export type WarmBodyParseResult = { ok: true; spotifyPlaylistId: string } | { ok: false; error: string }

export type CancelWaitBodyParseResult = { ok: true; trackKey: string } | { ok: false; error: string }

export const MAX_TRACK_KEY_LENGTH = 2000

const RELEASE_MODES: readonly unknown[] = ['full-release', 'single'] satisfies ReleaseMode[]

const REQUEST_ID_PATTERN = /^[1-9]\d*$/

const MAX_ID_LENGTH = 200

const MAX_NAME_LENGTH = 500

const ITEM_LENGTH_LIMITS: readonly [keyof RequestItem, number][] = [
  ['foreignAlbumId', MAX_ID_LENGTH],
  ['albumTitle', MAX_NAME_LENGTH],
  ['artistName', MAX_NAME_LENGTH],
]

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== ''

const isPosition = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0

const isReleaseMode = (value: unknown): value is ReleaseMode => RELEASE_MODES.includes(value)

const parseItem = (value: unknown, index: number): RequestItem | string => {
  if (!isRecord(value)) return `Item ${index} is invalid`

  const { position, foreignAlbumId, albumTitle, artistName, mode } = value
  const isValid =
    isPosition(position) &&
    isNonEmptyString(foreignAlbumId) &&
    isNonEmptyString(albumTitle) &&
    isNonEmptyString(artistName) &&
    isReleaseMode(mode)
  if (!isValid) return `Item ${index} is invalid`

  const item = { position, foreignAlbumId, albumTitle, artistName, mode }
  const overLimit = ITEM_LENGTH_LIMITS.find(([field, limit]) => String(item[field]).length > limit)

  return overLimit ? `Item ${index}: ${overLimit[0]} must be at most ${overLimit[1]} characters` : item
}

const playlistIdProblem = (body: unknown): string | null => {
  if (!isRecord(body) || !isNonEmptyString(body.spotifyPlaylistId)) return 'spotifyPlaylistId is required'
  if (body.spotifyPlaylistId.length > MAX_ID_LENGTH) {
    return `spotifyPlaylistId must be at most ${MAX_ID_LENGTH} characters`
  }

  return null
}

/**
 * Validates an untrusted body asking to resolve a playlist's missing songs to Lidarr releases.
 *
 * Returns the playlist id, the positions with repeats dropped and the release mode, or the first problem
 * found as a message safe to return to the browser. At most `MAX_RESOLVE_POSITIONS` positions are allowed,
 * and the playlist id is at most 200 characters.
 */
export const parseResolveBody = (body: unknown): ResolveBodyParseResult => {
  const playlistError = playlistIdProblem(body)
  if (playlistError !== null) return { ok: false, error: playlistError }

  const { spotifyPlaylistId, positions, mode } = body as { spotifyPlaylistId: string; positions: unknown; mode: unknown }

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
 * Validates an untrusted body asking to warm up the review of a playlist's missing songs.
 *
 * Returns the playlist id, or the first problem found as a message safe to return to the browser. The
 * playlist id is at most 200 characters; other fields are ignored.
 */
export const parseWarmBody = (body: unknown): WarmBodyParseResult => {
  const playlistError = playlistIdProblem(body)

  return playlistError === null
    ? { ok: true, spotifyPlaylistId: (body as { spotifyPlaylistId: string }).spotifyPlaylistId }
    : { ok: false, error: playlistError }
}

/**
 * Validates an untrusted body confirming release requests for a playlist's missing songs.
 *
 * Returns the playlist id and new items built only from the known fields, or the first problem found as a
 * message safe to return to the browser. At most `MAX_REQUEST_ITEMS` items are allowed; ids are at most 200
 * characters and album titles and artist names at most 500.
 */
export const parseRequestBody = (body: unknown): RequestBodyParseResult => {
  const playlistError = playlistIdProblem(body)
  if (playlistError !== null) return { ok: false, error: playlistError }

  const { spotifyPlaylistId, items } = body as { spotifyPlaylistId: string; items: unknown }

  if (!Array.isArray(items)) return { ok: false, error: 'items must be a list' }
  if (items.length > MAX_REQUEST_ITEMS) {
    return { ok: false, error: `Request at most ${MAX_REQUEST_ITEMS} releases at a time` }
  }

  const parsedItems = items.map(parseItem)
  const itemError = parsedItems.find((parsed) => typeof parsed === 'string')
  if (itemError !== undefined) return { ok: false, error: itemError }

  return { ok: true, spotifyPlaylistId, items: parsedItems as RequestItem[] }
}

/**
 * Reads a release request id from a route segment, or returns null unless it is a positive whole number.
 */
export const parseRequestId = (value: string): number | null =>
  REQUEST_ID_PATTERN.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null

/**
 * Validates an untrusted body asking to wait for MusicBrainz to know one of a playlist's songs.
 *
 * Returns the playlist id, the track position and the release mode, or the first problem found as a message
 * safe to return to the browser. The playlist id is at most 200 characters.
 */
export const parseWaitBody = (body: unknown): WaitBodyParseResult => {
  const playlistError = playlistIdProblem(body)
  if (playlistError !== null) return { ok: false, error: playlistError }

  const { spotifyPlaylistId, position, mode } = body as { spotifyPlaylistId: string; position: unknown; mode: unknown }

  if (!isPosition(position)) return { ok: false, error: 'position must be a track position' }
  if (!isReleaseMode(mode)) return { ok: false, error: 'mode must be full-release or single' }

  return { ok: true, spotifyPlaylistId, position, mode }
}

/**
 * Validates an untrusted body asking to stop waiting for MusicBrainz to know a song.
 *
 * Returns the track key exactly as given, or the first problem found as a message safe to return to the
 * browser. The key is at most `MAX_TRACK_KEY_LENGTH` characters: it is longer than the other ids because a
 * local file's key holds its title, artists and album.
 */
export const parseCancelWaitBody = (body: unknown): CancelWaitBodyParseResult => {
  if (!isRecord(body) || !isNonEmptyString(body.trackKey)) return { ok: false, error: 'trackKey is required' }
  if (body.trackKey.length > MAX_TRACK_KEY_LENGTH) {
    return { ok: false, error: `trackKey must be at most ${MAX_TRACK_KEY_LENGTH} characters` }
  }

  return { ok: true, trackKey: body.trackKey }
}
