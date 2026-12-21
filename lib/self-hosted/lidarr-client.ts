import { readServerError, SyncRequestError } from '@/lib/self-hosted/sync-client';
import { ACCESS_CODE_HEADER } from '@/lib/self-hosted/types';
import type {
  PlaylistTrackSummary,
  ReleaseMode,
  ReleaseRequestSummary,
  RequestItem,
  ResolvedTrack,
} from '@/lib/self-hosted/sync/types';

export interface ResolveMissingBody {
  spotifyPlaylistId: string;
  positions: number[];
  mode: ReleaseMode;
}

export interface SubmitRequestsBody {
  spotifyPlaylistId: string;
  items: RequestItem[];
}

export interface SubmittedRequests {
  requestIds: number[];
  linkedTracks: number;
}

const requestLidarrApi = async <T>(url: string, init: RequestInit, accessCode: string): Promise<T> => {
  const response = await fetch(url, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), [ACCESS_CODE_HEADER]: accessCode },
    cache: 'no-store',
  });
  if (!response.ok) throw new SyncRequestError(await readServerError(response), response.status);
  return (await response.json()) as T;
};

const postJson = (body: unknown, signal: AbortSignal): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
  signal,
});

/**
 * Lists a synced playlist's tracks with each track's state and release request.
 *
 * Rejects with an error holding the server's message on a non-2xx answer, such as 404 for a playlist the
 * server does not sync.
 */
export const fetchPlaylistTracks = async (
  spotifyPlaylistId: string,
  accessCode: string,
  signal: AbortSignal,
): Promise<PlaylistTrackSummary[]> =>
  (
    await requestLidarrApi<{ tracks: PlaylistTrackSummary[] }>(
      `/api/sync/playlists/${encodeURIComponent(spotifyPlaylistId)}/tracks`,
      { method: 'GET', signal },
      accessCode,
    )
  ).tracks;

/**
 * Asks the server which Lidarr release each of the given playlist positions would be requested as.
 *
 * At most 20 positions per call. Results come back in the order of the positions; a
 * position with no release carries an `error`. Rejects with an error holding the server's message on a
 * non-2xx answer.
 */
export const resolveMissing = async (
  body: ResolveMissingBody,
  accessCode: string,
  signal: AbortSignal,
): Promise<ResolvedTrack[]> =>
  (await requestLidarrApi<{ results: ResolvedTrack[] }>('/api/sync/resolve', postJson(body, signal), accessCode)).results;

/**
 * Stores the release requests the user confirmed, which the server then starts in Lidarr.
 *
 * At most 200 items per call. Rejects with an error holding the server's message on a
 * non-2xx answer.
 */
export const submitRequests = async (
  body: SubmitRequestsBody,
  accessCode: string,
  signal: AbortSignal,
): Promise<SubmittedRequests> =>
  requestLidarrApi<SubmittedRequests>('/api/sync/requests', postJson(body, signal), accessCode);

const postRequestAction = async (requestId: number, action: string, accessCode: string): Promise<ReleaseRequestSummary> =>
  (
    await requestLidarrApi<{ request: ReleaseRequestSummary }>(
      `/api/sync/requests/${requestId}/${action}`,
      { method: 'POST' },
      accessCode,
    )
  ).request;

/**
 * Asks the server to try a different download for a request that needs attention: Lidarr drops and
 * blocklists the download it will not import, and the album is searched for again.
 *
 * Resolves with the updated request. Rejects with an error holding the server's message on a non-2xx
 * answer, such as 409 for a request that no longer needs attention or 502 when Lidarr fails.
 */
export const tryDifferentDownload = (requestId: number, accessCode: string): Promise<ReleaseRequestSummary> =>
  postRequestAction(requestId, 'different-download', accessCode);

/**
 * Asks the server to stop a request that needs attention: it gives up and its songs become unavailable.
 *
 * Resolves with the updated request. Rejects with an error holding the server's message on a non-2xx
 * answer, such as 409 for a request that no longer needs attention.
 */
export const stopRequest = (requestId: number, accessCode: string): Promise<ReleaseRequestSummary> =>
  postRequestAction(requestId, 'stop', accessCode);
