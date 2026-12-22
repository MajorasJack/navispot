// @vitest-environment node
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NavidromeApiClient } from '@/lib/navidrome/client';
import { openDatabase } from '../store/database';
import { getSyncedPlaylist, loadPlaylistForReconcile, saveSnapshot } from './playlist-store';
import { PlaylistWriteError, writeSyncedPlaylist } from './playlist-writer';
import { createSyncTick, RECONCILE_RETRY_AFTER_ERROR_MS, reconcilePlaylist, type SyncDependencies } from './reconcile';
import { matchStoredTracks, verifyMatchedSongs, type MatchedTrack } from './track-matcher';
import type { PlaylistSnapshot, SnapshotTrack } from './types';

vi.mock('./track-matcher', () => ({ matchStoredTracks: vi.fn(), verifyMatchedSongs: vi.fn() }));

vi.mock('./playlist-writer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./playlist-writer')>()),
  writeSyncedPlaylist: vi.fn(),
}));

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const buildTrack = (): SnapshotTrack => {
  const spotifyTrackId = randomText('track');
  return {
    trackKey: `spotify:track:${spotifyTrackId}`,
    spotifyTrackId,
    title: randomText('title'),
    artists: [randomText('artist')],
    album: randomText('album'),
    durationMs: Math.floor(Math.random() * 300_000) + 1000,
    isrc: randomText('isrc'),
  };
};

const buildSnapshot = (trackCount: number, spotifyPlaylistId = randomText('playlist')): PlaylistSnapshot => ({
  spotifyPlaylistId,
  name: randomText('name'),
  spotifySnapshotId: randomText('snapshot'),
  isPublic: Math.random() < 0.5,
  tracks: Array.from({ length: trackCount }, buildTrack),
});

const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
};

const flushPromises = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const SAVED_AT = '2026-12-18T09:00:00.000Z';
const FIRST_TICK_AT = '2026-12-18T10:00:00.000Z';
const LIBRARY_SCANNED_AT = '2026-12-18T10:30:00.000Z';
const SECOND_TICK_AT = '2026-12-18T11:00:00.000Z';
const RESAVED_AT = '2026-12-18T10:10:00.000Z';
const NAVIDROME_PLAYLIST_ID = 'navidrome-playlist-1';

const afterRetryDelay = (time: string): string =>
  new Date(Date.parse(time) + RECONCILE_RETRY_AFTER_ERROR_MS).toISOString();

const matchedSong = (position: number): MatchedTrack => ({
  position,
  kind: 'matched',
  navidromeSongId: `song-${position}`,
});

const notFound = (position: number): MatchedTrack => ({ position, kind: 'not-found' });

const matchWith = (resolveMatch: (position: number) => MatchedTrack): void => {
  vi.mocked(matchStoredTracks).mockImplementation(async (_client, tracks) =>
    tracks.map(({ position }) => resolveMatch(position))
  );
};

const matchedPositions = (callIndex: number): number[] =>
  vi.mocked(matchStoredTracks).mock.calls[callIndex][1].map(({ position }) => position);

const lastWrittenSongIds = (): string[] | undefined => vi.mocked(writeSyncedPlaylist).mock.lastCall?.[1].songIds;

describe('reconcile', () => {
  let database: DatabaseSync;
  let navidrome: NavidromeApiClient;
  let password: string;
  let currentTime: string;
  let dependencies: SyncDependencies;
  let signal: AbortSignal;

  beforeEach(() => {
    vi.mocked(matchStoredTracks).mockReset();
    vi.mocked(verifyMatchedSongs).mockReset().mockResolvedValue(new Set());
    vi.mocked(writeSyncedPlaylist)
      .mockReset()
      .mockResolvedValue({ navidromePlaylistId: NAVIDROME_PLAYLIST_ID, wroteSongs: true });

    database = openDatabase(':memory:');
    password = randomText('password');
    navidrome = new NavidromeApiClient('http://navidrome.test', randomText('user'), password);
    vi.spyOn(navidrome, 'getLastLibraryScanAt').mockResolvedValue(null);
    currentTime = FIRST_TICK_AT;
    dependencies = { database, navidrome, secrets: [password], now: () => currentTime };
    signal = new AbortController().signal;
  });

  afterEach(() => {
    database.close();
  });

  const tick = (): Promise<void> => createSyncTick(dependencies)(signal);

  const savePlaylist = (trackCount = 3): PlaylistSnapshot => {
    const snapshot = buildSnapshot(trackCount);
    saveSnapshot(database, snapshot, SAVED_AT);
    return snapshot;
  };

  const reconcileFirstThenScan = async (): Promise<PlaylistSnapshot> => {
    const snapshot = savePlaylist();
    matchWith((position) => (position === 1 ? notFound(position) : matchedSong(position)));
    await tick();
    currentTime = SECOND_TICK_AT;
    vi.mocked(navidrome.getLastLibraryScanAt).mockResolvedValue(LIBRARY_SCANNED_AT);
    return snapshot;
  };

  describe('first reconcile', () => {
    it('writes the matched songs in position order', async () => {
      savePlaylist();
      matchWith((position) => (position === 1 ? notFound(position) : matchedSong(position)));

      await tick();

      expect(lastWrittenSongIds()).toEqual(['song-0', 'song-2']);
    });

    it('records the outcomes, the reconcile time and the Navidrome playlist id', async () => {
      const { spotifyPlaylistId } = savePlaylist();
      matchWith((position) => (position === 1 ? notFound(position) : matchedSong(position)));

      await tick();

      expect(getSyncedPlaylist(database, spotifyPlaylistId)).toMatchObject({
        counts: { matched: 2, 'not-found': 1, pending: 0 },
        lastReconciledAt: FIRST_TICK_AT,
        lastAttemptedAt: FIRST_TICK_AT,
        navidromePlaylistId: NAVIDROME_PLAYLIST_ID,
        lastError: null,
      });
    });

    it('passes the playlist details to the writer', async () => {
      const snapshot = savePlaylist();
      matchWith(matchedSong);

      await tick();

      expect(vi.mocked(writeSyncedPlaylist).mock.lastCall?.[1]).toEqual({
        spotifyPlaylistId: snapshot.spotifyPlaylistId,
        name: snapshot.name,
        spotifySnapshotId: snapshot.spotifySnapshotId,
        isPublic: snapshot.isPublic,
        navidromePlaylistId: null,
        songIds: ['song-0', 'song-1', 'song-2'],
        writtenAt: FIRST_TICK_AT,
      });
    });

    it('reconciles when reading the last library scan fails', async () => {
      const { spotifyPlaylistId } = savePlaylist();
      vi.mocked(navidrome.getLastLibraryScanAt).mockRejectedValue(new Error(randomText('scan failed')));
      matchWith(matchedSong);

      await tick();

      expect(getSyncedPlaylist(database, spotifyPlaylistId)).toMatchObject({
        lastReconciledAt: FIRST_TICK_AT,
        lastError: null,
      });
    });
  });

  describe('a later library scan', () => {
    it('re-matches only the tracks that were not found', async () => {
      await reconcileFirstThenScan();
      matchWith(matchedSong);

      await tick();

      expect(matchedPositions(1)).toEqual([1]);
    });

    it('writes a song that now matches into its position', async () => {
      await reconcileFirstThenScan();
      matchWith(matchedSong);

      await tick();

      expect(lastWrittenSongIds()).toEqual(['song-0', 'song-1', 'song-2']);
    });

    it('re-matches a song that disappeared and records it as not found when it no longer matches', async () => {
      const { spotifyPlaylistId } = await reconcileFirstThenScan();
      vi.mocked(verifyMatchedSongs).mockResolvedValue(new Set([2]));
      matchWith(notFound);

      await tick();

      expect(matchedPositions(1)).toEqual([1, 2]);
      expect(loadPlaylistForReconcile(database, spotifyPlaylistId)?.tracks[2]).toMatchObject({
        state: 'not-found',
        navidromeSongId: null,
      });
    });

    it('records a failed check of the matched songs as the playlist error', async () => {
      const { spotifyPlaylistId } = await reconcileFirstThenScan();
      vi.mocked(verifyMatchedSongs).mockResolvedValue('error');
      matchWith(matchedSong);

      await tick();

      expect(getSyncedPlaylist(database, spotifyPlaylistId)?.lastError).toMatch(/^Navidrome: /);
    });
  });

  describe('Navidrome errors', () => {
    const searchFailed = (message: string) => (position: number): MatchedTrack => ({
      position,
      kind: 'error',
      message,
    });

    it('keeps the tracks pending and records the error', async () => {
      const { spotifyPlaylistId } = savePlaylist();
      const message = randomText('search failed');
      matchWith(searchFailed(message));

      await tick();

      expect(getSyncedPlaylist(database, spotifyPlaylistId)).toMatchObject({
        counts: { pending: 3 },
        lastError: `Navidrome: ${message}`,
      });
    });

    it('keeps the existing song of a matched position whose re-match failed', async () => {
      await reconcileFirstThenScan();
      vi.mocked(verifyMatchedSongs).mockResolvedValue(new Set([0]));
      matchWith(searchFailed(randomText('search failed')));

      await tick();

      expect(lastWrittenSongIds()).toEqual(['song-0', 'song-2']);
    });

    it('does not retry a failed playlist straight away', async () => {
      savePlaylist();
      matchWith(searchFailed(randomText('search failed')));
      await tick();
      currentTime = new Date(Date.parse(FIRST_TICK_AT) + 1000).toISOString();

      await tick();

      expect(matchStoredTracks).toHaveBeenCalledTimes(1);
    });

    it('retries a failed playlist once the retry delay has passed', async () => {
      savePlaylist();
      matchWith(searchFailed(randomText('search failed')));
      await tick();
      currentTime = afterRetryDelay(FIRST_TICK_AT);

      await tick();

      expect(matchStoredTracks).toHaveBeenCalledTimes(2);
    });

    it('records a failed playlist write as the playlist error', async () => {
      const { spotifyPlaylistId } = savePlaylist();
      const message = randomText('write failed');
      matchWith(matchedSong);
      vi.mocked(writeSyncedPlaylist).mockRejectedValue(new PlaylistWriteError(message));

      await tick();

      expect(getSyncedPlaylist(database, spotifyPlaylistId)).toMatchObject({
        lastReconciledAt: null,
        lastAttemptedAt: FIRST_TICK_AT,
        lastError: `Navidrome: ${message}`,
      });
    });

    it('retries a failed write once the retry delay has passed', async () => {
      savePlaylist();
      matchWith(matchedSong);
      vi.mocked(writeSyncedPlaylist).mockRejectedValueOnce(new PlaylistWriteError(randomText('write failed')));
      await tick();
      currentTime = afterRetryDelay(FIRST_TICK_AT);

      await tick();

      expect(writeSyncedPlaylist).toHaveBeenCalledTimes(2);
    });

    it('clears the error when the retried write succeeds', async () => {
      const { spotifyPlaylistId } = savePlaylist();
      matchWith(matchedSong);
      vi.mocked(writeSyncedPlaylist).mockRejectedValueOnce(new PlaylistWriteError(randomText('write failed')));
      await tick();
      currentTime = afterRetryDelay(FIRST_TICK_AT);

      await tick();

      expect(getSyncedPlaylist(database, spotifyPlaylistId)).toMatchObject({
        lastReconciledAt: currentTime,
        lastError: null,
      });
    });

    it('re-matches the tracks not found after a scan when the failed re-match is retried', async () => {
      await reconcileFirstThenScan();
      matchWith(searchFailed(randomText('search failed')));
      await tick();
      currentTime = afterRetryDelay(SECOND_TICK_AT);
      matchWith(matchedSong);

      await tick();

      expect(matchedPositions(2)).toEqual([1]);
    });

    it('checks the matched songs again when a failed check after a re-export is retried', async () => {
      const snapshot = savePlaylist();
      matchWith(matchedSong);
      await tick();
      saveSnapshot(database, snapshot, RESAVED_AT);
      currentTime = SECOND_TICK_AT;
      vi.mocked(verifyMatchedSongs).mockResolvedValueOnce('error');
      await tick();
      currentTime = afterRetryDelay(SECOND_TICK_AT);

      await tick();

      expect(verifyMatchedSongs).toHaveBeenCalledTimes(2);
    });

    it('keeps the last reconcile time of a playlist whose later reconcile failed', async () => {
      const { spotifyPlaylistId } = await reconcileFirstThenScan();
      matchWith(searchFailed(randomText('search failed')));

      await tick();

      expect(getSyncedPlaylist(database, spotifyPlaylistId)).toMatchObject({
        lastReconciledAt: FIRST_TICK_AT,
        lastAttemptedAt: SECOND_TICK_AT,
      });
    });

    it('does not repeat the Navidrome prefix', async () => {
      const { spotifyPlaylistId } = savePlaylist();
      const message = `Navidrome: ${randomText('write failed')}`;
      matchWith(matchedSong);
      vi.mocked(writeSyncedPlaylist).mockRejectedValue(new PlaylistWriteError(message));

      await tick();

      expect(getSyncedPlaylist(database, spotifyPlaylistId)?.lastError).toBe(message);
    });

    it('redacts the configured secrets in the stored error', async () => {
      const { spotifyPlaylistId } = savePlaylist();
      matchWith(searchFailed(`login failed for password ${password}`));

      await tick();

      expect(getSyncedPlaylist(database, spotifyPlaylistId)?.lastError).toBe(
        'Navidrome: login failed for password [redacted]'
      );
    });
  });

  describe('a re-export during a reconcile', () => {
    const reExportDuringMatch = async (): Promise<PlaylistSnapshot> => {
      const { spotifyPlaylistId } = savePlaylist();
      const matcherGate = deferred();
      vi.mocked(matchStoredTracks).mockImplementationOnce(async (_client, tracks) => {
        await matcherGate.promise;
        return tracks.map(({ position }) => matchedSong(position));
      });
      const runningTick = tick();
      await flushPromises();
      const newSnapshot = buildSnapshot(2, spotifyPlaylistId);
      saveSnapshot(database, newSnapshot, new Date(Date.parse(FIRST_TICK_AT) + 1000).toISOString());
      matcherGate.resolve();
      await runningTick;
      return newSnapshot;
    };

    it('records no outcomes from the old run', async () => {
      const { spotifyPlaylistId } = await reExportDuringMatch();

      expect(getSyncedPlaylist(database, spotifyPlaylistId)).toMatchObject({
        counts: { pending: 2, matched: 0 },
        lastReconciledAt: null,
      });
    });

    it('does not write the old song list', async () => {
      await reExportDuringMatch();

      expect(writeSyncedPlaylist).not.toHaveBeenCalled();
    });

    it('reconciles the new snapshot on the next tick', async () => {
      const newSnapshot = await reExportDuringMatch();
      currentTime = SECOND_TICK_AT;
      matchWith((position) => ({ position, kind: 'matched', navidromeSongId: `new-song-${position}` }));

      await tick();

      expect(vi.mocked(matchStoredTracks).mock.calls[1][1].map(({ trackKey }) => trackKey)).toEqual(
        newSnapshot.tracks.map(({ trackKey }) => trackKey)
      );
      expect(lastWrittenSongIds()).toEqual(['new-song-0', 'new-song-1']);
    });
  });

  describe('aborting', () => {
    it('reconciles nothing when the signal is already aborted', async () => {
      savePlaylist();
      const abortController = new AbortController();
      abortController.abort();
      signal = abortController.signal;

      await tick();

      expect(matchStoredTracks).not.toHaveBeenCalled();
    });

    it('rethrows an abort without marking the playlist reconciled', async () => {
      const { spotifyPlaylistId } = savePlaylist();
      const abortError = new DOMException('The operation was aborted', 'AbortError');
      vi.mocked(matchStoredTracks).mockRejectedValue(abortError);

      await expect(reconcilePlaylist(dependencies, spotifyPlaylistId, null, signal)).rejects.toBe(abortError);
      expect(getSyncedPlaylist(database, spotifyPlaylistId)?.lastReconciledAt).toBeNull();
    });
  });

  it('does nothing for a playlist that is not stored', async () => {
    await reconcilePlaylist(dependencies, randomText('playlist'), null, signal);

    expect(matchStoredTracks).not.toHaveBeenCalled();
  });
});
