export interface SnapshotTrack {
  trackKey: string;
  spotifyTrackId: string | null;
  title: string;
  artists: string[];
  album: string;
  durationMs: number;
  isrc: string | null;
}

export interface PlaylistSnapshot {
  spotifyPlaylistId: string;
  name: string;
  spotifySnapshotId: string;
  isPublic: boolean;
  tracks: SnapshotTrack[];
}

export type TrackState = 'matched' | 'wanted' | 'not-found' | 'unavailable' | 'skipped';

export interface SyncedPlaylistSummary {
  spotifyPlaylistId: string;
  name: string;
  navidromePlaylistId: string | null;
  snapshotAt: string;
  lastReconciledAt: string | null;
  lastAttemptedAt: string | null;
  lastError: string | null;
  total: number;
  counts: Record<TrackState | 'pending', number>;
}

export type ReleaseMode = 'full-release' | 'single';

export type ReleaseRequestState =
  | 'queued'
  | 'searching'
  | 'downloading'
  | 'importing'
  | 'in-library'
  | 'failed'
  | 'gave-up'
  | 'not-found'
  | 'needs-attention';

export interface ReleaseRequestSummary {
  id: number;
  foreignAlbumId: string;
  albumTitle: string;
  artistName: string;
  mode: ReleaseMode;
  state: ReleaseRequestState;
  attempts: number;
  lastSearchAt: string | null;
  nextCheckAt: string;
  lastError: string | null;
  trackCount: number;
  playlistCount: number;
}

export interface RequestItem {
  position: number;
  foreignAlbumId: string;
  albumTitle: string;
  artistName: string;
  mode: ReleaseMode;
}

export interface PlaylistTrackSummary {
  position: number;
  trackKey: string;
  spotifyTrackId: string | null;
  title: string;
  artists: string[];
  album: string;
  state: TrackState;
  releaseRequestId: number | null;
  lastMatchedAt: string | null;
}

export interface ResolvedTrack {
  position: number;
  release: {
    foreignAlbumId: string;
    albumTitle: string;
    artistName: string;
    releaseType: string;
    year: number | null;
    inLidarr: boolean;
    complete: boolean;
    /** True when Lidarr has downloaded the release and is waiting to import it, or failed to: it cannot be requested. */
    waitingForImport: boolean;
    /** Why the release cannot be requested, such as an artist name Lidarr already has for a different artist. */
    blockedReason?: string;
  } | null;
  foundBy: 'isrc' | 'text' | null;
  fellBackToAlbum: boolean;
  error: string | null;
  /**
   * Set with `error`: `temporary` when a busy or unreachable service is worth trying again soon, and
   * `not-missing` when the song is no longer missing or not in the playlist, so it has nothing to review.
   */
  errorKind?: 'temporary' | 'permanent' | 'not-missing';
}

/** A release Lidarr's search found for a free-text term, offered when the user looks for a song's release themselves. */
export interface LidarrReleaseSummary {
  foreignAlbumId: string;
  albumTitle: string;
  artistName: string;
  /** What MusicBrainz says tells the artist apart from others of the same name, or null when it says nothing. */
  artistDisambiguation: string | null;
  releaseType: string;
  year: number | null;
  inLidarr: boolean;
}

/** What a search for a release by artist and title found, for the user to pick one. */
export interface ReleaseLookup {
  /** Releases by the artist whose title is the one searched for, or extends it, such as "Serotonin (Deluxe)". */
  matches: LidarrReleaseSummary[];
  /** The artist's other releases on MusicBrainz, newest first. */
  otherReleases: LidarrReleaseSummary[];
  /** True when MusicBrainz could not be searched, so only what Lidarr found is listed. */
  musicBrainzUnavailable: boolean;
}

export interface StoredWait {
  trackKey: string;
  mode: ReleaseMode;
  startedAt: string;
  nextCheckAt: string;
  checks: number;
  lastError: string | null;
}

export interface WaitTrackSummary {
  spotifyPlaylistId: string;
  position: number;
  title: string;
  artists: string[];
  spotifyTrackId: string | null;
}

export type ListedWait = StoredWait & { tracks: WaitTrackSummary[] };

/** How long a song waits for MusicBrainz before it goes back to not found: 30 days. */
export const WAIT_LIFETIME_MS = 30 * 86_400_000;

/** What the user can do about a download Lidarr will not import. */
export type AttentionAction = 'different-download' | 'import-by-hand' | 'add-to-musicbrainz';

/** A release request in `needs-attention`, with the playlists of its linked tracks. */
export interface AttentionRequest {
  id: number;
  albumTitle: string;
  artistName: string;
  /** Lidarr's message for the download it will not import. */
  attentionReason: string | null;
  actions: AttentionAction[];
  /** The error of the last action the user ran on it, if it failed. */
  lastError: string | null;
  spotifyPlaylistIds: string[];
  /** The first linked track with a Spotify id, for the Harmony link; null when no linked track has one. */
  spotifyTrackId: string | null;
}

export interface NeedsYouSummary {
  waits: ListedWait[];
  requests: AttentionRequest[];
}
