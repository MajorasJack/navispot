/**
 * Converts a date, or a string the Date constructor understands, to the store's timestamp format:
 * ISO 8601 in UTC with millisecond precision. Throws a RangeError for an unparseable string.
 */
export const toStoreTimestamp = (value: Date | string): string => new Date(value).toISOString();

/**
 * Returns the current time in the store's timestamp format.
 */
export const nowTimestamp = (): string => toStoreTimestamp(new Date());

/**
 * Returns the time `durationMs` milliseconds after `now`, in the store's timestamp format.
 */
export const after = (now: string, durationMs: number): string => toStoreTimestamp(new Date(Date.parse(now) + durationMs));
