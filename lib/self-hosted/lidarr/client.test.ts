import { afterEach, describe, expect, it, vi } from 'vitest'
import { createLidarrClient } from './client'
import { LidarrError, type LidarrAlbum, type LidarrAlbumLookup } from './types'

const config = { url: 'http://lidarr:8686', apiKey: 'secret-key' }

const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const stubFetch = (...responses: Array<Response | Error>) => {
  const fetchMock = vi.fn()
  for (const response of responses) {
    if (response instanceof Error) fetchMock.mockRejectedValueOnce(response)
    else fetchMock.mockResolvedValueOnce(response)
  }
  vi.stubGlobal('fetch', fetchMock)

  return fetchMock
}

const callAt = (fetchMock: ReturnType<typeof vi.fn>, index = 0): { url: string; init: RequestInit } => ({
  url: fetchMock.mock.calls[index][0] as string,
  init: fetchMock.mock.calls[index][1] as RequestInit,
})

const album: LidarrAlbum = {
  title: 'Discovery',
  foreignAlbumId: 'mb-album',
  albumType: 'Album',
  monitored: false,
  artist: { artistName: 'Daft Punk', foreignArtistId: 'mb-artist' },
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createLidarrClient', () => {
  it('sends the API key to the v1 API', async () => {
    const fetchMock = stubFetch(jsonResponse([]))

    await createLidarrClient(config).lookupAlbums('daft punk')

    const { url, init } = callAt(fetchMock)
    expect(url).toBe('http://lidarr:8686/api/v1/album/lookup?term=daft%20punk')
    expect(new Headers(init.headers).get('X-Api-Key')).toBe('secret-key')
  })

  it('satisfies the album lookup used by the resolver', () => {
    const lookup: LidarrAlbumLookup = createLidarrClient(config)

    expect(typeof lookup.lookupAlbums).toBe('function')
  })

  it('gets an album by id', async () => {
    const fetchMock = stubFetch(jsonResponse({ ...album, id: 5 }))

    const result = await createLidarrClient(config).getAlbum(5)

    expect(callAt(fetchMock).url).toBe('http://lidarr:8686/api/v1/album/5')
    expect(result.id).toBe(5)
  })

  it('posts an album search command and returns the command id', async () => {
    const fetchMock = stubFetch(jsonResponse({ id: 42 }))

    const commandId = await createLidarrClient(config).searchAlbum(7)

    const { url, init } = callAt(fetchMock)
    expect(url).toBe('http://lidarr:8686/api/v1/command')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({ name: 'AlbumSearch', albumIds: [7] })
    expect(commandId).toBe(42)
  })

  it('returns null for a command Lidarr no longer knows', async () => {
    stubFetch(jsonResponse({}, 404))

    await expect(createLidarrClient(config).getCommandStatus(1)).resolves.toBeNull()
  })

  it.each([
    ['queued', 'queued'],
    ['started', 'started'],
    ['completed', 'completed'],
    ['failed', 'failed'],
    ['aborted', 'failed'],
    ['cancelled', 'failed'],
  ])('maps the command status %s to %s', async (lidarrStatus, expected) => {
    stubFetch(jsonResponse({ id: 1, status: lidarrStatus }))

    await expect(createLidarrClient(config).getCommandStatus(1)).resolves.toBe(expected)
  })

  it('monitors an artist through the editor endpoint', async () => {
    const fetchMock = stubFetch(jsonResponse([]))

    await createLidarrClient(config).setArtistMonitored(3)

    const { url, init } = callAt(fetchMock)
    expect(url).toBe('http://lidarr:8686/api/v1/artist/editor')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body as string)).toEqual({ artistIds: [3], monitored: true })
  })

  it('monitors an album', async () => {
    const fetchMock = stubFetch(jsonResponse([]))

    await createLidarrClient(config).setAlbumMonitored(9)

    const { url, init } = callAt(fetchMock)
    expect(url).toBe('http://lidarr:8686/api/v1/album/monitor')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body as string)).toEqual({ albumIds: [9], monitored: true })
  })

  it('adds an album with the target and without starting a search', async () => {
    const created = { ...album, id: 11, artistId: 4, monitored: true }
    const fetchMock = stubFetch(jsonResponse(created))

    const result = await createLidarrClient(config).addAlbum(album, {
      rootFolderPath: '/music',
      qualityProfileId: 2,
      metadataProfileId: 11,
    })

    const { url, init } = callAt(fetchMock)
    expect(url).toBe('http://lidarr:8686/api/v1/album')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({
      ...album,
      monitored: true,
      anyReleaseOk: true,
      addOptions: { searchForNewAlbum: false },
      artist: {
        ...album.artist,
        qualityProfileId: 2,
        metadataProfileId: 11,
        rootFolderPath: '/music',
        monitored: true,
        monitorNewItems: 'none',
        addOptions: { monitor: 'none', searchForMissingAlbums: false },
      },
    })
    expect(result).toEqual(created)
  })

  it('maps the first status message of a queue item', async () => {
    stubFetch(
      jsonResponse({
        records: [
          {
            id: 11,
            albumId: 1,
            trackedDownloadState: 'importBlocked',
            statusMessages: [{ title: 'x', messages: ['No files found'] }],
          },
          { id: 12, albumId: 2, trackedDownloadState: 'downloading', errorMessage: 'Disk full' },
          { id: 13, albumId: 3, trackedDownloadState: 'downloading' },
        ],
      }),
    )

    await expect(createLidarrClient(config).getQueue()).resolves.toEqual([
      { id: 11, albumId: 1, trackedDownloadState: 'importBlocked', statusMessage: 'No files found', added: null },
      { id: 12, albumId: 2, trackedDownloadState: 'downloading', statusMessage: 'Disk full', added: null },
      { id: 13, albumId: 3, trackedDownloadState: 'downloading', statusMessage: null, added: null },
    ])
  })

  it('reads the first status message past a heading entry without messages', async () => {
    stubFetch(
      jsonResponse({
        records: [
          {
            id: 41,
            albumId: 1,
            trackedDownloadState: 'importFailed',
            statusMessages: [
              { title: 'One or more tracks expected in this release were not imported or missing', messages: [] },
              { title: 'TEETH - FILTH.flac', messages: ["Couldn't find similar album for [/data/slskd/TEETH - FILTH.flac]"] },
              { title: 'TEETH - FILTH', messages: ['Has missing tracks'] },
            ],
          },
        ],
      }),
    )

    await expect(createLidarrClient(config).getQueue()).resolves.toMatchObject([
      { id: 41, statusMessage: "Couldn't find similar album for [/data/slskd/TEETH - FILTH.flac]" },
    ])
  })

  it('reads the first status title when no status entry has a message', async () => {
    stubFetch(
      jsonResponse({
        records: [
          {
            id: 42,
            albumId: 1,
            trackedDownloadState: 'importBlocked',
            errorMessage: 'Disk full',
            statusMessages: [
              { title: '', messages: [''] },
              { title: 'One or more tracks expected in this release were not imported or missing', messages: [] },
            ],
          },
        ],
      }),
    )

    await expect(createLidarrClient(config).getQueue()).resolves.toMatchObject([
      { id: 42, statusMessage: 'One or more tracks expected in this release were not imported or missing' },
    ])
  })

  it('falls back to the error message when the status entries are malformed', async () => {
    stubFetch(
      jsonResponse({
        records: [
          { id: 43, albumId: 1, trackedDownloadState: 'importFailed', errorMessage: 'Disk full', statusMessages: [null, { messages: 'x' }] },
        ],
      }),
    )

    await expect(createLidarrClient(config).getQueue()).resolves.toMatchObject([{ id: 43, statusMessage: 'Disk full' }])
  })

  it('reads the id and the normalised time a queue item was added', async () => {
    stubFetch(jsonResponse({ records: [{ id: 21, albumId: 1, trackedDownloadState: 'importFailed', added: '2026-12-20T10:15:00Z' }] }))

    await expect(createLidarrClient(config).getQueue()).resolves.toEqual([
      { id: 21, albumId: 1, trackedDownloadState: 'importFailed', statusMessage: null, added: '2026-12-20T10:15:00.000Z' },
    ])
  })

  it('reads an unparseable added time as unknown', async () => {
    stubFetch(jsonResponse({ records: [{ id: 22, albumId: 1, trackedDownloadState: 'importFailed', added: 'soon' }] }))

    await expect(createLidarrClient(config).getQueue()).resolves.toMatchObject([{ id: 22, added: null }])
  })

  it('skips queue records without a numeric id', async () => {
    stubFetch(
      jsonResponse({
        records: [
          { id: '7', albumId: 1, trackedDownloadState: 'importFailed' },
          { albumId: 2, trackedDownloadState: 'importFailed' },
          { id: 8, albumId: 3, trackedDownloadState: 'downloading' },
        ],
      }),
    )

    await expect(createLidarrClient(config).getQueue()).resolves.toEqual([
      { id: 8, albumId: 3, trackedDownloadState: 'downloading', statusMessage: null, added: null },
    ])
  })

  it('removes a queue item, blocklisting its release without removing it from the client or searching again', async () => {
    const fetchMock = stubFetch(new Response(null, { status: 200 }))

    await createLidarrClient(config).removeQueueItem(31)

    const { url, init } = callAt(fetchMock)
    expect([init.method, url]).toEqual([
      'DELETE',
      'http://lidarr:8686/api/v1/queue/31?blocklist=true&removeFromClient=false&skipRedownload=true',
    ])
  })

  it('reports a queue item Lidarr no longer holds as not-found', async () => {
    stubFetch(jsonResponse({}, 404))

    await expect(createLidarrClient(config).removeQueueItem(32)).rejects.toMatchObject({ kind: 'not-found' })
  })

  it('reads history since a date and normalises the event dates', async () => {
    const fetchMock = stubFetch(
      jsonResponse([
        { albumId: 1, eventType: 'downloadFailed', date: '2026-12-18T01:02:03Z', data: { message: 'Bad' } },
        { albumId: 2, eventType: 'trackFileImported', date: '2026-12-18T02:00:00Z' },
      ]),
    )

    const events = await createLidarrClient(config).getHistorySince('2026-12-18T00:00:00.000Z')

    expect(callAt(fetchMock).url).toBe(
      'http://lidarr:8686/api/v1/history/since?date=2026-12-18T00%3A00%3A00.000Z',
    )
    expect(events).toEqual([
      { albumId: 1, eventType: 'downloadFailed', date: '2026-12-18T01:02:03.000Z', message: 'Bad' },
      { albumId: 2, eventType: 'trackFileImported', date: '2026-12-18T02:00:00.000Z', message: null },
    ])
  })

  it('skips queue records without an album', async () => {
    stubFetch(
      jsonResponse({
        records: [
          { id: 1, albumId: null, trackedDownloadState: 'importFailed', title: 'Unmatched - Discography' },
          { id: 2, albumId: 4, trackedDownloadState: 'downloading' },
        ],
      }),
    )

    await expect(createLidarrClient(config).getQueue()).resolves.toEqual([
      { id: 2, albumId: 4, trackedDownloadState: 'downloading', statusMessage: null, added: null },
    ])
  })

  it('skips history records without an album', async () => {
    stubFetch(
      jsonResponse([
        { albumId: null, eventType: 'grabbed', date: '2026-12-18T01:00:00Z' },
        { albumId: 5, eventType: 'grabbed', date: '2026-12-18T02:00:00Z' },
      ]),
    )

    await expect(createLidarrClient(config).getHistorySince('2026-12-18T00:00:00.000Z')).resolves.toEqual([
      { albumId: 5, eventType: 'grabbed', date: '2026-12-18T02:00:00.000Z', message: null },
    ])
  })

  it('skips a history record with an album but no event type', async () => {
    stubFetch(
      jsonResponse([
        { albumId: 5, date: '2026-12-18T02:00:00Z' },
        { albumId: 6, eventType: 'grabbed', date: '2026-12-18T03:00:00Z' },
      ]),
    )

    await expect(createLidarrClient(config).getHistorySince('2026-12-18T00:00:00.000Z')).resolves.toEqual([
      { albumId: 6, eventType: 'grabbed', date: '2026-12-18T03:00:00.000Z', message: null },
    ])
  })

  it('reports a history body that is not a list of records as bad-response', async () => {
    stubFetch(jsonResponse({ records: [] }))

    await expect(createLidarrClient(config).getHistorySince('2026-12-18T00:00:00.000Z')).rejects.toMatchObject({
      kind: 'bad-response',
    })
  })

  it('reads the root folders and profiles Lidarr can add to', async () => {
    const fetchMock = stubFetch(
      jsonResponse([{ id: 1, path: '/music' }]),
      jsonResponse([{ id: 2, name: 'Lossless', items: [] }]),
      jsonResponse([
        {
          id: 3,
          name: 'Everything',
          primaryAlbumTypes: [
            { albumType: { name: 'Album' }, allowed: true },
            { albumType: { name: 'Single' }, allowed: true },
          ],
        },
        { id: 4, name: 'Albums', primaryAlbumTypes: [{ albumType: { name: 'Single' }, allowed: false }] },
      ]),
    )

    const options = await createLidarrClient(config).getAddOptions()

    expect(fetchMock.mock.calls.map(([url]) => url).sort()).toEqual([
      'http://lidarr:8686/api/v1/metadataprofile',
      'http://lidarr:8686/api/v1/qualityprofile',
      'http://lidarr:8686/api/v1/rootfolder',
    ])
    expect(options).toEqual({
      rootFolders: ['/music'],
      qualityProfiles: [{ id: 2, name: 'Lossless' }],
      metadataProfiles: [
        { id: 3, name: 'Everything', allowsSingles: true },
        { id: 4, name: 'Albums', allowsSingles: false },
      ],
    })
  })

  it('lists the artists in the library by id, name and MusicBrainz id', async () => {
    const artistName = `Artist ${Math.random().toString(36).slice(2)}`
    const foreignArtistId = `mb-${Math.random().toString(36).slice(2)}`
    const id = Math.floor(Math.random() * 1000) + 1
    const fetchMock = stubFetch(jsonResponse([{ id, artistName, foreignArtistId, monitored: true, path: '/music/x' }]))

    const artists = await createLidarrClient(config).listArtists()

    expect({ url: callAt(fetchMock).url, artists }).toEqual({
      url: 'http://lidarr:8686/api/v1/artist',
      artists: [{ id, artistName, foreignArtistId }],
    })
  })

  it.each([{}, [{ id: 1, artistName: 'A' }], [{ id: 1, artistName: 2, foreignArtistId: 'x' }], [{ artistName: 'A', foreignArtistId: 'x' }]])(
    'reports an artist list of the wrong shape as bad-response',
    async (body) => {
      stubFetch(jsonResponse(body))

      await expect(createLidarrClient(config).listArtists()).rejects.toMatchObject({ kind: 'bad-response' })
    },
  )

  it.each([401, 403])('reports status %i as unauthorised', async (status) => {
    stubFetch(jsonResponse({}, status))

    await expect(createLidarrClient(config).getQueue()).rejects.toMatchObject({ kind: 'unauthorised', status })
  })

  it('reports a network failure as unreachable', async () => {
    stubFetch(new TypeError('fetch failed'))

    await expect(createLidarrClient(config).getQueue()).rejects.toMatchObject({ kind: 'unreachable' })
  })

  it('reports a missing album as not-found', async () => {
    stubFetch(jsonResponse({}, 404))

    await expect(createLidarrClient(config).getAlbum(1)).rejects.toMatchObject({ kind: 'not-found', status: 404 })
  })

  it('reports invalid JSON as bad-response', async () => {
    stubFetch(new Response('<html>', { status: 200 }))

    const failure = await createLidarrClient(config).getAlbum(1).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(LidarrError)
    expect(failure).toMatchObject({ kind: 'bad-response' })
  })

  it('reports an unexpected status as bad-response', async () => {
    stubFetch(jsonResponse({}, 500))

    await expect(createLidarrClient(config).getQueue()).rejects.toMatchObject({ kind: 'bad-response', status: 500 })
  })

  it('passes the caller abort signal to the request', async () => {
    const fetchMock = stubFetch(jsonResponse([]))
    const controller = new AbortController()

    await createLidarrClient(config).lookupAlbums('x', controller.signal)
    controller.abort()

    expect(callAt(fetchMock).init.signal?.aborted).toBe(true)
  })

  it('retries an album lookup once after a 502', async () => {
    const fetchMock = stubFetch(jsonResponse({}, 502), jsonResponse([album]))

    const albums = await createLidarrClient(config, { delay: async () => {} }).lookupAlbums('x')

    expect(albums).toEqual([album])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('retries an album lookup once after a 504', async () => {
    stubFetch(jsonResponse({}, 504), jsonResponse([album]))

    await expect(createLidarrClient(config, { delay: async () => {} }).lookupAlbums('x')).resolves.toEqual([album])
  })

  it.each([500, 503])('retries an album lookup after a %i', async (status) => {
    stubFetch(jsonResponse({}, status), jsonResponse([album]))

    await expect(createLidarrClient(config, { delay: async () => {} }).lookupAlbums('x')).resolves.toEqual([album])
  })

  it('backs off one then two seconds between lookup retries', async () => {
    const delays: number[] = []
    stubFetch(jsonResponse({}, 503), jsonResponse({}, 502), jsonResponse([album]))

    await createLidarrClient(config, { delay: async (durationMs) => void delays.push(durationMs) }).lookupAlbums('x')

    expect(delays).toEqual([1000, 2000])
  })

  it('gives up after three failed lookups', async () => {
    const fetchMock = stubFetch(jsonResponse({}, 502), jsonResponse({}, 503), jsonResponse({}, 500))

    await expect(createLidarrClient(config, { delay: async () => {} }).lookupAlbums('x')).rejects.toMatchObject({
      kind: 'bad-response',
      status: 500,
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it.each([400, 401, 404])('does not retry a lookup after a %i', async (status) => {
    const fetchMock = stubFetch(jsonResponse({}, status))

    await expect(createLidarrClient(config, { delay: async () => {} }).lookupAlbums('x')).rejects.toBeInstanceOf(LidarrError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('reports a queue body without records as bad-response', async () => {
    stubFetch(jsonResponse({}))

    await expect(createLidarrClient(config).getQueue()).rejects.toMatchObject({ kind: 'bad-response' })
  })

  it('skips a history record with an invalid date', async () => {
    stubFetch(
      jsonResponse([
        { albumId: 1, eventType: 'grabbed', date: 'not a date' },
        { albumId: 2, eventType: 'downloadFailed', date: 7 },
        { albumId: 3, eventType: 'grabbed', date: '2026-12-18T04:00:00Z' },
      ]),
    )

    await expect(createLidarrClient(config).getHistorySince('2026-12-18T00:00:00.000Z')).resolves.toEqual([
      { albumId: 3, eventType: 'grabbed', date: '2026-12-18T04:00:00.000Z', message: null },
    ])
  })

  it('reports a search command without a numeric id as bad-response', async () => {
    stubFetch(jsonResponse({ id: 'abc' }))

    await expect(createLidarrClient(config).searchAlbum(1)).rejects.toMatchObject({ kind: 'bad-response' })
  })

  it('reports an album that is not an object as bad-response', async () => {
    stubFetch(jsonResponse([]))

    await expect(createLidarrClient(config).getAlbum(1)).rejects.toMatchObject({ kind: 'bad-response' })
  })

  it('reports non-array add options as bad-response', async () => {
    stubFetch(jsonResponse({}), jsonResponse([]), jsonResponse([]))

    await expect(createLidarrClient(config).getAddOptions()).rejects.toMatchObject({ kind: 'bad-response' })
  })

  it('rethrows an abort from the caller instead of reporting unreachable', async () => {
    const controller = new AbortController()
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        }),
      ),
    )

    const pending = createLidarrClient(config).getQueue(controller.signal).catch((error: unknown) => error)
    controller.abort()

    await expect(pending).resolves.toMatchObject({ name: 'AbortError' })
  })

  it('reports a timeout as unreachable when the caller did not abort', async () => {
    stubFetch(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))

    await expect(createLidarrClient(config).getQueue(new AbortController().signal)).rejects.toMatchObject({
      kind: 'unreachable',
    })
  })

  it('keeps the API key out of error messages', async () => {
    stubFetch(jsonResponse({}, 401), new TypeError(`fetch failed ${config.url}`), jsonResponse({}, 500))
    const client = createLidarrClient(config)

    const failures = await Promise.all([
      client.getQueue().then(() => new Error('resolved'), (error: Error) => error),
      client.getQueue().then(() => new Error('resolved'), (error: Error) => error),
      client.getQueue().then(() => new Error('resolved'), (error: Error) => error),
    ])

    expect(failures.map((failure) => failure.message).join(' ')).not.toContain(config.apiKey)
  })
})
