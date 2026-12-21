// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LidarrAddPreferences } from '@/lib/self-hosted/config';
import { createRequests, listRequests } from '@/lib/self-hosted/lidarr/request-store';
import { openDatabase } from '@/lib/self-hosted/store/database';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';
import { recordTrackOutcomes, saveSnapshot } from '@/lib/self-hosted/sync/playlist-store';

const { authoriseSelfHostedRequest, tryDifferentDownload } = vi.hoisted(() => ({
  authoriseSelfHostedRequest: vi.fn(),
  tryDifferentDownload: vi.fn(),
}));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));
vi.mock('@/lib/self-hosted/lidarr/attention-actions', () => ({ tryDifferentDownload }));

const { POST } = await import('./route');

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const CREATED_AT = '2026-12-01T10:00:00.000Z';

const postDifferentDownload = (id: string, signal?: AbortSignal): Promise<Response> =>
  POST(new Request(`http://localhost/api/sync/requests/${id}/different-download`, { method: 'POST', signal }), {
    params: Promise.resolve({ id }),
  });

let database: DatabaseSync;
let lidarr: { removeQueueItem: ReturnType<typeof vi.fn> };
let apiKey: string;
let preferences: LidarrAddPreferences;

const authorise = (configured: boolean): void => {
  const runtime = {
    config: {
      enabled: true,
      navidrome: { password: randomText('password') },
      accessCode: randomText('access-code'),
      lidarr: configured ? { url: 'http://lidarr.test', apiKey, preferences } : null,
    },
    database,
    lidarr: configured ? lidarr : null,
  } as unknown as SelfHostedRuntime;
  authoriseSelfHostedRequest.mockResolvedValue({ runtime, database });
};

const storeRequest = (): number => {
  const spotifyPlaylistId = randomText('playlist');
  saveSnapshot(
    database,
    {
      spotifyPlaylistId,
      name: randomText('name'),
      spotifySnapshotId: randomText('snapshot'),
      isPublic: false,
      tracks: [
        {
          trackKey: randomText('key'),
          spotifyTrackId: randomText('track'),
          title: randomText('title'),
          artists: [randomText('artist')],
          album: randomText('album'),
          durationMs: Math.floor(Math.random() * 400_000),
          isrc: null,
        },
      ],
    },
    CREATED_AT
  );
  recordTrackOutcomes(database, spotifyPlaylistId, CREATED_AT, [{ position: 0, state: 'not-found', navidromeSongId: null }], CREATED_AT);
  return createRequests(
    database,
    spotifyPlaylistId,
    [{ position: 0, foreignAlbumId: randomText('release-group'), albumTitle: randomText('album'), artistName: randomText('artist'), mode: 'full-release' }],
    CREATED_AT
  ).requestIds[0];
};

describe('/api/sync/requests/[id]/different-download', () => {
  beforeEach(() => {
    database = openDatabase(':memory:');
    lidarr = { removeQueueItem: vi.fn() };
    apiKey = randomText('api-key');
    preferences = { rootFolder: randomText('/music'), qualityProfile: null, metadataProfile: null };
    authorise(true);
  });

  afterEach(() => {
    authoriseSelfHostedRequest.mockReset();
    tryDifferentDownload.mockReset();
    database.close();
  });

  it('returns the authorisation response unchanged', async () => {
    const refusal = Response.json({ error: 'Access code required' }, { status: 401 });
    authoriseSelfHostedRequest.mockResolvedValue(refusal);

    expect(await postDifferentDownload('1')).toBe(refusal);
  });

  it('answers 409 when Lidarr is not configured', async () => {
    authorise(false);

    const response = await postDifferentDownload(String(storeRequest()));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Lidarr is not configured' });
    expect(tryDifferentDownload).not.toHaveBeenCalled();
  });

  it.each(['0', '-1', 'abc', '2.5'])('answers 400 for the id %j', async (id) => {
    const response = await postDifferentDownload(id);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid request id' });
  });

  it('answers 200 with the request after trying a different download', async () => {
    const requestId = storeRequest();
    tryDifferentDownload.mockResolvedValue({ ok: true });

    const response = await postDifferentDownload(String(requestId));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ request: listRequests(database).find(({ id }) => id === requestId) });
  });

  it('passes the Lidarr client, preferences, signal and secrets to the action', async () => {
    const requestId = storeRequest();
    const { signal } = new AbortController();
    tryDifferentDownload.mockResolvedValue({ ok: true });

    await postDifferentDownload(String(requestId), signal);

    expect(tryDifferentDownload).toHaveBeenCalledWith(
      database,
      lidarr,
      preferences,
      requestId,
      expect.any(String),
      expect.any(AbortSignal),
      expect.arrayContaining([apiKey])
    );
  });

  it.each([
    { status: 404, error: 'Request not found' },
    { status: 409, error: 'Only a request that needs attention can try a different download' },
    { status: 502, error: 'Lidarr could not find the requested resource' },
  ])('answers $status with the error the action gives', async ({ status, error }) => {
    tryDifferentDownload.mockResolvedValue({ ok: false, status, error });

    const response = await postDifferentDownload(String(storeRequest()));

    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
  });
});
