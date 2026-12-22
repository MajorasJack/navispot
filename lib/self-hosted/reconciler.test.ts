// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReconciler, type Reconciler } from './reconciler';

const INTERVAL_MS = 1_000;

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

const createDeferred = (): Deferred => {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
};

describe('createReconciler', () => {
  let reconciler: Reconciler | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    const stopping = reconciler?.stop();
    await vi.runOnlyPendingTimersAsync();
    await stopping;
    reconciler = null;
    vi.useRealTimers();
  });

  it('runs a tick after each interval', async () => {
    const runTick = vi.fn(async (): Promise<void> => undefined);
    reconciler = createReconciler({ intervalMs: INTERVAL_MS, runTick, onError: vi.fn() });

    reconciler.start();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 3);

    expect(runTick).toHaveBeenCalledTimes(3);
  });

  it('never runs two ticks at once', async () => {
    let runningTicks = 0;
    let mostConcurrentTicks = 0;
    const runTick = vi.fn(async (): Promise<void> => {
      runningTicks += 1;
      mostConcurrentTicks = Math.max(mostConcurrentTicks, runningTicks);
      await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS * 2.5));
      runningTicks -= 1;
    });
    reconciler = createReconciler({ intervalMs: INTERVAL_MS, runTick, onError: vi.fn() });

    reconciler.start();
    reconciler.wake();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 10);

    expect(mostConcurrentTicks).toBe(1);
  });

  it('wake runs a tick immediately', async () => {
    const runTick = vi.fn(async (): Promise<void> => undefined);
    reconciler = createReconciler({ intervalMs: INTERVAL_MS, runTick, onError: vi.fn() });

    reconciler.start();
    reconciler.wake();

    expect(runTick).toHaveBeenCalledTimes(1);
  });

  it('wake during a tick runs exactly one more tick afterwards', async () => {
    const firstTick = createDeferred();
    const runTick = vi
      .fn(async (): Promise<void> => undefined)
      .mockImplementationOnce(() => firstTick.promise);
    reconciler = createReconciler({ intervalMs: INTERVAL_MS * 100, runTick, onError: vi.fn() });

    reconciler.start();
    reconciler.wake();
    reconciler.wake();
    reconciler.wake();
    firstTick.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(runTick).toHaveBeenCalledTimes(2);
  });

  it('does not lose a wake that arrives while a tick is finishing', async () => {
    const callCounts: number[] = [];
    for (const microtaskDelay of [0, 1, 2, 3, 4, 5, 6]) {
      const firstTick = createDeferred();
      const runTick = vi
        .fn(async (): Promise<void> => undefined)
        .mockImplementationOnce(() => firstTick.promise);
      const delayedReconciler = createReconciler({ intervalMs: INTERVAL_MS * 100, runTick, onError: vi.fn() });
      delayedReconciler.start();
      delayedReconciler.wake();

      firstTick.resolve();
      for (let step = 0; step < microtaskDelay; step += 1) await Promise.resolve();
      delayedReconciler.wake();
      await vi.advanceTimersByTimeAsync(0);
      await delayedReconciler.stop();

      callCounts.push(runTick.mock.calls.length);
    }

    expect(callCounts).toEqual([2, 2, 2, 2, 2, 2, 2]);
  });

  it('keeps ticking after a tick throws and reports the error', async () => {
    const tickError = new Error(fakeMessage());
    const runTick = vi
      .fn(async (): Promise<void> => undefined)
      .mockRejectedValueOnce(tickError);
    const onError = vi.fn();
    reconciler = createReconciler({ intervalMs: INTERVAL_MS, runTick, onError });

    reconciler.start();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);

    expect(onError).toHaveBeenCalledWith(tickError);
    expect(runTick).toHaveBeenCalledTimes(2);
  });

  it('keeps ticking after a tick throws synchronously', async () => {
    const tickError = new Error(fakeMessage());
    const runTick = vi
      .fn(async (): Promise<void> => undefined)
      .mockImplementationOnce((): Promise<void> => {
        throw tickError;
      });
    const onError = vi.fn();
    reconciler = createReconciler({ intervalMs: INTERVAL_MS, runTick, onError });

    reconciler.start();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);

    expect(onError).toHaveBeenCalledWith(tickError);
    expect(runTick).toHaveBeenCalledTimes(2);
  });

  it('keeps ticking when onError throws', async () => {
    const runTick = vi
      .fn(async (): Promise<void> => undefined)
      .mockRejectedValueOnce(new Error(fakeMessage()));
    const onError = vi.fn((): void => {
      throw new Error(fakeMessage());
    });
    reconciler = createReconciler({ intervalMs: INTERVAL_MS, runTick, onError });

    reconciler.start();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS * 2);

    expect(runTick).toHaveBeenCalledTimes(2);
  });

  it('stop aborts the signal and waits for the running tick', async () => {
    const tickFinished = createDeferred();
    let receivedSignal: AbortSignal | null = null;
    let tickSettled = false;
    const runTick = vi.fn(async (signal: AbortSignal): Promise<void> => {
      receivedSignal = signal;
      await tickFinished.promise;
      tickSettled = true;
    });
    reconciler = createReconciler({ intervalMs: INTERVAL_MS, runTick, onError: vi.fn() });
    reconciler.start();
    reconciler.wake();

    const stopping = reconciler.stop();
    const abortedBeforeSettling = (receivedSignal as AbortSignal | null)?.aborted;
    tickFinished.resolve();
    await stopping;

    expect({ abortedBeforeSettling, tickSettled }).toEqual({ abortedBeforeSettling: true, tickSettled: true });
  });
});

const fakeMessage = (): string => `tick failed ${Math.random().toString(36).slice(2)}`;
