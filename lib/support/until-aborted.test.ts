import { describe, expect, it } from 'vitest'
import { untilAborted } from './until-aborted'

describe('untilAborted', () => {
  it('answers with the pending value when the signal does not abort', async () => {
    const value = Math.random().toString(36)

    await expect(untilAborted(Promise.resolve(value), new AbortController().signal)).resolves.toBe(value)
  })

  it('rejects with the pending failure when the signal does not abort', async () => {
    const failure = new Error(Math.random().toString(36))

    await expect(untilAborted(Promise.reject(failure), new AbortController().signal)).rejects.toBe(failure)
  })

  it('rejects with the reason as soon as the signal aborts', async () => {
    const controller = new AbortController()
    const reason = new Error(Math.random().toString(36))

    const waiting = untilAborted(new Promise(() => undefined), controller.signal)
    controller.abort(reason)

    await expect(waiting).rejects.toBe(reason)
  })

  it('rejects at once for a signal that has already aborted', async () => {
    const reason = new Error(Math.random().toString(36))

    await expect(untilAborted(new Promise(() => undefined), AbortSignal.abort(reason))).rejects.toBe(reason)
  })

  it('answers with the pending value when there is no signal', async () => {
    const value = Math.random().toString(36)

    await expect(untilAborted(Promise.resolve(value))).resolves.toBe(value)
  })
})
