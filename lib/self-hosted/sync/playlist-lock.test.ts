// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { withPlaylistLock } from './playlist-lock';

const LOCKS_KEY = Symbol.for('navispot.playlistLocks');

const randomId = (): string => `playlist-${Math.random().toString(36).slice(2)}`;

const deferred = (): { promise: Promise<void>; resolve: () => void } => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
};

const flushPromises = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const lockMap = (): Map<string, unknown> => (globalThis as Record<symbol, Map<string, unknown>>)[LOCKS_KEY];

describe('withPlaylistLock', () => {
  it('runs work for the same playlist one at a time, in call order', async () => {
    const spotifyPlaylistId = randomId();
    const firstGate = deferred();
    const events: string[] = [];

    const first = withPlaylistLock(spotifyPlaylistId, async () => {
      events.push('first started');
      await firstGate.promise;
      events.push('first finished');
    });
    const second = withPlaylistLock(spotifyPlaylistId, async () => {
      events.push('second started');
    });
    await flushPromises();
    firstGate.resolve();
    await Promise.all([first, second]);

    expect(events).toEqual(['first started', 'first finished', 'second started']);
  });

  it('runs work for different playlists concurrently', async () => {
    const firstGate = deferred();
    const events: string[] = [];

    const first = withPlaylistLock(randomId(), async () => {
      events.push('first started');
      await firstGate.promise;
      events.push('first finished');
    });
    const second = withPlaylistLock(randomId(), async () => {
      events.push('second started');
    });
    await second;
    firstGate.resolve();
    await first;

    expect(events).toEqual(['first started', 'second started', 'first finished']);
  });

  it('runs the next work after a rejected one and passes the rejection to its caller', async () => {
    const spotifyPlaylistId = randomId();
    const failure = new Error(`failed-${Math.random()}`);
    const expectedResult = Math.random();

    const rejected = withPlaylistLock(spotifyPlaylistId, async () => {
      throw failure;
    });
    const next = withPlaylistLock(spotifyPlaylistId, async () => expectedResult);

    await expect(rejected).rejects.toBe(failure);
    await expect(next).resolves.toBe(expectedResult);
  });

  it('removes a playlist from the lock map once its work has drained', async () => {
    const spotifyPlaylistId = randomId();

    await withPlaylistLock(spotifyPlaylistId, async () => undefined);
    await withPlaylistLock(spotifyPlaylistId, async () => {
      throw new Error('failed');
    }).catch(() => undefined);
    await flushPromises();

    expect(lockMap().has(spotifyPlaylistId)).toBe(false);
  });
});
