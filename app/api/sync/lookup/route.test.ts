// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LidarrAlbum } from '@/lib/self-hosted/lidarr/types';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';

const { authoriseSelfHostedRequest } = vi.hoisted(() => ({ authoriseSelfHostedRequest: vi.fn() }));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));

const { POST } = await import('./route');

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const apiKey = randomText('api-key');

const postLookup = (body: unknown): Request =>
  new Request('http://localhost/api/sync/lookup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

const buildAlbum = (overrides: Partial<LidarrAlbum> = {}): LidarrAlbum => ({
  title: randomText('album'),
  foreignAlbumId: randomText('release-group'),
  albumType: 'Album',
  releaseDate: '2019-04-05T00:00:00Z',
  monitored: false,
  artist: { artistName: randomText('artist'), foreignArtistId: randomText('artist-id') },
  ...overrides,
});

let lookupAlbums: ReturnType<typeof vi.fn>;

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
    authorise({ lookupAlbums });
  });

  afterEach(() => {
    authoriseSelfHostedRequest.mockReset();
  });

  it('returns the authorisation response unchanged', async () => {
    const refusal = Response.json({ error: 'Access code required' }, { status: 401 });
    authoriseSelfHostedRequest.mockResolvedValue(refusal);

    expect(await POST(postLookup({ term: randomText('term') }))).toBe(refusal);
  });

  it('checks authorisation before reading the body', async () => {
    authoriseSelfHostedRequest.mockResolvedValue(Response.json({ error: 'Access code required' }, { status: 401 }));

    const response = await POST(postLookup('{nope'));

    expect(response.status).toBe(401);
  });

  it('answers 409 when Lidarr is not configured', async () => {
    authorise(null);

    const response = await POST(postLookup({ term: randomText('term') }));

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 409, body: { error: 'Lidarr is not configured' } });
  });

  it('answers 400 when the body is not JSON', async () => {
    const response = await POST(postLookup('{nope'));

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 400, body: { error: 'Request body must be JSON' } });
  });

  it.each([[{}], [{ term: '  ' }], [{ term: 'x'.repeat(201) }], [{ term: 3 }]])('answers 400 for %j', async (body) => {
    const response = await POST(postLookup(body));

    expect({ status: response.status, body: await response.json() }).toEqual({
      status: 400,
      body: { error: 'term must be 1 to 200 characters' },
    });
    expect(lookupAlbums).not.toHaveBeenCalled();
  });

  it('searches Lidarr for the trimmed term with the request signal', async () => {
    const term = randomText('Irate 1134');
    const request = postLookup({ term: `  ${term} ` });

    await POST(request);

    expect(lookupAlbums).toHaveBeenCalledWith(term, request.signal);
  });

  it('answers each release with its summary', async () => {
    const album = buildAlbum({
      id: 31,
      title: '11:34',
      albumType: 'EP',
      artist: { artistName: 'Irate', foreignArtistId: '2384603e-edc6-475e-b997-4570258d5931', disambiguation: 'US hardcore band, NYC' },
    });
    lookupAlbums.mockResolvedValue([album]);

    const response = await POST(postLookup({ term: 'Irate 1134' }));

    expect(await response.json()).toEqual({
      releases: [
        {
          foreignAlbumId: album.foreignAlbumId,
          albumTitle: '11:34',
          artistName: 'Irate',
          artistDisambiguation: 'US hardcore band, NYC',
          releaseType: 'EP',
          year: 2019,
          inLidarr: true,
        },
      ],
    });
  });

  it('gives no disambiguation or year when Lidarr has none', async () => {
    lookupAlbums.mockResolvedValue([buildAlbum({ releaseDate: undefined })]);

    const { releases } = await (await POST(postLookup({ term: randomText('term') }))).json();

    expect(releases[0]).toMatchObject({ artistDisambiguation: null, year: null, inLidarr: false });
  });

  it('answers at most 20 releases', async () => {
    lookupAlbums.mockResolvedValue(Array.from({ length: 25 }, () => buildAlbum()));

    const { releases } = await (await POST(postLookup({ term: randomText('term') }))).json();

    expect(releases).toHaveLength(20);
  });

  it('skips entries without a release group id', async () => {
    const album = buildAlbum();
    lookupAlbums.mockResolvedValue([{ ...buildAlbum(), foreignAlbumId: '' }, album]);

    const { releases } = await (await POST(postLookup({ term: randomText('term') }))).json();

    expect(releases.map(({ foreignAlbumId }: { foreignAlbumId: string }) => foreignAlbumId)).toEqual([album.foreignAlbumId]);
  });

  it('answers 502 with the error redacted when Lidarr fails', async () => {
    const { LidarrError } = await import('@/lib/self-hosted/lidarr/types');
    lookupAlbums.mockRejectedValue(new LidarrError('unauthorised', `Lidarr refused key ${apiKey}`, 401));

    const response = await POST(postLookup({ term: randomText('term') }));
    const body = await response.json();

    expect({ status: response.status, mentionsFailure: body.error.startsWith('Lidarr search failed: Lidarr refused key'), leaksKey: body.error.includes(apiKey) }).toEqual({
      status: 502,
      mentionsFailure: true,
      leaksKey: false,
    });
  });

  it('answers 499 without a body when the caller goes away', async () => {
    const controller = new AbortController();
    lookupAlbums.mockImplementation(async () => {
      controller.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    });

    const response = await POST(
      new Request('http://localhost/api/sync/lookup', { method: 'POST', body: JSON.stringify({ term: randomText('term') }), signal: controller.signal }),
    );

    expect(response.status).toBe(499);
  });
});
