import type { SpotifyClient } from '@/lib/spotify/client';

/** Builds the Harmony page that imports a Spotify album into MusicBrainz, given Harmony's base URL. */
export const buildHarmonyLink = (harmonyUrl: string, spotifyAlbumId: string): string =>
  `${harmonyUrl}/release?url=${encodeURIComponent(`https://open.spotify.com/album/${spotifyAlbumId}`)}`;

/**
 * Asks Spotify for a track's album and builds the Harmony link for it, or gives null when Spotify has no album
 * for the track. Rejects when Spotify cannot be read.
 */
export const findHarmonyLink = async (
  spotify: Pick<SpotifyClient, 'getTrack'>,
  harmonyUrl: string,
  spotifyTrackId: string,
  signal?: AbortSignal,
): Promise<string | null> => {
  const { album } = await spotify.getTrack(spotifyTrackId, signal);
  return album?.id ? buildHarmonyLink(harmonyUrl, album.id) : null;
};
