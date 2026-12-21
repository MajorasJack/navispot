/**
 * Waits for `pending`, but rejects with the signal's reason as soon as `signal` aborts, without ending the
 * pending work itself, so other callers waiting for the same work are not affected.
 */
export const untilAborted = <Value>(pending: Promise<Value>, signal?: AbortSignal): Promise<Value> => {
  if (!signal) return pending
  if (signal.aborted) return Promise.reject(signal.reason)

  return new Promise<Value>((resolve, reject) => {
    const abort = (): void => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}
