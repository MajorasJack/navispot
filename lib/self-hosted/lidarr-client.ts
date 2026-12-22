import { toSyncRequestError } from '@/lib/self-hosted/sync-client';
import { ACCESS_CODE_HEADER } from '@/lib/self-hosted/types';
import type {
  ListedWait,
  NeedsYouSummary,
  PlaylistTrackSummary,
  ReleaseLookup,
  ReleaseMode,
  ReleaseRequestSummary,
  RequestItem,
  ResolvedTrack,
} from '@/lib/self-hosted/sync/types';

export interface ResolveMissingBody {
  spotifyPlaylistId: string;
  positions: number[];
  mode: ReleaseMode;
  /** The release the user chose for these songs; the server checks it exists in Lidarr before offering it. */
  foreignAlbumId?: string;
}

export interface SubmitRequestsBody {
  spotifyPlaylistId: string;
  items: RequestItem[];
}

export interface SubmittedRequests {
  requestIds: number[];
  linkedTracks: number;
}

export interface StartWaitBody {
  spotifyPlaylistId: string;
  position: number;
  mode: ReleaseMode;
}

const sendLidarrApi = async (url: string, init: RequestInit, accessCode: string): Promise<Response> => {
  const response = await fetch(url, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), [ACCESS_CODE_HEADER]: accessCode },
    cache: 'no-store',
  });
  if (!response.ok) throw await toSyncRequestError(response);
  return response;
};

const requestLidarrApi = async <T>(url: string, init: RequestInit, accessCode: string): Promise<T> =>
  (await (await sendLidarrApi(url, init, accessCode)).json()) as T;

const sendJson = (method: string, body: unknown, signal?: AbortSignal): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
  signal,
});

const postJson = (body: unknown, signal: AbortSignal): RequestInit => sendJson('POST', body, signal);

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
 * position with no release carries an `error`. With `foreignAlbumId` every position is resolved to that release. Rejects with an error holding the server's message on a
 * non-2xx answer.
 */
export const resolveMissing = async (
  body: ResolveMissingBody,
  accessCode: string,
  signal: AbortSignal,
): Promise<ResolvedTrack[]> =>
  (await requestLidarrApi<{ results: ResolvedTrack[] }>('/api/sync/resolve', postJson(body, signal), accessCode)).results;

/** What to search for: an artist, and a release title, which may be '' to list only the artist's releases. */
export interface LookupReleasesBody {
  artist: string;
  release: string;
}

/**
 * Searches Lidarr and MusicBrainz for releases by an artist with a release title, for the user to pick one.
 *
 * Resolves with the matches, the artist's other releases and whether MusicBrainz could not be searched. Rejects
 * with an error holding the server's message on a non-2xx answer, such as 400 for a blank artist or 502 when
 * Lidarr fails.
 */
export const lookupReleases = async (body: LookupReleasesBody, accessCode: string, signal: AbortSignal): Promise<ReleaseLookup> =>
  requestLidarrApi<ReleaseLookup>('/api/sync/lookup', postJson(body, signal), accessCode);

/**
 * Asks the server to warm up the review of a synced playlist's missing songs: it starts reading Lidarr's
 * artist list and looking the songs up in MusicBrainz, so the review opened next starts sooner. The server
 * answers before that work is done.
 *
 * Rejects with an error holding the server's message on a non-2xx answer, such as 404 for a playlist the
 * server does not sync or 409 when Lidarr is not configured.
 */
export const warmReview = async (spotifyPlaylistId: string, accessCode: string): Promise<void> => {
  await sendLidarrApi('/api/sync/warm', sendJson('POST', { spotifyPlaylistId }), accessCode);
};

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

/**
 * Lists every song waiting for MusicBrainz, earliest check first, with the playlist tracks still waiting on it.
 *
 * Rejects with an error holding the server's message on a non-2xx answer, such as 409 when Lidarr is not
 * configured.
 */
export const fetchWaits = async (accessCode: string, signal: AbortSignal): Promise<ListedWait[]> =>
  (await requestLidarrApi<{ waits: ListedWait[] }>('/api/sync/waits', { method: 'GET', signal }, accessCode)).waits;

/**
 * Asks the server to wait for MusicBrainz to know a missing song, in every playlist it sits in, and to
 * request it once Lidarr can find it. Starting a wait again restarts it.
 *
 * Resolves with the wait. Rejects with an error holding the server's message on a non-2xx answer, such as
 * 404 for an unknown song or 409 for a song that is not missing.
 */
export const startWait = async (body: StartWaitBody, accessCode: string, signal: AbortSignal): Promise<ListedWait> =>
  (await requestLidarrApi<{ wait: ListedWait }>('/api/sync/waits', postJson(body, signal), accessCode)).wait;

/**
 * Asks the server to stop waiting for MusicBrainz to know a song, in every playlist it sits in.
 *
 * Rejects with an error holding the server's message on a non-2xx answer, such as 404 when the song is not
 * waiting.
 */
export const cancelWait = async (trackKey: string, accessCode: string): Promise<void> => {
  await sendLidarrApi('/api/sync/waits', sendJson('DELETE', { trackKey }), accessCode);
};

/**
 * Lists what needs the user: songs waiting for MusicBrainz, and release requests whose download Lidarr will not
 * import, with the actions each offers.
 *
 * Rejects with an error holding the server's message on a non-2xx answer, such as 409 when Lidarr is not
 * configured.
 */
export const fetchNeedsYou = async (accessCode: string, signal: AbortSignal): Promise<NeedsYouSummary> =>
  requestLidarrApi<NeedsYouSummary>('/api/sync/attention', { method: 'GET', signal }, accessCode);
