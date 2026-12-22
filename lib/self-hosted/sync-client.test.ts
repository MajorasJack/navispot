import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  accessCodeLockedMessage,
  fetchSyncedPlaylists,
  isAuthFailure,
  isReconciled,
  submitPlaylistSnapshot,
  SyncRequestError,
  toSnapshotTrack,
} from './sync-client';
import type { PlaylistSnapshot, SyncedPlaylistSummary } from './sync/types';
import type { SpotifyTrack } from '@/types/spotify';

const SUBMITTED_AT = '2026-12-18T10:00:00.000Z';
const BEFORE_SUBMISSION = '2026-12-18T09:59:59.999Z';
const AFTER_SUBMISSION = '2026-12-18T10:00:05.000Z';

const summary = (overrides: Partial<SyncedPlaylistSummary> = {}): SyncedPlaylistSummary => ({
  spotifyPlaylistId: 'playlist-1',
  name: 'Road Trip',
  navidromePlaylistId: null,
  snapshotAt: SUBMITTED_AT,
  lastReconciledAt: null,
  lastAttemptedAt: null,
  lastError: null,
  total: 2,
  counts: { matched: 0, wanted: 0, 'not-found': 0, unavailable: 0, skipped: 0, pending: 2 },
  ...overrides,
});

const snapshot: PlaylistSnapshot = {
  spotifyPlaylistId: 'playlist-1',
  name: 'Road Trip',
  spotifySnapshotId: 'snapshot-abc',
  isPublic: false,
  tracks: [],
};

const jsonResponse = (body: unknown, status: number = 200): Response =>
  new Response(JSON.stringify(body), { status });

describe('toSnapshotTrack', () => {
  it('keeps the local track key and has no Spotify track id', () => {
    const localTrack: SpotifyTrack = {
      id: null,
      name: 'Home Recording',
      is_local: true,
      artists: [{ id: null, name: 'Me' }],
      album: { id: null, name: 'Demos' },
      duration_ms: 123_000,
      external_ids: {},
    };

    const snapshotTrack = toSnapshotTrack(localTrack);

    expect(snapshotTrack).toEqual({
      trackKey: 'local:Home Recording|Me|Demos|123000',
      spotifyTrackId: null,
      title: 'Home Recording',
      artists: ['Me'],
      album: 'Demos',
      durationMs: 123_000,
      isrc: null,
    });
  });

  it('keeps the Spotify id and ISRC of a catalogue track', () => {
    const catalogueTrack: SpotifyTrack = {
      id: 'track-1',
      uri: 'spotify:track:track-1',
      name: 'Song',
      artists: [{ id: 'a1', name: 'Artist One' }, { id: 'a2', name: 'Artist Two' }],
      album: { id: 'al1', name: 'Album' },
      duration_ms: 200_000,
      external_ids: { isrc: 'GBAAA0000001' },
    };

    expect(toSnapshotTrack(catalogueTrack)).toEqual({
      trackKey: 'spotify:track:track-1',
      spotifyTrackId: 'track-1',
      title: 'Song',
      artists: ['Artist One', 'Artist Two'],
      album: 'Album',
      durationMs: 200_000,
      isrc: 'GBAAA0000001',
    });
  });
});

describe('sync API requests', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('submits the snapshot as JSON with the access code', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ playlist: summary() }, 202));

    const submitted = await submitPlaylistSnapshot(snapshot, 'access-code-1', new AbortController().signal);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/sync/playlists');
    expect(init.method).toBe('POST');
    expect(init.headers['X-NaviSpot-Access-Code']).toBe('access-code-1');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual(snapshot);
    expect(submitted).toEqual(summary());
  });

  it('says the code is no longer accepted and points to Settings when the server answers 401', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'Access code required' }, 401));

    await expect(submitPlaylistSnapshot(snapshot, '', new AbortController().signal)).rejects.toThrow(
      'The server no longer accepts your access code. Enter it again in Settings → Self-hosted.',
    );
  });

  it('says how many minutes the lockout lasts from Retry-After when the server answers 429', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: 'Too many attempts; try again later' }), { status: 429, headers: { 'Retry-After': '701' } }));

    const failure = await submitPlaylistSnapshot(snapshot, 'access-code-1', new AbortController().signal).catch((error: unknown) => error);

    expect({ message: (failure as SyncRequestError).message, retryAfterSeconds: (failure as SyncRequestError).retryAfterSeconds }).toEqual({
      message: 'Too many wrong access codes. Try again in 12 minutes.',
      retryAfterSeconds: 701,
    });
  });

  it('says to try again later when a 429 has no Retry-After', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'Too many attempts; try again later' }, 429));

    await expect(submitPlaylistSnapshot(snapshot, 'access-code-1', new AbortController().signal)).rejects.toThrow(
      'Too many wrong access codes. Try again later.',
    );
  });

  it('uses the singular for a lockout of under a minute', () => {
    expect(accessCodeLockedMessage(30)).toBe('Too many wrong access codes. Try again in 1 minute.');
  });

  it('marks a refused access code as an auth failure', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'Too many attempts' }, 429));

    const failure = await submitPlaylistSnapshot(snapshot, 'access-code-1', new AbortController().signal).catch(
      (error: unknown) => error,
    );

    expect(isAuthFailure(failure)).toBe(true);
  });

  it('does not treat a server failure as an auth failure', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'Could not save the playlist' }, 500));

    const failure = await submitPlaylistSnapshot(snapshot, 'access-code-1', new AbortController().signal).catch(
      (error: unknown) => error,
    );

    expect(isAuthFailure(failure)).toBe(false);
  });

  it('rejects with the status when the error answer is not JSON', async () => {
    fetchMock.mockResolvedValue(new Response('Bad gateway', { status: 502 }));

    await expect(
      submitPlaylistSnapshot(snapshot, 'access-code-1', new AbortController().signal),
    ).rejects.toThrow('Sync request failed: 502');
  });

  it('fetches the synced playlists with the access code', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ playlists: [summary()] }));

    const playlists = await fetchSyncedPlaylists('access-code-1', new AbortController().signal);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/sync/playlists');
    expect(init.headers['X-NaviSpot-Access-Code']).toBe('access-code-1');
    expect(init.cache).toBe('no-store');
    expect(playlists).toEqual([summary()]);
  });
});

describe('isReconciled', () => {
  it('is not finished while tracks are pending', () => {
    const pendingSummary = summary({ lastReconciledAt: AFTER_SUBMISSION });

    expect(isReconciled(pendingSummary, SUBMITTED_AT)).toBe(false);
  });

  it('is not finished when the last reconcile came before the submission', () => {
    const staleSummary = summary({
      lastReconciledAt: BEFORE_SUBMISSION,
      counts: { matched: 2, wanted: 0, 'not-found': 0, unavailable: 0, skipped: 0, pending: 0 },
    });

    expect(isReconciled(staleSummary, SUBMITTED_AT)).toBe(false);
  });

  it('is finished once reconciled after the submission with nothing pending', () => {
    const finishedSummary = summary({
      lastReconciledAt: SUBMITTED_AT,
      counts: { matched: 1, wanted: 0, 'not-found': 1, unavailable: 0, skipped: 0, pending: 0 },
    });

    expect(isReconciled(finishedSummary, SUBMITTED_AT)).toBe(true);
  });

  it('is finished when an attempt after the submission recorded an error', () => {
    const failedSummary = summary({
      lastAttemptedAt: AFTER_SUBMISSION,
      lastError: 'Navidrome is unreachable',
    });

    expect(isReconciled(failedSummary, SUBMITTED_AT)).toBe(true);
  });

  it('is not finished when the error was recorded before the submission', () => {
    const earlierFailureSummary = summary({
      lastAttemptedAt: BEFORE_SUBMISSION,
      lastError: 'Navidrome is unreachable',
    });

    expect(isReconciled(earlierFailureSummary, SUBMITTED_AT)).toBe(false);
  });
});
