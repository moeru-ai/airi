import type {
  PlaybackEndEvent,
  PlaybackInterruptEvent,
  PlaybackItem,
  PlaybackRejectEvent,
  PlaybackStartEvent,
} from '../types'

import { errorMessageFrom } from '@moeru/std'

export type OverflowPolicy = 'queue' | 'reject' | 'steal-oldest' | 'steal-lowest-priority'

export type OwnerOverflowPolicy = 'reject' | 'steal-oldest'

interface ActivePlayback<TAudio> {
  item: PlaybackItem<TAudio>
  controller: AbortController
  startedAt: number
}

interface WaitingPlayback<TAudio> {
  item: PlaybackItem<TAudio>
  enqueuedAt: number
}

type Listener<T> = (event: T) => void

export interface PlaybackManagerOptions<TAudio> {
  play: (
    item: PlaybackItem<TAudio>,
    signal: AbortSignal,
  ) => Promise<void>

  maxVoices?: number
  maxVoicesPerOwner?: number
  overflowPolicy?: OverflowPolicy
  ownerOverflowPolicy?: OwnerOverflowPolicy
}

/**
 * Schedules playback under global and per-owner voice limits.
 * Owner overflow takes precedence when both limits apply. Targeted stops remove
 * matching active and queued items, then resume eligible items from other targets.
 * Every scheduled item ends, is interrupted, or is rejected, so a caller that waits for one always settles.
 * Item IDs are unique only while active or queued; completed IDs can be reused.
 */
export function createPlaybackManager<TAudio>(
  options: PlaybackManagerOptions<TAudio>,
) {
  const maxVoices = Math.max(1, options.maxVoices ?? 1)
  const maxVoicesPerOwner = options.maxVoicesPerOwner != null
    ? Math.max(1, options.maxVoicesPerOwner)
    : undefined
  const overflowPolicy = options.overflowPolicy ?? 'queue'
  const ownerOverflowPolicy = options.ownerOverflowPolicy ?? 'steal-oldest'
  const active = new Map<string, ActivePlayback<TAudio>>()
  const waiting: WaitingPlayback<TAudio>[] = []
  const listeners = {
    start: new Set<Listener<PlaybackStartEvent<TAudio>>>(),
    end: new Set<Listener<PlaybackEndEvent<TAudio>>>(),
    interrupt: new Set<Listener<PlaybackInterruptEvent<TAudio>>>(),
    reject: new Set<Listener<PlaybackRejectEvent<TAudio>>>(),
  }

  function subscribe<T>(bucket: Set<Listener<T>>, listener: Listener<T>) {
    bucket.add(listener)

    return () => {
      bucket.delete(listener)
    }
  }

  function emit<T>(bucket: Set<Listener<T>>, event: T) {
    for (const listener of [...bucket])
      listener(event)
  }

  function exists(id: string) {
    return (
      active.has(id)
      || waiting.some(
        x => x.item.id === id,
      )
    )
  }

  function ownerCount(ownerId?: string) {
    if (!ownerId)
      return 0

    let count = 0
    for (const x of active.values()) {
      if (x.item.ownerId === ownerId) {
        count++
      }
    }

    return count
  }

  function canStart(item: PlaybackItem<TAudio>):
    | 'overflow'
    | 'owner-overflow'
    | undefined {
    if (
      maxVoicesPerOwner
      && item.ownerId
      && ownerCount(item.ownerId)
      >= maxVoicesPerOwner
    ) {
      return 'owner-overflow'
    }

    if (active.size >= maxVoices)
      return 'overflow'

    return undefined
  }

  function pickVictim(
    predicate?: (
      x: ActivePlayback<TAudio>,
    ) => boolean,

    compare?: (
      a: ActivePlayback<TAudio>,
      b: ActivePlayback<TAudio>,
    ) => boolean,
  ) {
    let victim:
      | ActivePlayback<TAudio>
      | undefined

    for (const x of active.values()) {
      if (predicate && !predicate(x)) {
        continue
      }

      if (!victim || (compare && compare(x, victim))) {
        victim = x
      }
    }

    return victim
  }

  function finalize(entry: ActivePlayback<TAudio>, interrupted?: string, options?: { allowStartWaiting?: boolean }) {
    // An interrupted promise can settle after its item ID belongs to a new playback.
    // Only the current entry can release the slot or emit its terminal event.
    if (active.get(entry.item.id) !== entry) {
      return
    }
    active.delete(entry.item.id)

    if (interrupted) {
      emit(
        listeners.interrupt,
        {
          item: entry.item,
          reason: interrupted,
          interruptedAt: Date.now(),
        },
      )
    }
    else {
      emit(
        listeners.end,
        {
          item: entry.item,
          endedAt: Date.now(),
        },
      )
    }

    if (options?.allowStartWaiting !== false) {
      tryStartWaiting()
    }
  }

  function start(item: PlaybackItem<TAudio>) {
    const entry: ActivePlayback<TAudio>
      = {
        item,
        controller: new AbortController(),
        startedAt: Date.now(),
      }

    active.set(item.id, entry)

    emit(
      listeners.start,
      {
        item,
        startedAt: entry.startedAt,
      },
    )

    void options
      .play(
        item,
        entry.controller.signal,
      )
      .then(() => {
        finalize(entry)
      })
      .catch((err) => {
        if (entry.controller.signal.aborted) {
          return
        }

        finalize(
          entry,
          errorMessageFrom(err) ?? 'playback-error',
        )
      })
  }

  function enqueue(item: PlaybackItem<TAudio>) {
    const queued: WaitingPlayback<TAudio>
      = {
        item,
        enqueuedAt: Date.now(),
      }

    let index = waiting.findIndex(x => x.item.priority < item.priority)
    if (index === -1)
      index = waiting.length
    waiting.splice(index, 0, queued)
  }

  function resolvePolicy(blocked: 'overflow' | 'owner-overflow') {
    return blocked === 'owner-overflow'
      ? ownerOverflowPolicy
      : overflowPolicy
  }

  function handleBlocked(item: PlaybackItem<TAudio>, blocked: 'overflow' | 'owner-overflow') {
    const policy = resolvePolicy(blocked)
    switch (policy) {
      case 'queue':
        enqueue(item)
        return
      case 'reject':
        reject(item, blocked)
        return
      case 'steal-oldest':
        stealOldest(item, blocked)
        return
      case 'steal-lowest-priority':
        stealLowestPriority(item)
    }
  }

  function tryStartWaiting() {
    let i = 0

    while (i < waiting.length && active.size < maxVoices) {
      const next = waiting[i]
      const blocked = canStart(next.item)

      if (!blocked) {
        waiting.splice(i, 1)
        start(next.item)

        continue
      }

      const policy = resolvePolicy(blocked)
      if (policy === 'queue') {
        i++
        continue
      }

      waiting.splice(i, 1)

      switch (policy) {
        case 'reject':
          reject(next.item, blocked)
          break
        case 'steal-oldest':
          stealOldest(next.item, blocked)
          break
        case 'steal-lowest-priority':
          stealLowestPriority(next.item)
          break
      }
    }
  }

  function interrupt(entry: ActivePlayback<TAudio>, reason: string, options?: { allowStartWaiting?: boolean }) {
    if (!active.has(entry.item.id)) {
      return
    }

    entry.controller.abort(reason)
    finalize(entry, reason, options)
  }

  function reject(item: PlaybackItem<TAudio>, reason: string) {
    emit(
      listeners.reject,
      {
        item,
        reason,
        rejectedAt:
          Date.now(),
      },
    )
  }

  function stealOldest(
    item: PlaybackItem<TAudio>,
    blocked:
      | 'overflow'
      | 'owner-overflow',
  ) {
    const victim = pickVictim(
      blocked === 'owner-overflow'
        ? x => x.item.ownerId === item.ownerId
        : undefined,

      (a, b) => a.startedAt < b.startedAt,
    )

    if (!victim) {
      enqueue(item)
      return
    }

    interrupt(victim, 'overflow', { allowStartWaiting: false })

    const recheck = canStart(item)
    if (!recheck) {
      start(item)
      return
    }

    handleBlocked(item, recheck)
  }

  function stealLowestPriority(item: PlaybackItem<TAudio>) {
    const victim = pickVictim(undefined, (a, b) => a.item.priority < b.item.priority)
    const canSteal = !!victim && victim.item.priority < item.priority

    if (!canSteal) {
      reject(item, 'priority-overflow')
      return
    }

    interrupt(victim, 'priority-overflow', { allowStartWaiting: false })

    const recheck = canStart(item)
    if (!recheck) {
      start(item)
      return
    }

    handleBlocked(item, recheck)
  }

  /**
   * Removes the waiting items that `matches` selects and reports each of them as rejected. The removals come before
   * the reports, so a listener that schedules a replacement keeps that item.
   */
  function rejectWaiting(matches: (item: PlaybackItem<TAudio>) => boolean, reason: string) {
    const dropped: PlaybackItem<TAudio>[] = []
    let index = 0
    while (index < waiting.length) {
      const queued = waiting[index]
      if (!queued || !matches(queued.item)) {
        index++
        continue
      }

      waiting.splice(index, 1)
      dropped.push(queued.item)
    }

    for (const item of dropped)
      reject(item, reason)
  }

  function schedule(item: PlaybackItem<TAudio>) {
    if (exists(item.id)) {
      reject(item, 'duplicate-id')
      return
    }

    const blocked = canStart(item)
    if (!blocked) {
      start(item)
      return
    }

    handleBlocked(item, blocked)
  }

  function stopByIntent(intentId: string, reason = 'stop-by-intent') {
    rejectWaiting(item => item.intentId === intentId, reason)

    for (const entry of [...active.values()]) {
      if (entry.item.intentId === intentId)
        interrupt(entry, reason, { allowStartWaiting: false })
    }

    tryStartWaiting()
  }

  function stopByOwner(ownerId: string, reason = 'stop-by-owner') {
    rejectWaiting(item => item.ownerId === ownerId, reason)

    for (const entry of [...active.values()]) {
      if (entry.item.ownerId === ownerId)
        interrupt(entry, reason, { allowStartWaiting: false })
    }

    tryStartWaiting()
  }

  return {
    schedule,
    stopAll(reason = 'stop-all') {
      rejectWaiting(() => true, reason)

      for (const x of [...active.values()]) {
        interrupt(x, reason, { allowStartWaiting: false })
      }

      // A rejection listener can schedule a replacement while the interrupted entries still hold their slots.
      // The slots are free now, so the waiting item must start or it never ends.
      tryStartWaiting()
    },
    stopByIntent,
    stopByOwner,
    onStart: (
      f: Listener<PlaybackStartEvent<TAudio>>,
    ) => subscribe(listeners.start, f),
    onEnd: (
      f: Listener<PlaybackEndEvent<TAudio>>,
    ) => subscribe(listeners.end, f),
    onInterrupt: (
      f: Listener<PlaybackInterruptEvent<TAudio>>,
    ) => subscribe(listeners.interrupt, f),
    onReject: (
      f: Listener<PlaybackRejectEvent<TAudio>>,
    ) => subscribe(listeners.reject, f),
  }
}
