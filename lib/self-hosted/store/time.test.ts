// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { nowTimestamp, toStoreTimestamp } from './time';

describe('toStoreTimestamp', () => {
  it('formats a date as ISO UTC with milliseconds', () => {
    expect(toStoreTimestamp(new Date(Date.UTC(2026, 11, 18, 9, 30)))).toBe('2026-12-18T09:30:00.000Z');
  });

  it('truncates sub-millisecond precision', () => {
    expect(toStoreTimestamp('2026-12-17T22:07:20.717870999Z')).toBe('2026-12-17T22:07:20.717Z');
  });

  it('converts an offset timestamp to UTC', () => {
    expect(toStoreTimestamp('2026-12-17T23:07:20+01:00')).toBe('2026-12-17T22:07:20.000Z');
  });

  it('throws a RangeError for an unparseable string', () => {
    expect(() => toStoreTimestamp('not a date')).toThrow(RangeError);
  });
});

describe('nowTimestamp', () => {
  it('returns the current time in the store format', () => {
    const before = Date.now();

    const timestamp = nowTimestamp();

    expect(timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(timestamp)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(timestamp)).toBeLessThanOrEqual(Date.now());
  });
});
