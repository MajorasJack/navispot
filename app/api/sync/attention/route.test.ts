// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRequests, updateRequest } from '@/lib/self-hosted/lidarr/request-store';
import { listWaits, startWait } from '@/lib/self-hosted/lidarr/wait-store';
import { openDatabase } from '@/lib/self-hosted/store/database';
import type { SelfHostedRuntime } from '@/lib/self-hosted/runtime';
import { recordTrackOutcomes, saveSnapshot } from '@/lib/self-hosted/sync/playlist-store';
import type { ReleaseRequestState, SnapshotTrack } from '@/lib/self-hosted/sync/types';

const { authoriseSelfHostedRequest } = vi.hoisted(() => ({ authoriseSelfHostedRequest: vi.fn() }));

vi.mock('@/lib/self-hosted/route-auth', () => ({ authoriseSelfHostedRequest }));

const { GET } = await import('./route');

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const SAVED_AT = '2026-12-01T10:00:00.000Z';
const MATCHED_AT = '2026-12-01T11:00:00.000Z';
const NOW = '2026-12-02T10:00:00.000Z';

const getAttention = (): Request => new Request('http://localhost/api/sync/attention');

let database: DatabaseSync;

const authorise = (lidarr: unknown): void => {
  const runtime = { config: { enabled: true }, database, lidarr } as unknown as SelfHostedRuntime;
  authoriseSelfHostedRequest.mockResolvedValue({ runtime, database });
};

const buildTrack = (): SnapshotTrack => {
  const spotifyTrackId = randomText('track');
  return {
    trackKey: `spotify:track:${spotifyTrackId}`,
    spotifyTrackId,
    title: randomText('title'),
    artists: [randomText('artist')],
    album: randomText('album'),
    durationMs: Math.floor(Math.random() * 400_000),
    isrc: null,
  };
};

const savePlaylist = (track: SnapshotTrack): string => {
  const spotifyPlaylistId = randomText('playlist');
  saveSnapshot(
    database,
    { spotifyPlaylistId, name: randomText('name'), spotifySnapshotId: randomText('snapshot'), isPublic: false, tracks: [track] },
    SAVED_AT
  );
  recordTrackOutcomes(database, spotifyPlaylistId, SAVED_AT, [{ position: 0, state: 'not-found', navidromeSongId: null }], MATCHED_AT);
  return spotifyPlaylistId;
};

const storeRequest = (state: ReleaseRequestState, attentionReason: string): { requestId: number; spotifyPlaylistId: string; spotifyTrackId: string } => {
  const track = buildTrack();
  const spotifyPlaylistId = savePlaylist(track);
  const {
    requestIds: [requestId],
  } = createRequests(
    database,
    spotifyPlaylistId,
    [{ position: 0, foreignAlbumId: randomText('release-group'), albumTitle: randomText('album'), artistName: randomText('artist'), mode: 'full-release' }],
    SAVED_AT
  );
  updateRequest(database, requestId, { state, queueItemId: Math.floor(Math.random() * 10_000) + 1, attentionReason }, NOW);
  return { requestId, spotifyPlaylistId, spotifyTrackId: track.spotifyTrackId as string };
};

describe('/api/sync/attention', () => {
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

    expect(await GET(getAttention())).toBe(refusal);
  });

  it('answers 409 when Lidarr is not configured', async () => {
    authorise(null);

    const response = await GET(getAttention());

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'Lidarr is not configured' });
  });

  it('lists only the requests that need attention', async () => {
    const { requestId } = storeRequest('needs-attention', randomText('reason'));
    storeRequest('searching', randomText('reason'));
    storeRequest('failed', randomText('reason'));

    const { requests } = (await (await GET(getAttention())).json()) as { requests: { id: number }[] };

    expect(requests.map(({ id }) => id)).toEqual([requestId]);
  });

  it('lists a request with its reason, actions, playlists and Spotify track', async () => {
    const attentionReason = `Album duration is 0 ${randomText('detail')}`;
    const { requestId, spotifyPlaylistId, spotifyTrackId } = storeRequest('needs-attention', attentionReason);

    const response = await GET(getAttention());

    expect(response.status).toBe(200);
    expect(((await response.json()) as { requests: unknown[] }).requests).toEqual([
      expect.objectContaining({
        id: requestId,
        attentionReason,
        actions: ['different-download', 'import-by-hand', 'add-to-musicbrainz'],
        lastError: null,
        spotifyPlaylistIds: [spotifyPlaylistId],
        spotifyTrackId,
      }),
    ]);
  });

  it('offers no Add to MusicBrainz for any other reason', async () => {
    storeRequest('needs-attention', randomText('reason'));

    const { requests } = (await (await GET(getAttention())).json()) as { requests: { actions: string[] }[] };

    expect(requests[0].actions).toEqual(['different-download', 'import-by-hand']);
  });

  it('lists the songs waiting for MusicBrainz', async () => {
    const track = buildTrack();
    savePlaylist(track);
    startWait(database, track.trackKey, 'full-release', NOW);

    const { waits } = (await (await GET(getAttention())).json()) as { waits: unknown[] };

    expect(waits).toEqual(listWaits(database));
  });
});
