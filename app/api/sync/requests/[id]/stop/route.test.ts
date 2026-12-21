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

const postStop = (id: string): Promise<Response> =>
  POST(new Request(`http://localhost/api/sync/requests/${id}/stop`, { method: 'POST' }), {
    params: Promise.resolve({ id }),
  });

let database: DatabaseSync;

const authorise = (lidarr: unknown): void => {
  const runtime = { config: { enabled: true }, database, lidarr } as unknown as SelfHostedRuntime;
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
    [{ position: 0, foreignAlbumId: randomText('release-group'), albumTitle: randomText('album'), artistName: randomText('artist'), mode: 'full-release' }],
    CREATED_AT
  );
  database
    .prepare('UPDATE release_requests SET state = ?, queue_item_id = ?, attention_reason = ? WHERE id = ?')
    .run(state, Math.floor(Math.random() * 10_000) + 1, randomText('reason'), requestId);
  return requestId;
};

const stateOf = (id: number): string =>
  (database.prepare('SELECT state FROM release_requests WHERE id = ?').get(id) as { state: string }).state;

describe('/api/sync/requests/[id]/stop', () => {
  beforeEach(() => {
    database = openDatabase(':memory:');
    authorise({ removeQueueItem: vi.fn() });
  });

  afterEach(() => {
    authoriseSelfHostedRequest.mockReset();
    database.close();
  });

  it('returns the authorisation response unchanged', async () => {
    const refusal = Response.json({ error: 'Access code required' }, { status: 401 });
    authoriseSelfHostedRequest.mockResolvedValue(refusal);

    expect(await postStop('1')).toBe(refusal);
  });

  it('answers 409 when Lidarr is not configured', async () => {
    authorise(null);
    const requestId = storeRequest('needs-attention');

    const response = await postStop(String(requestId));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Lidarr is not configured' });
    expect(stateOf(requestId)).toBe('needs-attention');
  });

  it.each(['0', '-1', 'abc', '2.5'])('answers 400 for the id %j', async (id) => {
    const response = await postStop(id);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid request id' });
  });

  it('answers 404 for an unknown request', async () => {
    const requestId = storeRequest('needs-attention');

    const response = await postStop(String(requestId + Math.floor(Math.random() * 1000) + 1));

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Request not found' });
  });

  it('stops a request that needs attention and answers 200 with it', async () => {
    const requestId = storeRequest('needs-attention');

    const response = await postStop(String(requestId));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ request: expect.objectContaining({ id: requestId, state: 'gave-up' }) });
    expect(stateOf(requestId)).toBe('gave-up');
  });

  it('answers 409 for a request that does not need attention', async () => {
    const requestId = storeRequest('downloading');

    const response = await postStop(String(requestId));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Only a request that needs attention can be stopped' });
    expect(stateOf(requestId)).toBe('downloading');
  });
});
