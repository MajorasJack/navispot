// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MbSearchedReleaseGroup, ReleaseGroupSearch } from '@/lib/musicbrainz/server-client';
import type { LidarrAlbum } from '@/lib/self-hosted/lidarr/types';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';
import type { LidarrReleaseSummary } from '@/lib/self-hosted/sync/types';

const { authoriseSelfHostedRequest, searchReleaseGroups } = vi.hoisted(() => ({
  authoriseSelfHostedRequest: vi.fn(),
  searchReleaseGroups: vi.fn(),
}));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));
vi.mock('@/lib/musicbrainz/server-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/musicbrainz/server-client')>()),
  searchReleaseGroups,
}));

const { POST } = await import('./route');
const { MusicBrainzError } = await import('@/lib/musicbrainz/server-client');

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const apiKey = randomText('api-key');

const postLookup = (body: unknown): Request =>
  new Request('http://localhost/api/sync/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const buildAlbum = (title: string, artistName: string, overrides: Partial<LidarrAlbum> = {}): LidarrAlbum => ({
  title,
  foreignAlbumId: randomText('release-group'),
  albumType: 'Album',
  releaseDate: '2019-04-05T00:00:00Z',
  monitored: false,
  artist: { artistName, foreignArtistId: randomText('artist-id') },
  ...overrides,
});

const buildGroup = (title: string, artistName: string, overrides: Partial<MbSearchedReleaseGroup> = {}): MbSearchedReleaseGroup => ({
  id: randomText('group'),
  title,
  primaryType: 'Album',
  firstReleaseDate: '2020-01-01',
  artists: [{ name: artistName, disambiguation: null }],
  ...overrides,
});

const idsOf = (releases: LidarrReleaseSummary[]): string[] => releases.map(({ foreignAlbumId }) => foreignAlbumId);

let lookupAlbums: ReturnType<typeof vi.fn>;

const answerMusicBrainz = (byTitle: MbSearchedReleaseGroup[], byArtist: MbSearchedReleaseGroup[]): void => {
  searchReleaseGroups.mockImplementation(async ({ release }: ReleaseGroupSearch) => (release === undefined ? byArtist : byTitle));
};

const lookUp = async (body: unknown): Promise<{ matches: LidarrReleaseSummary[]; otherReleases: LidarrReleaseSummary[]; musicBrainzUnavailable: boolean }> =>
  (await POST(postLookup(body))).json();

const authorise = (lidarr: unknown): void => {
  const runtime = {
    config: {
      enabled: true,
      navidrome: { url: 'http://navidrome.test', username: randomText('user'), password: randomText('password') },
      lidarr: { url: 'http://lidarr.test', apiKey },
      accessCode: randomText('code'),
    },
    database: {},
    lidarr,
  } as unknown as SelfHostedRuntime;
  authoriseSelfHostedRequest.mockResolvedValue({ runtime, database: {} });
};

describe('/api/sync/lookup', () => {
  beforeEach(() => {
    lookupAlbums = vi.fn().mockResolvedValue([]);
    answerMusicBrainz([], []);
    authorise({ lookupAlbums });
  });

  afterEach(() => {
    authoriseSelfHostedRequest.mockReset();
    searchReleaseGroups.mockReset();
  });

  it('returns the authorisation response unchanged', async () => {
    const refusal = Response.json({ error: 'Access code required' }, { status: 401 });
    authoriseSelfHostedRequest.mockResolvedValue(refusal);

    expect(await POST(postLookup({ artist: 'These Streets', release: 'Unfinished Business' }))).toBe(refusal);
  });

  it('checks authorisation before reading the body', async () => {
    authoriseSelfHostedRequest.mockResolvedValue(Response.json({ error: 'Access code required' }, { status: 401 }));

    const response = await POST(postLookup('{nope'));

    expect(response.status).toBe(401);
  });

  it('answers 409 when Lidarr is not configured', async () => {
    authorise(null);

    const response = await POST(postLookup({ artist: 'These Streets', release: 'Unfinished Business' }));

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 409, body: { error: 'Lidarr is not configured' } });
  });

  it('answers 400 when the body is not JSON', async () => {
    const response = await POST(postLookup('{nope'));

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 400, body: { error: 'Request body must be JSON' } });
  });

  it.each([[{}], [{ artist: '  ', release: '  ' }], [{ artist: '', release: 'Serotonin' }], [{ artist: 'x'.repeat(201) }]])(
    'answers 400 for the artist of %j without searching',
    async (body) => {
      const response = await POST(postLookup(body));

      expect({
        status: response.status,
        body: await response.json(),
        searched: lookupAlbums.mock.calls.length + searchReleaseGroups.mock.calls.length,
      }).toEqual({ status: 400, body: { error: 'artist must be 1 to 200 characters' }, searched: 0 });
    },
  );

  it('answers 400 for a release longer than 200 characters without searching', async () => {
    const response = await POST(postLookup({ artist: 'In Her Own Words', release: 'x'.repeat(201) }));

    expect({
      status: response.status,
      body: await response.json(),
      searched: lookupAlbums.mock.calls.length + searchReleaseGroups.mock.calls.length,
    }).toEqual({ status: 400, body: { error: 'release must be at most 200 characters' }, searched: 0 });
  });

  it('searches Lidarr for the trimmed release title alone with the request signal', async () => {
    const request = postLookup({ artist: ' These Streets ', release: '  Unfinished Business ' });

    await POST(request);

    expect(lookupAlbums).toHaveBeenCalledWith('Unfinished Business', request.signal);
  });

  it('searches MusicBrainz by release and artist, then by artist, without the artist\'s qualifier and with the review budget', async () => {
    const request = postLookup({ artist: 'Irate (NYC)', release: '1134' });

    await POST(request);

    expect(searchReleaseGroups.mock.calls).toEqual([
      [{ artist: 'Irate', release: '1134' }, expect.any(AbortSignal), { retryBudgetMs: 10_000 }],
      [{ artist: 'Irate' }, expect.any(AbortSignal), { retryBudgetMs: 10_000 }],
    ]);
  });

  it('keeps only Lidarr releases by the artist searched for', async () => {
    const ownRelease = buildAlbum('Unfinished Business', 'These Streets');
    lookupAlbums.mockResolvedValue([
      buildAlbum('Unfinished Business', 'Paolo Nutini'),
      ownRelease,
      buildAlbum('Unfinished Business', 'Loreena McKennitt'),
    ]);

    const { matches } = await lookUp({ artist: 'These Streets', release: 'Unfinished Business' });

    expect(idsOf(matches)).toEqual([ownRelease.foreignAlbumId]);
  });

  it('keeps a Lidarr release by the artist without a qualifier whose title differs only in punctuation', async () => {
    const irate = buildAlbum('11:34', 'Irate', { id: 31, albumType: 'EP', artist: { artistName: 'Irate', foreignArtistId: 'irate', disambiguation: 'US hardcore band, NYC' } });
    lookupAlbums.mockResolvedValue([irate]);

    const { matches } = await lookUp({ artist: 'Irate (NYC)', release: '1134' });

    expect(matches).toEqual([
      {
        foreignAlbumId: irate.foreignAlbumId,
        albumTitle: '11:34',
        artistName: 'Irate',
        artistDisambiguation: 'US hardcore band, NYC',
        releaseType: 'EP',
        year: 2019,
        inLidarr: true,
      },
    ]);
  });

  it('drops a Lidarr release by the artist whose title is a different one', async () => {
    lookupAlbums.mockResolvedValue([buildAlbum('In Her Own Words: The Visit', 'In Her Own Words')]);

    const { matches } = await lookUp({ artist: 'In Her Own Words', release: 'Serotonin' });

    expect(matches).toEqual([]);
  });

  it('adds MusicBrainz release groups by the artist that carry or extend the title', async () => {
    const deluxe = buildGroup('Serotonin (Deluxe)', 'In Her Own Words', {
      primaryType: 'EP',
      firstReleaseDate: '2024-03-01',
      artists: [{ name: 'In Her Own Words', disambiguation: 'pop punk band' }],
    });
    answerMusicBrainz([buildGroup('Serotonin', 'Someone Else'), deluxe, buildGroup('Serotonine Dreams', 'In Her Own Words')], []);

    const { matches } = await lookUp({ artist: 'In Her Own Words', release: 'Serotonin' });

    expect(matches).toEqual([
      {
        foreignAlbumId: deluxe.id,
        albumTitle: 'Serotonin (Deluxe)',
        artistName: 'In Her Own Words',
        artistDisambiguation: 'pop punk band',
        releaseType: 'EP',
        year: 2024,
        inLidarr: false,
      },
    ]);
  });

  it('lists a release found by both Lidarr and MusicBrainz once, as Lidarr has it', async () => {
    const album = buildAlbum('Unfinished Business', 'These Streets', { id: 4 });
    lookupAlbums.mockResolvedValue([album]);
    answerMusicBrainz([buildGroup('Unfinished Business', 'These Streets', { id: album.foreignAlbumId })], []);

    const { matches } = await lookUp({ artist: 'These Streets', release: 'Unfinished Business' });

    expect(matches.map(({ foreignAlbumId, inLidarr }) => ({ foreignAlbumId, inLidarr }))).toEqual([{ foreignAlbumId: album.foreignAlbumId, inLidarr: true }]);
  });

  it('counts a release by the artist with the title, found only by the artist search, as a match', async () => {
    const serotonin = buildGroup('Serotonin', 'In Her Own Words');
    answerMusicBrainz([], [serotonin]);

    const { matches, otherReleases } = await lookUp({ artist: 'In Her Own Words', release: 'Serotonin' });

    expect({ matches: idsOf(matches), otherReleases: idsOf(otherReleases) }).toEqual({ matches: [serotonin.id], otherReleases: [] });
  });

  it('lists the artist\'s other releases newest first, without the matches or other artists\' releases', async () => {
    const match = buildGroup('Serotonin', 'In Her Own Words');
    const older = buildGroup('Distance or Decay', 'In Her Own Words', { firstReleaseDate: '2018-06-01' });
    const newer = buildGroup('Steady Hands', 'In Her Own Words', { firstReleaseDate: '2022-09-09' });
    const undated = buildGroup('Demos', 'In Her Own Words', { firstReleaseDate: undefined });
    answerMusicBrainz([match], [older, match, buildGroup('Serotonin Rush', 'Other Words'), undated, newer]);

    const { otherReleases } = await lookUp({ artist: 'In Her Own Words', release: 'Serotonin' });

    expect(idsOf(otherReleases)).toEqual([newer.id, older.id, undated.id]);
  });

  it('lists at most 25 other releases', async () => {
    answerMusicBrainz([], Array.from({ length: 30 }, (_, index) => buildGroup(`Release ${index}`, 'In Her Own Words')));

    const { otherReleases } = await lookUp({ artist: 'In Her Own Words', release: 'Serotonin' });

    expect(otherReleases).toHaveLength(25);
  });

  it('lists only the artist\'s releases, without searching Lidarr, when no release is given', async () => {
    const steadyHands = buildGroup('Steady Hands', 'In Her Own Words');
    answerMusicBrainz([], [steadyHands]);

    const body = await lookUp({ artist: 'In Her Own Words', release: '' });

    expect({ body, lidarr: lookupAlbums.mock.calls.length, searches: searchReleaseGroups.mock.calls.map(([search]) => search) }).toEqual({
      body: { matches: [], otherReleases: [expect.objectContaining({ foreignAlbumId: steadyHands.id })], musicBrainzUnavailable: false },
      lidarr: 0,
      searches: [{ artist: 'In Her Own Words' }],
    });
  });

  it('answers the Lidarr matches and says MusicBrainz is unavailable when MusicBrainz is busy', async () => {
    const album = buildAlbum('Unfinished Business', 'These Streets');
    lookupAlbums.mockResolvedValue([album]);
    searchReleaseGroups.mockRejectedValue(new MusicBrainzError('MusicBrainz is unavailable', true));

    const response = await POST(postLookup({ artist: 'These Streets', release: 'Unfinished Business' }));

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 200,
      body: { matches: [expect.objectContaining({ foreignAlbumId: album.foreignAlbumId })], otherReleases: [], musicBrainzUnavailable: true },
    });
  });

  it('says MusicBrainz is available when it answers', async () => {
    const { musicBrainzUnavailable } = await lookUp({ artist: 'These Streets', release: 'Unfinished Business' });

    expect(musicBrainzUnavailable).toBe(false);
  });

  it('answers 502 with the error redacted when Lidarr fails', async () => {
    const { LidarrError } = await import('@/lib/self-hosted/lidarr/types');
    lookupAlbums.mockRejectedValue(new LidarrError('unauthorised', `Lidarr refused key ${apiKey}`, 401));

    const response = await POST(postLookup({ artist: 'These Streets', release: 'Unfinished Business' }));
    const body = await response.json();

    expect({ status: response.status, mentionsFailure: body.error.startsWith('Lidarr search failed: Lidarr refused key'), leaksKey: body.error.includes(apiKey) }).toEqual({
      status: 502,
      mentionsFailure: true,
      leaksKey: false,
    });
  });

  it('stops the MusicBrainz searches when the Lidarr search fails', async () => {
    const { LidarrError } = await import('@/lib/self-hosted/lidarr/types');
    const searchSignals: AbortSignal[] = [];
    searchReleaseGroups.mockImplementation(
      (_search: ReleaseGroupSearch, signal: AbortSignal) =>
        new Promise((_, reject) => {
          searchSignals.push(signal);
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    );
    lookupAlbums.mockRejectedValue(new LidarrError('unreachable', 'Lidarr could not be reached'));

    const response = await POST(postLookup({ artist: 'These Streets', release: 'Unfinished Business' }));

    expect({ status: response.status, aborted: searchSignals.map((signal) => signal.aborted) }).toEqual({ status: 502, aborted: [true, true] });
  });

  it('stops the MusicBrainz searches when the caller goes away', async () => {
    const controller = new AbortController();
    const searchSignals: AbortSignal[] = [];
    searchReleaseGroups.mockImplementation(async (_search: ReleaseGroupSearch, signal: AbortSignal) => {
      searchSignals.push(signal);
      return [];
    });
    lookupAlbums.mockImplementation(async () => {
      controller.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    });

    await POST(
      new Request('http://localhost/api/sync/lookup', {
        method: 'POST',
        body: JSON.stringify({ artist: 'These Streets', release: 'Unfinished Business' }),
        signal: controller.signal,
      }),
    );

    expect(searchSignals.map((signal) => signal.aborted)).toEqual([true, true]);
  });

  it('answers 499 without a body when the caller goes away', async () => {
    const controller = new AbortController();
    searchReleaseGroups.mockImplementation(async () => {
      controller.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    });

    const response = await POST(
      new Request('http://localhost/api/sync/lookup', {
        method: 'POST',
        body: JSON.stringify({ artist: 'These Streets', release: 'Unfinished Business' }),
        signal: controller.signal,
      }),
    );

    expect({ status: response.status, body: await response.text() }).toEqual({ status: 499, body: '' });
  });
});
