// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LidarrConnection, NavidromeConnection } from './config';
import { checkHarmony, checkLidarr, checkNavidrome } from './connection-checks';

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const navidromeConnection = (): NavidromeConnection => ({
  url: 'http://navidrome.test',
  username: randomText('user'),
  password: randomText('password'),
});

const lidarrConnection = (): LidarrConnection => ({
  url: 'http://lidarr.test',
  apiKey: randomText('api-key'),
  preferences: { rootFolder: null, qualityProfile: null, metadataProfile: null },
});

const stubFetch = (respond: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): ReturnType<typeof vi.fn> => {
  const fetchMock = vi.fn(respond);
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

const neverResolvingFetch = (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });

describe('checkNavidrome', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports an admin Navidrome account', async () => {
    const connection = navidromeConnection();
    const fetchMock = stubFetch(async () => Response.json({ token: 'token', id: 'id', isAdmin: true }));

    const result = await checkNavidrome(connection);

    expect(result).toEqual({ reachable: true, authenticated: true, admin: true });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://navidrome.test/auth/login',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ username: connection.username, password: connection.password }),
      }),
    );
  });

  it('reports a non-admin account as authenticated but not admin', async () => {
    stubFetch(async () => Response.json({ token: 'token', id: 'id', isAdmin: false }));

    const result = await checkNavidrome(navidromeConnection());

    expect(result).toEqual({ reachable: true, authenticated: true, admin: false });
  });

  it('reports rejected credentials', async () => {
    stubFetch(async () => new Response('{"error":"Invalid username or password"}', { status: 401 }));

    const result = await checkNavidrome(navidromeConnection());

    expect(result).toEqual({
      reachable: true,
      authenticated: false,
      admin: false,
      error: 'Navidrome rejected the username or password',
    });
  });

  it('reports a server error as reachable but not authenticated', async () => {
    stubFetch(async () => new Response('Internal Server Error', { status: 503 }));

    const result = await checkNavidrome(navidromeConnection());

    expect(result).toEqual({
      reachable: true,
      authenticated: false,
      admin: false,
      error: 'Navidrome answered with an error (HTTP 503)',
    });
  });

  it('reports a successful response with a non-JSON body as an error from Navidrome', async () => {
    stubFetch(async () => new Response('<html>Not Navidrome</html>', { status: 200 }));

    const result = await checkNavidrome(navidromeConnection());

    expect(result).toEqual({
      reachable: true,
      authenticated: false,
      admin: false,
      error: 'Navidrome answered with an error (HTTP 200)',
    });
  });

  it('reports Navidrome as unreachable when the request times out', async () => {
    stubFetch(neverResolvingFetch);

    const result = await checkNavidrome(navidromeConnection(), 50);

    expect(result).toEqual({
      reachable: false,
      authenticated: false,
      admin: false,
      error: 'Navidrome could not be reached',
    });
  });
});

describe('checkLidarr', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports an authorised Lidarr with its version', async () => {
    const connection = lidarrConnection();
    const fetchMock = stubFetch(async () => Response.json({ version: '2.9.6.4552' }));

    const result = await checkLidarr(connection);

    expect(result).toEqual({ reachable: true, authorised: true, version: '2.9.6.4552' });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://lidarr.test/api/v1/system/status',
      expect.objectContaining({ headers: { 'X-Api-Key': connection.apiKey } }),
    );
  });

  it('reports a rejected Lidarr API key', async () => {
    stubFetch(async () => new Response('Unauthorized', { status: 401 }));

    const result = await checkLidarr(lidarrConnection());

    expect(result).toEqual({
      reachable: true,
      authorised: false,
      error: "Lidarr rejected NaviSpot's API key",
    });
  });

  it('reports a server error as reachable but not authorised', async () => {
    stubFetch(async () => new Response('Bad Gateway', { status: 502 }));

    const result = await checkLidarr(lidarrConnection());

    expect(result).toEqual({
      reachable: true,
      authorised: false,
      error: 'Lidarr answered with an error (HTTP 502)',
    });
  });

  it('reports a successful response with a non-JSON body as an error from Lidarr', async () => {
    stubFetch(async () => new Response('<html>Not Lidarr</html>', { status: 200 }));

    const result = await checkLidarr(lidarrConnection());

    expect(result).toEqual({
      reachable: true,
      authorised: false,
      error: 'Lidarr answered with an error (HTTP 200)',
    });
  });

  it('reports Lidarr as unreachable when the connection fails', async () => {
    stubFetch(async () => {
      throw new TypeError('fetch failed');
    });

    const result = await checkLidarr(lidarrConnection());

    expect(result).toEqual({
      reachable: false,
      authorised: false,
      error: 'Lidarr could not be reached',
    });
  });

  it('never includes the password or API key in any result', async () => {
    const navidrome = navidromeConnection();
    const lidarr = lidarrConnection();
    const responses = [
      async (): Promise<Response> => Response.json({ isAdmin: true }),
      async (): Promise<Response> => new Response(`bad ${navidrome.password} ${lidarr.apiKey}`, { status: 401 }),
      async (): Promise<Response> => new Response(`broken ${navidrome.password} ${lidarr.apiKey}`, { status: 500 }),
      async (): Promise<Response> => {
        throw new Error(`connect failed ${navidrome.password} ${lidarr.apiKey}`);
      },
    ];

    const results = [];
    for (const respond of responses) {
      stubFetch(respond);
      results.push(await checkNavidrome(navidrome), await checkLidarr(lidarr));
    }

    const serialisedResults = JSON.stringify(results);
    expect(serialisedResults).not.toContain(navidrome.password);
    expect(serialisedResults).not.toContain(lidarr.apiKey);
  });
});

describe('checkHarmony', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports Harmony reachable on a successful response', async () => {
    const fetchMock = stubFetch(async () => new Response('<html></html>', { status: 200 }));

    const result = await checkHarmony('https://harmony.test');

    expect(result).toEqual({ reachable: true });
    expect(fetchMock).toHaveBeenCalledWith('https://harmony.test/', expect.objectContaining({ method: 'GET' }));
  });

  it('reports Harmony reachable on a redirect', async () => {
    stubFetch(async () => new Response(null, { status: 302, headers: { Location: '/home' } }));

    const result = await checkHarmony('https://harmony.test');

    expect(result).toEqual({ reachable: true });
  });

  it('reports Harmony unreachable on a server error', async () => {
    stubFetch(async () => new Response('Bad Gateway', { status: 502 }));

    const result = await checkHarmony('https://harmony.test');

    expect(result).toEqual({ reachable: false, error: 'Harmony answered with an error (HTTP 502)' });
  });

  it('reports Harmony unreachable on a network error', async () => {
    stubFetch(async () => {
      throw new TypeError('fetch failed');
    });

    const result = await checkHarmony('https://harmony.test');

    expect(result).toEqual({ reachable: false, error: 'Harmony could not be reached' });
  });

  it('reports Harmony unreachable when the request times out', async () => {
    stubFetch(neverResolvingFetch);

    const result = await checkHarmony('https://harmony.test', AbortSignal.timeout(5));

    expect(result).toEqual({ reachable: false, error: 'Harmony could not be reached' });
  });
});
