// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  ACCESS_CODE_MAX_FAILURES,
  ACCESS_CODE_MAX_TRACKED_CLIENTS,
  ACCESS_CODE_WINDOW_MS,
  createAttemptLimiter,
} from './attempt-limiter';

const createClock = (): { now: () => number; advance: (milliseconds: number) => void } => {
  let currentTime = Date.UTC(2026, 11, 18, 9, 0);
  return {
    now: () => currentTime,
    advance: (milliseconds) => {
      currentTime += milliseconds;
    },
  };
};

const createLimiter = (clock = createClock()) =>
  createAttemptLimiter({ maxFailures: ACCESS_CODE_MAX_FAILURES, windowMs: ACCESS_CODE_WINDOW_MS, now: clock.now });

const recordFailures = (limiter: ReturnType<typeof createLimiter>, key: string, count: number): void =>
  Array.from({ length: count }).forEach(() => limiter.recordFailure(key));

describe('createAttemptLimiter', () => {
  it('uses ten failures within fifteen minutes for the access code', () => {
    expect(ACCESS_CODE_MAX_FAILURES).toBe(10);
    expect(ACCESS_CODE_WINDOW_MS).toBe(15 * 60_000);
  });

  it('tracks at most one thousand clients before sweeping', () => {
    expect(ACCESS_CODE_MAX_TRACKED_CLIENTS).toBe(1_000);
  });

  it('sweeps clients whose failures have expired once more than the cap are tracked', () => {
    const clock = createClock();
    const limiter = createLimiter(clock);
    Array.from({ length: ACCESS_CODE_MAX_TRACKED_CLIENTS + 1 }).forEach((_, index) =>
      limiter.recordFailure(`expired-client-${index}`),
    );
    clock.advance(ACCESS_CODE_WINDOW_MS);

    limiter.recordFailure('new-client');

    expect(limiter.trackedClientCount()).toBeLessThanOrEqual(ACCESS_CODE_MAX_TRACKED_CLIENTS);
  });

  it('keeps clients with recent failures when sweeping', () => {
    const clock = createClock();
    const limiter = createLimiter(clock);
    recordFailures(limiter, 'locked-client', 10);
    Array.from({ length: ACCESS_CODE_MAX_TRACKED_CLIENTS + 1 }).forEach((_, index) =>
      limiter.recordFailure(`client-${index}`),
    );

    limiter.recordFailure('new-client');

    expect(limiter.isLocked('locked-client')).toBe(true);
  });

  it('locks a key after ten failures within the window', () => {
    const clock = createClock();
    const limiter = createLimiter(clock);

    Array.from({ length: 10 }).forEach(() => {
      limiter.recordFailure('client');
      clock.advance(60_000);
    });

    expect(limiter.isLocked('client')).toBe(true);
  });

  it('does not lock a key after nine failures', () => {
    const limiter = createLimiter();

    recordFailures(limiter, 'client', 9);

    expect(limiter.isLocked('client')).toBe(false);
  });

  it('unlocks once the window has passed since the oldest counted failure', () => {
    const clock = createClock();
    const limiter = createLimiter(clock);
    limiter.recordFailure('client');
    clock.advance(5 * 60_000);
    recordFailures(limiter, 'client', 9);

    clock.advance(10 * 60_000 - 1);
    const lockedJustBefore = limiter.isLocked('client');
    clock.advance(1);

    expect(lockedJustBefore).toBe(true);
    expect(limiter.isLocked('client')).toBe(false);
  });

  it('clears a key on reset', () => {
    const limiter = createLimiter();
    recordFailures(limiter, 'client', 10);

    limiter.reset('client');

    expect(limiter.isLocked('client')).toBe(false);
  });

  it('keeps keys independent', () => {
    const limiter = createLimiter();

    recordFailures(limiter, 'first-client', 10);

    expect(limiter.isLocked('first-client')).toBe(true);
    expect(limiter.isLocked('second-client')).toBe(false);
  });
});
