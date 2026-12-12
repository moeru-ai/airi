import { describe, expect, it, vi } from 'vitest'

import { TranscriptionProviderHolder } from './transcription-provider-holder'

function createProviders() {
  const created: Array<{ name: string, dispose: ReturnType<typeof vi.fn> }> = []
  const create = (name: string) => () => {
    const provider = { name, dispose: vi.fn(async () => {}) }
    created.push(provider)
    return provider
  }
  return { created, create }
}

describe('transcriptionProviderHolder', () => {
  it('gives each request its own instance outside a hold, and disposes it on release', async () => {
    const holder = new TranscriptionProviderHolder<{ name: string, dispose: () => Promise<void> }>()
    const { created, create } = createProviders()

    const first = await holder.acquire('settings', create('first'))
    const second = await holder.acquire('settings', create('second'))
    expect(first.provider).not.toBe(second.provider)

    await first.release()
    expect(created[0].dispose).toHaveBeenCalledOnce()
    expect(created[1].dispose).not.toHaveBeenCalled()
  })

  it('shares one instance during a hold, and disposes it after the hold and the last request end', async () => {
    const holder = new TranscriptionProviderHolder<{ name: string, dispose: () => Promise<void> }>()
    const { created, create } = createProviders()
    const release = holder.hold()

    const first = await holder.acquire('settings', create('first'))
    await first.release()
    const second = await holder.acquire('settings', create('second'))
    expect(second.provider).toBe(first.provider)
    expect(created).toHaveLength(1)
    expect(created[0].dispose).not.toHaveBeenCalled()

    release()
    expect(second.retired).toBe(true)
    expect(created[0].dispose).not.toHaveBeenCalled()
    await second.release()
    expect(created[0].dispose).toHaveBeenCalledOnce()
  })

  it('retires the held instance when the settings change, and ends it after its last request', async () => {
    const holder = new TranscriptionProviderHolder<{ name: string, dispose: () => Promise<void> }>()
    const { created, create } = createProviders()
    holder.hold()

    const old = await holder.acquire('old settings', create('old'))
    const current = await holder.acquire('new settings', create('new'))
    expect(current.provider).not.toBe(old.provider)
    expect(old.retired).toBe(true)
    expect(current.retired).toBe(false)
    expect(created[0].dispose).not.toHaveBeenCalled()

    await old.release()
    expect(created[0].dispose).toHaveBeenCalledOnce()
    expect(created[1].dispose).not.toHaveBeenCalled()
  })

  it('does not keep a failed creation, so the next request tries again', async () => {
    const holder = new TranscriptionProviderHolder<{ name: string, dispose: () => Promise<void> }>()
    const { created, create } = createProviders()
    holder.hold()

    await expect(holder.acquire('settings', () => {
      throw new Error('Model is missing')
    })).rejects.toThrow('Model is missing')
    const retry = await holder.acquire('settings', create('retry'))
    expect(retry.provider).toBe(created[0])
  })

  it('disposes an unused held instance at once when it retires', async () => {
    const holder = new TranscriptionProviderHolder<{ name: string, dispose: () => Promise<void> }>()
    const { created, create } = createProviders()
    const release = holder.hold()

    await (await holder.acquire('settings', create('first'))).release()
    release()
    await expect.poll(() => created[0].dispose.mock.calls.length).toBe(1)
  })
})
