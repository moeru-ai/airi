interface PendingSummary {
  start: () => void
  cancel: (reason: Error) => void
}

/** Scheduling is local to one Stage runtime. It does not preempt work at the provider. */
export function createCompactPriority({ quietMs = 60, waitMs = 120_000, runMs = 120_000 } = {}) {
  let foreground = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: PendingSummary | undefined
  const pending = new Set<PendingSummary>()

  function stopTimer() {
    clearTimeout(timer)
    timer = undefined
  }

  function schedule() {
    if (foreground || active || timer !== undefined || !pending.size)
      return

    timer = setTimeout(() => {
      timer = undefined
      if (foreground || active)
        return

      const next = pending.values().next().value
      if (next) {
        pending.delete(next)
        active = next
        next.start()
      }
    }, quietMs)
  }

  function beginForeground() {
    foreground++
    stopTimer()
    active?.cancel(new Error('Background Compact yielded to a foreground request'))
    let released = false
    return () => {
      if (released)
        return
      released = true
      foreground--
      schedule()
    }
  }

  async function withForeground<T>(operation: () => Promise<T>) {
    const release = beginForeground()
    try {
      return await operation()
    }
    finally {
      release()
    }
  }

  function summarize<T>(operation: (signal: AbortSignal) => Promise<T>, parent: AbortSignal) {
    parent.throwIfAborted()
    const controller = new AbortController()
    const signal = AbortSignal.any([parent, controller.signal])
    const result = Promise.withResolvers<T>()
    let deadline: ReturnType<typeof setTimeout>
    const item: PendingSummary = {
      start() {
        clearTimeout(deadline)
        deadline = setTimeout(() => item.cancel(new Error('Background Compact reached its run limit')), runMs)
        void Promise.resolve().then(() => {
          signal.throwIfAborted()
          return operation(signal)
        }).then((value) => {
          if (!signal.aborted)
            result.resolve(value)
        }, result.reject).finally(() => {
          clearTimeout(deadline)
          signal.removeEventListener('abort', abort)
          // Keep the slot until the local transport settles even if it ignores abort.
          if (active === item)
            active = undefined
          schedule()
        })
      },
      cancel(reason) {
        controller.abort(reason)
      },
    }

    function abort() {
      clearTimeout(deadline)
      pending.delete(item)
      result.reject(signal.reason)
      schedule()
    }
    signal.addEventListener('abort', abort, { once: true })
    deadline = setTimeout(() => item.cancel(new Error('Background Compact waited too long for foreground traffic')), waitMs)
    pending.add(item)
    schedule()
    return result.promise
  }

  function reset() {
    stopTimer()
    const reason = new Error('Background Compact scheduling reset')
    for (const item of pending)
      item.cancel(reason)
    active?.cancel(reason)
    stopTimer()
    // Outstanding foreground work still owns its lease until its scope settles.
  }

  return { beginForeground, withForeground, summarize, reset }
}
