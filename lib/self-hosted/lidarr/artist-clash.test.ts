import { describe, expect, it } from 'vitest'
import { artistClashMessage, findArtistNameClash, findNewArtistClashes, newArtistClashMessage } from './artist-clash'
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

  it.each([
    ['Motörhead', 'Motorhead'],
    ['AC/DC', 'ACDC'],
    ['Panic! at the Disco', 'panic at  the disco'],
  ])('treats %s and %s as the same name', (existingName, newName) => {
    const existing = buildArtist({ artistName: existingName })

    expect(findArtistNameClash([existing], { artistName: newName, foreignArtistId: randomText('mb-artist') })).toEqual(existing)
  })

  it.each([
    (name: string): [string, string] => [`The ${name}`, name],
    (name: string): [string, string] => [`DJ ${name}`, name],
    (name: string): [string, string] => [`${name} With Sirens`, `${name} With`],
    (name: string): [string, string] => [`${name} vs Hero`, name],
    (name: string): [string, string] => [`${name} & Garfunkel`, `${name} and Garfunkel`],
  ])('keeps names apart that differ by more than case, accents, spacing or punctuation', (pairFor) => {
    const [existingName, newName] = pairFor(`Name${Math.random().toString(36).slice(2, 8)}`)

    expect(findArtistNameClash([buildArtist({ artistName: existingName })], { artistName: newName, foreignArtistId: randomText('mb-artist') })).toBeUndefined()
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

describe('findNewArtistClashes', () => {
  it('finds two different new artists sharing a name', () => {
    const artistName = randomText('Artist')
    const first = { artistName, foreignArtistId: randomText('mb-artist') }
    const second = { artistName: artistName.toUpperCase(), foreignArtistId: randomText('mb-artist') }

    expect([...findNewArtistClashes([first, second])].sort()).toEqual([first.foreignArtistId, second.foreignArtistId].sort())
  })

  it('finds no clash for the same new artist on two releases', () => {
    const artist = { artistName: randomText('Artist'), foreignArtistId: randomText('mb-artist') }

    expect(findNewArtistClashes([artist, { ...artist }]).size).toBe(0)
  })
})

describe('newArtistClashMessage', () => {
  it('names the artist and explains why the release cannot be requested', () => {
    const artistName = randomText('Artist')

    expect(newArtistClashMessage(artistName)).toBe(
      `Another release here is by a different artist called "${artistName}"; requesting both would block Lidarr's imports`,
    )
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
