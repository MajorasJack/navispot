import { describe, it, expect, afterEach, vi } from 'vitest';
import { NavidromeApiClient } from '@/lib/navidrome/client';

const makeClient = (): NavidromeApiClient =>
  new NavidromeApiClient('http://navidrome.test', 'user', 'pass', 'test-token', 'test-client-id');

const stubLibraries = (body: unknown, status = 200): URL[] => {
  const requestedUrls: URL[] = [];
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
    requestedUrls.push(new URL(String(input)));
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  }));
  return requestedUrls;
};

describe('NavidromeApiClient.getLastLibraryScanAt', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the latest scan time across libraries as a store timestamp', async () => {
    stubLibraries([
      { id: 1, lastScanAt: '2026-12-16T10:00:00Z' },
      { id: 2, lastScanAt: '2026-12-17T22:07:20.717870999Z' },
    ]);

    await expect(makeClient().getLastLibraryScanAt()).resolves.toBe('2026-12-17T22:07:20.717Z');
  });

  it('returns null when the only library has never been scanned', async () => {
    stubLibraries([{ id: 1, lastScanAt: '0001-01-01T00:00:00Z' }]);

    await expect(makeClient().getLastLibraryScanAt()).resolves.toBeNull();
  });

  it('ignores libraries without a scan time', async () => {
    stubLibraries([{ id: 1 }, { id: 2, lastScanAt: '2026-12-16T10:00:00Z' }]);

    await expect(makeClient().getLastLibraryScanAt()).resolves.toBe('2026-12-16T10:00:00.000Z');
  });

  it('requests the library endpoint', async () => {
    const requestedUrls = stubLibraries([]);

    await makeClient().getLastLibraryScanAt();

    expect(requestedUrls[0].pathname.endsWith('/api/library')).toBe(true);
  });

  it('rejects when Navidrome answers with a server error', async () => {
    stubLibraries({ error: 'boom' }, 500);

    await expect(makeClient().getLastLibraryScanAt()).rejects.toThrow();
  });
});
