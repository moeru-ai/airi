import { afterEach, describe, expect, it, vi } from 'vitest'

import { useSpeechProviderConfigPatchQueue } from './speech-provider-config-patch'

function createDeferred() {
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('useSpeechProviderConfigPatchQueue', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  // https://github.com/moeru-ai/airi/pull/3973#discussion_r5105066060
  //
  // ROOT CAUSE:
  //
  // Credential inputs wait 1 second before writing to the store, so the parent
  // page kept showing the old passed-check alert during typing.
  //
  // We fixed this by exposing `hasPendingConfigUpdate` from the patch queue.
  it('marks edits pending before the debounced save and clears them once persisted', async () => {
    vi.useFakeTimers()
    const persistGate = createDeferred()
    const persisted: Array<Record<string, unknown>> = []
    const onAfterPersist = vi.fn()
    const onAfterDrain = vi.fn(async () => {})
    const onError = vi.fn()

    const queue = useSpeechProviderConfigPatchQueue({
      debounceMs: 1000,
      persistPatch: async (patch) => {
        persisted.push(patch)
        await persistGate.promise
      },
      onAfterPersist,
      onAfterDrain,
      onError,
    })

    expect(queue.hasPendingConfigUpdate.value).toBe(false)

    void queue.schedulePatch({ apiKey: 'key-being-typed' })
    expect(queue.hasPendingConfigUpdate.value).toBe(true)
    expect(queue.hasUnsavedField('apiKey')).toBe(true)
    expect(persisted).toEqual([])

    const savePromise = queue.schedulePatch({ baseUrl: 'https://proxy.example.com' })
    expect(queue.hasUnsavedField('baseUrl')).toBe(true)

    await vi.advanceTimersByTimeAsync(1000)
    expect(persisted).toEqual([{ apiKey: 'key-being-typed', baseUrl: 'https://proxy.example.com' }])
    expect(queue.hasPendingConfigUpdate.value).toBe(true)
    expect(queue.hasUnsavedField('apiKey')).toBe(true)

    persistGate.resolve()
    await savePromise

    expect(queue.hasPendingConfigUpdate.value).toBe(false)
    expect(queue.hasUnsavedField('apiKey')).toBe(false)
    expect(onAfterPersist).toHaveBeenCalledOnce()
    expect(onAfterDrain).toHaveBeenCalledOnce()
    expect(onError).not.toHaveBeenCalled()
  })

  it('keeps the pending state and preserves newer edits when a persist fails', async () => {
    vi.useFakeTimers()
    const firstPersist = createDeferred()
    const onError = vi.fn()
    let calls = 0
    const persisted: Array<Record<string, unknown>> = []

    const queue = useSpeechProviderConfigPatchQueue({
      debounceMs: 1000,
      persistPatch: async (patch) => {
        calls++
        persisted.push(patch)
        if (calls === 1)
          await firstPersist.promise
      },
      onAfterPersist: vi.fn(),
      onAfterDrain: vi.fn(async () => {}),
      onError,
    })

    const firstSave = queue.schedulePatch({ apiKey: 'first-key', baseUrl: 'https://first.example.com' })
    await vi.advanceTimersByTimeAsync(1000)

    const retrySave = queue.schedulePatch({ apiKey: 'newer-key' })
    firstPersist.reject(new Error('save failed'))
    await firstSave

    expect(onError).toHaveBeenCalledOnce()
    expect(queue.hasPendingConfigUpdate.value).toBe(true)
    expect(queue.hasUnsavedField('apiKey')).toBe(true)
    expect(queue.hasUnsavedField('baseUrl')).toBe(true)

    await vi.advanceTimersByTimeAsync(1000)
    await retrySave

    expect(persisted[1]).toEqual({ apiKey: 'newer-key', baseUrl: 'https://first.example.com' })
    expect(queue.hasPendingConfigUpdate.value).toBe(false)
  })
})
