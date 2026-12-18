import { describe, it, expect, vi } from 'vitest';
import type { NavidromeApiClient } from '@/lib/navidrome/client';
import type { NavidromePlaylist, NavidromeNativeSong } from '@/types/navidrome';
import { PlaylistWriteError, writeSyncedPlaylist, type PlaylistWriteInput } from './playlist-writer';

type WriterClient = Pick<
  NavidromeApiClient,
  | 'getPlaylist'
  | 'getPlaylists'
  | 'createPlaylist'
  | 'replacePlaylistSongs'
  | 'updatePlaylistComment'
  | 'updatePlaylistVisibility'
>;

const spotifyPlaylistId = 'spotify-playlist';
const signal = new AbortController().signal;

const makePlaylist = (overrides: Partial<NavidromePlaylist> = {}): NavidromePlaylist => ({
  id: 'nd-1',
  name: 'Mix',
  comment: JSON.stringify({
    spotifyPlaylistId,
    spotifySnapshotId: 'old',
    exportedAt: '2026-01-01T00:00:00.000Z',
    trackCount: 2,
  }),
  songCount: 2,
  duration: 0,
  createdAt: '',
  updatedAt: '',
  public: false,
  ...overrides,
});

const makeEntries = (songIds: string[]): NavidromeNativeSong[] =>
  songIds.map((songId, index) => ({ id: String(index + 1), mediaFileId: songId }) as NavidromeNativeSong);

const makeInput = (overrides: Partial<PlaylistWriteInput> = {}): PlaylistWriteInput => ({
  spotifyPlaylistId,
  name: 'Mix',
  spotifySnapshotId: 'snap-1',
  isPublic: false,
  navidromePlaylistId: null,
  songIds: ['s1', 's2'],
  writtenAt: '2026-12-18T10:00:00.000Z',
  ...overrides,
});

const makeClient = (overrides: Partial<WriterClient> = {}): WriterClient => ({
  getPlaylist: vi.fn(async () => ({ playlist: makePlaylist(), tracks: makeEntries(['s1', 's2']) })),
  getPlaylists: vi.fn(async () => []),
  createPlaylist: vi.fn(async () => ({ id: 'nd-new', success: true })),
  replacePlaylistSongs: vi.fn(async () => ({ success: true })),
  updatePlaylistComment: vi.fn(async () => undefined),
  updatePlaylistVisibility: vi.fn(async () => ({ success: true })),
  ...overrides,
});

const notFound = (): Error => new Error('HTTP error: 404 Not Found');

describe('writeSyncedPlaylist', () => {
  it('creates the playlist with the songs in order when none exists', async () => {
    const client = makeClient();

    const result = await writeSyncedPlaylist(client, makeInput(), signal);

    expect(client.createPlaylist).toHaveBeenCalledWith('Mix', ['s1', 's2'], false, signal);
    expect(result).toEqual({ navidromePlaylistId: 'nd-new', wroteSongs: true });
  });

  it('adopts a playlist found by its comment and replaces its songs without creating', async () => {
    const client = makeClient({
      getPlaylists: vi.fn(async () => [makePlaylist({ id: 'nd-old' })]),
      getPlaylist: vi.fn(async () => ({ playlist: makePlaylist({ id: 'nd-old' }), tracks: makeEntries(['x']) })),
    });

    const result = await writeSyncedPlaylist(client, makeInput(), signal);

    expect(client.createPlaylist).not.toHaveBeenCalled();
    expect(client.replacePlaylistSongs).toHaveBeenCalledWith('nd-old', ['s1', 's2'], signal);
    expect(result).toEqual({ navidromePlaylistId: 'nd-old', wroteSongs: true });
  });

  it('skips the song write when the stored playlist already has the same songs in order', async () => {
    const client = makeClient();

    const result = await writeSyncedPlaylist(client, makeInput({ navidromePlaylistId: 'nd-1' }), signal);

    expect(client.replacePlaylistSongs).not.toHaveBeenCalled();
    expect(result.wroteSongs).toBe(false);
  });

  it('still updates the comment when the songs are unchanged', async () => {
    const client = makeClient();

    await writeSyncedPlaylist(client, makeInput({ navidromePlaylistId: 'nd-1' }), signal);

    expect(client.updatePlaylistComment).toHaveBeenCalledWith(
      'nd-1',
      {
        spotifyPlaylistId,
        navidromePlaylistId: 'nd-1',
        spotifySnapshotId: 'snap-1',
        exportedAt: '2026-12-18T10:00:00.000Z',
        trackCount: 2,
      },
      signal,
    );
  });

  it('replaces the songs when the same songs are in a different order', async () => {
    const client = makeClient({
      getPlaylist: vi.fn(async () => ({ playlist: makePlaylist(), tracks: makeEntries(['s2', 's1']) })),
    });

    const result = await writeSyncedPlaylist(client, makeInput({ navidromePlaylistId: 'nd-1' }), signal);

    expect(client.replacePlaylistSongs).toHaveBeenCalledWith('nd-1', ['s1', 's2'], signal);
    expect(result.wroteSongs).toBe(true);
  });

  it('compares the song id rather than the entry position when mediaFileId is absent', async () => {
    const client = makeClient({
      getPlaylist: vi.fn(async () => ({
        playlist: makePlaylist(),
        tracks: [{ id: 's1' }, { id: 's2' }] as NavidromeNativeSong[],
      })),
    });

    const result = await writeSyncedPlaylist(client, makeInput({ navidromePlaylistId: 'nd-1' }), signal);

    expect(result.wroteSongs).toBe(false);
  });

  it('looks up by comment then creates exactly once when the stored playlist was deleted', async () => {
    const client = makeClient({ getPlaylist: vi.fn(async () => Promise.reject(notFound())) });

    const result = await writeSyncedPlaylist(client, makeInput({ navidromePlaylistId: 'nd-gone' }), signal);

    expect(client.getPlaylists).toHaveBeenCalledTimes(1);
    expect(client.createPlaylist).toHaveBeenCalledTimes(1);
    expect(result.navidromePlaylistId).toBe('nd-new');
  });

  it('never writes to a stored playlist whose comment belongs to another Spotify playlist', async () => {
    const foreign = makePlaylist({
      id: 'nd-foreign',
      comment: JSON.stringify({
        spotifyPlaylistId: 'other',
        spotifySnapshotId: 's',
        exportedAt: '2026-01-01T00:00:00.000Z',
        trackCount: 1,
      }),
    });
    const client = makeClient({ getPlaylist: vi.fn(async () => ({ playlist: foreign, tracks: makeEntries(['s1', 's2']) })) });

    const result = await writeSyncedPlaylist(client, makeInput({ navidromePlaylistId: 'nd-foreign' }), signal);

    expect(client.createPlaylist).toHaveBeenCalledTimes(1);
    expect(client.updatePlaylistComment).not.toHaveBeenCalledWith('nd-foreign', expect.anything(), expect.anything());
    expect(result.navidromePlaylistId).toBe('nd-new');
  });

  it('never writes to a stored playlist with no NaviSpot comment', async () => {
    const client = makeClient({
      getPlaylist: vi.fn(async () => ({ playlist: makePlaylist({ comment: 'hand made' }), tracks: [] })),
    });

    await writeSyncedPlaylist(client, makeInput({ navidromePlaylistId: 'nd-1' }), signal);

    expect(client.replacePlaylistSongs).not.toHaveBeenCalled();
    expect(client.createPlaylist).toHaveBeenCalledTimes(1);
  });

  it('passes duplicate songs through in order', async () => {
    const client = makeClient();

    await writeSyncedPlaylist(client, makeInput({ songIds: ['s1', 's2', 's1'] }), signal);

    expect(client.createPlaylist).toHaveBeenCalledWith('Mix', ['s1', 's2', 's1'], false, signal);
  });

  it('throws PlaylistWriteError with the message when replacing songs fails', async () => {
    const client = makeClient({
      getPlaylist: vi.fn(async () => ({ playlist: makePlaylist(), tracks: makeEntries(['x']) })),
      replacePlaylistSongs: vi.fn(async () => ({ success: false, error: 'Add failed: 500' })),
    });

    const attempt = writeSyncedPlaylist(client, makeInput({ navidromePlaylistId: 'nd-1' }), signal);

    await expect(attempt).rejects.toThrow(new PlaylistWriteError('Add failed: 500'));
  });

  it('throws PlaylistWriteError when creating fails', async () => {
    const client = makeClient({ createPlaylist: vi.fn(async () => ({ id: '', success: false, error: 'Create failed' })) });

    const attempt = writeSyncedPlaylist(client, makeInput(), signal);

    await expect(attempt).rejects.toBeInstanceOf(PlaylistWriteError);
  });

  it('tags a partially created playlist with its comment before throwing the create error', async () => {
    const client = makeClient({
      createPlaylist: vi.fn(async () => ({ id: 'nd-partial', success: false, error: 'Track insert failed: 500' })),
    });

    const attempt = writeSyncedPlaylist(client, makeInput(), signal);

    await expect(attempt).rejects.toThrow(new PlaylistWriteError('Track insert failed: 500'));
    expect(client.updatePlaylistComment).toHaveBeenCalledWith(
      'nd-partial',
      {
        spotifyPlaylistId,
        navidromePlaylistId: 'nd-partial',
        spotifySnapshotId: 'snap-1',
        exportedAt: '2026-12-18T10:00:00.000Z',
        trackCount: 0,
      },
      signal,
    );
  });

  it('throws the create error when tagging a partially created playlist also fails', async () => {
    const client = makeClient({
      createPlaylist: vi.fn(async () => ({ id: 'nd-partial', success: false, error: 'Track insert failed: 500' })),
      updatePlaylistComment: vi.fn(async () => Promise.reject(new Error('comment failed'))),
    });

    const attempt = writeSyncedPlaylist(client, makeInput(), signal);

    await expect(attempt).rejects.toThrow(new PlaylistWriteError('Track insert failed: 500'));
  });

  it('adopts a partially created playlist on the next run without creating another', async () => {
    const partial = makePlaylist({ id: 'nd-partial', songCount: 0 });
    const client = makeClient({
      createPlaylist: vi.fn(async () => ({ id: 'nd-partial', success: false, error: 'Track insert failed: 500' })),
    });
    await writeSyncedPlaylist(client, makeInput(), signal).catch(() => undefined);
    const retryClient = makeClient({
      getPlaylists: vi.fn(async () => [partial]),
      getPlaylist: vi.fn(async () => ({ playlist: partial, tracks: [] })),
    });

    const result = await writeSyncedPlaylist(retryClient, makeInput(), signal);

    expect(retryClient.createPlaylist).not.toHaveBeenCalled();
    expect(result.navidromePlaylistId).toBe('nd-partial');
  });

  it('creates an empty playlist and records a track count of 0', async () => {
    const client = makeClient();

    await writeSyncedPlaylist(client, makeInput({ songIds: [] }), signal);

    expect(client.createPlaylist).toHaveBeenCalledWith('Mix', [], false, signal);
    expect(client.updatePlaylistComment).toHaveBeenCalledWith(
      'nd-new',
      expect.objectContaining({ trackCount: 0 }),
      signal,
    );
  });

  it('throws PlaylistWriteError and creates nothing when listing playlists fails', async () => {
    const client = makeClient({ getPlaylists: vi.fn(async () => Promise.reject(new Error('boom'))) });

    const attempt = writeSyncedPlaylist(client, makeInput(), signal);

    await expect(attempt).rejects.toBeInstanceOf(PlaylistWriteError);
    expect(client.createPlaylist).not.toHaveBeenCalled();
  });

  it('throws PlaylistWriteError and creates nothing when fetching the stored playlist fails with a 500', async () => {
    const client = makeClient({
      getPlaylist: vi.fn(async () => Promise.reject(new Error('HTTP error: 500 Internal Server Error'))),
    });

    const attempt = writeSyncedPlaylist(client, makeInput({ navidromePlaylistId: 'nd-1' }), signal);

    await expect(attempt).rejects.toBeInstanceOf(PlaylistWriteError);
    expect(client.createPlaylist).not.toHaveBeenCalled();
  });

  it('throws PlaylistWriteError when updating the comment fails', async () => {
    const client = makeClient({ updatePlaylistComment: vi.fn(async () => Promise.reject(new Error('nope'))) });

    const attempt = writeSyncedPlaylist(client, makeInput(), signal);

    await expect(attempt).rejects.toBeInstanceOf(PlaylistWriteError);
  });

  it('updates visibility when the existing playlist differs', async () => {
    const client = makeClient();

    await writeSyncedPlaylist(client, makeInput({ navidromePlaylistId: 'nd-1', isPublic: true }), signal);

    expect(client.updatePlaylistVisibility).toHaveBeenCalledWith('nd-1', true, signal);
  });

  it('throws PlaylistWriteError when updating visibility fails', async () => {
    const client = makeClient({ updatePlaylistVisibility: vi.fn(async () => ({ success: false, error: 'denied' })) });

    const attempt = writeSyncedPlaylist(client, makeInput({ navidromePlaylistId: 'nd-1', isPublic: true }), signal);

    await expect(attempt).rejects.toThrow(new PlaylistWriteError('denied'));
  });

  it('rethrows an abort error unwrapped', async () => {
    const abort = new DOMException('Aborted', 'AbortError');
    const client = makeClient({ getPlaylists: vi.fn(async () => Promise.reject(abort)) });

    const attempt = writeSyncedPlaylist(client, makeInput(), signal);

    await expect(attempt).rejects.toBe(abort);
  });
});
