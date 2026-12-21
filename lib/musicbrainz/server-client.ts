import 'server-only'
import { normalizeArtistName } from '@/lib/matching/fuzzy'
import { cleanSearchTitle, normaliseTitle } from '@/lib/self-hosted/lidarr/release-selection'
import { createTtlCache } from '@/lib/support/ttl-cache'
import { untilAborted } from '@/lib/support/until-aborted'

export interface MbReleaseGroup {
  id: string
  title: string
  primaryType: 'Album' | 'Single' | 'EP' | 'Other' | null
  firstReleaseDate?: string
  /** MusicBrainz secondary types such as Compilation or Live, when it has any. */
  secondaryTypes?: string[]
  /** Names credited on the group's releases (or their recordings when a release has no credit of its own). */
  artistNames?: string[]
}

type MbArtistCredit = { name?: string; joinphrase?: string; artist?: { name?: string } }[]

interface MbRecordingSearchResponse {
  count?: number
  recordings?: {
    title?: string
    isrcs?: string[]
    'artist-credit'?: MbArtistCredit
    releases?: {
      date?: string | null
      'artist-credit'?: MbArtistCredit
      'release-group'?: {
        id: string
        title: string
        'primary-type'?: string | null
        'secondary-types'?: string[] | null
      }
    }[]
  }[]
}

type MbRecording = NonNullable<MbRecordingSearchResponse['recordings']>[number]

/** How long a MusicBrainz request keeps retrying a busy or unreachable MusicBrainz unless told otherwise. */
export const MUSICBRAINZ_RETRY_BUDGET_MS = 30_000

/** Options for a MusicBrainz request: `retryBudgetMs` is how long to keep retrying, thirty seconds by default. */
export interface MusicBrainzRequestOptions {
  retryBudgetMs?: number
}

export const MUSICBRAINZ_USER_AGENT = 'NaviSpot/0.1.0 ( https://github.com/betsha1830/navispot )'

const MUSICBRAINZ_BASE_URL = 'https://musicbrainz.org/ws/2'
const REQUEST_TIMEOUT_MS = 10_000
const RATE_INTERVAL_MS = 1_000
const MAXIMUM_RETRY_AFTER_MS = 10_000
const RETRY_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000]
const RETRYABLE_STATUSES = new Set([500, 502, 503, 504])
const PAGE_SIZE = 100
const MAXIMUM_PAGES = 5
const ISRCS_PER_REQUEST = 25
const ISRC_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const ISRC_CACHE_MAX_ENTRIES = 2_000
const RECORDING_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const RECORDING_CACHE_MAX_ENTRIES = 2_000
const UNAVAILABLE_MESSAGE = 'MusicBrainz is unavailable'
const RECORDING_SEARCH_LIMIT = 10
const LUCENE_SPECIAL_CHARACTERS = /[+\-&|!(){}[\]^"~*?:\\/]/g
const ISRC_PATTERN = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/i
const KNOWN_PRIMARY_TYPES = new Set(['Album', 'Single', 'EP', 'Other'])

export const normaliseIsrc = (isrc: string): string => isrc.trim().toUpperCase()

const sleep = (durationMs: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason)
      return
    }
    const abort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, durationMs)
    signal?.addEventListener('abort', abort, { once: true })
  })

/**
 * A failed MusicBrainz request. `temporary` is true when MusicBrainz was busy or could not be reached,
 * so trying again later may work, and false for an answer that will not change, such as a 400.
 */
export class MusicBrainzError extends Error {
  readonly temporary: boolean

  constructor(message: string, temporary: boolean, options?: ErrorOptions) {
    super(message, options)
    this.name = 'MusicBrainzError'
    this.temporary = temporary
  }
}

/**
 * Creates a queue that starts tasks one at a time, at least `intervalMs` apart. A task whose signal is
 * aborted before it starts rejects with the abort and does not use up a slot.
 */
export const createRateQueue = (
  intervalMs: number,
): (<T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T>) => {
  let tail: Promise<unknown> = Promise.resolve()
  let nextStartAt = 0

  return <T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    const result = tail.then(async (): Promise<T> => {
      signal?.throwIfAborted()
      const waitMs = nextStartAt - Date.now()
      if (waitMs > 0) {
        await sleep(waitMs, signal)
      }
      nextStartAt = Date.now() + intervalMs

      return task()
    })
    tail = result.catch((): void => undefined)

    return result
  }
}

const enqueueRequest = createRateQueue(RATE_INTERVAL_MS)

const releaseGroupsByIsrcCache = createTtlCache<string, MbReleaseGroup[]>({
  ttlMs: ISRC_CACHE_TTL_MS,
  maxEntries: ISRC_CACHE_MAX_ENTRIES,
})

const releaseGroupsInFlightByIsrc = new Map<string, Promise<MbReleaseGroup[]>>()

const releaseGroupsByRecordingCache = createTtlCache<string, MbReleaseGroup[]>({
  ttlMs: RECORDING_CACHE_TTL_MS,
  maxEntries: RECORDING_CACHE_MAX_ENTRIES,
})

const buildSearchUrl = (isrcs: string[], offset: number): string =>
  `${MUSICBRAINZ_BASE_URL}/recording?query=${encodeURIComponent(isrcs.map((isrc) => `isrc:${isrc}`).join(' OR '))}&limit=${PAGE_SIZE}&offset=${offset}&fmt=json`

const fetchSearch = (url: string, signal?: AbortSignal): Promise<Response> =>
  enqueueRequest((): Promise<Response> => {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)

    return fetch(url, {
      headers: { 'User-Agent': MUSICBRAINZ_USER_AGENT, Accept: 'application/json' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      cache: 'no-store',
    })
  }, signal)

const retryAfterMs = (response: Response): number | null => {
  const header = response.headers.get('Retry-After')?.trim() ?? ''
  const waitMs = /^\d+$/.test(header) ? Number(header) * 1000 : Number.NaN

  return waitMs <= MAXIMUM_RETRY_AFTER_MS ? waitMs : null
}

const backoffFor = (retry: number): number => RETRY_BACKOFF_MS[Math.min(retry, RETRY_BACKOFF_MS.length - 1)]

type Attempt = { response: Response } | { failure: unknown }

/**
 * Sends a GET request to MusicBrainz through the one-per-second rate queue, retrying a 500, 502, 503 or 504,
 * a network error or a timed out attempt until `retryBudgetMs` (thirty seconds by default) has passed. Each retry backs off one,
 * two, four then eight seconds, or waits for `Retry-After` instead when that is longer and ten seconds or
 * less; every attempt still waits its turn in the rate queue. A retry whose wait would end past the
 * budget is not made: a temporary `MusicBrainzError` is thrown, "MusicBrainz is unavailable" after a busy
 * status or the last network error's message. Any other status is returned. An abort from the caller's signal, including during a wait, rejects at once without
 * retrying. `delay` is injectable for tests.
 */
export const requestWithRetry = async (
  url: string,
  signal?: AbortSignal,
  {
    delay = sleep,
    retryBudgetMs = MUSICBRAINZ_RETRY_BUDGET_MS,
  }: MusicBrainzRequestOptions & { delay?: (durationMs: number, signal?: AbortSignal) => Promise<void> } = {},
): Promise<Response> => {
  const startedAt = Date.now()

  for (let retry = 0; ; retry += 1) {
    signal?.throwIfAborted()
    const attempt: Attempt = await fetchSearch(url, signal).then(
      (response): Attempt => ({ response }),
      (failure: unknown): Attempt => ({ failure }),
    )
    signal?.throwIfAborted()
    if ('response' in attempt && !RETRYABLE_STATUSES.has(attempt.response.status)) return attempt.response

    const waitMs = Math.max(
      'response' in attempt ? (retryAfterMs(attempt.response) ?? 0) : 0,
      backoffFor(retry),
    )
    if ('response' in attempt) await attempt.response.body?.cancel()
    if (Date.now() - startedAt + waitMs > retryBudgetMs) {
      if ('failure' in attempt) {
        throw new MusicBrainzError(
          attempt.failure instanceof Error ? attempt.failure.message : UNAVAILABLE_MESSAGE,
          true,
          { cause: attempt.failure },
        )
      }
      throw new MusicBrainzError(UNAVAILABLE_MESSAGE, true)
    }

    await delay(waitMs, signal)
  }
}

const toPrimaryType = (value: string | null | undefined): MbReleaseGroup['primaryType'] =>
  value ? (KNOWN_PRIMARY_TYPES.has(value) ? (value as MbReleaseGroup['primaryType']) : 'Other') : null

const readSearch = async (
  url: string,
  signal: AbortSignal | undefined,
  options: MusicBrainzRequestOptions,
): Promise<MbRecordingSearchResponse> => {
  const response = await requestWithRetry(url, signal, options)

  if (response.status === 404) {
    return { count: 0, recordings: [] }
  }
  if (!response.ok) {
    throw new MusicBrainzError(`MusicBrainz responded with status ${response.status}`, false)
  }

  return (await response.json().catch((): never => {
    throw new MusicBrainzError('MusicBrainz returned an unreadable response', false)
  })) as MbRecordingSearchResponse
}

const searchRecordings = async (
  isrcs: string[],
  signal: AbortSignal | undefined,
  options: MusicBrainzRequestOptions,
): Promise<MbRecording[]> => {
  const recordings: MbRecording[] = []

  for (let page = 0; page < MAXIMUM_PAGES; page += 1) {
    const { count = 0, recordings: pageRecordings = [] } = await readSearch(buildSearchUrl(isrcs, recordings.length), signal, options)
    recordings.push(...pageRecordings)
    if (pageRecordings.length === 0 || recordings.length >= count) break
  }

  return recordings
}

const creditedNames = (credit: MbArtistCredit): string[] =>
  credit.flatMap(({ name, artist }) => [name ?? '', artist?.name ?? '']).filter((name) => name.trim() !== '')

const mergeReleaseGroups = (groups: Map<string, MbReleaseGroup>, recording: MbRecording): void => {
  for (const { date, 'artist-credit': releaseCredit, 'release-group': group } of recording.releases ?? []) {
    if (!group) {
      continue
    }
    const secondaryTypes = group['secondary-types'] ?? []
    const existing = groups.get(group.id) ?? {
      id: group.id,
      title: group.title,
      primaryType: toPrimaryType(group['primary-type']),
      ...(secondaryTypes.length > 0 ? { secondaryTypes } : {}),
    }
    const artistNames = [
      ...new Set([...(existing.artistNames ?? []), ...creditedNames(releaseCredit ?? recording['artist-credit'] ?? [])]),
    ]
    groups.set(group.id, {
      ...existing,
      ...(date && (!existing.firstReleaseDate || date < existing.firstReleaseDate) ? { firstReleaseDate: date } : {}),
      ...(artistNames.length > 0 ? { artistNames } : {}),
    })
  }
}

const lookUpChunk = async (
  isrcs: string[],
  signal: AbortSignal | undefined,
  options: MusicBrainzRequestOptions,
): Promise<Map<string, MbReleaseGroup[]>> => {
  const groupsByIsrc = new Map(isrcs.map((isrc) => [isrc, new Map<string, MbReleaseGroup>()]))

  for (const recording of await searchRecordings(isrcs, signal, options)) {
    for (const isrc of new Set((recording.isrcs ?? []).map(normaliseIsrc))) {
      const groups = groupsByIsrc.get(isrc)
      if (groups) mergeReleaseGroups(groups, recording)
    }
  }

  return new Map([...groupsByIsrc].map(([isrc, groups]) => [isrc, [...groups.values()]]))
}

/**
 * Looks up uncached ISRCs in requests of up to 25, one after another, caching and recording each answer
 * in `results`. While a request is in flight its ISRCs can be shared by other lookups.
 */
const fetchUncachedIsrcs = async (
  isrcs: string[],
  results: Map<string, MbReleaseGroup[]>,
  signal: AbortSignal | undefined,
  options: MusicBrainzRequestOptions,
): Promise<void> => {
  for (let start = 0; start < isrcs.length; start += ISRCS_PER_REQUEST) {
    const chunk = isrcs.slice(start, start + ISRCS_PER_REQUEST)
    const lookup = lookUpChunk(chunk, signal, options)
    const sharedByIsrc = new Map(chunk.map((isrc) => [isrc, lookup.then((found) => found.get(isrc) ?? [])]))
    sharedByIsrc.forEach((shared, isrc) => {
      shared.catch((): void => undefined)
      releaseGroupsInFlightByIsrc.set(isrc, shared)
    })

    try {
      for (const [isrc, groups] of await lookup) {
        releaseGroupsByIsrcCache.set(isrc, groups)
        results.set(isrc, groups)
      }
    } finally {
      sharedByIsrc.forEach((shared, isrc) => {
        if (releaseGroupsInFlightByIsrc.get(isrc) === shared) releaseGroupsInFlightByIsrc.delete(isrc)
      })
    }
  }
}

/**
 * Waits for the lookups of other callers that were already fetching some of the ISRCs, recording each
 * answer in `results`, and gives the ISRCs whose shared lookup failed so they can be looked up again.
 */
const awaitSharedIsrcs = async (
  shared: [string, Promise<MbReleaseGroup[]>][],
  results: Map<string, MbReleaseGroup[]>,
  signal: AbortSignal | undefined,
): Promise<string[]> => {
  const failed = await Promise.all(
    shared.map(async ([isrc, groups]): Promise<string[]> => {
      try {
        results.set(isrc, await untilAborted(groups, signal))
        return []
      } catch (error) {
        if (signal?.aborted) throw error
        return [isrc]
      }
    }),
  )

  return failed.flat()
}

/**
 * Looks up the release groups of every given ISRC, searching MusicBrainz for up to 25 ISRCs
 * per request. The result is keyed by the normalised (trimmed, upper case) ISRC and holds an
 * entry for every ISRC given: an empty list when it is malformed or MusicBrainz has no
 * recording for it. Results are cached for 24 hours; failures, including an abort from the caller's
 * signal, are not cached and reject. An ISRC another lookup is already fetching shares that request; if
 * it fails, or its caller aborts, the ISRC is looked up again here, so another caller's failure is never
 * this one's. A busy MusicBrainz is retried for `options.retryBudgetMs`, as `requestWithRetry` does.
 */
export const lookupReleaseGroupsByIsrcs = async (
  isrcs: string[],
  signal?: AbortSignal,
  options: MusicBrainzRequestOptions = {},
): Promise<Map<string, MbReleaseGroup[]>> => {
  const requested = [...new Set(isrcs.map(normaliseIsrc))]
  const results = new Map<string, MbReleaseGroup[]>()
  const uncached: string[] = []
  const shared: [string, Promise<MbReleaseGroup[]>][] = []

  for (const isrc of requested) {
    const cached = ISRC_PATTERN.test(isrc) ? releaseGroupsByIsrcCache.get(isrc) : []
    const inFlight = releaseGroupsInFlightByIsrc.get(isrc)
    if (cached) {
      results.set(isrc, cached)
    } else if (inFlight) {
      shared.push([isrc, inFlight])
    } else {
      uncached.push(isrc)
    }
  }

  await fetchUncachedIsrcs(uncached, results, signal, options)
  await fetchUncachedIsrcs(await awaitSharedIsrcs(shared, results, signal), results, signal, options)

  return new Map(requested.map((isrc) => [isrc, results.get(isrc) ?? []]))
}

const isWarmable = (isrc: string): boolean =>
  ISRC_PATTERN.test(isrc) && releaseGroupsByIsrcCache.get(isrc) === undefined && !releaseGroupsInFlightByIsrc.has(isrc)

const warmInTurn = async (isrcs: string[], signal: AbortSignal | undefined, options: MusicBrainzRequestOptions): Promise<void> => {
  const warmable = isrcs.filter(isWarmable)
  if (warmable.length === 0 || signal?.aborted) return

  const warmed = await lookupReleaseGroupsByIsrcs(warmable.slice(0, ISRCS_PER_REQUEST), signal, options).then(
    (): boolean => true,
    (): boolean => false,
  )
  if (warmed) await warmInTurn(warmable.slice(ISRCS_PER_REQUEST), signal, options)
}

/**
 * Fills the ISRC cache ahead of need, so later lookups of these ISRCs cost no MusicBrainz request. ISRCs
 * are looked up in the order given, 25 per request and one request at a time, so other MusicBrainz calls
 * wait behind at most one of them; ISRCs already cached, malformed, or being fetched by another lookup are
 * skipped. Never rejects: it stops quietly at the first failure, such as a MusicBrainz too busy to answer
 * within `options.retryBudgetMs`, or when `signal` aborts.
 */
export const warmReleaseGroupsByIsrcs = (
  isrcs: string[],
  signal?: AbortSignal,
  options: MusicBrainzRequestOptions = {},
): Promise<void> => warmInTurn([...new Set(isrcs.map(normaliseIsrc))], signal, options)

const escapeLucene = (value: string): string => value.replace(LUCENE_SPECIAL_CHARACTERS, '\\$&')

const buildRecordingSearchUrl = (artist: string, title: string): string =>
  `${MUSICBRAINZ_BASE_URL}/recording?query=${encodeURIComponent(
    `recording:"${escapeLucene(cleanSearchTitle(title))}" AND artist:"${escapeLucene(artist.trim())}"`,
  )}&fmt=json&limit=${RECORDING_SEARCH_LIMIT}`

const creditNames = (recording: MbRecording): string[] => {
  const credits = recording['artist-credit'] ?? []

  return [
    credits.map(({ name, joinphrase }) => `${name ?? ''}${joinphrase ?? ''}`).join(''),
    ...credits.flatMap(({ name, artist }) => [name ?? '', artist?.name ?? '']),
  ]
}

const foldCase = (value: string): string => value.normalize('NFKC').trim().toLowerCase()

/**
 * Compares two names after normalising them. Normalising strips every non-Latin character, so when
 * either side normalises to nothing the raw names are compared case-folded instead; an empty name
 * never matches.
 */
const isSameName = (candidate: string, target: string, normalise: (value: string) => string): boolean => {
  const normalisedCandidate = normalise(candidate)
  const normalisedTarget = normalise(target)
  if (normalisedCandidate !== '' && normalisedTarget !== '') return normalisedCandidate === normalisedTarget

  return foldCase(candidate) !== '' && foldCase(candidate) === foldCase(target)
}

const isRecordingOf = (recording: MbRecording, artist: string, title: string): boolean =>
  isSameName(recording.title ?? '', title, normaliseTitle) &&
  creditNames(recording).some((name) => isSameName(name, artist, normalizeArtistName))

/**
 * Searches MusicBrainz recordings by artist and title and returns the release groups of the
 * recordings that are by that artist and carry that title, comparing both after normalising.
 * The request shares the one-per-second rate queue and retries a 503 as `requestWithRetry` does, for
 * `options.retryBudgetMs`. A failure
 * rejects; a 404 gives an empty list, as does an empty artist or cleaned title, without a request.
 * Answers, empty ones included, are cached for 24 hours by artist and title; failures are not cached.
 */
export const searchReleaseGroupsByRecording = async (
  artist: string,
  title: string,
  signal?: AbortSignal,
  options: MusicBrainzRequestOptions = {},
): Promise<MbReleaseGroup[]> => {
  if (artist.trim() === '' || cleanSearchTitle(title) === '') return []

  const cacheKey = JSON.stringify([artist.trim(), title])
  const cached = releaseGroupsByRecordingCache.get(cacheKey)
  if (cached) return cached

  const { recordings = [] } = await readSearch(buildRecordingSearchUrl(artist, title), signal, options)
  const groups = new Map<string, MbReleaseGroup>()

  recordings
    .filter((recording) => isRecordingOf(recording, artist, title))
    .forEach((recording) => mergeReleaseGroups(groups, recording))

  const found = [...groups.values()]
  releaseGroupsByRecordingCache.set(cacheKey, found)

  return found
}
