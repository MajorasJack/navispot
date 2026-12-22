/**
 * Tells whether an error is an abort, such as the one `fetch` throws when its signal is aborted.
 */
export const isAbortError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError';
