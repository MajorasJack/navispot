// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { RequestItem } from '@/lib/self-hosted/sync/types'
import {
  MAX_REQUEST_ITEMS,
  MAX_RESOLVE_POSITIONS,
  parseRequestBody,
  parseRequestId,
  parseResolveBody,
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
    [null, 'spotifyPlaylistId is required'],
    [{ positions: [1], mode: 'single' }, 'spotifyPlaylistId is required'],
    [{ spotifyPlaylistId: 'playlist', positions: [1], mode: 'album' }, 'mode must be full-release or single'],
    [{ spotifyPlaylistId: 'playlist', positions: 'all', mode: 'single' }, 'positions must be a list of track positions'],
    [{ spotifyPlaylistId: 'playlist', positions: [1, -1], mode: 'single' }, 'positions must be a list of track positions'],
    [{ spotifyPlaylistId: 'playlist', positions: [1.5], mode: 'single' }, 'positions must be a list of track positions'],
  ])('refuses %j', (body, error) => {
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
    [{ items: [] }, 'spotifyPlaylistId is required'],
    [{ spotifyPlaylistId: 'playlist', items: {} }, 'items must be a list'],
    [{ spotifyPlaylistId: 'playlist', items: [buildItem(), buildItem({ mode: 'album' })] }, 'Item 1 is invalid'],
    [{ spotifyPlaylistId: 'playlist', items: [buildItem({ position: -1 })] }, 'Item 0 is invalid'],
    [{ spotifyPlaylistId: 'playlist', items: [buildItem({ foreignAlbumId: '' })] }, 'Item 0 is invalid'],
    [{ spotifyPlaylistId: 'playlist', items: [buildItem({ albumTitle: 7 })] }, 'Item 0 is invalid'],
    [{ spotifyPlaylistId: 'playlist', items: [buildItem({ artistName: null })] }, 'Item 0 is invalid'],
  ])('refuses %j', (body, error) => {
    expect(parseRequestBody(body)).toEqual({ ok: false, error })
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
