import 'server-only';

const LOCKS_KEY: unique symbol = Symbol.for('navispot.playlistLocks') as never;

type LockHolder = typeof globalThis & { [LOCKS_KEY]?: Map<string, Promise<void>> };

const lockHolder = globalThis as LockHolder;

const playlistLocks = (): Map<string, Promise<void>> => (lockHolder[LOCKS_KEY] ??= new Map());

/**
 * Runs `work` once every earlier work for the same Spotify playlist has settled, so work on one
 * playlist runs one at a time, in call order, while different playlists run concurrently.
 *
 * Resolves or rejects with the result of `work`. A rejected work does not block the next one, and
 * a playlist's entry is removed from the shared lock map when its queue drains.
 */
export const withPlaylistLock = <T>(spotifyPlaylistId: string, work: () => Promise<T>): Promise<T> => {
  const locks = playlistLocks();
  const result = (locks.get(spotifyPlaylistId) ?? Promise.resolve()).then(work);
  const queueTail = result.then(
    () => undefined,
    () => undefined
  );

  locks.set(spotifyPlaylistId, queueTail);
  void queueTail.then(() => {
    if (locks.get(spotifyPlaylistId) === queueTail) locks.delete(spotifyPlaylistId);
  });

  return result;
};
