import 'server-only';
import { parseExportMetadata, type NavidromeApiClient } from '@/lib/navidrome/client';
import type { NavidromePlaylist } from '@/types/navidrome';

export type PlaylistWriterClient = Pick<
  NavidromeApiClient,
  | 'getPlaylist'
  | 'getPlaylists'
  | 'createPlaylist'
  | 'replacePlaylistSongs'
  | 'updatePlaylistComment'
  | 'updatePlaylistVisibility'
>;

export type PlaylistWriteInput = {
  spotifyPlaylistId: string;
  name: string;
  spotifySnapshotId: string;
  isPublic: boolean;
  navidromePlaylistId: string | null;
  songIds: string[];
  writtenAt: string;
};

export type PlaylistWriteResult = {
  navidromePlaylistId: string;
  wroteSongs: boolean;
};

type ExistingPlaylist = {
  playlist: NavidromePlaylist;
  currentSongIds: string[] | null;
};

/**
 * A failed Navidrome write. The message is safe to pass through `redactSecrets` before it is stored.
 */
export class PlaylistWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlaylistWriteError';
  }
}

const isAbortError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError';

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : 'Unknown Navidrome error';

const isNotFound = (error: unknown): boolean =>
  error instanceof Error && error.message.includes('404');

const belongsToSpotifyPlaylist = (playlist: NavidromePlaylist, spotifyPlaylistId: string): boolean =>
  parseExportMetadata(playlist.comment)?.spotifyPlaylistId === spotifyPlaylistId;

const wrapFailure = async <T>(operation: () => Promise<T>): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    throw isAbortError(error) || error instanceof PlaylistWriteError
      ? error
      : new PlaylistWriteError(errorMessage(error));
  }
};

const fetchStoredPlaylist = async (
  client: PlaylistWriterClient,
  input: PlaylistWriteInput,
  signal: AbortSignal,
): Promise<ExistingPlaylist | null> => {
  if (!input.navidromePlaylistId) {
    return null;
  }

  try {
    const { playlist, tracks } = await client.getPlaylist(input.navidromePlaylistId, signal);
    return belongsToSpotifyPlaylist(playlist, input.spotifyPlaylistId)
      ? { playlist, currentSongIds: tracks.map((track) => track.mediaFileId ?? track.id) }
      : null;
  } catch (error) {
    if (isNotFound(error)) {
      return null;
    }
    throw error;
  }
};

const findPlaylistByComment = async (
  client: PlaylistWriterClient,
  spotifyPlaylistId: string,
  signal: AbortSignal,
): Promise<ExistingPlaylist | null> => {
  const playlists = await client.getPlaylists(signal);
  const match = playlists.find((playlist) => belongsToSpotifyPlaylist(playlist, spotifyPlaylistId));
  return match ? { playlist: match, currentSongIds: null } : null;
};

const sameSongsInOrder = (current: string[], wanted: string[]): boolean =>
  current.length === wanted.length && current.every((songId, index) => songId === wanted[index]);

const loadCurrentSongIds = async (
  client: PlaylistWriterClient,
  playlistId: string,
  signal: AbortSignal,
): Promise<string[]> => {
  const { tracks } = await client.getPlaylist(playlistId, signal);
  return tracks.map((track) => track.mediaFileId ?? track.id);
};

const writeSongs = async (
  client: PlaylistWriterClient,
  existing: ExistingPlaylist,
  songIds: string[],
  signal: AbortSignal,
): Promise<boolean> => {
  const currentSongIds = existing.currentSongIds ?? await loadCurrentSongIds(client, existing.playlist.id, signal);
  if (sameSongsInOrder(currentSongIds, songIds)) {
    return false;
  }

  const replaced = await client.replacePlaylistSongs(existing.playlist.id, songIds, signal);
  if (!replaced.success) {
    throw new PlaylistWriteError(replaced.error ?? 'Failed to replace playlist songs');
  }
  return true;
};

const syncVisibility = async (
  client: PlaylistWriterClient,
  playlist: NavidromePlaylist,
  isPublic: boolean,
  signal: AbortSignal,
): Promise<void> => {
  if (Boolean(playlist.public) === isPublic) {
    return;
  }

  const updated = await client.updatePlaylistVisibility(playlist.id, isPublic, signal);
  if (!updated.success) {
    throw new PlaylistWriteError(updated.error ?? 'Failed to update playlist visibility');
  }
};

/**
 * Tags a playlist that was created but not fully populated, so the next run adopts it
 * by comment instead of creating a second one. A failure here must not hide the create error.
 */
const markPartialCreate = async (
  client: PlaylistWriterClient,
  input: PlaylistWriteInput,
  navidromePlaylistId: string,
  signal: AbortSignal,
): Promise<void> => {
  try {
    await client.updatePlaylistComment(navidromePlaylistId, {
      spotifyPlaylistId: input.spotifyPlaylistId,
      navidromePlaylistId,
      spotifySnapshotId: input.spotifySnapshotId,
      exportedAt: input.writtenAt,
      trackCount: 0,
    }, signal);
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
  }
};

/**
 * Writes a synced Navidrome playlist so its songs follow `songIds` exactly, including duplicates.
 *
 * The playlist is found by its stored id, then by the Spotify playlist id recorded in its comment.
 * A playlist whose comment names a different Spotify playlist is never written to. A playlist is
 * only created when both lookups succeed and find nothing, so a Navidrome error never produces a
 * duplicate. The export comment is always refreshed.
 *
 * @throws PlaylistWriteError when Navidrome rejects or fails a write or lookup
 * @throws AbortError (unwrapped) when the signal is aborted
 */
export const writeSyncedPlaylist = (
  client: PlaylistWriterClient,
  input: PlaylistWriteInput,
  signal: AbortSignal,
): Promise<PlaylistWriteResult> => wrapFailure(async () => {
  const existing = await fetchStoredPlaylist(client, input, signal)
    ?? await findPlaylistByComment(client, input.spotifyPlaylistId, signal);

  let navidromePlaylistId: string;
  let wroteSongs: boolean;

  if (existing) {
    navidromePlaylistId = existing.playlist.id;
    wroteSongs = await writeSongs(client, existing, input.songIds, signal);
    await syncVisibility(client, existing.playlist, input.isPublic, signal);
  } else {
    const created = await client.createPlaylist(input.name, input.songIds, input.isPublic, signal);
    if (!created.success) {
      if (created.id) {
        await markPartialCreate(client, input, created.id, signal);
      }
      throw new PlaylistWriteError(created.error ?? 'Failed to create playlist');
    }
    navidromePlaylistId = created.id;
    wroteSongs = true;
  }

  await client.updatePlaylistComment(navidromePlaylistId, {
    spotifyPlaylistId: input.spotifyPlaylistId,
    navidromePlaylistId,
    spotifySnapshotId: input.spotifySnapshotId,
    exportedAt: input.writtenAt,
    trackCount: input.songIds.length,
  }, signal);

  return { navidromePlaylistId, wroteSongs };
});
