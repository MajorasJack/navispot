// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { RequestItem } from '@/lib/self-hosted/sync/types'
import {
  MAX_REQUEST_ITEMS,
  MAX_TRACK_KEY_LENGTH,
  MAX_RESOLVE_POSITIONS,
  parseCancelWaitBody,
  parseRequestBody,
  parseRequestId,
  parseLookupBody,
  parseResolveBody,
  parseWaitBody,
  parseWarmBody,
} from './request-validation'

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`

const randomPosition = (): number => Math.floor(Math.random() * 500)

const buildItem = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  position: randomPosition(),
  foreignAlbumId: randomText('release-group'),
  albumTitle: randomText('album'),
  artistName: randomText('artist'),
  mode: 'full-release',
  ...overrides,
})

describe('parseResolveBody', () => {
  it('accepts a playlist, positions and a mode, dropping repeated positions', () => {
    const spotifyPlaylistId = randomText('playlist')

    expect(parseResolveBody({ spotifyPlaylistId, positions: [4, 1, 4], mode: 'single', extra: true })).toEqual({
      ok: true,
      spotifyPlaylistId,
      positions: [4, 1],
      mode: 'single',
    })
  })

  it.each([
    ['spotifyPlaylistId is required', null],
    ['spotifyPlaylistId is required', { positions: [1], mode: 'single' }],
    ['mode must be full-release or single', { spotifyPlaylistId: 'playlist', positions: [1], mode: 'album' }],
    ['positions must be a list of track positions', { spotifyPlaylistId: 'playlist', positions: 'all', mode: 'single' }],
    ['positions must be a list of track positions', { spotifyPlaylistId: 'playlist', positions: [1, -1], mode: 'single' }],
    ['positions must be a list of track positions', { spotifyPlaylistId: 'playlist', positions: [1.5], mode: 'single' }],
    ['spotifyPlaylistId must be at most 200 characters', { spotifyPlaylistId: 'p'.repeat(201), positions: [1], mode: 'single' }],
  ])('refuses body %# with "%s"', (error, body) => {
    expect(parseResolveBody(body)).toEqual({ ok: false, error })
  })

  it(`refuses more than ${MAX_RESOLVE_POSITIONS} positions`, () => {
    const positions = Array.from({ length: MAX_RESOLVE_POSITIONS + 1 }, (_, index) => index)

    expect(parseResolveBody({ spotifyPlaylistId: randomText('playlist'), positions, mode: 'full-release' })).toEqual({
      ok: false,
      error: 'Resolve at most 20 songs at a time',
    })
  })
})

describe('parseResolveBody with a chosen release', () => {
  it('accepts a chosen release', () => {
    const spotifyPlaylistId = randomText('playlist')
    const foreignAlbumId = randomText('release-group')

    expect(parseResolveBody({ spotifyPlaylistId, positions: [0], mode: 'full-release', foreignAlbumId })).toEqual({
      ok: true,
      spotifyPlaylistId,
      positions: [0],
      mode: 'full-release',
      foreignAlbumId,
    })
  })

  it.each([[''], [42], ['x'.repeat(201)]])('refuses a chosen release of %j', (foreignAlbumId) => {
    expect(parseResolveBody({ spotifyPlaylistId: randomText('playlist'), positions: [0], mode: 'single', foreignAlbumId })).toEqual({
      ok: false,
      error: 'foreignAlbumId must be 1 to 200 characters',
    })
  })
})

describe('parseLookupBody', () => {
  it('accepts an artist and a release, trimmed', () => {
    expect(parseLookupBody({ artist: '  These Streets ', release: ' Unfinished Business  ', extra: true })).toEqual({
      ok: true,
      artist: 'These Streets',
      release: 'Unfinished Business',
    })
  })

  it.each([[{ artist: 'In Her Own Words' }], [{ artist: 'In Her Own Words', release: '   ' }]])('accepts %j with no release', (body) => {
    expect(parseLookupBody(body)).toEqual({ ok: true, artist: 'In Her Own Words', release: '' })
  })

  it('accepts an artist and a release of 200 characters each', () => {
    expect(parseLookupBody({ artist: 'a'.repeat(200), release: 'r'.repeat(200) })).toEqual({ ok: true, artist: 'a'.repeat(200), release: 'r'.repeat(200) })
  })

  it.each([[{}], [{ artist: 7 }], [{ artist: '   ', release: 'Serotonin' }], [{ artist: 'x'.repeat(201) }], [null], [[]]])('refuses the artist of %j', (body) => {
    expect(parseLookupBody(body)).toEqual({ ok: false, error: 'artist must be 1 to 200 characters' })
  })

  it.each([[{ artist: 'Irate', release: 7 }], [{ artist: 'Irate', release: 'x'.repeat(201) }]])('refuses the release of %j', (body) => {
    expect(parseLookupBody(body)).toEqual({ ok: false, error: 'release must be at most 200 characters' })
  })
})

describe('parseRequestBody', () => {
  it('accepts a playlist and its items, keeping only the known fields', () => {
    const spotifyPlaylistId = randomText('playlist')
    const item = buildItem()

    expect(parseRequestBody({ spotifyPlaylistId, items: [{ ...item, extra: true }] })).toEqual({
      ok: true,
      spotifyPlaylistId,
      items: [item as unknown as RequestItem],
    })
  })

  it.each([
    ['spotifyPlaylistId is required', { items: [] }],
    ['items must be a list', { spotifyPlaylistId: 'playlist', items: {} }],
    ['Item 1 is invalid', { spotifyPlaylistId: 'playlist', items: [buildItem(), buildItem({ mode: 'album' })] }],
    ['Item 0 is invalid', { spotifyPlaylistId: 'playlist', items: [buildItem({ position: -1 })] }],
    ['Item 0 is invalid', { spotifyPlaylistId: 'playlist', items: [buildItem({ foreignAlbumId: '' })] }],
    ['Item 0 is invalid', { spotifyPlaylistId: 'playlist', items: [buildItem({ albumTitle: 7 })] }],
    ['Item 0 is invalid', { spotifyPlaylistId: 'playlist', items: [buildItem({ artistName: null })] }],
    ['spotifyPlaylistId must be at most 200 characters', { spotifyPlaylistId: 'p'.repeat(201), items: [] }],
    ['Item 0: foreignAlbumId must be at most 200 characters', { spotifyPlaylistId: 'playlist', items: [buildItem({ foreignAlbumId: 'a'.repeat(201) })] }],
    ['Item 0: albumTitle must be at most 500 characters', { spotifyPlaylistId: 'playlist', items: [buildItem({ albumTitle: 't'.repeat(501) })] }],
    ['Item 0: artistName must be at most 500 characters', { spotifyPlaylistId: 'playlist', items: [buildItem({ artistName: 'n'.repeat(501) })] }],
  ])('refuses body %# with "%s"', (error, body) => {
    expect(parseRequestBody(body)).toEqual({ ok: false, error })
  })

  it('accepts fields at their length limits', () => {
    const item = buildItem({ foreignAlbumId: 'a'.repeat(200), albumTitle: 't'.repeat(500), artistName: 'n'.repeat(500) })

    expect(parseRequestBody({ spotifyPlaylistId: 'p'.repeat(200), items: [item] }).ok).toBe(true)
  })

  it(`refuses more than ${MAX_REQUEST_ITEMS} items`, () => {
    const items = Array.from({ length: MAX_REQUEST_ITEMS + 1 }, () => buildItem())

    expect(parseRequestBody({ spotifyPlaylistId: randomText('playlist'), items })).toEqual({
      ok: false,
      error: 'Request at most 200 releases at a time',
    })
  })
})

describe('parseRequestId', () => {
  it('reads a positive whole number', () => {
    const id = Math.floor(Math.random() * 10_000) + 1

    expect(parseRequestId(String(id))).toBe(id)
  })

  it.each(['0', '-3', '1.5', 'abc', '', '01', '99999999999999999999'])('refuses %j', (value) => {
    expect(parseRequestId(value)).toBeNull()
  })
})

describe('parseWaitBody', () => {
  it('accepts a playlist, a position and a mode, dropping unknown fields', () => {
    const spotifyPlaylistId = randomText('playlist')
    const position = randomPosition()

    expect(parseWaitBody({ spotifyPlaylistId, position, mode: 'single', extra: true })).toEqual({
      ok: true,
      spotifyPlaylistId,
      position,
      mode: 'single',
    })
  })

  it('refuses a missing playlist id', () => {
    expect(parseWaitBody({ position: randomPosition(), mode: 'single' })).toEqual({
      ok: false,
      error: 'spotifyPlaylistId is required',
    })
  })

  it.each([1.5, -1, '3', null])('refuses the position %j', (position) => {
    expect(parseWaitBody({ spotifyPlaylistId: randomText('playlist'), position, mode: 'single' })).toEqual({
      ok: false,
      error: 'position must be a track position',
    })
  })

  it.each(['album', undefined])('refuses the mode %j', (mode) => {
    expect(parseWaitBody({ spotifyPlaylistId: randomText('playlist'), position: randomPosition(), mode })).toEqual({
      ok: false,
      error: 'mode must be full-release or single',
    })
  })
})

describe('parseCancelWaitBody', () => {
  it.each(['spotify:track:%27', 'local:100%|artist|album|1000'])('keeps the track key %j exactly as given', (trackKey) => {
    expect(parseCancelWaitBody({ trackKey, extra: true })).toEqual({ ok: true, trackKey })
  })

  it.each([{}, { trackKey: '' }, { trackKey: 3 }, null, []])('refuses %j', (body) => {
    expect(parseCancelWaitBody(body)).toEqual({ ok: false, error: 'trackKey is required' })
  })

  it('refuses a track key over the length limit', () => {
    expect(parseCancelWaitBody({ trackKey: 'k'.repeat(MAX_TRACK_KEY_LENGTH + 1) })).toEqual({
      ok: false,
      error: `trackKey must be at most ${MAX_TRACK_KEY_LENGTH} characters`,
    })
  })
})

describe('parseWarmBody', () => {
  it('accepts a playlist id, dropping unknown fields', () => {
    const spotifyPlaylistId = randomText('playlist')

    expect(parseWarmBody({ spotifyPlaylistId, positions: [1] })).toEqual({ ok: true, spotifyPlaylistId })
  })

  it.each([
    ['spotifyPlaylistId is required', null],
    ['spotifyPlaylistId is required', { spotifyPlaylistId: '' }],
    ['spotifyPlaylistId is required', { spotifyPlaylistId: 7 }],
    ['spotifyPlaylistId must be at most 200 characters', { spotifyPlaylistId: 'p'.repeat(201) }],
  ])('refuses body %# with "%s"', (error, body) => {
    expect(parseWarmBody(body)).toEqual({ ok: false, error })
  })
})
