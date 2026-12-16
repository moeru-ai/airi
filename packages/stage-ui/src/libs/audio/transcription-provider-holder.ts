/** One provider instance for one transcription request. */
export interface TranscriptionProviderLease<TProvider> {
  readonly provider: TProvider
  /** True when the instance retired before the request ends, for example because the settings changed. */
  readonly retired: boolean
  /** Ends the request. A request outside a hold disposes its instance. A retired held instance ends after its last request. */
  release: () => Promise<void>
}

interface HeldProvider<TProvider> {
  key: string
  instance: Promise<TProvider>
  users: number
  retired: boolean
}

async function disposeProvider(provider: object) {
  if ('dispose' in provider && typeof provider.dispose === 'function')
    await provider.dispose()
}

/**
 * Owns the lifetime of transcription provider instances.
 *
 * While a caller holds transcription, for example during a voice call, requests with the same settings share one instance.
 * So a provider that loads a local model, for example Sherpaw, loads it once and not for each request.
 * Outside a hold, each request creates and disposes its own instance.
 */
export class TranscriptionProviderHolder<TProvider extends object> {
  private holds = 0
  private held: HeldProvider<TProvider> | undefined

  /**
   * Gives an instance to one request. `key` names the settings of `create`.
   * During a hold, a new key retires the earlier instance.
   */
  async acquire(key: string, create: () => TProvider | Promise<TProvider>): Promise<TranscriptionProviderLease<TProvider>> {
    if (!this.holds) {
      const provider = await create()
      return { provider, retired: false, release: () => disposeProvider(provider) }
    }

    const entry = this.heldFor(key, create)
    entry.users += 1
    let provider: TProvider
    try {
      provider = await entry.instance
    }
    catch (error) {
      entry.users -= 1
      throw error
    }
    return {
      provider,
      get retired() {
        return entry.retired
      },
      release: async () => {
        entry.users -= 1
        if (entry.retired && !entry.users)
          await disposeProvider(provider)
      },
    }
  }

  /** Shares instances until the returned function runs. When the last hold ends, the held instance retires. */
  hold(): () => void {
    this.holds += 1
    let released = false
    return () => {
      if (released)
        return
      released = true
      this.holds -= 1
      if (!this.holds)
        this.retire()
    }
  }

  /** Stops sharing the held instance. It ends when its last request ends. */
  retire() {
    const previous = this.held
    this.held = undefined
    if (!previous)
      return
    previous.retired = true
    if (!previous.users)
      void previous.instance.then(disposeProvider, () => {}).catch(error => console.error('Failed to dispose transcription provider', error))
  }

  private heldFor(key: string, create: () => TProvider | Promise<TProvider>) {
    if (this.held?.key === key)
      return this.held

    this.retire()
    const instance = Promise.resolve().then(create)
    const entry: HeldProvider<TProvider> = { key, instance, users: 0, retired: false }
    this.held = entry
    // A failed creation is not kept, so the next request tries again.
    instance.catch(() => {
      if (this.held === entry)
        this.held = undefined
    })
    return entry
  }
}
