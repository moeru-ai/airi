interface Pending {
  start: () => void
  cancel: (reason: Error) => void
}

/**
 * A renderer-local generation gate. Background Compact never gets a new transport before
 * active foreground streams settle. Revoking a background transport is only best effort.
 */
export function createCompactPriority({ quietMs = 60, waitMs = 120_000, runMs = 120_000 } = {}) {
  let foreground = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let active: Pending | undefined
  const pending = new Set<Pending>()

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

  function summarize<T>(operation: (signal: AbortSignal) => Promise<T>, parent: AbortSignal) {
    parent.throwIfAborted()
    const controller = new AbortController()
    const signal = AbortSignal.any([parent, controller.signal])
    const result = Promise.withResolvers<T>()
    let deadline: ReturnType<typeof setTimeout>
    const item: Pending = {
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
          // An abort-ignoring transport still owns the background slot until it settles.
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
  }

  return { beginForeground, summarize, reset }
}
