import { describe, expect, it } from 'vitest'
import { artistClashMessage, findArtistNameClash } from './artist-clash'
import type { LidarrArtist } from './types'

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`

const buildArtist = (overrides: Partial<LidarrArtist> = {}): LidarrArtist => ({
  id: Math.floor(Math.random() * 1000) + 1,
  artistName: `Artist ${Math.random().toString(36).slice(2)}`,
  foreignArtistId: randomText('mb-artist'),
  ...overrides,
})

describe('findArtistNameClash', () => {
  it('finds a library artist with the same name and a different MusicBrainz id', () => {
    const existing = buildArtist({ artistName: 'Asking Alexandria' })

    const clash = findArtistNameClash([existing], { artistName: 'Asking Alexandria', foreignArtistId: randomText('mb-artist') })

    expect(clash).toEqual(existing)
  })

  it('compares the names after normalising them', () => {
    const existing = buildArtist({ artistName: 'Malevolence' })

    const clash = findArtistNameClash([existing], { artistName: '  MALEVOLENCE ', foreignArtistId: randomText('mb-artist') })

    expect(clash).toEqual(existing)
  })

  it('compares non-Latin names case-folded', () => {
    const existing = buildArtist({ artistName: 'Кино' })

    const clash = findArtistNameClash([existing], { artistName: 'кино', foreignArtistId: randomText('mb-artist') })

    expect(clash).toEqual(existing)
  })

  it('finds no clash when the artist itself is in the library', () => {
    const artist = buildArtist()
    const namesake = buildArtist({ artistName: artist.artistName })

    const clash = findArtistNameClash([namesake, artist], { artistName: artist.artistName, foreignArtistId: artist.foreignArtistId })

    expect(clash).toBeUndefined()
  })

  it('finds no clash for an artist with a different name', () => {
    const clash = findArtistNameClash([buildArtist()], { artistName: randomText('Other'), foreignArtistId: randomText('mb-artist') })

    expect(clash).toBeUndefined()
  })
})

describe('artistClashMessage', () => {
  it('names the artist and explains why it was not added', () => {
    const artistName = randomText('Artist')

    expect(artistClashMessage(artistName)).toBe(
      `Lidarr already has a different artist called "${artistName}"; adding another would block its imports`,
    )
  })
})
