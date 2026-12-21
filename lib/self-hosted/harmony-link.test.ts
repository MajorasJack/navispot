import { describe, expect, it, vi } from 'vitest';
import { buildHarmonyLink, findHarmonyLink } from './harmony-link';
import type { SpotifyTrack } from '@/types/spotify';

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const HARMONY_URL = 'https://harmony.example.test';

const trackOnAlbum = (albumId: string | null): SpotifyTrack => ({
  id: randomText('track'),
  name: randomText('title'),
  artists: [{ id: randomText('artist'), name: randomText('artist') }],
  album: { id: albumId, name: randomText('album') },
  duration_ms: Math.floor(Math.random() * 300_000) + 1000,
  external_ids: {},
});

describe('buildHarmonyLink', () => {
  it('passes the encoded Spotify album URL to Harmony as url', () => {
    const albumId = randomText('album');

    expect(buildHarmonyLink(HARMONY_URL, albumId)).toBe(
      `${HARMONY_URL}/release?url=https%3A%2F%2Fopen.spotify.com%2Falbum%2F${albumId}`,
    );
  });
});

describe('findHarmonyLink', () => {
  it('builds the link from the album of the Spotify track', async () => {
    const albumId = randomText('album');
    const spotifyTrackId = randomText('track');
    const getTrack = vi.fn().mockResolvedValue(trackOnAlbum(albumId));

    const link = await findHarmonyLink({ getTrack }, HARMONY_URL, spotifyTrackId);

    expect({ link, requested: getTrack.mock.calls[0][0] }).toEqual({ link: buildHarmonyLink(HARMONY_URL, albumId), requested: spotifyTrackId });
  });

  it('gives null when Spotify has no album for the track', async () => {
    const getTrack = vi.fn().mockResolvedValue(trackOnAlbum(null));

    expect(await findHarmonyLink({ getTrack }, HARMONY_URL, randomText('track'))).toBeNull();
  });

  it('passes the signal to Spotify', async () => {
    const signal = new AbortController().signal;
    const getTrack = vi.fn().mockResolvedValue(trackOnAlbum(randomText('album')));

    await findHarmonyLink({ getTrack }, HARMONY_URL, randomText('track'), signal);

    expect(getTrack.mock.calls[0][1]).toBe(signal);
  });
});
