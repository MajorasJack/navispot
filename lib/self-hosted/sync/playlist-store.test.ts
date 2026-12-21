// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../store/database';
import {
  findDuePlaylistIds,
  getSyncedPlaylist,
  listPlaylistTracks,
  listSyncedPlaylists,
  loadPlaylistForReconcile,
  markReconcileFailed,
  markReconciled,
  recordTrackOutcomes,
  saveSnapshot,
  setNavidromePlaylistId,
  type StoredTrack,
} from './playlist-store';
import type { PlaylistSnapshot, SnapshotTrack, TrackState } from './types';

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const buildTrack = (overrides: Partial<SnapshotTrack> = {}): SnapshotTrack => {
  const spotifyTrackId = randomText('track');
  return {
    trackKey: `spotify:track:${spotifyTrackId}`,
    spotifyTrackId,
    title: randomText('title'),
    artists: [randomText('artist'), randomText('artist')],
    album: randomText('album'),
    durationMs: Math.floor(Math.random() * 300_000) + 1000,
    isrc: randomText('isrc'),
    ...overrides,
  };
};

const buildSnapshot = (tracks: SnapshotTrack[], overrides: Partial<PlaylistSnapshot> = {}): PlaylistSnapshot => ({
  spotifyPlaylistId: randomText('playlist'),
  name: randomText('name'),
  spotifySnapshotId: randomText('snapshot'),
  isPublic: false,
  tracks,
  ...overrides,
});

const FIRST_SAVE = '2026-12-01T10:00:00.000Z';
const SECOND_SAVE = '2026-12-02T10:00:00.000Z';
const MATCHED_AT = '2026-12-01T11:00:00.000Z';
const RETRY_AFTER_ERROR_MS = 60_000;

describe('playlist store', () => {
  let database: DatabaseSync;

  beforeEach(() => {
    database = openDatabase(':memory:');
  });

  afterEach(() => {
    database.close();
  });

  const storedTracks = (spotifyPlaylistId: string): StoredTrack[] =>
    loadPlaylistForReconcile(database, spotifyPlaylistId)?.tracks ?? [];

  const insertReleaseRequest = (): number =>
    Number(
      database
        .prepare(
          `INSERT INTO release_requests (foreign_album_id, mode, state, next_check_at)
           VALUES (?, 'full-release', 'queued', ?)`
        )
        .run(randomText('album'), FIRST_SAVE).lastInsertRowid
    );

  const linkTrack = (spotifyPlaylistId: string, position: number, state: TrackState, releaseRequestId: number): void => {
    database
      .prepare(
        'UPDATE playlist_tracks SET state = ?, release_request_id = ? WHERE spotify_playlist_id = ? AND position = ?'
      )
      .run(state, releaseRequestId, spotifyPlaylistId, position);
  };

  const linkedTracks = (spotifyPlaylistId: string): { state: TrackState; releaseRequestId: number | null }[] =>
    (
      database
        .prepare('SELECT state, release_request_id FROM playlist_tracks WHERE spotify_playlist_id = ? ORDER BY position')
        .all(spotifyPlaylistId) as unknown as { state: TrackState; release_request_id: number | null }[]
    ).map(({ state, release_request_id }) => ({ state, releaseRequestId: release_request_id }));

  describe('saveSnapshot', () => {
    it('stores every track as pending', () => {
      const snapshot = buildSnapshot([buildTrack(), buildTrack(), buildTrack()]);

      saveSnapshot(database, snapshot, FIRST_SAVE);

      const summary = getSyncedPlaylist(database, snapshot.spotifyPlaylistId);
      expect(summary?.total).toBe(3);
      expect(summary?.counts).toEqual({
        pending: 3,
        matched: 0,
        wanted: 0,
        'not-found': 0,
        unavailable: 0,
        skipped: 0,
      });
    });

    it('stores positions in snapshot order', () => {
      const tracks = [buildTrack(), buildTrack(), buildTrack()];
      const snapshot = buildSnapshot(tracks);

      saveSnapshot(database, snapshot, FIRST_SAVE);

      expect(storedTracks(snapshot.spotifyPlaylistId).map(({ position, trackKey }) => ({ position, trackKey }))).toEqual(
        tracks.map(({ trackKey }, position) => ({ position, trackKey }))
      );
    });

    it('stores two identical tracks as two rows', () => {
      const track = buildTrack();
      const snapshot = buildSnapshot([track, track]);

      saveSnapshot(database, snapshot, FIRST_SAVE);

      expect(storedTracks(snapshot.spotifyPlaylistId).map(({ position, trackKey }) => ({ position, trackKey }))).toEqual([
        { position: 0, trackKey: track.trackKey },
        { position: 1, trackKey: track.trackKey },
      ]);
    });

    it('reads every field of a stored track back', () => {
      const track = buildTrack();
      const snapshot = buildSnapshot([track]);

      saveSnapshot(database, snapshot, FIRST_SAVE);

      expect(storedTracks(snapshot.spotifyPlaylistId)).toEqual([
        { ...track, position: 0, state: 'not-found', navidromeSongId: null, lastMatchedAt: null },
      ]);
    });

    it('reads a local track back without a Spotify id', () => {
      const localTrack = buildTrack({ spotifyTrackId: null, isrc: null, trackKey: `local:${randomText('fingerprint')}` });
      const snapshot = buildSnapshot([localTrack]);

      saveSnapshot(database, snapshot, FIRST_SAVE);

      expect(storedTracks(snapshot.spotifyPlaylistId)[0]).toMatchObject({
        trackKey: localTrack.trackKey,
        spotifyTrackId: null,
        isrc: null,
      });
    });

    it('keeps the Navidrome playlist id when re-saved', () => {
      const snapshot = buildSnapshot([buildTrack()]);
      const navidromePlaylistId = randomText('navidrome-playlist');
      saveSnapshot(database, snapshot, FIRST_SAVE);
      setNavidromePlaylistId(database, snapshot.spotifyPlaylistId, navidromePlaylistId);

      saveSnapshot(database, { ...snapshot, tracks: [buildTrack()] }, SECOND_SAVE);

      expect(getSyncedPlaylist(database, snapshot.spotifyPlaylistId)?.navidromePlaylistId).toBe(navidromePlaylistId);
    });

    it('replaces every track row when re-saved', () => {
      const snapshot = buildSnapshot([buildTrack(), buildTrack(), buildTrack()]);
      const replacementTracks = [buildTrack(), buildTrack()];
      saveSnapshot(database, snapshot, FIRST_SAVE);

      saveSnapshot(database, { ...snapshot, tracks: replacementTracks }, SECOND_SAVE);

      expect(storedTracks(snapshot.spotifyPlaylistId).map(({ trackKey }) => trackKey)).toEqual(
        replacementTracks.map(({ trackKey }) => trackKey)
      );
    });

    it('carries matched and skipped tracks over to their new positions when re-saved', () => {
      const matchedTrack = buildTrack();
      const skippedTrack = buildTrack();
      const snapshot = buildSnapshot([matchedTrack, skippedTrack]);
      const navidromeSongId = randomText('song');
      saveSnapshot(database, snapshot, FIRST_SAVE);
      recordTrackOutcomes(
        database,
        snapshot.spotifyPlaylistId,
        FIRST_SAVE,
        [
          { position: 0, state: 'matched', navidromeSongId },
          { position: 1, state: 'skipped', navidromeSongId: null },
        ],
        MATCHED_AT
      );

      saveSnapshot(database, { ...snapshot, tracks: [buildTrack(), skippedTrack, matchedTrack] }, SECOND_SAVE);

      expect(
        storedTracks(snapshot.spotifyPlaylistId).map(({ position, state, navidromeSongId, lastMatchedAt }) => ({
          position,
          state,
          navidromeSongId,
          lastMatchedAt,
        }))
      ).toEqual([
        { position: 0, state: 'not-found', navidromeSongId: null, lastMatchedAt: null },
        { position: 1, state: 'skipped', navidromeSongId: null, lastMatchedAt: MATCHED_AT },
        { position: 2, state: 'matched', navidromeSongId, lastMatchedAt: MATCHED_AT },
      ]);
    });

    it('returns tracks in other states to pending when re-saved', () => {
      const wantedTrack = buildTrack();
      const unavailableTrack = buildTrack();
      const snapshot = buildSnapshot([wantedTrack, unavailableTrack]);
      saveSnapshot(database, snapshot, FIRST_SAVE);
      recordTrackOutcomes(
        database,
        snapshot.spotifyPlaylistId,
        FIRST_SAVE,
        [
          { position: 0, state: 'wanted', navidromeSongId: null },
          { position: 1, state: 'unavailable', navidromeSongId: null },
        ],
        MATCHED_AT
      );

      saveSnapshot(database, snapshot, SECOND_SAVE);

      expect(getSyncedPlaylist(database, snapshot.spotifyPlaylistId)?.counts.pending).toBe(2);
    });

    it('carries a wanted track over with its release request when re-saved', () => {
      const wantedTrack = buildTrack();
      const snapshot = buildSnapshot([wantedTrack]);
      saveSnapshot(database, snapshot, FIRST_SAVE);
      recordTrackOutcomes(
        database,
        snapshot.spotifyPlaylistId,
        FIRST_SAVE,
        [{ position: 0, state: 'not-found', navidromeSongId: null }],
        MATCHED_AT
      );
      const releaseRequestId = insertReleaseRequest();
      linkTrack(snapshot.spotifyPlaylistId, 0, 'wanted', releaseRequestId);

      saveSnapshot(database, { ...snapshot, tracks: [buildTrack(), wantedTrack] }, SECOND_SAVE);

      expect(linkedTracks(snapshot.spotifyPlaylistId)).toEqual([
        { state: 'not-found', releaseRequestId: null },
        { state: 'wanted', releaseRequestId },
      ]);
      expect(storedTracks(snapshot.spotifyPlaylistId)[1].lastMatchedAt).toBe(MATCHED_AT);
    });

    it('carries an unavailable track over with its state when re-saved', () => {
      const unavailableTrack = buildTrack();
      const snapshot = buildSnapshot([unavailableTrack]);
      saveSnapshot(database, snapshot, FIRST_SAVE);
      const releaseRequestId = insertReleaseRequest();
      linkTrack(snapshot.spotifyPlaylistId, 0, 'unavailable', releaseRequestId);

      saveSnapshot(database, { ...snapshot, tracks: [unavailableTrack, buildTrack()] }, SECOND_SAVE);

      expect(linkedTracks(snapshot.spotifyPlaylistId)).toEqual([
        { state: 'unavailable', releaseRequestId },
        { state: 'not-found', releaseRequestId: null },
      ]);
    });

    it('carries duplicate tracks over in order of occurrence when re-saved', () => {
      const duplicatedTrack = buildTrack();
      const snapshot = buildSnapshot([duplicatedTrack, duplicatedTrack]);
      const firstSongId = randomText('song');
      saveSnapshot(database, snapshot, FIRST_SAVE);
      recordTrackOutcomes(
        database,
        snapshot.spotifyPlaylistId,
        FIRST_SAVE,
        [{ position: 0, state: 'matched', navidromeSongId: firstSongId }],
        MATCHED_AT
      );

      saveSnapshot(database, { ...snapshot, tracks: [duplicatedTrack, duplicatedTrack, duplicatedTrack] }, SECOND_SAVE);

      expect(storedTracks(snapshot.spotifyPlaylistId).map(({ navidromeSongId }) => navidromeSongId)).toEqual([
        firstSongId,
        null,
        null,
      ]);
    });

    it('sets the snapshot time and clears the last error when re-saved', () => {
      const snapshot = buildSnapshot([buildTrack()]);
      saveSnapshot(database, snapshot, FIRST_SAVE);
      markReconcileFailed(database, snapshot.spotifyPlaylistId, MATCHED_AT, randomText('error'));

      saveSnapshot(database, snapshot, SECOND_SAVE);

      expect(getSyncedPlaylist(database, snapshot.spotifyPlaylistId)).toMatchObject({
        snapshotAt: SECOND_SAVE,
        lastError: null,
      });
    });

    it('stores nothing when a track cannot be written', () => {
      const brokenTrack = buildTrack({ title: null as unknown as string });
      const snapshot = buildSnapshot([buildTrack(), brokenTrack]);

      expect(() => saveSnapshot(database, snapshot, FIRST_SAVE)).toThrow(/NOT NULL constraint failed/);

      expect(getSyncedPlaylist(database, snapshot.spotifyPlaylistId)).toBeNull();
    });
  });

  describe('listSyncedPlaylists', () => {
    it('lists playlists ordered by name', () => {
      saveSnapshot(database, buildSnapshot([buildTrack()], { name: 'Morning' }), FIRST_SAVE);
      saveSnapshot(database, buildSnapshot([], { name: 'Afternoon' }), FIRST_SAVE);

      expect(listSyncedPlaylists(database).map(({ name, total }) => ({ name, total }))).toEqual([
        { name: 'Afternoon', total: 0 },
        { name: 'Morning', total: 1 },
      ]);
    });
  });

  describe('getSyncedPlaylist', () => {
    it('returns null for an unknown playlist', () => {
      expect(getSyncedPlaylist(database, randomText('playlist'))).toBeNull();
    });
  });

  describe('listPlaylistTracks', () => {
    it('returns null for an unknown playlist', () => {
      expect(listPlaylistTracks(database, randomText('playlist'))).toBeNull();
    });

    it('lists each track in position order with its state and release request', () => {
      const tracks = [buildTrack(), buildTrack()];
      const snapshot = buildSnapshot(tracks);
      saveSnapshot(database, snapshot, FIRST_SAVE);
      const releaseRequestId = insertReleaseRequest();
      linkTrack(snapshot.spotifyPlaylistId, 1, 'wanted', releaseRequestId);

      expect(listPlaylistTracks(database, snapshot.spotifyPlaylistId)).toEqual([
        {
          position: 0,
          trackKey: tracks[0].trackKey,
          spotifyTrackId: tracks[0].spotifyTrackId,
          title: tracks[0].title,
          artists: tracks[0].artists,
          album: tracks[0].album,
          state: 'not-found',
          releaseRequestId: null,
          lastMatchedAt: null,
        },
        {
          position: 1,
          trackKey: tracks[1].trackKey,
          spotifyTrackId: tracks[1].spotifyTrackId,
          title: tracks[1].title,
          artists: tracks[1].artists,
          album: tracks[1].album,
          state: 'wanted',
          releaseRequestId,
          lastMatchedAt: null,
        },
      ]);
    });

    it('gives no Spotify track id for a local track', () => {
      const localTrack = buildTrack({ spotifyTrackId: null, trackKey: `local:${randomText('fingerprint')}` });
      const snapshot = buildSnapshot([localTrack]);
      saveSnapshot(database, snapshot, FIRST_SAVE);

      expect(listPlaylistTracks(database, snapshot.spotifyPlaylistId)?.map(({ trackKey, spotifyTrackId }) => ({ trackKey, spotifyTrackId }))).toEqual([
        { trackKey: localTrack.trackKey, spotifyTrackId: null },
      ]);
    });

    it('gives the time each track was last matched', () => {
      const snapshot = buildSnapshot([buildTrack(), buildTrack()]);
      saveSnapshot(database, snapshot, FIRST_SAVE);
      recordTrackOutcomes(database, snapshot.spotifyPlaylistId, FIRST_SAVE, [{ position: 1, state: 'not-found', navidromeSongId: null }], MATCHED_AT);

      expect(listPlaylistTracks(database, snapshot.spotifyPlaylistId)?.map(({ lastMatchedAt }) => lastMatchedAt)).toEqual([null, MATCHED_AT]);
    });

    it('returns an empty list for a playlist without tracks', () => {
      const snapshot = buildSnapshot([]);
      saveSnapshot(database, snapshot, FIRST_SAVE);

      expect(listPlaylistTracks(database, snapshot.spotifyPlaylistId)).toEqual([]);
    });
  });

  describe('loadPlaylistForReconcile', () => {
    it('returns null for an unknown playlist', () => {
      expect(loadPlaylistForReconcile(database, randomText('playlist'))).toBeNull();
    });

    it('does not rematch every track without a library scan time', () => {
      const snapshot = buildSnapshot([buildTrack()]);
      saveSnapshot(database, snapshot, FIRST_SAVE);
      markReconciled(database, snapshot.spotifyPlaylistId, MATCHED_AT);

      expect(loadPlaylistForReconcile(database, snapshot.spotifyPlaylistId, null)?.rematchAll).toBe(false);
    });
  });

  describe('recordTrackOutcomes', () => {
    it('records the outcome of each position for the current snapshot', () => {
      const snapshot = buildSnapshot([buildTrack(), buildTrack()]);
      const navidromeSongId = randomText('song');
      saveSnapshot(database, snapshot, FIRST_SAVE);

      recordTrackOutcomes(
        database,
        snapshot.spotifyPlaylistId,
        FIRST_SAVE,
        [
          { position: 1, state: 'matched', navidromeSongId },
          { position: 7, state: 'matched', navidromeSongId: randomText('song') },
        ],
        MATCHED_AT
      );

      expect(
        storedTracks(snapshot.spotifyPlaylistId).map(({ state, navidromeSongId, lastMatchedAt }) => ({
          state,
          navidromeSongId,
          lastMatchedAt,
        }))
      ).toEqual([
        { state: 'not-found', navidromeSongId: null, lastMatchedAt: null },
        { state: 'matched', navidromeSongId, lastMatchedAt: MATCHED_AT },
      ]);
    });

    it('keeps a wanted track wanted when a rematch still finds nothing', () => {
      const snapshot = buildSnapshot([buildTrack()]);
      saveSnapshot(database, snapshot, FIRST_SAVE);
      const releaseRequestId = insertReleaseRequest();
      linkTrack(snapshot.spotifyPlaylistId, 0, 'wanted', releaseRequestId);

      recordTrackOutcomes(
        database,
        snapshot.spotifyPlaylistId,
        FIRST_SAVE,
        [{ position: 0, state: 'not-found', navidromeSongId: null }],
        MATCHED_AT
      );

      expect(linkedTracks(snapshot.spotifyPlaylistId)).toEqual([{ state: 'wanted', releaseRequestId }]);
    });

    it('matches a wanted track when a rematch finds it', () => {
      const snapshot = buildSnapshot([buildTrack()]);
      const navidromeSongId = randomText('song');
      saveSnapshot(database, snapshot, FIRST_SAVE);
      linkTrack(snapshot.spotifyPlaylistId, 0, 'wanted', insertReleaseRequest());

      recordTrackOutcomes(
        database,
        snapshot.spotifyPlaylistId,
        FIRST_SAVE,
        [{ position: 0, state: 'matched', navidromeSongId }],
        MATCHED_AT
      );

      expect(storedTracks(snapshot.spotifyPlaylistId)[0]).toMatchObject({ state: 'matched', navidromeSongId });
    });

    it('changes nothing when the snapshot is older than the stored one', () => {
      const snapshot = buildSnapshot([buildTrack()]);
      saveSnapshot(database, snapshot, FIRST_SAVE);
      saveSnapshot(database, snapshot, SECOND_SAVE);

      recordTrackOutcomes(
        database,
        snapshot.spotifyPlaylistId,
        FIRST_SAVE,
        [{ position: 0, state: 'matched', navidromeSongId: randomText('song') }],
        MATCHED_AT
      );

      expect(storedTracks(snapshot.spotifyPlaylistId)[0]).toMatchObject({
        state: 'not-found',
        navidromeSongId: null,
        lastMatchedAt: null,
      });
    });
  });

  describe('markReconciled', () => {
    it('records the reconcile and attempt time and clears the last error', () => {
      const snapshot = buildSnapshot([buildTrack()]);
      saveSnapshot(database, snapshot, FIRST_SAVE);
      markReconcileFailed(database, snapshot.spotifyPlaylistId, MATCHED_AT, randomText('error'));

      markReconciled(database, snapshot.spotifyPlaylistId, SECOND_SAVE);

      expect(getSyncedPlaylist(database, snapshot.spotifyPlaylistId)).toMatchObject({
        lastReconciledAt: SECOND_SAVE,
        lastAttemptedAt: SECOND_SAVE,
        lastError: null,
      });
    });
  });

  describe('markReconcileFailed', () => {
    it('records the attempt time and error and leaves the reconcile time unchanged', () => {
      const snapshot = buildSnapshot([buildTrack()]);
      const lastError = randomText('error');
      saveSnapshot(database, snapshot, FIRST_SAVE);
      markReconciled(database, snapshot.spotifyPlaylistId, MATCHED_AT);

      markReconcileFailed(database, snapshot.spotifyPlaylistId, SECOND_SAVE, lastError);

      expect(getSyncedPlaylist(database, snapshot.spotifyPlaylistId)).toMatchObject({
        lastReconciledAt: MATCHED_AT,
        lastAttemptedAt: SECOND_SAVE,
        lastError,
      });
    });
  });

  describe('findDuePlaylistIds', () => {
    const SCANNED_AT = '2026-12-03T10:00:00.000Z';
    const NOW = '2026-12-05T10:00:00.000Z';

    const saveFullyMatched = (reconciledAt: string): string => {
      const snapshot = buildSnapshot([buildTrack()]);
      saveSnapshot(database, snapshot, FIRST_SAVE);
      recordTrackOutcomes(
        database,
        snapshot.spotifyPlaylistId,
        FIRST_SAVE,
        [{ position: 0, state: 'matched', navidromeSongId: randomText('song') }],
        MATCHED_AT
      );
      markReconciled(database, snapshot.spotifyPlaylistId, reconciledAt);
      return snapshot.spotifyPlaylistId;
    };

    const savePendingWithError = (attemptedAt: string): string => {
      const snapshot = buildSnapshot([buildTrack()]);
      saveSnapshot(database, snapshot, FIRST_SAVE);
      markReconcileFailed(database, snapshot.spotifyPlaylistId, attemptedAt, randomText('error'));
      return snapshot.spotifyPlaylistId;
    };

    const findDue = (libraryScannedAt: string | null, now = NOW): string[] =>
      findDuePlaylistIds(database, { libraryScannedAt, now, retryAfterErrorMs: RETRY_AFTER_ERROR_MS });

    it('is due when it has pending tracks', () => {
      const snapshot = buildSnapshot([buildTrack()]);
      saveSnapshot(database, snapshot, FIRST_SAVE);
      markReconciled(database, snapshot.spotifyPlaylistId, SECOND_SAVE);

      expect(findDue(null)).toEqual([snapshot.spotifyPlaylistId]);
    });

    it('is due when it has never been reconciled', () => {
      const snapshot = buildSnapshot([]);
      saveSnapshot(database, snapshot, FIRST_SAVE);

      expect(findDue(null)).toEqual([snapshot.spotifyPlaylistId]);
    });

    it('is due and rematches every track when the library was scanned after the last reconcile', () => {
      const spotifyPlaylistId = saveFullyMatched(SECOND_SAVE);

      expect(findDue(SCANNED_AT)).toEqual([spotifyPlaylistId]);
      expect(loadPlaylistForReconcile(database, spotifyPlaylistId, SCANNED_AT)?.rematchAll).toBe(true);
    });

    it('is not due when reconciled after the library scan with no pending tracks', () => {
      saveFullyMatched('2026-12-04T10:00:00.000Z');

      expect(findDue(SCANNED_AT)).toEqual([]);
    });

    it('is due when a snapshot whose tracks all carried over was saved after the last reconcile', () => {
      const snapshot = buildSnapshot([buildTrack()]);
      saveSnapshot(database, snapshot, FIRST_SAVE);
      recordTrackOutcomes(
        database,
        snapshot.spotifyPlaylistId,
        FIRST_SAVE,
        [{ position: 0, state: 'matched', navidromeSongId: randomText('song') }],
        MATCHED_AT
      );
      markReconciled(database, snapshot.spotifyPlaylistId, MATCHED_AT);
      saveSnapshot(database, snapshot, SECOND_SAVE);

      expect(findDue(null)).toEqual([snapshot.spotifyPlaylistId]);
    });

    it('is not due while a playlist that failed after an earlier success is waiting to retry', () => {
      const spotifyPlaylistId = saveFullyMatched(SECOND_SAVE);
      markReconcileFailed(database, spotifyPlaylistId, '2026-12-05T09:59:30.000Z', randomText('error'));

      expect(findDue(SCANNED_AT)).toEqual([]);
    });

    it('is due once a playlist that failed after an earlier success has waited to retry', () => {
      const spotifyPlaylistId = saveFullyMatched(SECOND_SAVE);
      markReconcileFailed(database, spotifyPlaylistId, '2026-12-05T09:59:00.000Z', randomText('error'));

      expect(findDue(SCANNED_AT)).toEqual([spotifyPlaylistId]);
    });

    it('is due when a track was matched after the last successful reconcile', () => {
      const spotifyPlaylistId = saveFullyMatched(FIRST_SAVE);

      expect(findDue(null)).toEqual([spotifyPlaylistId]);
    });

    it('is not due once a reconcile succeeds after the last track match', () => {
      const spotifyPlaylistId = saveFullyMatched(FIRST_SAVE);
      markReconciled(database, spotifyPlaylistId, SECOND_SAVE);

      expect(findDue(null)).toEqual([]);
    });

    it('is not due while an errored playlist is waiting to retry', () => {
      savePendingWithError('2026-12-05T09:59:30.000Z');

      expect(findDue(null)).toEqual([]);
    });

    it('is due once an errored playlist has waited to retry', () => {
      const spotifyPlaylistId = savePendingWithError('2026-12-05T09:59:00.000Z');

      expect(findDue(null)).toEqual([spotifyPlaylistId]);
    });
  });

  describe('setNavidromePlaylistId', () => {
    it('refuses a Navidrome playlist id another playlist already holds', () => {
      const firstSnapshot = buildSnapshot([]);
      const secondSnapshot = buildSnapshot([]);
      const navidromePlaylistId = randomText('navidrome-playlist');
      saveSnapshot(database, firstSnapshot, FIRST_SAVE);
      saveSnapshot(database, secondSnapshot, FIRST_SAVE);
      setNavidromePlaylistId(database, firstSnapshot.spotifyPlaylistId, navidromePlaylistId);

      expect(() => setNavidromePlaylistId(database, secondSnapshot.spotifyPlaylistId, navidromePlaylistId)).toThrow(
        /UNIQUE constraint failed/
      );
    });
  });
});
