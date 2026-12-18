// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequests } from '@/lib/self-hosted/lidarr/request-store';
import { openDatabase } from '@/lib/self-hosted/store/database';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';
import { recordTrackOutcomes, saveSnapshot } from '@/lib/self-hosted/sync/playlist-store';
import type { ReleaseRequestState } from '@/lib/self-hosted/sync/types';

const { authoriseSelfHostedRequest } = vi.hoisted(() => ({ authoriseSelfHostedRequest: vi.fn() }));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));

const { POST } = await import('./route');

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const CREATED_AT = '2026-12-01T10:00:00.000Z';

const postRetry = (id: string): Promise<Response> =>
  POST(new Request(`http://localhost/api/sync/requests/${id}/retry`, { method: 'POST' }), {
    params: Promise.resolve({ id }),
  });

let database: DatabaseSync;
let wake: ReturnType<typeof vi.fn>;

const authorise = (lidarr: unknown): void => {
  wake = vi.fn();
  const runtime = { config: { enabled: true }, database, lidarr, reconciler: { wake } } as unknown as SelfHostedRuntime;
  authoriseSelfHostedRequest.mockResolvedValue({ runtime, database });
};

const storeRequest = (state: ReleaseRequestState): number => {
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
  const {
    requestIds: [requestId],
  } = createRequests(
    database,
    spotifyPlaylistId,
    [
      {
        position: 0,
        foreignAlbumId: randomText('release-group'),
        albumTitle: randomText('album'),
        artistName: randomText('artist'),
        mode: 'full-release',
      },
    ],
    CREATED_AT
  );
  database.prepare('UPDATE release_requests SET state = ?, attempts = 4 WHERE id = ?').run(state, requestId);
  return requestId;
};

const stateOf = (id: number): string =>
  (database.prepare('SELECT state FROM release_requests WHERE id = ?').get(id) as { state: string }).state;

describe('/api/sync/requests/[id]/retry', () => {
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

    expect(await postRetry('1')).toBe(refusal);
  });

  it('answers 409 when Lidarr is not configured', async () => {
    authorise(null);

    const response = await postRetry(String(storeRequest('failed')));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Lidarr is not configured' });
  });

  it.each(['0', '-1', 'abc', '2.5'])('answers 400 for the id %j', async (id) => {
    const response = await postRetry(id);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid request id' });
  });

  it.each<ReleaseRequestState>(['failed', 'gave-up'])('retries a %s request and wakes the reconciler', async (state) => {
    const requestId = storeRequest(state);

    const response = await postRetry(String(requestId));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ retried: true });
    expect(stateOf(requestId)).toBe('queued');
    expect(wake).toHaveBeenCalledOnce();
  });

  it('answers 409 for a request that is not failed or given up', async () => {
    const requestId = storeRequest('downloading');

    const response = await postRetry(String(requestId));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Only failed or given-up requests can be retried' });
    expect(stateOf(requestId)).toBe('downloading');
    expect(wake).not.toHaveBeenCalled();
  });
});
