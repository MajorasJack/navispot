export const RECONCILER_INTERVAL_MS = 30_000;

export interface Reconciler {
  start(): void;
  wake(): void;
  stop(): Promise<void>;
}

export interface ReconcilerOptions {
  intervalMs: number;
  runTick: (signal: AbortSignal) => Promise<void>;
  onError: (error: unknown) => void;
}

/**
 * Creates a loop that runs `runTick` every `intervalMs`, never overlapping ticks.
 *
 * `wake()` runs a tick now, or exactly one more as soon as the running tick finishes.
 * A failing tick is passed to `onError` and the loop carries on. `stop()` aborts the
 * tick's signal, clears the timer and resolves once the running tick has settled.
 */
export const createReconciler = ({ intervalMs, runTick, onError }: ReconcilerOptions): Reconciler => {
  let abortController: AbortController | null = null;
  let intervalTimer: ReturnType<typeof setInterval> | null = null;
  let runningTicks: Promise<void> | null = null;
  let wakeRequested = false;

  const reportError = (error: unknown): void => {
    try {
      onError(error);
    } catch {
      return;
    }
  };

  const runTicks = async (signal: AbortSignal): Promise<void> => {
    do {
      wakeRequested = false;
      try {
        await runTick(signal);
      } catch (error) {
        if (!signal.aborted) reportError(error);
      }
    } while (wakeRequested && !signal.aborted);
  };

  const beginTicks = (signal: AbortSignal): void => {
    const ticks: Promise<void> = runTicks(signal)
      .catch(() => undefined)
      .finally(() => {
        if (runningTicks !== ticks) return;
        runningTicks = null;
        if (wakeRequested && !signal.aborted) beginTicks(signal);
      });
    runningTicks = ticks;
  };

  const onInterval = (): void => {
    if (abortController && !runningTicks) beginTicks(abortController.signal);
  };

  return {
    start: (): void => {
      if (abortController) return;
      abortController = new AbortController();
      intervalTimer = setInterval(onInterval, intervalMs);
      if (typeof intervalTimer === 'object') intervalTimer.unref();
    },
    wake: (): void => {
      if (!abortController) return;
      if (runningTicks) {
        wakeRequested = true;
        return;
      }
      beginTicks(abortController.signal);
    },
    stop: async (): Promise<void> => {
      abortController?.abort();
      abortController = null;
      if (intervalTimer) clearInterval(intervalTimer);
      intervalTimer = null;
      wakeRequested = false;
      await runningTicks;
    },
  };
};
