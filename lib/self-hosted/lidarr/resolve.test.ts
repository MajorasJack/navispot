import { describe, expect, it, vi, type Mock } from 'vitest'
import { MusicBrainzError, type MbReleaseGroup } from '@/lib/musicbrainz/server-client'
import { LidarrError, type LidarrAlbum, type LidarrAlbumLookup, type SongToResolve } from './types'
import { prefetchIsrcLookup, resolveSong } from './resolve'

const buildSong = (overrides: Partial<SongToResolve> = {}): SongToResolve => ({
  key: 'song-1',
  isrc: 'GBAYE0601498',
  artist: 'Daft Punk',
  album: 'Discovery',
  title: 'One More Time',
  mode: 'full-release',
  ...overrides,
})

const buildGroup = (overrides: Partial<MbReleaseGroup> = {}): MbReleaseGroup => ({
  id: 'group-id',
  title: 'Discovery',
  primaryType: 'Album',
  firstReleaseDate: '2001-03-12',
  ...overrides,
})

const buildAlbum = (overrides: Partial<LidarrAlbum> = {}): LidarrAlbum => ({
  title: 'Discovery',
  foreignAlbumId: 'group-id',
  albumType: 'Album',
  releaseDate: '2001-03-12T00:00:00Z',
  monitored: false,
  artist: { artistName: 'Daft Punk', foreignArtistId: 'artist-id' },
  ...overrides,
})

const buildLidarr = (lookupAlbums: LidarrAlbumLookup['lookupAlbums']): LidarrAlbumLookup => ({ lookupAlbums })

describe('resolveSong', () => {
  it('resolves by ISRC when Lidarr confirms the release group', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([buildAlbum()])
    const lookupIsrc = vi.fn().mockResolvedValue([buildGroup()])

    const result = await resolveSong(buildSong(), { lidarr: buildLidarr(lookupAlbums), lookupIsrc })

    expect(lookupAlbums).toHaveBeenCalledWith('lidarr:group-id', undefined)
    expect(result).toMatchObject({
      key: 'song-1',
      foundBy: 'isrc',
      fellBackToAlbum: false,
      release: {
        foreignAlbumId: 'group-id',
        title: 'Discovery',
        artistName: 'Daft Punk',
        foreignArtistId: 'artist-id',
        releaseType: 'Album',
        year: 2001,
      },
    })
  })

  it('never calls the ISRC lookup or errors for a song without an ISRC', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([buildAlbum()])
    const lookupIsrc = vi.fn()

    const result = await resolveSong(buildSong({ isrc: undefined }), {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc,
    })

    expect(lookupIsrc).not.toHaveBeenCalled()
    expect(lookupAlbums).toHaveBeenCalledWith('Daft Punk Discovery', undefined)
    expect(result.foundBy).toBe('text')
    expect(result.error).toBeUndefined()
  })

  it('falls back to text search when the ISRC lookup throws', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([buildAlbum()])
    const lookupIsrc = vi.fn().mockRejectedValue(new MusicBrainzError('MusicBrainz is unavailable', true))

    const result = await resolveSong(buildSong(), { lidarr: buildLidarr(lookupAlbums), lookupIsrc })

    expect(result.foundBy).toBe('text')
    expect(result.release?.foreignAlbumId).toBe('group-id')
  })

  it('falls back to text search when Lidarr returns no album for the release group', async () => {
    const lookupAlbums = vi
      .fn()
      .mockResolvedValueOnce([buildAlbum({ foreignAlbumId: 'other-id' })])
      .mockResolvedValueOnce([buildAlbum()])
    const lookupIsrc = vi.fn().mockResolvedValue([buildGroup()])

    const result = await resolveSong(buildSong(), { lidarr: buildLidarr(lookupAlbums), lookupIsrc })

    expect(lookupAlbums).toHaveBeenLastCalledWith('Daft Punk Discovery', undefined)
    expect(result.foundBy).toBe('text')
  })

  it('carries Lidarr identifiers for an album already in Lidarr', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([
      buildAlbum({
        id: 42,
        monitored: true,
        artist: {
          id: 7,
          artistName: 'Daft Punk',
          foreignArtistId: 'artist-id',
          metadataProfileId: 3,
        },
      }),
    ])

    const result = await resolveSong(buildSong({ isrc: undefined }), {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn(),
    })

    expect(result.release).toMatchObject({
      lidarrAlbumId: 42,
      monitored: true,
      artistMetadataProfileId: 3,
    })
  })

  it('omits Lidarr identifiers for an album not yet in Lidarr', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([buildAlbum()])

    const result = await resolveSong(buildSong({ isrc: undefined }), {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn(),
    })

    expect(result.release).not.toHaveProperty('lidarrAlbumId')
    expect(result.release).not.toHaveProperty('monitored')
    expect(result.release).not.toHaveProperty('artistMetadataProfileId')
  })

  it('maps unknown album types to Other', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([buildAlbum({ albumType: 'Broadcast' })])

    const result = await resolveSong(buildSong({ isrc: undefined }), {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn(),
    })

    expect(result.release?.releaseType).toBe('Other')
  })

  it('reports fellBackToAlbum when the single mode falls back to an album', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([buildAlbum({ title: 'One More Time Collection' })])

    const result = await resolveSong(buildSong({ isrc: undefined, mode: 'single', album: 'One More Time Collection' }), {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn(),
    })

    expect(result.fellBackToAlbum).toBe(true)
  })

  it('looks up the full release by artist and album when the title lookups find no single', async () => {
    const lookupAlbums = vi.fn(async (term: string) =>
      term === 'Daft Punk Discovery' ? [buildAlbum()] : [buildAlbum({ foreignAlbumId: 'live-album', title: 'Alive 2007' })],
    )

    const result = await resolveSong(buildSong({ isrc: undefined, mode: 'single' }), {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn(),
    })

    expect(lookupAlbums.mock.calls.map(([term]) => [term])).toEqual([['Daft Punk One More Time'], ['One More Time'], ['Daft Punk Discovery']])
    expect(result).toMatchObject({ foundBy: 'text', fellBackToAlbum: true, release: { foreignAlbumId: 'group-id' } })
  })

  it('searches the terms of a single in order and then the album terms', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([])

    await resolveSong(buildSong({ isrc: undefined, mode: 'single', title: 'One More Time (feat. Romanthony)' }), {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn(),
    })

    expect(lookupAlbums.mock.calls.map(([term]) => [term])).toEqual([
      ['Daft Punk One More Time (feat. Romanthony)'],
      ['Daft Punk One More Time'],
      ['One More Time'],
      ['Daft Punk Discovery'],
      ['Discovery'],
    ])
  })

  it('searches the terms of a full release in order', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([])

    await resolveSong(buildSong({ isrc: undefined }), { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn() })

    expect(lookupAlbums.mock.calls.map(([term]) => [term])).toEqual([['Daft Punk Discovery'], ['Discovery'], ['Daft Punk One More Time']])
  })

  it('never searches the artist alone when the album is empty', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([])

    await resolveSong(buildSong({ isrc: undefined, mode: 'single', artist: 'Knife Party', title: 'Centipede', album: '' }), {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn(),
    })

    expect(lookupAlbums.mock.calls.map(([term]) => [term])).toEqual([['Knife Party Centipede'], ['Centipede']])
  })

  it('moves on to the next term when Lidarr answers 503 and finds the album', async () => {
    const lookupAlbums = vi.fn(async (term: string) => {
      if (term === 'Daft Punk Discovery') throw new LidarrError('bad-response', 'status 503', 503)

      return [buildAlbum()]
    })

    const result = await resolveSong(buildSong({ isrc: undefined }), { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn() })

    expect(result).toMatchObject({ foundBy: 'text', release: { foreignAlbumId: 'group-id' } })
    expect(result.error).toBeUndefined()
  })

  it('reports no release rather than an error when one term returned nothing and the others were not found', async () => {
    const lookupAlbums = vi.fn(async (term: string) => {
      if (term === 'Discovery') return []
      throw new LidarrError('not-found', 'status 404', 404)
    })

    const result = await resolveSong(buildSong({ isrc: undefined }), { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn() })

    expect(result).toEqual({ key: 'song-1', release: null, foundBy: null, fellBackToAlbum: false })
  })

  it("reports Lidarr's metadata server as busy when a term failed with a 5xx and nothing was found", async () => {
    const lookupAlbums = vi.fn(async (term: string) => {
      if (term === 'Discovery') return []
      throw new LidarrError('bad-response', 'status 503', 503)
    })

    const result = await resolveSong(buildSong({ isrc: undefined }), { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn() })

    expect(result).toEqual({
      key: 'song-1',
      release: null,
      foundBy: null,
      fellBackToAlbum: false,
      error: "Lidarr's metadata server is busy — try again",
      errorKind: 'temporary',
    })
  })

  it('reports an error when every term fails', async () => {
    const lookupAlbums = vi.fn().mockRejectedValue(new LidarrError('bad-response', 'Lidarr returned an unexpected response'))

    const result = await resolveSong(buildSong({ isrc: undefined }), { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn() })

    expect(result).toMatchObject({ error: 'Lidarr returned an unexpected response', errorKind: 'permanent' })
  })

  it.each([500, 502, 503, 504])("reports Lidarr's metadata server as busy when every term answers %i", async (status) => {
    const lookupAlbums = vi.fn().mockRejectedValue(new LidarrError('bad-response', `status ${status}`, status))

    const result = await resolveSong(
      buildSong({ isrc: undefined, mode: 'single', artist: 'Knife Party', title: 'Centipede', album: '' }),
      { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn() },
    )

    expect(result).toMatchObject({ error: "Lidarr's metadata server is busy — try again", errorKind: 'temporary' })
  })

  it('stops searching when Lidarr rejects the API key', async () => {
    const lookupAlbums = vi.fn().mockRejectedValue(new LidarrError('unauthorised', 'secret', 401))

    await resolveSong(buildSong({ isrc: undefined }), { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn() })

    expect(lookupAlbums).toHaveBeenCalledTimes(1)
  })

  it('does not run the album lookup when the title lookup finds a single', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([buildAlbum({ title: 'One More Time', albumType: 'Single' })])

    const result = await resolveSong(buildSong({ isrc: undefined, mode: 'single' }), {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn(),
    })

    expect(lookupAlbums).toHaveBeenCalledTimes(1)
    expect(result.fellBackToAlbum).toBe(false)
  })

  it('returns no release when nothing is found', async () => {
    const result = await resolveSong(buildSong({ isrc: undefined }), {
      lidarr: buildLidarr(vi.fn().mockResolvedValue([])),
      lookupIsrc: vi.fn(),
    })

    expect(result).toEqual({ key: 'song-1', release: null, foundBy: null, fellBackToAlbum: false })
  })

  it('reports the API key when Lidarr is unauthorised', async () => {
    const lookupAlbums = vi.fn().mockRejectedValue(new LidarrError('unauthorised', 'secret', 401))

    const result = await resolveSong(buildSong({ isrc: undefined }), {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn(),
    })

    expect(result).toMatchObject({ release: null, error: expect.stringContaining('API key'), errorKind: 'permanent' })
  })

  it('reports Lidarr as unreachable', async () => {
    const lookupAlbums = vi.fn().mockRejectedValue(new LidarrError('unreachable', 'http://lidarr.local'))

    const result = await resolveSong(buildSong({ isrc: undefined }), {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn(),
    })

    expect(result).toMatchObject({ error: 'Lidarr could not be reached', errorKind: 'temporary' })
  })

  it('reports a generic error for other Lidarr failures', async () => {
    const lookupAlbums = vi.fn().mockRejectedValue(new LidarrError('not-found', 'status 404', 404))

    const result = await resolveSong(buildSong({ isrc: undefined }), {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn(),
    })

    expect(result.error).toBe('Lidarr returned an unexpected response')
  })

  it('returns a generic error instead of throwing for a non-Lidarr failure', async () => {
    const lookupAlbums = vi.fn().mockRejectedValue(new TypeError('boom'))

    const result = await resolveSong(buildSong({ isrc: undefined }), {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn(),
    })

    expect(result.release).toBeNull()
    expect(result.error).toBe('Lidarr returned an unexpected response')
  })
})

describe('resolveSong MusicBrainz fallback', () => {
  const song = buildSong({ isrc: undefined, artist: 'Disgracing', album: 'Abyss', title: 'Hollow' })
  const textMissThen = (albums: LidarrAlbum[]): Mock<(term: string) => Promise<LidarrAlbum[]>> =>
    vi.fn(async (term: string): Promise<LidarrAlbum[]> => (term.startsWith('lidarr:') ? albums : []))

  it('resolves through the release group MusicBrainz finds when the text search finds nothing', async () => {
    const lookupAlbums = textMissThen([
      buildAlbum({ foreignAlbumId: 'group-ep', title: 'Abyss', albumType: 'EP', artist: { artistName: 'Disgracing', foreignArtistId: 'artist-id' } }),
    ])
    const searchRecordings = vi.fn().mockResolvedValue([buildGroup({ id: 'group-ep', title: 'Abyss', primaryType: 'EP' })])

    const result = await resolveSong(song, { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn(), searchRecordings })

    expect(searchRecordings).toHaveBeenCalledWith('Disgracing', 'Hollow', undefined)
    expect(lookupAlbums).toHaveBeenLastCalledWith('lidarr:group-ep', undefined)
    expect(result).toMatchObject({ foundBy: 'text', fellBackToAlbum: false, release: { foreignAlbumId: 'group-ep', title: 'Abyss' } })
  })

  it('does not search MusicBrainz when the text search finds a release', async () => {
    const searchRecordings = vi.fn()

    await resolveSong(buildSong({ isrc: undefined }), {
      lidarr: buildLidarr(vi.fn().mockResolvedValue([buildAlbum()])),
      lookupIsrc: vi.fn(),
      searchRecordings,
    })

    expect(searchRecordings).not.toHaveBeenCalled()
  })

  it('prefers the single release group in single mode', async () => {
    const lookupAlbums = textMissThen([
      buildAlbum({ foreignAlbumId: 'group-single', title: 'Hollow', albumType: 'Single', artist: { artistName: 'Disgracing', foreignArtistId: 'artist-id' } }),
    ])
    const searchRecordings = vi.fn().mockResolvedValue([
      buildGroup({ id: 'group-ep', title: 'Abyss', primaryType: 'EP' }),
      buildGroup({ id: 'group-single', title: 'Hollow', primaryType: 'Single' }),
    ])

    const result = await resolveSong({ ...song, mode: 'single' }, { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn(), searchRecordings })

    expect(result).toMatchObject({ foundBy: 'text', fellBackToAlbum: false, release: { foreignAlbumId: 'group-single' } })
  })

  it('reports no release with an error when the MusicBrainz search fails', async () => {
    const searchRecordings = vi.fn().mockRejectedValue(new MusicBrainzError('MusicBrainz is unavailable', true))

    const result = await resolveSong(song, { lidarr: buildLidarr(textMissThen([])), lookupIsrc: vi.fn(), searchRecordings })

    expect(result).toEqual({
      key: 'song-1',
      release: null,
      foundBy: null,
      fellBackToAlbum: false,
      error: 'MusicBrainz is busy — try again',
      errorKind: 'temporary',
    })
  })
})

describe('resolveSong after a failed ISRC lookup', () => {
  const isrcSong = buildSong({ isrc: 'USYBL1300902', artist: 'Datsik', album: 'Let It Burn', title: 'Scum' })
  const failedIsrc = vi.fn().mockRejectedValue(new MusicBrainzError('MusicBrainz is unavailable', true))

  it('reports MusicBrainz as busy when the later stages find nothing', async () => {
    const result = await resolveSong(isrcSong, {
      lidarr: buildLidarr(vi.fn().mockResolvedValue([])),
      lookupIsrc: failedIsrc,
      searchRecordings: vi.fn().mockResolvedValue([]),
    })

    expect(result).toEqual({
      key: 'song-1',
      release: null,
      foundBy: null,
      fellBackToAlbum: false,
      error: 'MusicBrainz is busy — try again',
      errorKind: 'temporary',
    })
  })

  it('still tries the text and recording searches', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([])
    const searchRecordings = vi.fn().mockResolvedValue([])

    await resolveSong(isrcSong, { lidarr: buildLidarr(lookupAlbums), lookupIsrc: failedIsrc, searchRecordings })

    expect({ textSearched: lookupAlbums.mock.calls.length > 0, recordingSearched: searchRecordings.mock.calls.length }).toEqual({
      textSearched: true,
      recordingSearched: 1,
    })
  })

  it("reports Lidarr's metadata server as busy when confirming the ISRC's release group failed", async () => {
    const lookupAlbums = vi.fn(async (term: string): Promise<LidarrAlbum[]> => {
      if (term.startsWith('lidarr:')) throw new LidarrError('bad-response', 'status 503', 503)
      return []
    })

    const result = await resolveSong(isrcSong, {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn().mockResolvedValue([buildGroup({ title: 'Let It Burn' })]),
    })

    expect(result).toMatchObject({ error: "Lidarr's metadata server is busy — try again", errorKind: 'temporary' })
  })

  it('treats a Lidarr 404 for the ISRC release group as no match and reports a plain not-found', async () => {
    const lookupAlbums = vi.fn(async (term: string): Promise<LidarrAlbum[]> => {
      if (term.startsWith('lidarr:')) throw new LidarrError('not-found', 'status 404', 404)
      return []
    })

    const result = await resolveSong(isrcSong, {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn().mockResolvedValue([buildGroup({ title: 'Let It Burn' })]),
      searchRecordings: vi.fn().mockResolvedValue([]),
    })

    expect(result).toEqual({ key: 'song-1', release: null, foundBy: null, fellBackToAlbum: false })
  })

  it('still finds the song by text after a Lidarr 404 for the ISRC release group', async () => {
    const textAlbum = buildAlbum({ title: 'Let It Burn', foreignAlbumId: 'text-group', artist: { artistName: 'Datsik', foreignArtistId: 'datsik' } })
    const lookupAlbums = vi.fn(async (term: string): Promise<LidarrAlbum[]> => {
      if (term.startsWith('lidarr:')) throw new LidarrError('not-found', 'status 404', 404)
      return [textAlbum]
    })

    const result = await resolveSong(isrcSong, {
      lidarr: buildLidarr(lookupAlbums),
      lookupIsrc: vi.fn().mockResolvedValue([buildGroup({ title: 'Let It Burn' })]),
    })

    expect(result).toMatchObject({ foundBy: 'text', release: { foreignAlbumId: 'text-group' } })
  })

  it('treats a lasting ISRC lookup failure as no match rather than busy', async () => {
    const result = await resolveSong(isrcSong, {
      lidarr: buildLidarr(vi.fn().mockResolvedValue([])),
      lookupIsrc: vi.fn().mockRejectedValue(new MusicBrainzError('MusicBrainz responded with status 400', false)),
      searchRecordings: vi.fn().mockResolvedValue([]),
    })

    expect(result).toEqual({ key: 'song-1', release: null, foundBy: null, fellBackToAlbum: false })
  })

  it('reports a plain not-found for a song without an ISRC failure', async () => {
    const result = await resolveSong(isrcSong, {
      lidarr: buildLidarr(vi.fn().mockResolvedValue([])),
      lookupIsrc: vi.fn().mockResolvedValue([]),
      searchRecordings: vi.fn().mockResolvedValue([]),
    })

    expect(result).toEqual({ key: 'song-1', release: null, foundBy: null, fellBackToAlbum: false })
  })
})

describe('resolveSong ISRC fallback to the artist release', () => {
  const datsikSong = buildSong({ isrc: 'USYBL1300902', artist: 'Datsik', album: 'Let It Burn', title: 'Scum' })
  const partTwo = buildGroup({ id: 'part-two', title: 'Let It Burn, Part Two LP', primaryType: 'Album', firstReleaseDate: '2013-06-04', artistNames: ['Datsik'] })
  const compilation = buildGroup({
    id: 'compilation',
    title: 'Bass Nation',
    primaryType: 'Album',
    firstReleaseDate: '2013-01-01',
    secondaryTypes: ['Compilation'],
    artistNames: ['Various Artists'],
  })
  const lidarrAlbumFor = (group: MbReleaseGroup): LidarrAlbum =>
    buildAlbum({ title: group.title, foreignAlbumId: group.id, artist: { artistName: 'Datsik', foreignArtistId: 'datsik' } })

  it("picks the artist's album when no ISRC release group title matches the song's album", async () => {
    const lookupAlbums = vi.fn(async (term: string): Promise<LidarrAlbum[]> =>
      [partTwo, compilation].filter(({ id }) => term === `lidarr:${id}`).map(lidarrAlbumFor),
    )

    const result = await resolveSong(datsikSong, { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn().mockResolvedValue([compilation, partTwo]) })

    expect(result).toMatchObject({ foundBy: 'isrc', release: { foreignAlbumId: 'part-two' } })
  })

  it('does not use the fallback for groups from the recording search', async () => {
    const lookupAlbums = vi.fn(async (term: string): Promise<LidarrAlbum[]> => (term === 'lidarr:part-two' ? [lidarrAlbumFor(partTwo)] : []))

    const result = await resolveSong(
      { ...datsikSong, isrc: undefined },
      { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn(), searchRecordings: vi.fn().mockResolvedValue([partTwo]) },
    )

    expect(result.release).toBeNull()
  })
})

describe('resolveSong recording search failures', () => {
  const song = buildSong({ isrc: undefined, artist: 'Disgracing', album: 'Abyss', title: 'Hollow' })

  it.each([
    new MusicBrainzError('MusicBrainz responded with status 400', false),
    new MusicBrainzError('MusicBrainz returned an unreadable response', false),
  ])('reports a lasting MusicBrainz failure as permanent: $message', async (failure) => {
    const result = await resolveSong(song, {
      lidarr: buildLidarr(vi.fn().mockResolvedValue([])),
      lookupIsrc: vi.fn(),
      searchRecordings: vi.fn().mockRejectedValue(failure),
    })

    expect(result).toMatchObject({ error: 'MusicBrainz returned an unexpected response', errorKind: 'permanent' })
  })
})

describe('prefetchIsrcLookup', () => {
  it('looks up every ISRC of the songs in one batch', () => {
    const lookupMany = vi.fn().mockResolvedValue(new Map())

    prefetchIsrcLookup(
      [buildSong({ key: 'a', isrc: 'GBAYE0601498' }), buildSong({ key: 'b', isrc: undefined }), buildSong({ key: 'c', isrc: 'USUM71703861' })],
      lookupMany,
    )

    expect(lookupMany.mock.calls.map(([isrcs]) => [isrcs])).toEqual([[['GBAYE0601498', 'USUM71703861']]])
  })

  it('does not look anything up when no song has an ISRC', () => {
    const lookupMany = vi.fn()

    prefetchIsrcLookup([buildSong({ isrc: undefined })], lookupMany)

    expect(lookupMany).not.toHaveBeenCalled()
  })

  it('answers a lookup from the batch result by the normalised ISRC', async () => {
    const lookupIsrc = prefetchIsrcLookup(
      [buildSong()],
      vi.fn().mockResolvedValue(new Map([['GBAYE0601498', [buildGroup()]]])),
    )

    await expect(lookupIsrc('gbaye0601498')).resolves.toEqual([buildGroup()])
  })

  it('answers an ISRC missing from the batch result with an empty list', async () => {
    const lookupIsrc = prefetchIsrcLookup([buildSong()], vi.fn().mockResolvedValue(new Map()))

    await expect(lookupIsrc('GBAYE0601498')).resolves.toEqual([])
  })

  it('rejects every lookup when the batch fails', async () => {
    const lookupIsrc = prefetchIsrcLookup([buildSong()], vi.fn().mockRejectedValue(new MusicBrainzError('MusicBrainz is unavailable', true)))

    await expect(lookupIsrc('GBAYE0601498')).rejects.toThrow('MusicBrainz is unavailable')
  })

  it('falls back to text search for a song whose batch lookup failed', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([buildAlbum()])
    const lookupIsrc = prefetchIsrcLookup([buildSong()], vi.fn().mockRejectedValue(new MusicBrainzError('MusicBrainz is unavailable', true)))

    const result = await resolveSong(buildSong(), { lidarr: buildLidarr(lookupAlbums), lookupIsrc })

    expect(result).toMatchObject({ foundBy: 'text', release: { foreignAlbumId: 'group-id' } })
  })
})

describe('resolveSong with a caller signal', () => {
  const abortedSignal = (): AbortSignal => {
    const controller = new AbortController()
    controller.abort()
    return controller.signal
  }
  const abortError = (): DOMException => new DOMException('The operation was aborted.', 'AbortError')

  it('passes the signal to the Lidarr lookups and the recording search', async () => {
    const signal = new AbortController().signal
    const lookupAlbums = vi.fn().mockResolvedValue([])
    const searchRecordings = vi.fn().mockResolvedValue([])

    await resolveSong(buildSong({ isrc: undefined }), { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn(), searchRecordings, signal })

    expect({
      lidarrSignals: lookupAlbums.mock.calls.every(([, passed]) => passed === signal),
      recordingSignal: searchRecordings.mock.calls[0][2],
    }).toEqual({ lidarrSignals: true, recordingSignal: signal })
  })

  it('rejects instead of reporting MusicBrainz as busy when the ISRC lookup was aborted', async () => {
    const signal = abortedSignal()

    const resolving = resolveSong(buildSong(), {
      lidarr: buildLidarr(vi.fn().mockResolvedValue([])),
      lookupIsrc: vi.fn().mockRejectedValue(abortError()),
      signal,
    })

    await expect(resolving).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('rejects instead of reporting MusicBrainz as busy when the recording search was aborted', async () => {
    const signal = abortedSignal()

    const resolving = resolveSong(buildSong({ isrc: undefined }), {
      lidarr: buildLidarr(vi.fn().mockResolvedValue([])),
      lookupIsrc: vi.fn(),
      searchRecordings: vi.fn().mockRejectedValue(abortError()),
      signal,
    })

    await expect(resolving).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('rejects instead of reporting an error when a Lidarr lookup was aborted', async () => {
    const signal = abortedSignal()

    const resolving = resolveSong(buildSong({ isrc: undefined }), {
      lidarr: buildLidarr(vi.fn().mockRejectedValue(abortError())),
      lookupIsrc: vi.fn(),
      signal,
    })

    await expect(resolving).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('prefetchIsrcLookup with a caller signal', () => {
  it('passes the signal to the batched lookup', () => {
    const signal = new AbortController().signal
    const lookupMany = vi.fn().mockResolvedValue(new Map())

    prefetchIsrcLookup([buildSong()], lookupMany, signal)

    expect(lookupMany.mock.calls[0][1]).toBe(signal)
  })
})

describe('resolveSong with a qualified artist name', () => {
  const irateAlbum = buildAlbum({
    foreignAlbumId: 'irate-1134',
    title: '11:34',
    artist: { artistName: 'Irate', foreignArtistId: '2384603e-edc6-475e-b997-4570258d5931' },
  })
  const unrelatedAlbums = Array.from({ length: 10 }, (_, index) =>
    buildAlbum({ foreignAlbumId: `unrelated-${index}`, title: `Unrelated ${index}`, artist: { artistName: `Band ${index}`, foreignArtistId: `band-${index}` } }),
  )
  const irateSong = buildSong({ isrc: undefined, artist: 'Irate (NYC)', album: '1134', title: 'Burning Bridges' })

  it('searches again without the qualifier and finds the release', async () => {
    const lookupAlbums = vi.fn(async (term: string): Promise<LidarrAlbum[]> =>
      term === 'Irate 1134' ? [irateAlbum] : term === 'Irate (NYC) 1134' ? unrelatedAlbums : [],
    )

    const result = await resolveSong(irateSong, { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn() })

    expect(result).toMatchObject({ foundBy: 'text', release: { foreignAlbumId: 'irate-1134', artistName: 'Irate' } })
  })

  it('searches with the full artist name first', async () => {
    const lookupAlbums = vi.fn(async (term: string): Promise<LidarrAlbum[]> => (term === 'Irate 1134' ? [irateAlbum] : []))

    await resolveSong(irateSong, { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn() })

    expect(lookupAlbums.mock.calls[0][0]).toBe('Irate (NYC) 1134')
  })

  it('does not search again when the full artist name finds the release', async () => {
    const lookupAlbums = vi.fn(async (term: string): Promise<LidarrAlbum[]> => (term === 'Irate (NYC) 1134' ? [irateAlbum] : []))

    await resolveSong(irateSong, { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn() })

    expect(lookupAlbums.mock.calls.map(([term]) => term)).toEqual(['Irate (NYC) 1134'])
  })

  it('accepts nothing from the search without the qualifier when the album does not match', async () => {
    const lookupAlbums = vi.fn(async (term: string): Promise<LidarrAlbum[]> =>
      term.startsWith('Irate ') && !term.startsWith('Irate (') ? [{ ...irateAlbum, title: 'Something Else Entirely' }] : [],
    )

    const result = await resolveSong(irateSong, { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn() })

    expect(result.release).toBeNull()
  })

  it('does not search again for an artist without a qualifier', async () => {
    const lookupAlbums = vi.fn().mockResolvedValue([])

    await resolveSong(buildSong({ isrc: undefined }), { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn() })

    expect(lookupAlbums.mock.calls.map(([term]) => term)).toEqual(['Daft Punk Discovery', 'Discovery', 'Daft Punk One More Time'])
  })

  it('searches MusicBrainz recordings again without the qualifier', async () => {
    const lookupAlbums = vi.fn(async (term: string): Promise<LidarrAlbum[]> => (term === 'lidarr:irate-1134' ? [irateAlbum] : []))
    const searchRecordings = vi.fn(async (artist: string): Promise<MbReleaseGroup[]> =>
      artist === 'Irate' ? [buildGroup({ id: 'irate-1134', title: '11:34' })] : [],
    )

    const result = await resolveSong(irateSong, { lidarr: buildLidarr(lookupAlbums), lookupIsrc: vi.fn(), searchRecordings })

    expect({ artists: searchRecordings.mock.calls.map(([artist]) => artist), found: result.release?.foreignAlbumId }).toEqual({
      artists: ['Irate (NYC)', 'Irate'],
      found: 'irate-1134',
    })
  })
})

