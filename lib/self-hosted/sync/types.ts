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
