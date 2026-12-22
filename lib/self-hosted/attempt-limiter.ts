export const ACCESS_CODE_MAX_FAILURES = 10;
export const ACCESS_CODE_WINDOW_MS = 15 * 60_000;
export const ACCESS_CODE_MAX_TRACKED_CLIENTS = 1_000;

export interface AttemptLimiterOptions {
  maxFailures: number;
  windowMs: number;
  maxTrackedKeys?: number;
  now?: () => number;
}

export interface AttemptLimiter {
  isLocked(key: string): boolean;
  recordFailure(key: string): void;
  reset(key: string): void;
  millisecondsUntilUnlock(key: string): number;
  trackedClientCount(): number;
}

/**
 * Creates an in-memory limiter that locks a key once it has `maxFailures` failures within a sliding
 * window of `windowMs`. A locked key unlocks when the window has passed since its oldest counted failure.
 * Once more than `maxTrackedKeys` keys are tracked, recording a failure sweeps keys whose failures have all
 * expired, so memory stays bounded when keys rotate.
 */
export const createAttemptLimiter = ({
  maxFailures,
  windowMs,
  maxTrackedKeys = ACCESS_CODE_MAX_TRACKED_CLIENTS,
  now = Date.now,
}: AttemptLimiterOptions): AttemptLimiter => {
  const failuresByKey = new Map<string, number[]>();

  const recentFailures = (key: string): number[] => {
    const windowStart = now() - windowMs;
    const failures = (failuresByKey.get(key) ?? []).filter((failedAt) => failedAt > windowStart).slice(-maxFailures);

    if (failures.length === 0) failuresByKey.delete(key);
    else failuresByKey.set(key, failures);

    return failures;
  };

  const sweepExpiredKeys = (): void => {
    if (failuresByKey.size <= maxTrackedKeys) return;
    [...failuresByKey.keys()].forEach(recentFailures);
  };

  const millisecondsUntilUnlock = (key: string): number => {
    const failures = recentFailures(key);
    return failures.length < maxFailures ? 0 : failures[0] + windowMs - now();
  };

  return {
    isLocked: (key) => millisecondsUntilUnlock(key) > 0,
    recordFailure: (key) => {
      sweepExpiredKeys();
      failuresByKey.set(key, [...recentFailures(key), now()]);
    },
    reset: (key) => {
      failuresByKey.delete(key);
    },
    millisecondsUntilUnlock,
    trackedClientCount: () => failuresByKey.size,
  };
};
