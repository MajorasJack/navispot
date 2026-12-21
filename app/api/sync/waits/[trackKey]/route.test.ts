// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listWaits, startWait } from '@/lib/self-hosted/lidarr/wait-store';
import { openDatabase } from '@/lib/self-hosted/store/database';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';

const { authoriseSelfHostedRequest } = vi.hoisted(() => ({ authoriseSelfHostedRequest: vi.fn() }));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));

const { DELETE } = await import('./route');

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const STARTED_AT = '2026-12-01T10:00:00.000Z';

const deleteWait = (segment: string): [Request, { params: Promise<{ trackKey: string }> }] => [
  new Request(`http://localhost/api/sync/waits/${segment}`, { method: 'DELETE' }),
  { params: Promise.resolve({ trackKey: segment }) },
];

let database: DatabaseSync;

const authorise = (lidarr: unknown): void => {
  const runtime = {
    config: { enabled: true, lidarr: { url: 'http://lidarr.test', apiKey: randomText('api-key') } },
    database,
    lidarr,
  } as unknown as SelfHostedRuntime;
  authoriseSelfHostedRequest.mockResolvedValue({ runtime, database });
};

describe('DELETE /api/sync/waits/[trackKey]', () => {
  beforeEach(() => {
    database = openDatabase(':memory:');
    authorise({ lookupAlbums: vi.fn() });
  });

  afterEach(() => {
    authoriseSelfHostedRequest.mockReset();
    database.close();
  });

  it('returns the authorisation response unchanged', async () => {
    const refusal = Response.json({ error: 'Access code required' }, { status: 401 });
    authoriseSelfHostedRequest.mockResolvedValue(refusal);

    expect(await DELETE(...deleteWait(randomText('key')))).toBe(refusal);
  });

  it('answers 409 when Lidarr is not configured', async () => {
    authorise(null);

    const response = await DELETE(...deleteWait(randomText('key')));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Lidarr is not configured' });
  });

  it('answers 400 for a track key that is not valid URL encoding', async () => {
    const response = await DELETE(...deleteWait('%E0%A4%A'));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid track key' });
  });

  it('answers 404 when the song is not waiting', async () => {
    const response = await DELETE(...deleteWait(randomText('key')));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Wait not found' });
  });

  it('answers 204 and removes the wait for a URL-encoded track key', async () => {
    const trackKey = `spotify:track:${randomText('track')}`;
    startWait(database, trackKey, 'single', STARTED_AT);

    const response = await DELETE(...deleteWait(encodeURIComponent(trackKey)));

    expect(response.status).toBe(204);
    expect(listWaits(database)).toEqual([]);
  });
});
