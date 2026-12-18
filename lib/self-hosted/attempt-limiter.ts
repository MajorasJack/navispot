export const ACCESS_CODE_MAX_FAILURES = 10;
export const ACCESS_CODE_WINDOW_MS = 15 * 60_000;

export interface AttemptLimiterOptions {
  maxFailures: number;
  windowMs: number;
  now?: () => number;
}

export interface AttemptLimiter {
  isLocked(key: string): boolean;
  recordFailure(key: string): void;
  reset(key: string): void;
  millisecondsUntilUnlock(key: string): number;
}

/**
 * Creates an in-memory limiter that locks a key once it has `maxFailures` failures within a sliding
 * window of `windowMs`. A locked key unlocks when the window has passed since its oldest counted failure.
 */
export const createAttemptLimiter = ({ maxFailures, windowMs, now = Date.now }: AttemptLimiterOptions): AttemptLimiter => {
  const failuresByKey = new Map<string, number[]>();

  const recentFailures = (key: string): number[] => {
    const windowStart = now() - windowMs;
    const failures = (failuresByKey.get(key) ?? []).filter((failedAt) => failedAt > windowStart).slice(-maxFailures);

    if (failures.length === 0) failuresByKey.delete(key);
    else failuresByKey.set(key, failures);

    return failures;
  };

  const millisecondsUntilUnlock = (key: string): number => {
    const failures = recentFailures(key);
    return failures.length < maxFailures ? 0 : failures[0] + windowMs - now();
  };

  return {
    isLocked: (key) => millisecondsUntilUnlock(key) > 0,
    recordFailure: (key) => {
      failuresByKey.set(key, [...recentFailures(key), now()]);
    },
    reset: (key) => {
      failuresByKey.delete(key);
    },
    millisecondsUntilUnlock,
  };
};
