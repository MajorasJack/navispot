// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type ClientModule = typeof import('./server-client')

const CLIENT_STATE_KEY = Symbol.for('navispot.musicBrainzClient')

const busyWarmKeyCount = (): number =>
  ((globalThis as Record<symbol, { busyWarmKeysUntil: Map<string, number> }>)[CLIENT_STATE_KEY]).busyWarmKeysUntil.size

const jsonResponse = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), { status: 200, ...init })

const release = (releaseGroup: Record<string, unknown>, date?: string): Record<string, unknown> => ({
  id: 'release-id',
  title: 'Release',
  ...(date === undefined ? {} : { date }),
  'release-group': releaseGroup,
})

describe('musicbrainz server client', () => {
  let client: ClientModule
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.resetModules()
    delete (globalThis as Record<symbol, unknown>)[CLIENT_STATE_KEY]
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    client = await import('./server-client')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  describe('createRateQueue', () => {
    it('starts queued tasks at least the interval apart', async () => {
      const enqueue = client.createRateQueue(1000)
      const startTimes: number[] = []
      const startedAt = Date.now()

      const results = Promise.all(
        [0, 1, 2].map(() => enqueue(async (): Promise<void> => void startTimes.push(Date.now() - startedAt))),
      )
      await vi.advanceTimersByTimeAsync(2000)
      await results

      expect(startTimes).toEqual([0, 1000, 2000])
    })

    it('keeps running later tasks after an earlier task rejects', async () => {
      const enqueue = client.createRateQueue(1000)

      const failing = enqueue((): Promise<never> => Promise.reject(new Error('boom')))
      const failure = expect(failing).rejects.toThrow('boom')
      const following = enqueue(async (): Promise<string> => 'still running')
      await vi.advanceTimersByTimeAsync(1000)

      await failure
      await expect(following).resolves.toBe('still running')
    })
  })

  describe('createRateQueue with a signal', () => {
    it('skips a task aborted while queued without using its slot', async () => {
      const enqueue = client.createRateQueue(1000)
      const startTimes: number[] = []
      const startedAt = Date.now()
      const controller = new AbortController()
      const record = async (): Promise<void> => void startTimes.push(Date.now() - startedAt)

      const first = enqueue(record)
      const skipped = enqueue(record, controller.signal)
      const skippedFailure = expect(skipped).rejects.toMatchObject({ name: 'AbortError' })
      const last = enqueue(record)
      controller.abort()
      await vi.advanceTimersByTimeAsync(3000)
      await Promise.all([first, last, skippedFailure])

      expect(startTimes).toEqual([0, 1000])
    })
  })

  describe('lookupReleaseGroupsByIsrcs', () => {
    const firstIsrc = 'GBAYE0601498'
    const secondIsrc = 'USUM71703861'

    const recording = (isrcs: string[], releases: Record<string, unknown>[]): Record<string, unknown> => ({
      id: `rec-${isrcs.join('-')}`,
      title: 'Song',
      isrcs,
      releases,
    })

    const searchResponse = (recordings: Record<string, unknown>[], count = recordings.length): Response =>
      jsonResponse({ count, recordings })

    const requestedQuery = (callIndex: number): URLSearchParams =>
      new URL(String(fetchMock.mock.calls[callIndex][0])).searchParams

    const slowResponses = (delayMs: number, respond: () => Response): void => {
      fetchMock.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(respond()), delayMs)))
    }

    it('searches every ISRC in one request joined with OR', async () => {
      fetchMock.mockResolvedValue(searchResponse([]))

      await client.lookupReleaseGroupsByIsrcs([firstIsrc, secondIsrc])

      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://musicbrainz.org/ws/2/recording?query=isrc%3AGBAYE0601498%20OR%20isrc%3AUSUM71703861&limit=100&offset=0&fmt=json',
      )
    })

    it('searches at most 25 ISRCs per request', async () => {
      fetchMock.mockImplementation(async () => searchResponse([]))
      const isrcs = Array.from({ length: 30 }, (_, index) => `GBAYE06${String(index).padStart(5, '0')}`)

      const lookup = client.lookupReleaseGroupsByIsrcs(isrcs)
      await vi.advanceTimersByTimeAsync(1000)
      await lookup

      expect([0, 1].map((callIndex) => requestedQuery(callIndex).get('query')?.split(' OR ').length)).toEqual([25, 5])
    })

    it('sends the user agent', async () => {
      fetchMock.mockResolvedValue(searchResponse([]))

      await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      expect(fetchMock.mock.calls[0][1].headers).toMatchObject({
        'User-Agent': 'NaviSpot/0.1.0 ( https://github.com/betsha1830/navispot )',
        Accept: 'application/json',
      })
    })

    it('exports the user agent constant', () => {
      expect(client.MUSICBRAINZ_USER_AGENT).toBe('NaviSpot/0.1.0 ( https://github.com/betsha1830/navispot )')
    })

    it('maps each recording back to the ISRC it carries', async () => {
      fetchMock.mockResolvedValue(
        searchResponse([
          recording([firstIsrc], [release({ id: 'group-1', title: 'First', 'primary-type': 'Album' })]),
          recording([secondIsrc], [release({ id: 'group-2', title: 'Second', 'primary-type': 'Single' })]),
        ]),
      )

      const groups = await client.lookupReleaseGroupsByIsrcs([firstIsrc, secondIsrc])

      expect(Object.fromEntries([...groups].map(([isrc, found]) => [isrc, found.map(({ id }) => id)]))).toEqual({
        [firstIsrc]: ['group-1'],
        [secondIsrc]: ['group-2'],
      })
    })

    it('keys results by the upper case ISRC', async () => {
      fetchMock.mockResolvedValue(
        searchResponse([recording([firstIsrc.toLowerCase()], [release({ id: 'group-1', title: 'First', 'primary-type': 'Album' })])]),
      )

      const groups = await client.lookupReleaseGroupsByIsrcs([` ${firstIsrc.toLowerCase()} `])

      expect(groups.get(firstIsrc)?.map(({ id }) => id)).toEqual(['group-1'])
    })

    it('ignores ISRCs on a recording that were not asked for', async () => {
      fetchMock.mockResolvedValue(
        searchResponse([recording([firstIsrc, secondIsrc], [release({ id: 'group-1', title: 'First', 'primary-type': 'Album' })])]),
      )

      const groups = await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      expect([...groups.keys()]).toEqual([firstIsrc])
    })

    it('maps an ISRC with no recordings to an empty list', async () => {
      fetchMock.mockResolvedValue(
        searchResponse([recording([firstIsrc], [release({ id: 'group-1', title: 'First', 'primary-type': 'Album' })])]),
      )

      const groups = await client.lookupReleaseGroupsByIsrcs([firstIsrc, secondIsrc])

      expect(groups.get(secondIsrc)).toEqual([])
    })

    it('returns a release group shared by two recordings of one ISRC once', async () => {
      const sharedGroup = { id: 'group-1', title: 'Shared', 'primary-type': 'Album' }
      fetchMock.mockResolvedValue(
        searchResponse([
          recording([firstIsrc], [release(sharedGroup, '2006-05-01')]),
          recording([firstIsrc], [release(sharedGroup), release({ id: 'group-2', title: 'Other', 'primary-type': 'Single' })]),
        ]),
      )

      const groups = await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      expect(groups.get(firstIsrc)).toEqual([
        { id: 'group-1', title: 'Shared', primaryType: 'Album', firstReleaseDate: '2006-05-01' },
        { id: 'group-2', title: 'Other', primaryType: 'Single' },
      ])
    })

    it('maps unknown primary types to Other and missing ones to null', async () => {
      fetchMock.mockResolvedValue(
        searchResponse([
          recording(
            [firstIsrc],
            [release({ id: 'group-1', title: 'A', 'primary-type': 'Broadcast' }), release({ id: 'group-2', title: 'B' })],
          ),
        ]),
      )

      const groups = await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      expect(groups.get(firstIsrc)?.map((group) => group.primaryType)).toEqual(['Other', null])
    })

    it('uses the earliest release date seen for a release group', async () => {
      const group = { id: 'group-1', title: 'Shared', 'primary-type': 'Album' }
      fetchMock.mockResolvedValue(
        searchResponse([
          recording([firstIsrc], [release(group, '2010-02-03'), release(group)]),
          recording([firstIsrc], [release(group, '2006-05-01'), release(group, '2008')]),
        ]),
      )

      const groups = await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      expect(groups.get(firstIsrc)?.[0].firstReleaseDate).toBe('2006-05-01')
    })

    it('maps secondary types and the release artist credit, falling back to the recording credit', async () => {
      fetchMock.mockResolvedValue(
        searchResponse([
          {
            ...recording([firstIsrc], [
              { ...release({ id: 'group-lp', title: 'Let It Burn, Part Two LP', 'primary-type': 'Album' }) },
              {
                ...release({ id: 'group-va', title: 'Dubstep Hits', 'primary-type': 'Album', 'secondary-types': ['Compilation'] }),
                'artist-credit': [{ name: 'Various Artists', joinphrase: '', artist: { name: 'Various Artists' } }],
              },
            ]),
            'artist-credit': [{ name: 'Datsik', joinphrase: '', artist: { name: 'Datsik' } }],
          },
        ]),
      )

      const groups = await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      expect(groups.get(firstIsrc)?.map(({ id, secondaryTypes, artistNames }) => ({ id, secondaryTypes, artistNames }))).toEqual([
        { id: 'group-lp', secondaryTypes: undefined, artistNames: ['Datsik'] },
        { id: 'group-va', secondaryTypes: ['Compilation'], artistNames: ['Various Artists'] },
      ])
    })

    it('omits an empty first release date', async () => {
      fetchMock.mockResolvedValue(
        searchResponse([recording([firstIsrc], [release({ id: 'g', title: 'A', 'primary-type': 'EP' }, '')])]),
      )

      const groups = await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      expect(groups.get(firstIsrc)?.[0]).not.toHaveProperty('firstReleaseDate')
    })

    it('fetches the next page when MusicBrainz counts more recordings than it returned', async () => {
      fetchMock
        .mockResolvedValueOnce(
          searchResponse([recording([firstIsrc], [release({ id: 'group-1', title: 'First', 'primary-type': 'Album' })])], 2),
        )
        .mockResolvedValueOnce(
          searchResponse([recording([secondIsrc], [release({ id: 'group-2', title: 'Second', 'primary-type': 'Album' })])], 2),
        )

      const lookup = client.lookupReleaseGroupsByIsrcs([firstIsrc, secondIsrc])
      await vi.advanceTimersByTimeAsync(1000)
      const groups = await lookup

      expect(requestedQuery(1).get('offset')).toBe('1')
      expect(groups.get(secondIsrc)?.map(({ id }) => id)).toEqual(['group-2'])
    })

    it('stops paging when a page returns no recordings', async () => {
      fetchMock.mockResolvedValueOnce(searchResponse([], 5))

      await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('answers a repeated ISRC from the cache', async () => {
      fetchMock.mockImplementation(async () =>
        searchResponse([recording([firstIsrc], [release({ id: 'group-1', title: 'First', 'primary-type': 'Album' })])]),
      )
      await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      const groups = await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(groups.get(firstIsrc)?.map(({ id }) => id)).toEqual(['group-1'])
    })

    it('searches only the ISRCs that are not cached', async () => {
      fetchMock.mockImplementation(async () => searchResponse([]))
      await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      const lookup = client.lookupReleaseGroupsByIsrcs([firstIsrc, secondIsrc])
      await vi.advanceTimersByTimeAsync(1000)
      await lookup

      expect(requestedQuery(1).get('query')).toBe(`isrc:${secondIsrc}`)
    })

    it('searches an ISRC again once its cached result is a day old', async () => {
      fetchMock.mockImplementation(async () => searchResponse([]))
      await client.lookupReleaseGroupsByIsrcs([firstIsrc])
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)

      await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('shares its cache with another copy of the module in the same process', async () => {
      fetchMock.mockImplementation(async () => searchResponse([]))
      await client.lookupReleaseGroupsByIsrcs([firstIsrc])
      vi.resetModules()
      const otherCopy: ClientModule = await import('./server-client')

      await otherCopy.lookupReleaseGroupsByIsrcs([firstIsrc])

      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('shares its rate queue with another copy of the module in the same process', async () => {
      fetchMock.mockImplementation(async () => searchResponse([]))
      await client.lookupReleaseGroupsByIsrcs([firstIsrc])
      vi.resetModules()
      const otherCopy: ClientModule = await import('./server-client')

      const lookup = otherCopy.lookupReleaseGroupsByIsrcs([secondIsrc])
      await vi.advanceTimersByTimeAsync(500)
      const callsBeforeInterval = fetchMock.mock.calls.length
      await vi.advanceTimersByTimeAsync(500)
      await lookup

      expect({ before: callsBeforeInterval, after: fetchMock.mock.calls.length }).toEqual({ before: 1, after: 2 })
    })

    it('searches a cached ISRC again when asked for a fresh answer', async () => {
      fetchMock.mockImplementation(async () => searchResponse([]))
      await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      const lookup = client.lookupReleaseGroupsByIsrcs([firstIsrc], undefined, { fresh: true })
      await vi.advanceTimersByTimeAsync(1000)
      await lookup

      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('caches the fresh answer for later lookups', async () => {
      fetchMock
        .mockResolvedValueOnce(searchResponse([]))
        .mockResolvedValueOnce(
          searchResponse([recording([firstIsrc], [release({ id: 'group-fresh', title: 'Fresh', 'primary-type': 'Album' })])]),
        )
      await client.lookupReleaseGroupsByIsrcs([firstIsrc])
      const fresh = client.lookupReleaseGroupsByIsrcs([firstIsrc], undefined, { fresh: true })
      await vi.advanceTimersByTimeAsync(1000)
      await fresh

      const groups = await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      expect({ calls: fetchMock.mock.calls.length, ids: groups.get(firstIsrc)?.map(({ id }) => id) }).toEqual({
        calls: 2,
        ids: ['group-fresh'],
      })
    })

    it('does not cache a failed lookup', async () => {
      fetchMock.mockResolvedValueOnce(new Response('', { status: 400 })).mockResolvedValueOnce(searchResponse([]))
      await client.lookupReleaseGroupsByIsrcs([firstIsrc]).catch((): void => undefined)

      const lookup = client.lookupReleaseGroupsByIsrcs([firstIsrc])
      await vi.advanceTimersByTimeAsync(1000)
      await lookup

      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('maps every ISRC to an empty list on a 404', async () => {
      fetchMock.mockResolvedValue(new Response('{}', { status: 404 }))

      const groups = await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      expect(groups.get(firstIsrc)).toEqual([])
    })

    it('retries once after the Retry-After delay on a 503', async () => {
      fetchMock
        .mockResolvedValueOnce(new Response('', { status: 503, headers: { 'Retry-After': '2' } }))
        .mockResolvedValueOnce(
          searchResponse([recording([firstIsrc], [release({ id: 'g', title: 'A', 'primary-type': 'Album' })])]),
        )

      const lookup = client.lookupReleaseGroupsByIsrcs([firstIsrc])
      await vi.advanceTimersByTimeAsync(1999)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)

      expect((await lookup).get(firstIsrc)).toHaveLength(1)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('waits one second when Retry-After is unparseable', async () => {
      fetchMock
        .mockResolvedValueOnce(new Response('', { status: 503, headers: { 'Retry-After': 'soon' } }))
        .mockResolvedValueOnce(searchResponse([]))

      const lookup = client.lookupReleaseGroupsByIsrcs([firstIsrc])
      await vi.advanceTimersByTimeAsync(999)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)

      await lookup
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('throws once every retry within the time budget returns 503', async () => {
      fetchMock.mockImplementation(async () => new Response('', { status: 503, headers: { 'Retry-After': '1' } }))

      const lookup = client.lookupReleaseGroupsByIsrcs([firstIsrc])
      const failure = expect(lookup).rejects.toThrow('MusicBrainz is unavailable')
      await vi.advanceTimersByTimeAsync(60_000)

      await failure
      expect(fetchMock).toHaveBeenCalledTimes(6)
    })

    it('backs off instead when Retry-After asks for more than ten seconds', async () => {
      fetchMock
        .mockResolvedValueOnce(new Response('', { status: 503, headers: { 'Retry-After': '120' } }))
        .mockResolvedValueOnce(searchResponse([]))

      const lookup = client.lookupReleaseGroupsByIsrcs([firstIsrc])
      await vi.advanceTimersByTimeAsync(999)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)

      await lookup
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('waits the full Retry-After when it is exactly ten seconds', async () => {
      fetchMock
        .mockResolvedValueOnce(new Response('', { status: 503, headers: { 'Retry-After': '10' } }))
        .mockResolvedValueOnce(searchResponse([]))

      const lookup = client.lookupReleaseGroupsByIsrcs([firstIsrc])
      await vi.advanceTimersByTimeAsync(10_000)

      await lookup
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('rejects when every attempt times out', async () => {
      fetchMock.mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'))

      const lookup = client.lookupReleaseGroupsByIsrcs([firstIsrc])
      const failure = expect(lookup).rejects.toThrow('The operation timed out.')
      await vi.advanceTimersByTimeAsync(60_000)

      await failure
    })

    it('rejects when every attempt fails with a network error', async () => {
      fetchMock.mockRejectedValue(new TypeError('fetch failed'))

      const lookup = client.lookupReleaseGroupsByIsrcs([firstIsrc])
      const failure = expect(lookup).rejects.toThrow('fetch failed')
      await vi.advanceTimersByTimeAsync(60_000)

      await failure
    })

    it('rejects with the status on a 400', async () => {
      fetchMock.mockResolvedValue(new Response('', { status: 400 }))

      await expect(client.lookupReleaseGroupsByIsrcs([firstIsrc])).rejects.toThrow('MusicBrainz responded with status 400')
    })

    it('marks MusicBrainz answering 500 until the budget is spent as temporary', async () => {
      fetchMock.mockImplementation(async () => new Response('', { status: 500 }))

      const lookup = client.lookupReleaseGroupsByIsrcs([firstIsrc])
      const failure = expect(lookup).rejects.toMatchObject({ name: 'MusicBrainzError', temporary: true })
      await vi.advanceTimersByTimeAsync(60_000)

      await failure
    })

    it('marks a 400 as a lasting failure', async () => {
      fetchMock.mockResolvedValue(new Response('', { status: 400 }))

      await expect(client.lookupReleaseGroupsByIsrcs([firstIsrc])).rejects.toMatchObject({ name: 'MusicBrainzError', temporary: false })
    })

    it('marks an unreadable body as a lasting failure', async () => {
      fetchMock.mockResolvedValue(new Response('not json', { status: 200 }))

      await expect(client.lookupReleaseGroupsByIsrcs([firstIsrc])).rejects.toMatchObject({ name: 'MusicBrainzError', temporary: false })
    })

    it('marks MusicBrainz staying unavailable as temporary', async () => {
      fetchMock.mockImplementation(async () => new Response('', { status: 503 }))

      const lookup = client.lookupReleaseGroupsByIsrcs([firstIsrc])
      const failure = expect(lookup).rejects.toMatchObject({ name: 'MusicBrainzError', temporary: true })
      await vi.advanceTimersByTimeAsync(60_000)

      await failure
    })

    it('marks repeated network errors as temporary', async () => {
      fetchMock.mockRejectedValue(new TypeError('fetch failed'))

      const lookup = client.lookupReleaseGroupsByIsrcs([firstIsrc])
      const failure = expect(lookup).rejects.toMatchObject({ name: 'MusicBrainzError', temporary: true, message: 'fetch failed' })
      await vi.advanceTimersByTimeAsync(60_000)

      await failure
    })

    it('passes the caller signal to the search', async () => {
      fetchMock.mockImplementation(async () => searchResponse([]))
      const controller = new AbortController()

      await client.lookupReleaseGroupsByIsrcs([firstIsrc], controller.signal)
      controller.abort()

      expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true)
    })

    it('rejects on a caller abort without caching anything', async () => {
      const controller = new AbortController()
      fetchMock.mockImplementationOnce(async () => {
        controller.abort()
        throw new DOMException('The operation was aborted.', 'AbortError')
      })
      fetchMock.mockImplementation(async () => searchResponse([]))

      await expect(client.lookupReleaseGroupsByIsrcs([firstIsrc], controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
      await vi.advanceTimersByTimeAsync(1000)
      await client.lookupReleaseGroupsByIsrcs([firstIsrc])

      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it('maps an invalid ISRC to an empty list without calling fetch', async () => {
      const groups = await client.lookupReleaseGroupsByIsrcs(['nope'])

      expect(groups.get('NOPE')).toEqual([])
      expect(fetchMock).not.toHaveBeenCalled()
    })
    describe('with a lookup already in flight', () => {
      it('shares the request of a lookup in flight for the same ISRC', async () => {
        fetchMock.mockImplementation(async () =>
          searchResponse([recording([firstIsrc], [release({ id: 'group-1', title: 'First', 'primary-type': 'Album' })])]),
        )

        const lookups = Promise.all([client.lookupReleaseGroupsByIsrcs([firstIsrc]), client.lookupReleaseGroupsByIsrcs([firstIsrc])])
        await vi.advanceTimersByTimeAsync(1000)
        const groups = await lookups

        expect({
          calls: fetchMock.mock.calls.length,
          ids: groups.map((found) => found.get(firstIsrc)?.map(({ id }) => id)),
        }).toEqual({ calls: 1, ids: [['group-1'], ['group-1']] })
      })

      it('looks an ISRC up itself when the lookup it was sharing fails', async () => {
        fetchMock
          .mockResolvedValueOnce(new Response('', { status: 400 }))
          .mockResolvedValueOnce(
            searchResponse([recording([firstIsrc], [release({ id: 'group-1', title: 'First', 'primary-type': 'Album' })])]),
          )

        const failing = client.lookupReleaseGroupsByIsrcs([firstIsrc])
        const failure = expect(failing).rejects.toThrow('MusicBrainz responded with status 400')
        const sharing = client.lookupReleaseGroupsByIsrcs([firstIsrc])
        await vi.advanceTimersByTimeAsync(1000)

        await failure
        expect((await sharing).get(firstIsrc)?.map(({ id }) => id)).toEqual(['group-1'])
      })

      it('looks an ISRC up itself when the caller of the lookup it was sharing aborts', async () => {
        fetchMock.mockImplementation(async () => searchResponse([]))
        const controller = new AbortController()

        const aborted = client.lookupReleaseGroupsByIsrcs([firstIsrc], controller.signal)
        const failure = expect(aborted).rejects.toMatchObject({ name: 'AbortError' })
        const sharing = client.lookupReleaseGroupsByIsrcs([firstIsrc])
        controller.abort()
        await vi.advanceTimersByTimeAsync(1000)

        await failure
        await expect(sharing).resolves.toEqual(new Map([[firstIsrc, []]]))
      })
    })

    describe('warmReleaseGroupsByIsrcs', () => {
      const randomIsrcs = (count: number): string[] =>
        Array.from({ length: count }, () => `GB${Math.random().toString(36).slice(2, 5).toUpperCase()}${String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0')}`)

      const randomKey = (): string => `playlist-${Math.random().toString(36).slice(2)}`

      const requestedIsrcs = (callIndex: number): string[] =>
        (requestedQuery(callIndex).get('query') ?? '').split(' OR ').map((term) => term.replace('isrc:', ''))

      const allRequestedIsrcs = (): string[] => fetchMock.mock.calls.flatMap((_, callIndex) => requestedIsrcs(callIndex))

      it('looks the ISRCs up in calls of 25, in the order given', async () => {
        fetchMock.mockImplementation(async () => searchResponse([]))
        const isrcs = randomIsrcs(30)

        const warming = client.warmReleaseGroupsByIsrcs(randomKey(), isrcs)
        await vi.advanceTimersByTimeAsync(2000)
        await warming

        expect([requestedIsrcs(0), requestedIsrcs(1)]).toEqual([isrcs.slice(0, 25), isrcs.slice(25)])
      })

      it('caches what it looks up', async () => {
        fetchMock.mockImplementation(async () => searchResponse([]))
        const isrcs = randomIsrcs(3)
        await client.warmReleaseGroupsByIsrcs(randomKey(), isrcs)

        await client.lookupReleaseGroupsByIsrcs(isrcs)

        expect(fetchMock).toHaveBeenCalledTimes(1)
      })

      it('skips ISRCs that are already cached', async () => {
        fetchMock.mockImplementation(async () => searchResponse([]))
        const [cachedIsrc, uncachedIsrc] = randomIsrcs(2)
        await client.lookupReleaseGroupsByIsrcs([cachedIsrc])

        const warming = client.warmReleaseGroupsByIsrcs(randomKey(), [cachedIsrc, uncachedIsrc])
        await vi.advanceTimersByTimeAsync(1000)
        await warming

        expect({ calls: fetchMock.mock.calls.length, warmed: requestedIsrcs(1) }).toEqual({ calls: 2, warmed: [uncachedIsrc] })
      })

      it('skips ISRCs another lookup is already fetching', async () => {
        fetchMock.mockImplementation(async () => searchResponse([]))
        const [fetchingIsrc, otherIsrc] = randomIsrcs(2)

        const lookup = client.lookupReleaseGroupsByIsrcs([fetchingIsrc])
        const warming = client.warmReleaseGroupsByIsrcs(randomKey(), [fetchingIsrc, otherIsrc])
        await vi.advanceTimersByTimeAsync(1000)
        await Promise.all([lookup, warming])

        expect({ calls: fetchMock.mock.calls.length, warmed: requestedIsrcs(1) }).toEqual({ calls: 2, warmed: [otherIsrc] })
      })

      it('gives up quietly at the first call MusicBrainz is too busy for', async () => {
        fetchMock.mockImplementation(async () => new Response('', { status: 503 }))

        const warming = client.warmReleaseGroupsByIsrcs(randomKey(), randomIsrcs(30), { retryBudgetMs: 10_000 })
        await vi.advanceTimersByTimeAsync(60_000)

        await expect(warming).resolves.toBeUndefined()
        expect(fetchMock).toHaveBeenCalledTimes(4)
      })

      it('joins the warm already running for the same key instead of starting another', async () => {
        slowResponses(5000, () => searchResponse([]))
        const key = randomKey()
        const [firstBatchIsrcs, secondBatchIsrcs] = [randomIsrcs(3), randomIsrcs(3)]

        const firstWarm = client.warmReleaseGroupsByIsrcs(key, firstBatchIsrcs)
        const secondWarm = client.warmReleaseGroupsByIsrcs(key, secondBatchIsrcs)
        await vi.advanceTimersByTimeAsync(20_000)
        await Promise.all([firstWarm, secondWarm])

        expect({ sameWarm: secondWarm === firstWarm, requested: [requestedIsrcs(0), requestedIsrcs(1)] }).toEqual({
          sameWarm: true,
          requested: [firstBatchIsrcs, secondBatchIsrcs],
        })
      })

      it('runs a separate warm for a different key', async () => {
        fetchMock.mockImplementation(async () => searchResponse([]))

        const firstWarm = client.warmReleaseGroupsByIsrcs(randomKey(), randomIsrcs(3))
        const secondWarm = client.warmReleaseGroupsByIsrcs(randomKey(), randomIsrcs(3))
        await vi.advanceTimersByTimeAsync(2000)
        await Promise.all([firstWarm, secondWarm])

        expect(secondWarm).not.toBe(firstWarm)
      })

      it('starts no warm for a key for a minute after its warm found MusicBrainz busy', async () => {
        const key = randomKey()
        const [busyIsrcs, blockedIsrcs, laterIsrcs] = [randomIsrcs(2), randomIsrcs(2), randomIsrcs(2)]
        fetchMock.mockImplementation(async () => new Response('', { status: 503 }))
        const busyWarm = client.warmReleaseGroupsByIsrcs(key, busyIsrcs, { retryBudgetMs: 10_000 })
        await vi.advanceTimersByTimeAsync(8000)
        await busyWarm
        fetchMock.mockImplementation(async () => searchResponse([]))

        await vi.advanceTimersByTimeAsync(58_000)
        await Promise.all([client.warmReleaseGroupsByIsrcs(key, blockedIsrcs), vi.advanceTimersByTimeAsync(2000)])
        await Promise.all([client.warmReleaseGroupsByIsrcs(key, laterIsrcs), vi.advanceTimersByTimeAsync(2000)])

        expect({
          blocked: blockedIsrcs.some((isrc) => allRequestedIsrcs().includes(isrc)),
          later: laterIsrcs.every((isrc) => allRequestedIsrcs().includes(isrc)),
        }).toEqual({ blocked: false, later: true })
      })

      it('forgets busy pauses that have ended when pausing another key', async () => {
        fetchMock.mockImplementation(async () => new Response('', { status: 503 }))
        const firstWarm = client.warmReleaseGroupsByIsrcs(randomKey(), randomIsrcs(2), { retryBudgetMs: 10_000 })
        await vi.advanceTimersByTimeAsync(8000)
        await firstWarm
        await vi.advanceTimersByTimeAsync(61_000)

        const secondWarm = client.warmReleaseGroupsByIsrcs(randomKey(), randomIsrcs(2), { retryBudgetMs: 10_000 })
        await vi.advanceTimersByTimeAsync(8000)
        await secondWarm

        expect(busyWarmKeyCount()).toBe(1)
      })

      it('stops two minutes after the last batch for its key', async () => {
        slowResponses(20_000, () => searchResponse([]))
        const warming = client.warmReleaseGroupsByIsrcs(randomKey(), randomIsrcs(250))

        await vi.advanceTimersByTimeAsync(10 * 60_000)
        await warming

        expect(fetchMock.mock.calls.length).toBeLessThan(10)
      })

      it('keeps going while batches for its key keep coming', async () => {
        slowResponses(20_000, () => searchResponse([]))
        const key = randomKey()
        const warming = client.warmReleaseGroupsByIsrcs(key, randomIsrcs(250))

        await vi.advanceTimersByTimeAsync(100_000)
        client.warmReleaseGroupsByIsrcs(key, [])
        await vi.advanceTimersByTimeAsync(10 * 60_000)
        await warming

        expect(fetchMock).toHaveBeenCalledTimes(10)
      })
    })

    describe('with a deadline', () => {
      const settle = (pending: Promise<unknown>): Promise<{ error: unknown; at: number }> =>
        pending.then(
          (): { error: unknown; at: number } => ({ error: null, at: Date.now() }),
          (error: unknown): { error: unknown; at: number } => ({ error, at: Date.now() }),
        )

      it('reports a batch sharing a busy warm as busy within its own ten seconds', async () => {
        fetchMock.mockImplementation(async () => new Response('', { status: 503 }))
        client.warmReleaseGroupsByIsrcs('playlist', [firstIsrc, secondIsrc], { retryBudgetMs: 10_000 })
        await vi.advanceTimersByTimeAsync(500)
        const startedAt = Date.now()

        const batch = settle(client.lookupReleaseGroupsByIsrcs([firstIsrc], undefined, { retryBudgetMs: 10_000 }))
        await vi.advanceTimersByTimeAsync(60_000)
        const { error, at } = await batch

        expect({ temporary: (error as { temporary?: boolean }).temporary, withinBudget: at - startedAt <= 10_000 }).toEqual({
          temporary: true,
          withinBudget: true,
        })
      })

      it('reports a song busy at once when a shared lookup fails after its own budget is spent', async () => {
        slowResponses(3000, () => new Response('', { status: 503 }))
        client.warmReleaseGroupsByIsrcs('playlist', [firstIsrc], { retryBudgetMs: 10_000 })

        const batch = settle(client.lookupReleaseGroupsByIsrcs([firstIsrc], undefined, { retryBudgetMs: 10_000 }))
        await vi.advanceTimersByTimeAsync(60_000)
        const { error } = await batch

        expect({ temporary: (error as { temporary?: boolean }).temporary, calls: fetchMock.mock.calls.length }).toEqual({
          temporary: true,
          calls: 3,
        })
      })

      it('does not share a lookup in flight whose budget ends after its own', async () => {
        fetchMock.mockImplementation(async () => new Response('', { status: 503 }))
        client.lookupReleaseGroupsByIsrcs([firstIsrc]).catch((): void => undefined)
        const startedAt = Date.now()

        const batch = settle(client.lookupReleaseGroupsByIsrcs([firstIsrc], undefined, { retryBudgetMs: 10_000 }))
        await vi.advanceTimersByTimeAsync(60_000)
        const { error, at } = await batch

        expect({ temporary: (error as { temporary?: boolean }).temporary, withinBudget: at - startedAt <= 10_000 }).toEqual({
          temporary: true,
          withinBudget: true,
        })
      })

      it('keeps a wait tick lookup sharing a busy review warm within its thirty seconds and trying past the warm', async () => {
        fetchMock.mockImplementation(async () => new Response('', { status: 503 }))
        client.warmReleaseGroupsByIsrcs('playlist', [firstIsrc], { retryBudgetMs: 10_000 })
        await vi.advanceTimersByTimeAsync(500)
        const startedAt = Date.now()

        const waitTickLookup = settle(client.lookupReleaseGroupsByIsrcs([firstIsrc]))
        await vi.advanceTimersByTimeAsync(60_000)
        const { error, at } = await waitTickLookup

        expect({
          temporary: (error as { temporary?: boolean }).temporary,
          withinBudget: at - startedAt <= 30_000,
          pastTheWarm: at - startedAt > 15_000,
        }).toEqual({ temporary: true, withinBudget: true, pastTheWarm: true })
      })
    })
  })

  describe('requestWithRetry', () => {
    const url = `https://musicbrainz.org/ws/2/recording?query=${Math.random().toString(36).slice(2)}&fmt=json`
    const unavailable = (headers: Record<string, string> = {}): Response => new Response('', { status: 503, headers })

    const requestRecordingDelays = async (): Promise<{ response: Promise<Response>; delays: number[] }> => {
      const delays: number[] = []
      const response = client.requestWithRetry(url, undefined, {
        delay: async (durationMs: number): Promise<void> => void delays.push(durationMs),
      })
      response.catch((): void => undefined)
      await vi.advanceTimersByTimeAsync(10_000)
      return { response, delays }
    }

    const recordStartTimes = (respond: (attempt: number) => Promise<Response>): number[] => {
      const startTimes: number[] = []
      const startedAt = Date.now()
      fetchMock.mockImplementation(async () => {
        startTimes.push(Date.now() - startedAt)
        return respond(startTimes.length)
      })
      return startTimes
    }

    it('succeeds after two 503 responses, backing off one then two seconds', async () => {
      fetchMock
        .mockResolvedValueOnce(unavailable())
        .mockResolvedValueOnce(unavailable())
        .mockResolvedValueOnce(jsonResponse({ recordings: [] }))

      const { response, delays } = await requestRecordingDelays()

      expect({ status: (await response).status, delays, calls: fetchMock.mock.calls.length }).toEqual({
        status: 200,
        delays: [1000, 2000],
        calls: 3,
      })
    })

    it('keeps retrying 503 responses with growing backoff until about thirty seconds have passed', async () => {
      const startTimes = recordStartTimes(async () => unavailable())

      const response = client.requestWithRetry(url)
      const failure = expect(response).rejects.toThrow('MusicBrainz is unavailable')
      await vi.advanceTimersByTimeAsync(60_000)

      await failure
      expect(startTimes).toEqual([0, 1000, 3000, 7000, 15_000, 23_000])
    })

    it('gives up once a shorter retry budget is spent', async () => {
      const startTimes = recordStartTimes(async () => unavailable())

      const response = client.requestWithRetry(url, undefined, { retryBudgetMs: 10_000 })
      const failure = expect(response).rejects.toMatchObject({ message: 'MusicBrainz is unavailable', temporary: true })
      await vi.advanceTimersByTimeAsync(60_000)

      await failure
      expect(startTimes).toEqual([0, 1000, 3000, 7000])
    })

    it('gives an ISRC lookup the retry budget it is passed', async () => {
      const startTimes = recordStartTimes(async () => unavailable())

      const lookup = client.lookupReleaseGroupsByIsrcs(['GBAYE0000001'], undefined, { retryBudgetMs: 10_000 })
      const failure = expect(lookup).rejects.toMatchObject({ temporary: true })
      await vi.advanceTimersByTimeAsync(60_000)

      await failure
      expect(startTimes).toEqual([0, 1000, 3000, 7000])
    })

    it('gives a recording search the retry budget it is passed', async () => {
      const startTimes = recordStartTimes(async () => unavailable())

      const search = client.searchReleaseGroupsByRecording('Disgracing', 'Song', undefined, { retryBudgetMs: 10_000 })
      const failure = expect(search).rejects.toMatchObject({ temporary: true })
      await vi.advanceTimersByTimeAsync(60_000)

      await failure
      expect(startTimes).toEqual([0, 1000, 3000, 7000])
    })

    it('waits for Retry-After when it is ten seconds or less', async () => {
      fetchMock
        .mockResolvedValueOnce(unavailable({ 'Retry-After': '3' }))
        .mockResolvedValueOnce(unavailable({ 'Retry-After': '10' }))
        .mockResolvedValueOnce(jsonResponse({ recordings: [] }))

      const { response, delays } = await requestRecordingDelays()

      expect({ status: (await response).status, delays }).toEqual({ status: 200, delays: [3000, 10_000] })
    })

    it('backs off instead of a Retry-After shorter than the backoff', async () => {
      fetchMock
        .mockResolvedValueOnce(unavailable({ 'Retry-After': '1' }))
        .mockResolvedValueOnce(unavailable({ 'Retry-After': '1' }))
        .mockResolvedValueOnce(unavailable({ 'Retry-After': '1' }))
        .mockResolvedValueOnce(jsonResponse({ recordings: [] }))

      const { response, delays } = await requestRecordingDelays()

      expect({ status: (await response).status, delays }).toEqual({ status: 200, delays: [1000, 2000, 4000] })
    })

    it('backs off when Retry-After is longer than ten seconds or unreadable', async () => {
      fetchMock
        .mockResolvedValueOnce(unavailable({ 'Retry-After': '60' }))
        .mockResolvedValueOnce(unavailable({ 'Retry-After': 'later' }))
        .mockResolvedValueOnce(jsonResponse({ recordings: [] }))

      const { response, delays } = await requestRecordingDelays()

      expect({ status: (await response).status, delays }).toEqual({ status: 200, delays: [1000, 2000] })
    })

    it('spaces every attempt at least a second apart through the rate queue', async () => {
      const startTimes: number[] = []
      const startedAt = Date.now()
      fetchMock.mockImplementation(async () => {
        startTimes.push(Date.now() - startedAt)
        return startTimes.length < 3 ? unavailable() : jsonResponse({ recordings: [] })
      })

      const { response } = await requestRecordingDelays()
      await response

      expect(startTimes).toEqual([0, 1000, 2000])
    })

    it.each([502, 504])('retries a %i like a 503', async (status) => {
      fetchMock.mockResolvedValueOnce(new Response('', { status })).mockResolvedValueOnce(jsonResponse({ recordings: [] }))

      const { response, delays } = await requestRecordingDelays()

      expect({ status: (await response).status, delays }).toEqual({ status: 200, delays: [1000] })
    })

    it('retries a 500 like a 503', async () => {
      fetchMock.mockResolvedValueOnce(new Response('', { status: 500 })).mockResolvedValueOnce(jsonResponse({ recordings: [] }))

      const { response, delays } = await requestRecordingDelays()

      expect({ status: (await response).status, delays }).toEqual({ status: 200, delays: [1000] })
    })

    it('does not retry a 400', async () => {
      fetchMock.mockResolvedValue(new Response('', { status: 400 }))

      const { response } = await requestRecordingDelays()

      expect({ status: (await response).status, calls: fetchMock.mock.calls.length }).toEqual({ status: 400, calls: 1 })
    })

    it('retries a network error', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('fetch failed')).mockResolvedValueOnce(jsonResponse({ recordings: [] }))

      const { response, delays } = await requestRecordingDelays()

      expect({ status: (await response).status, delays }).toEqual({ status: 200, delays: [1000] })
    })

    it('retries a timed out attempt', async () => {
      fetchMock
        .mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))
        .mockResolvedValueOnce(jsonResponse({ recordings: [] }))

      const { response, delays } = await requestRecordingDelays()

      expect({ status: (await response).status, delays }).toEqual({ status: 200, delays: [1000] })
    })

    it('rejects with the last network error once the time budget is spent', async () => {
      const message = `fetch failed ${Math.random().toString(36).slice(2)}`
      fetchMock.mockImplementation(async () => {
        throw new TypeError(message)
      })

      const response = client.requestWithRetry(url)
      const failure = expect(response).rejects.toThrow(message)
      await vi.advanceTimersByTimeAsync(60_000)

      await failure
    })

    it('stops waiting and rejects as soon as the caller aborts', async () => {
      fetchMock.mockResolvedValue(unavailable({ 'Retry-After': '10' }))
      const controller = new AbortController()

      const response = client.requestWithRetry(url, controller.signal)
      const failure = expect(response).rejects.toMatchObject({ name: 'AbortError' })
      await vi.advanceTimersByTimeAsync(500)
      controller.abort()
      await vi.advanceTimersByTimeAsync(0)

      await failure
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it('does not retry a request the caller aborted', async () => {
      const controller = new AbortController()
      fetchMock.mockImplementation(async () => {
        controller.abort()
        throw new DOMException('The operation was aborted.', 'AbortError')
      })

      const response = client.requestWithRetry(url, controller.signal)
      const failure = expect(response).rejects.toMatchObject({ name: 'AbortError' })
      await vi.advanceTimersByTimeAsync(10_000)

      await failure
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('searchReleaseGroupsByRecording retries', () => {
    it('retries a 503 on the recording search', async () => {
      fetchMock
        .mockResolvedValueOnce(new Response('', { status: 503 }))
        .mockResolvedValueOnce(new Response('', { status: 503 }))
        .mockResolvedValueOnce(jsonResponse({ recordings: [] }))

      const search = client.searchReleaseGroupsByRecording('Disgracing', 'Song')
      await vi.advanceTimersByTimeAsync(10_000)

      await expect(search).resolves.toEqual([])
      expect(fetchMock).toHaveBeenCalledTimes(3)
    })
  })

  describe('searchReleaseGroupsByRecording', () => {
    const artistCredit = (...names: string[]): Record<string, unknown>[] =>
      names.map((name) => ({ name, joinphrase: '', artist: { id: `artist-${name}`, name } }))

    const recording = (
      title: string,
      credit: Record<string, unknown>[],
      releases: Record<string, unknown>[],
    ): Record<string, unknown> => ({ id: `rec-${title}`, title, 'artist-credit': credit, releases })

    it('searches recordings by the escaped title and artist with the user agent', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ recordings: [] }))

      await client.searchReleaseGroupsByRecording('AC/DC', 'Hells "Bells" (feat. Someone)')

      const url = new URL(String(fetchMock.mock.calls[0][0]))
      expect({
        path: `${url.origin}${url.pathname}`,
        query: url.searchParams.get('query'),
        limit: url.searchParams.get('limit'),
        format: url.searchParams.get('fmt'),
        headers: fetchMock.mock.calls[0][1].headers,
      }).toEqual({
        path: 'https://musicbrainz.org/ws/2/recording',
        query: 'recording:"Hells \\"Bells\\"" AND artist:"AC\\/DC"',
        limit: '10',
        format: 'json',
        headers: { 'User-Agent': 'NaviSpot/0.1.0 ( https://github.com/betsha1830/navispot )', Accept: 'application/json' },
      })
    })

    it('accepts a recording credited to the artist without the qualifier searched for', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          recordings: [recording('Burning Bridges', artistCredit('Irate'), [release({ id: 'group-1134', title: '11:34', 'primary-type': 'Album' })])],
        }),
      )

      const groups = await client.searchReleaseGroupsByRecording('Irate (NYC)', 'Burning Bridges')

      expect(groups.map(({ id }) => id)).toEqual(['group-1134'])
    })

    it('maps the release groups of matching recordings', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          recordings: [
            recording('Song', artistCredit('Disgracing'), [
              release({ id: 'group-ep', title: 'The EP', 'primary-type': 'EP' }, '2021-05-01'),
              release({ id: 'group-single', title: 'Song', 'primary-type': 'Single' }, '2021-03-01'),
            ]),
          ],
        }),
      )

      await expect(client.searchReleaseGroupsByRecording('Disgracing', 'Song')).resolves.toEqual([
        { id: 'group-ep', title: 'The EP', primaryType: 'EP', firstReleaseDate: '2021-05-01', artistNames: ['Disgracing'] },
        { id: 'group-single', title: 'Song', primaryType: 'Single', firstReleaseDate: '2021-03-01', artistNames: ['Disgracing'] },
      ])
    })

    it('ignores recordings by other artists', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          recordings: [
            recording('Song', artistCredit('Somebody Else'), [release({ id: 'group-other', title: 'Song', 'primary-type': 'Single' })]),
            recording('Song', artistCredit('Disgracing'), [release({ id: 'group-own', title: 'Song', 'primary-type': 'Single' })]),
          ],
        }),
      )

      const groups = await client.searchReleaseGroupsByRecording('Disgracing', 'Song')

      expect(groups.map(({ id }) => id)).toEqual(['group-own'])
    })

    it('ignores recordings with a different title', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          recordings: [
            recording('Song (VIP Remix)', artistCredit('Disgracing'), [release({ id: 'group-remix', title: 'Remixes', 'primary-type': 'EP' })]),
            recording('Song - Radio Edit', artistCredit('Disgracing'), [release({ id: 'group-edit', title: 'Song', 'primary-type': 'Single' })]),
          ],
        }),
      )

      const groups = await client.searchReleaseGroupsByRecording('Disgracing', 'Song')

      expect(groups.map(({ id }) => id)).toEqual(['group-edit'])
    })

    it('keeps a recording credited to the artist alongside others', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          recordings: [
            recording('Song', artistCredit('Disgracing', 'Guest'), [release({ id: 'group-joint', title: 'Song', 'primary-type': 'Single' })]),
          ],
        }),
      )

      const groups = await client.searchReleaseGroupsByRecording('Disgracing', 'Song')

      expect(groups.map(({ id }) => id)).toEqual(['group-joint'])
    })

    it('matches a non-Latin title only to the exact title', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          recordings: [
            recording('夜に駆ける', artistCredit('YOASOBI'), [release({ id: 'group-exact', title: 'THE BOOK', 'primary-type': 'Album' })]),
            recording('群青', artistCredit('YOASOBI'), [release({ id: 'group-other', title: '群青', 'primary-type': 'Single' })]),
          ],
        }),
      )

      const groups = await client.searchReleaseGroupsByRecording('YOASOBI', '夜に駆ける')

      expect(groups.map(({ id }) => id)).toEqual(['group-exact'])
    })

    it('ignores recordings by a different non-Latin artist', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          recordings: [
            recording('Кино', artistCredit('Сплин'), [release({ id: 'group-other', title: 'Кино', 'primary-type': 'Single' })]),
            recording('Кино', artistCredit('Кино'), [release({ id: 'group-own', title: 'Кино', 'primary-type': 'Single' })]),
          ],
        }),
      )

      const groups = await client.searchReleaseGroupsByRecording('Кино', 'Кино')

      expect(groups.map(({ id }) => id)).toEqual(['group-own'])
    })

    it('returns no release groups without a request when the title is empty after cleaning', async () => {
      await expect(client.searchReleaseGroupsByRecording('Disgracing', ' (feat. Someone) ')).resolves.toEqual([])
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('returns no release groups without a request when the artist is empty', async () => {
      await expect(client.searchReleaseGroupsByRecording('  ', 'Song')).resolves.toEqual([])
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('rejects when MusicBrainz responds with an error status', async () => {
      fetchMock.mockResolvedValue(jsonResponse({}, { status: 400 }))

      await expect(client.searchReleaseGroupsByRecording('Disgracing', 'Song')).rejects.toThrow(
        'MusicBrainz responded with status 400',
      )
    })

    describe('caching', () => {
      const randomName = (prefix: string): string => `${prefix} ${Math.random().toString(36).slice(2)}`

      it('answers a repeated search from the cache', async () => {
        const artist = randomName('Artist')
        const title = randomName('Song')
        fetchMock.mockResolvedValue(
          jsonResponse({
            recordings: [recording(title, artistCredit(artist), [release({ id: 'group-cached', title, 'primary-type': 'Single' })])],
          }),
        )

        await client.searchReleaseGroupsByRecording(artist, title)
        const groups = await client.searchReleaseGroupsByRecording(artist, title)

        expect({ ids: groups.map(({ id }) => id), calls: fetchMock.mock.calls.length }).toEqual({ ids: ['group-cached'], calls: 1 })
      })

      it('caches a search that found nothing', async () => {
        const artist = randomName('Artist')
        const title = randomName('Song')
        fetchMock.mockImplementation(async () => jsonResponse({ recordings: [] }))

        await client.searchReleaseGroupsByRecording(artist, title)
        await client.searchReleaseGroupsByRecording(artist, title)

        expect(fetchMock).toHaveBeenCalledTimes(1)
      })

      it('searches again when asked for a fresh answer', async () => {
        const artist = randomName('Artist')
        const title = randomName('Song')
        fetchMock.mockImplementation(async () => jsonResponse({ recordings: [] }))
        await client.searchReleaseGroupsByRecording(artist, title)

        const search = client.searchReleaseGroupsByRecording(artist, title, undefined, { fresh: true })
        await vi.advanceTimersByTimeAsync(1000)
        await search

        expect(fetchMock).toHaveBeenCalledTimes(2)
      })

      it('caches a fresh search for later searches', async () => {
        const artist = randomName('Artist')
        const title = randomName('Song')
        fetchMock
          .mockResolvedValueOnce(jsonResponse({ recordings: [] }))
          .mockResolvedValueOnce(
            jsonResponse({
              recordings: [recording(title, artistCredit(artist), [release({ id: 'group-fresh', title, 'primary-type': 'Single' })])],
            }),
          )
        await client.searchReleaseGroupsByRecording(artist, title)
        const fresh = client.searchReleaseGroupsByRecording(artist, title, undefined, { fresh: true })
        await vi.advanceTimersByTimeAsync(1000)
        await fresh

        const groups = await client.searchReleaseGroupsByRecording(artist, title)

        expect({ calls: fetchMock.mock.calls.length, ids: groups.map(({ id }) => id) }).toEqual({ calls: 2, ids: ['group-fresh'] })
      })

      it('searches again once the cached result is a day old', async () => {
        const artist = randomName('Artist')
        const title = randomName('Song')
        fetchMock.mockImplementation(async () => jsonResponse({ recordings: [] }))

        await client.searchReleaseGroupsByRecording(artist, title)
        vi.advanceTimersByTime(24 * 60 * 60 * 1000)
        await client.searchReleaseGroupsByRecording(artist, title)

        expect(fetchMock).toHaveBeenCalledTimes(2)
      })

      it('does not cache a failed search', async () => {
        const artist = randomName('Artist')
        const title = randomName('Song')
        fetchMock.mockResolvedValueOnce(jsonResponse({}, { status: 400 })).mockResolvedValueOnce(jsonResponse({ recordings: [] }))

        await expect(client.searchReleaseGroupsByRecording(artist, title)).rejects.toThrow()
        await vi.advanceTimersByTimeAsync(1000)
        await client.searchReleaseGroupsByRecording(artist, title)

        expect(fetchMock).toHaveBeenCalledTimes(2)
      })

      it('does not cache a search the caller aborted while it waited to retry', async () => {
        const artist = randomName('Artist')
        const title = randomName('Song')
        const controller = new AbortController()
        fetchMock.mockResolvedValueOnce(jsonResponse({}, { status: 503 }))
        fetchMock.mockImplementation(async () => jsonResponse({ recordings: [] }))

        const aborted = client.searchReleaseGroupsByRecording(artist, title, controller.signal)
        const failure = expect(aborted).rejects.toMatchObject({ name: 'AbortError' })
        await vi.advanceTimersByTimeAsync(100)
        controller.abort()
        await failure
        await vi.advanceTimersByTimeAsync(1000)
        await client.searchReleaseGroupsByRecording(artist, title)

        expect(fetchMock).toHaveBeenCalledTimes(2)
      })

      it('keeps searches for different titles apart', async () => {
        const artist = randomName('Artist')
        fetchMock.mockImplementation(async () => jsonResponse({ recordings: [] }))

        await client.searchReleaseGroupsByRecording(artist, randomName('Song'))
        await vi.advanceTimersByTimeAsync(1000)
        await client.searchReleaseGroupsByRecording(artist, randomName('Song'))

        expect(fetchMock).toHaveBeenCalledTimes(2)
      })
    })
  })

  describe('searchReleaseGroups', () => {
    const releaseGroup = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      id: 'group-serotonin',
      title: 'Serotonin',
      'primary-type': 'EP',
      'first-release-date': '2024-03-01',
      'artist-credit': [{ name: 'In Her Own Words', joinphrase: '', artist: { id: 'artist-ihow', name: 'In Her Own Words', disambiguation: 'pop punk band' } }],
      ...overrides,
    })

    const searchedQuery = (): string | null => new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('query')

    it('searches release groups by the escaped release and artist fields', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ 'release-groups': [] }))

      await client.searchReleaseGroups({ artist: 'AC/DC', release: 'Hells "Bells" (Live)' })

      const url = new URL(String(fetchMock.mock.calls[0][0]))
      expect({ path: `${url.origin}${url.pathname}`, query: url.searchParams.get('query'), limit: url.searchParams.get('limit'), format: url.searchParams.get('fmt') }).toEqual({
        path: 'https://musicbrainz.org/ws/2/release-group',
        query: 'releasegroup:"Hells \\"Bells\\" \\(Live\\)" AND artist:"AC\\/DC"',
        limit: '25',
        format: 'json',
      })
    })

    it('escapes every Lucene special character', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ 'release-groups': [] }))

      await client.searchReleaseGroups({ artist: 'a+b-c&d|e!f{g}h[i]j^k~l*m?n:o\\p' })

      expect(searchedQuery()).toBe('artist:"a\\+b\\-c\\&d\\|e\\!f\\{g\\}h\\[i\\]j\\^k\\~l\\*m\\?n\\:o\\\\p"')
    })

    it('searches only the artist field, for up to 100 groups, without a release', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ 'release-groups': [] }))

      await client.searchReleaseGroups({ artist: 'In Her Own Words' })

      expect({ query: searchedQuery(), limit: new URL(String(fetchMock.mock.calls[0][0])).searchParams.get('limit') }).toEqual({
        query: 'artist:"In Her Own Words"',
        limit: '100',
      })
    })

    it('maps each release group with its credited artists and their disambiguation', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ 'release-groups': [releaseGroup()] }))

      await expect(client.searchReleaseGroups({ artist: 'In Her Own Words', release: 'Serotonin' })).resolves.toEqual([
        {
          id: 'group-serotonin',
          title: 'Serotonin',
          primaryType: 'EP',
          firstReleaseDate: '2024-03-01',
          artists: [{ name: 'In Her Own Words', disambiguation: 'pop punk band' }],
        },
      ])
    })

    it('lists both the credited name and the artist\'s own name when they differ', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          'release-groups': [releaseGroup({ 'artist-credit': [{ name: 'IHOW', artist: { name: 'In Her Own Words', disambiguation: 'pop punk band' } }] })],
        }),
      )

      const [group] = await client.searchReleaseGroups({ artist: 'In Her Own Words' })

      expect(group.artists).toEqual([
        { name: 'IHOW', disambiguation: 'pop punk band' },
        { name: 'In Her Own Words', disambiguation: 'pop punk band' },
      ])
    })

    it('gives no type, date or disambiguation when MusicBrainz has none', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse({
          'release-groups': [releaseGroup({ 'primary-type': null, 'first-release-date': '', 'artist-credit': [{ name: 'Irate', artist: { name: 'Irate', disambiguation: '' } }] })],
        }),
      )

      const [group] = await client.searchReleaseGroups({ artist: 'Irate' })

      expect(group).toEqual({ id: 'group-serotonin', title: 'Serotonin', primaryType: null, artists: [{ name: 'Irate', disambiguation: null }] })
    })

    it('skips release groups without an id or title', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ 'release-groups': [releaseGroup({ id: '' }), releaseGroup({ title: undefined }), releaseGroup({ id: 'group-kept' })] }))

      const groups = await client.searchReleaseGroups({ artist: 'In Her Own Words' })

      expect(groups.map(({ id }) => id)).toEqual(['group-kept'])
    })

    it('answers nothing without a request for a blank artist', async () => {
      await expect(client.searchReleaseGroups({ artist: '  ', release: 'Serotonin' })).resolves.toEqual([])
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('answers nothing for a 404', async () => {
      fetchMock.mockResolvedValue(new Response('', { status: 404 }))

      await expect(client.searchReleaseGroups({ artist: 'In Her Own Words' })).resolves.toEqual([])
    })

    it('rejects with a temporary error once a busy MusicBrainz outlasts the retry budget', async () => {
      fetchMock.mockImplementation(async () => new Response('', { status: 503 }))

      const search = client.searchReleaseGroups({ artist: 'In Her Own Words' }, undefined, { retryBudgetMs: 3_000 })
      const settled = search.catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(10_000)

      expect(await settled).toMatchObject({ name: 'MusicBrainzError', temporary: true })
    })

    it('asks MusicBrainz again each time rather than answering from a cache', async () => {
      fetchMock.mockImplementation(async () => jsonResponse({ 'release-groups': [] }))

      await client.searchReleaseGroups({ artist: 'In Her Own Words' })
      const second = client.searchReleaseGroups({ artist: 'In Her Own Words' })
      await vi.advanceTimersByTimeAsync(2_000)
      await second

      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })
})
