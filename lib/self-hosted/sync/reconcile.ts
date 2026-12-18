import 'server-only';
import type { DatabaseSync } from 'node:sqlite';
import type { NavidromeApiClient } from '@/lib/navidrome/client';
import { redactSecrets } from '../redact';
import { nowTimestamp } from '../store/time';
import { withPlaylistLock } from './playlist-lock';
import {
  findDuePlaylistIds,
  getSyncedPlaylist,
  loadPlaylistForReconcile,
  markReconcileFailed,
  markReconciled,
  recordTrackOutcomes,
  setNavidromePlaylistId,
  type ReconcilePlaylist,
  type StoredTrack,
  type TrackOutcome,
} from './playlist-store';
import { writeSyncedPlaylist } from './playlist-writer';
import { matchStoredTracks, verifyMatchedSongs, type MatchedTrack } from './track-matcher';
import type { TrackState } from './types';

export const RECONCILE_RETRY_AFTER_ERROR_MS = 5 * 60_000;

export interface SyncDependencies {
  database: DatabaseSync;
  navidrome: NavidromeApiClient;
  secrets: readonly string[];
  now?: () => string;
}

interface SongCheck {
  goneTracks: StoredTrack[];
  errorMessage: string | null;
}

type MatchError = Extract<MatchedTrack, { kind: 'error' }>;

const ERROR_PREFIX = 'Navidrome: ';

const SONG_CHECK_FAILED_MESSAGE = 'Could not check which matched songs are still available';

const REMATCHED_STATES: readonly TrackState[] = ['not-found', 'wanted'];

const NEVER_MATCHED_STATES: readonly TrackState[] = ['skipped', 'unavailable'];

const isAbortError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError';

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const toStoredError = (message: string, secrets: readonly string[]): string =>
  redactSecrets(message.startsWith(ERROR_PREFIX) ? message : `${ERROR_PREFIX}${message}`, secrets);

const isPending = (track: StoredTrack): boolean => track.lastMatchedAt === null;

const isMatchError = (match: MatchedTrack): match is MatchError => match.kind === 'error';

const selectTracksToMatch = (playlist: ReconcilePlaylist): StoredTrack[] =>
  playlist.tracks.filter(
    (track) =>
      !NEVER_MATCHED_STATES.includes(track.state) &&
      (isPending(track) || (playlist.rematchAll && REMATCHED_STATES.includes(track.state)))
  );

const needsSongCheck = (playlist: ReconcilePlaylist): boolean =>
  playlist.rematchAll || playlist.lastReconciledAt === null || playlist.lastReconciledAt < playlist.snapshotAt;

const checkMatchedSongs = async (
  navidrome: NavidromeApiClient,
  playlist: ReconcilePlaylist,
  signal: AbortSignal
): Promise<SongCheck> => {
  const matchedTracks = playlist.tracks.filter(
    (track) => track.state === 'matched' && track.navidromeSongId !== null && !isPending(track)
  );
  if (!needsSongCheck(playlist) || matchedTracks.length === 0) return { goneTracks: [], errorMessage: null };

  const gonePositions = await verifyMatchedSongs(navidrome, matchedTracks, signal);
  return gonePositions === 'error'
    ? { goneTracks: [], errorMessage: SONG_CHECK_FAILED_MESSAGE }
    : { goneTracks: matchedTracks.filter(({ position }) => gonePositions.has(position)), errorMessage: null };
};

const toOutcomes = (match: MatchedTrack): TrackOutcome[] => {
  switch (match.kind) {
    case 'matched':
      return [{ position: match.position, state: 'matched', navidromeSongId: match.navidromeSongId }];
    case 'not-found':
      return [{ position: match.position, state: 'not-found', navidromeSongId: null }];
    case 'error':
      return [];
  }
};

const matchedSongIds = (database: DatabaseSync, spotifyPlaylistId: string): string[] =>
  (loadPlaylistForReconcile(database, spotifyPlaylistId)?.tracks ?? []).flatMap(({ state, navidromeSongId }) =>
    state === 'matched' && navidromeSongId !== null ? [navidromeSongId] : []
  );

const writePlaylist = async (
  { database, navidrome, now = nowTimestamp }: SyncDependencies,
  playlist: ReconcilePlaylist,
  signal: AbortSignal
): Promise<void> => {
  const { navidromePlaylistId } = await writeSyncedPlaylist(
    navidrome,
    {
      spotifyPlaylistId: playlist.spotifyPlaylistId,
      name: playlist.name,
      spotifySnapshotId: playlist.spotifySnapshotId,
      isPublic: playlist.isPublic,
      navidromePlaylistId: playlist.navidromePlaylistId,
      songIds: matchedSongIds(database, playlist.spotifyPlaylistId),
      writtenAt: now(),
    },
    signal
  );

  if (navidromePlaylistId !== playlist.navidromePlaylistId) {
    setNavidromePlaylistId(database, playlist.spotifyPlaylistId, navidromePlaylistId);
  }
};

/**
 * Matches the tracks a reconcile needs, records their outcomes and, while the snapshot is still
 * current, writes the Navidrome playlist. Returns the first error message, unredacted, or null.
 */
const matchAndWrite = async (
  dependencies: SyncDependencies,
  playlist: ReconcilePlaylist,
  signal: AbortSignal,
  isSnapshotCurrent: () => boolean
): Promise<string | null> => {
  const { database, navidrome, now = nowTimestamp } = dependencies;
  const songCheck = await checkMatchedSongs(navidrome, playlist, signal);
  const tracksToMatch = [...selectTracksToMatch(playlist), ...songCheck.goneTracks].sort(
    (first, second) => first.position - second.position
  );
  const matches = tracksToMatch.length > 0 ? await matchStoredTracks(navidrome, tracksToMatch, signal) : [];
  signal.throwIfAborted();

  recordTrackOutcomes(database, playlist.spotifyPlaylistId, playlist.snapshotAt, matches.flatMap(toOutcomes), now());
  const errorMessage = songCheck.errorMessage ?? matches.find(isMatchError)?.message ?? null;

  if (isSnapshotCurrent()) await writePlaylist(dependencies, playlist, signal);
  return errorMessage;
};

/**
 * Reconciles one synced playlist: matches its pending tracks (and, after a library scan, those
 * not found or wanted, plus matched songs Navidrome no longer has), records the outcomes and
 * rewrites the Navidrome playlist in Spotify order. Runs under the playlist's lock.
 *
 * Navidrome failures are recorded on the playlist as its last error, prefixed `Navidrome: ` and
 * redacted, without advancing its last reconcile time, so the retry covers the same work. When a newer snapshot is saved during the run, nothing from the run is recorded and
 * the playlist is left for the next tick.
 *
 * @throws AbortError when the signal is aborted, without marking the playlist reconciled
 */
export const reconcilePlaylist = (
  dependencies: SyncDependencies,
  spotifyPlaylistId: string,
  libraryScannedAt: string | null,
  signal: AbortSignal
): Promise<void> =>
  withPlaylistLock(spotifyPlaylistId, async () => {
    const { database, secrets, now = nowTimestamp } = dependencies;
    const playlist = loadPlaylistForReconcile(database, spotifyPlaylistId, libraryScannedAt);
    if (!playlist) return;

    const isSnapshotCurrent = (): boolean =>
      getSyncedPlaylist(database, spotifyPlaylistId)?.snapshotAt === playlist.snapshotAt;

    let errorMessage: string | null;
    try {
      errorMessage = await matchAndWrite(dependencies, playlist, signal, isSnapshotCurrent);
    } catch (error) {
      if (isAbortError(error)) throw error;
      errorMessage = describeError(error);
    }

    if (!isSnapshotCurrent()) return;
    if (errorMessage === null) markReconciled(database, spotifyPlaylistId, now());
    else markReconcileFailed(database, spotifyPlaylistId, now(), toStoredError(errorMessage, secrets));
  });

/**
 * Creates the reconciler's tick: reads Navidrome's last library scan once (treating a failure as
 * unknown), then reconciles every due playlist one after another, stopping early when aborted.
 */
export const createSyncTick =
  (dependencies: SyncDependencies) =>
  async (signal: AbortSignal): Promise<void> => {
    const { database, navidrome, now = nowTimestamp } = dependencies;
    const libraryScannedAt = await navidrome.getLastLibraryScanAt(signal).catch(() => null);
    const duePlaylistIds = findDuePlaylistIds(database, {
      libraryScannedAt,
      now: now(),
      retryAfterErrorMs: RECONCILE_RETRY_AFTER_ERROR_MS,
    });

    for (const spotifyPlaylistId of duePlaylistIds) {
      if (signal.aborted) return;
      await reconcilePlaylist(dependencies, spotifyPlaylistId, libraryScannedAt, signal);
    }
  };
