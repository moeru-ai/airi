import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fetchWithResponseTimeout } from './request-timeout'

type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

/** A fetch that answers only when its signal aborts, like a server that never sends headers. */
function stalledFetch(): Fetcher {
  return async (_input, init) => await new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
  })
}

describe('fetchWithResponseTimeout', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('rejects with a TimeoutError when the headers do not arrive in time', async () => {
    const pending = fetchWithResponseTimeout(stalledFetch(), 'https://example.com/api', undefined, 1_000)
    const assertion = expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })

    await vi.advanceTimersByTimeAsync(1_000)

    await assertion
  })

  it('does not limit the body after the headers arrive', async () => {
    let signal: AbortSignal | undefined
    const fetcher = vi.fn<Fetcher>(async (_input, init) => {
      signal = init?.signal ?? undefined
      return new Response('streamed')
    })

    await fetchWithResponseTimeout(fetcher, 'https://example.com/api', undefined, 1_000)
    await vi.advanceTimersByTimeAsync(5_000)

    expect(signal?.aborted).toBe(false)
  })

  it('keeps the cancel signal of the caller', async () => {
    const controller = new AbortController()
    const pending = fetchWithResponseTimeout(stalledFetch(), 'https://example.com/api', { signal: controller.signal }, 60_000)
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' })

    controller.abort()

    await assertion
  })

  it('keeps the cancel signal of a Request input', async () => {
    const controller = new AbortController()
    const request = new Request('https://example.com/api', { signal: controller.signal })
    const pending = fetchWithResponseTimeout(stalledFetch(), request, undefined, 60_000)
    const assertion = expect(pending).rejects.toMatchObject({ name: 'AbortError' })

    controller.abort()

    await assertion
  })

  it('waits without a limit when the timeout is null', async () => {
    const fetcher = vi.fn<Fetcher>(async () => new Response('ok'))

    await fetchWithResponseTimeout(fetcher, 'https://example.com/api', { method: 'POST' }, null)

    expect(fetcher).toHaveBeenCalledWith('https://example.com/api', { method: 'POST' })
  })

  it('starts the deadline when startAfter settles', async () => {
    let endUpload: () => void = () => {}
    const uploadEnded = new Promise<void>(resolve => endUpload = resolve)
    let settled = false
    const pending = fetchWithResponseTimeout(stalledFetch(), 'https://example.com/api', undefined, 1_000, { startAfter: uploadEnded })
    void pending.catch(() => {}).finally(() => settled = true)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(settled).toBe(false)

    endUpload()
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
  })
})
