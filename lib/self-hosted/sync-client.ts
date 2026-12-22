import { ACCESS_CODE_HEADER } from '@/lib/self-hosted/types';
import type { PlaylistSnapshot, SnapshotTrack, SyncedPlaylistSummary } from '@/lib/self-hosted/sync/types';
import { trackKey } from '@/lib/spotify/track-identity';
import type { SpotifyTrack } from '@/types/spotify';

const SYNC_PLAYLISTS_ENDPOINT = '/api/sync/playlists';

/** How often the browser asks the server whether a submitted playlist has been exported. */
export const SERVER_SYNC_POLL_MS = 2_000;

/** How long the browser waits for one playlist before leaving it to finish in the background. */
export const SERVER_SYNC_WAIT_LIMIT_MS = 10 * 60_000;

/**
 * A non-2xx answer from the sync API, carrying the error message, the HTTP status and, for a 429, how many
 * seconds the server said to wait (`Retry-After`), or null.
 */
export class SyncRequestError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterSeconds: number | null = null) {
    super(message);
    this.name = 'SyncRequestError';
  }
}

/** Shown when the server refuses the access code (401). */
export const ACCESS_CODE_REFUSED_MESSAGE =
  'The server no longer accepts your access code. Enter it again in Settings → Self-hosted.';

/**
 * Says the server has stopped checking access codes after too many wrong ones (429), and for how long when
 * the server said: "Too many wrong access codes. Try again in 12 minutes."
 */
export const accessCodeLockedMessage = (retryAfterSeconds: number | null): string => {
  if (retryAfterSeconds === null) return 'Too many wrong access codes. Try again later.';
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return `Too many wrong access codes. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
};

const readRetryAfterSeconds = (response: Response): number | null => {
  const header = response.headers.get('Retry-After')?.trim() ?? '';
  return /^\d+$/.test(header) ? Number(header) : null;
};

/**
 * Turns a non-2xx sync API answer into a `SyncRequestError`. A refused access code (401) and a locked-out one
 * (429) get a message the user can act on, the 429 saying how long to wait from `Retry-After`; any other
 * status keeps the server's own message.
 */
export const toSyncRequestError = async (response: Response): Promise<SyncRequestError> => {
  if (response.status === 401) return new SyncRequestError(ACCESS_CODE_REFUSED_MESSAGE, 401);
  if (response.status === 429) {
    const retryAfterSeconds = readRetryAfterSeconds(response);
    return new SyncRequestError(accessCodeLockedMessage(retryAfterSeconds), 429, retryAfterSeconds);
  }
  return new SyncRequestError(await readServerError(response), response.status);
};

/** Reports whether a sync API failure means the access code was refused or rate-limited. */
export const isAuthFailure = (error: unknown): boolean =>
  error instanceof SyncRequestError && (error.status === 401 || error.status === 429);

/** Reads the `{ error }` message from a failed sync API answer, or describes the status when there is none. */
export const readServerError = async (response: Response): Promise<string> => {
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === 'string' && body.error !== '') return body.error;
  } catch {}
  return `Sync request failed: ${response.status}`;
};

const requestSyncApi = async <T>(init: RequestInit, accessCode: string): Promise<T> => {
  const response = await fetch(SYNC_PLAYLISTS_ENDPOINT, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), [ACCESS_CODE_HEADER]: accessCode },
    cache: 'no-store',
  });
  if (!response.ok) throw await toSyncRequestError(response);
  return (await response.json()) as T;
};

/**
 * Converts a Spotify track into the form the sync API stores.
 *
 * The track key matches the one the browser export uses, so both paths identify a track the same way.
 * Local files have no Spotify track id.
 */
export const toSnapshotTrack = (track: SpotifyTrack): SnapshotTrack => ({
  trackKey: trackKey(track),
  spotifyTrackId: track.is_local ? null : track.id,
  title: track.name,
  artists: track.artists.map((artist) => artist.name),
  album: track.album.name,
  durationMs: track.duration_ms,
  isrc: track.external_ids?.isrc ?? null,
});

/**
 * Sends a playlist snapshot for the server to export.
 *
 * Resolves with the stored playlist's summary, whose `snapshotAt` marks this submission. Rejects with a
 * `SyncRequestError` holding the server's error message on a non-2xx answer.
 */
export const submitPlaylistSnapshot = async (
  snapshot: PlaylistSnapshot,
  accessCode: string,
  signal: AbortSignal,
): Promise<SyncedPlaylistSummary> =>
  (
    await requestSyncApi<{ playlist: SyncedPlaylistSummary }>(
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(snapshot),
        signal,
      },
      accessCode,
    )
  ).playlist;

/**
 * Lists the progress of every playlist the server syncs.
 *
 * Rejects with a `SyncRequestError` holding the server's error message on a non-2xx answer.
 */
export const fetchSyncedPlaylists = async (
  accessCode: string,
  signal: AbortSignal,
): Promise<SyncedPlaylistSummary[]> =>
  (await requestSyncApi<{ playlists: SyncedPlaylistSummary[] }>({ method: 'GET', signal }, accessCode)).playlists;

/**
 * Reports whether the server has finished with the snapshot submitted at `submittedSnapshotAt`.
 *
 * It has when a reconcile completed after the submission with no tracks left pending, or when an attempt
 * after the submission recorded an error. Timestamps are ISO-8601 UTC text, so they compare as strings.
 */
export const isReconciled = (summary: SyncedPlaylistSummary, submittedSnapshotAt: string): boolean =>
  (summary.lastReconciledAt !== null &&
    summary.lastReconciledAt >= submittedSnapshotAt &&
    summary.counts.pending === 0) ||
  (summary.lastError !== null &&
    summary.lastAttemptedAt !== null &&
    summary.lastAttemptedAt >= submittedSnapshotAt);
