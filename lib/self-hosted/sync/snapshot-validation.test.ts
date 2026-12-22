import { describe, expect, it } from 'vitest';
import { MAX_SNAPSHOT_TRACKS, parsePlaylistSnapshot } from './snapshot-validation';
import type { PlaylistSnapshot, SnapshotTrack } from './types';

const randomText = (prefix: string): string => `${prefix}-${Math.random().toString(36).slice(2)}`;

const buildTrack = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  trackKey: randomText('key'),
  spotifyTrackId: randomText('track'),
  title: randomText('title'),
  artists: [randomText('artist'), randomText('artist')],
  album: randomText('album'),
  durationMs: Math.floor(Math.random() * 400_000),
  isrc: randomText('isrc'),
  ...overrides,
});

const buildBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  spotifyPlaylistId: randomText('playlist'),
  name: randomText('name'),
  spotifySnapshotId: randomText('snapshot'),
  isPublic: true,
  tracks: [buildTrack(), buildTrack()],
  ...overrides,
});

const errorFor = (body: unknown): string | undefined => {
  const result = parsePlaylistSnapshot(body);
  return result.ok ? undefined : result.error;
};

describe('parsePlaylistSnapshot', () => {
  it('accepts a valid snapshot', () => {
    const body = buildBody();

    expect(parsePlaylistSnapshot(body)).toEqual({ ok: true, snapshot: body as unknown as PlaylistSnapshot });
  });

  it('accepts an empty spotifySnapshotId for imported playlists', () => {
    expect(parsePlaylistSnapshot(buildBody({ spotifySnapshotId: '' })).ok).toBe(true);
  });

  it('accepts a null spotifyTrackId', () => {
    expect(parsePlaylistSnapshot(buildBody({ tracks: [buildTrack({ spotifyTrackId: null })] })).ok).toBe(true);
  });

  it('strips unknown fields from the snapshot and its tracks', () => {
    const result = parsePlaylistSnapshot(buildBody({ extra: 'x', tracks: [buildTrack({ extra: 'y' })] }));

    expect(result.ok && 'extra' in result.snapshot).toBe(false);
    expect(result.ok && 'extra' in result.snapshot.tracks[0]).toBe(false);
  });

  it('turns an undefined isrc into null', () => {
    const result = parsePlaylistSnapshot(buildBody({ tracks: [buildTrack({ isrc: undefined })] }));

    expect(result.ok && (result.snapshot.tracks[0] as SnapshotTrack).isrc).toBeNull();
  });

  it.each([
    ['a non-object body', null, 'spotifyPlaylistId is required'],
    ['a missing spotifyPlaylistId', buildBody({ spotifyPlaylistId: undefined }), 'spotifyPlaylistId is required'],
    ['an empty spotifyPlaylistId', buildBody({ spotifyPlaylistId: '' }), 'spotifyPlaylistId is required'],
    ['Liked Songs', buildBody({ spotifyPlaylistId: 'liked-songs' }), 'Liked Songs are exported from the browser'],
    ['an empty name', buildBody({ name: '' }), 'name is required'],
    ['a non-text spotifySnapshotId', buildBody({ spotifySnapshotId: 5 }), 'spotifySnapshotId must be text'],
    ['a non-boolean isPublic', buildBody({ isPublic: 'yes' }), 'isPublic must be true or false'],
    ['tracks that are not a list', buildBody({ tracks: 'nope' }), 'tracks must be a list'],
  ])('rejects %s', (_description, body, expectedError) => {
    expect(errorFor(body)).toBe(expectedError);
  });

  it('rejects more tracks than the limit', () => {
    const tracks = Array.from({ length: MAX_SNAPSHOT_TRACKS + 1 }, () => buildTrack());

    expect(errorFor(buildBody({ tracks }))).toBe('A playlist can have at most 10000 tracks');
  });

  it.each([
    ['a missing trackKey', { trackKey: undefined }],
    ['a missing title', { title: undefined }],
    ['artists that are not strings', { artists: [1] }],
    ['artists that are not a list', { artists: 'a' }],
    ['a negative duration', { durationMs: -1 }],
    ['a fractional duration', { durationMs: 1.5 }],
    ['a non-text album', { album: 3 }],
    ['a non-text spotifyTrackId', { spotifyTrackId: 3 }],
    ['a non-text isrc', { isrc: 3 }],
  ])('rejects a track with %s, naming its index', (_description, trackOverrides) => {
    const body = buildBody({ tracks: [buildTrack(), buildTrack(trackOverrides)] });

    expect(errorFor(body)).toBe('Track 1 is invalid');
  });
});
