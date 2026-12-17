import type { CardTimer } from '../../libs/bubble-cards/part-runtime'

import { storage } from '../storage'

/**
 * One record holds every timer of an account, because the keys of `local` cannot be listed. Each account of the device
 * has its own sessions, so it has its own record, as the index of the sessions does.
 */
const keyOfUser = (userId: string) => `local:card-wakes/${userId}`

/**
 * A timer of a card on this device, and the part that it notifies. The data and the text of the part, and the
 * character of its chat, let the owner of the timers show a new part of the card when the chat of the old one is
 * archived or deleted.
 */
export interface CardTimerEntry extends CardTimer {
  sessionId: string
  messageId: string
  partId: string
  kind: string
  /** The name of the timer. An entry without a name points at a part that keeps one timer in its `wake`. */
  name?: string
  /**
   * The last time that the timer missed, because the app did not run or the device slept then. The record stays until a
   * time comes on time. When `missed` equals `at`, the card did not set the timer again, and it waits for the owner.
   */
  missed?: number
  data?: unknown
  text?: string
  characterId?: string
}

interface CardWakesRecord {
  entries: CardTimerEntry[]
}

/** The key of a timer: its part and its name. */
export function cardTimerKey(timer: Pick<CardTimerEntry, 'sessionId' | 'messageId' | 'partId' | 'name'>) {
  return JSON.stringify([timer.sessionId, timer.messageId, timer.partId, timer.name ?? ''])
}

/**
 * The timers of the cards of one account on this device. They live here and not in the parts, so a timer outlives the
 * chat of its part, and only the device that set it fires it.
 *
 * The index loads once. Each change saves the whole index after the saves before it, so two saves never cross. Only
 * the context of the card runtimes writes it. A save that fails keeps the index in memory and warns.
 */
export class CardTimerIndex {
  private entries: Promise<Map<string, CardTimerEntry>> | undefined
  private saves: Promise<void> = Promise.resolve()

  constructor(private readonly userId: string) {}

  async list(): Promise<CardTimerEntry[]> {
    return [...(await this.load()).values()]
  }

  /** Keeps a timer, in the place of the timer of the same part and name. */
  async set(timer: CardTimerEntry) {
    const entries = await this.load()
    entries.set(cardTimerKey(timer), timer)
    await this.save(entries)
  }

  /** Removes the timers that `test` picks, and returns them. */
  async remove(test: (timer: CardTimerEntry) => boolean): Promise<CardTimerEntry[]> {
    const entries = await this.load()
    const removed = [...entries].filter(([, timer]) => test(timer))
    if (!removed.length)
      return []
    for (const [key] of removed)
      entries.delete(key)
    await this.save(entries)
    return removed.map(([, timer]) => timer)
  }

  private save(entries: Map<string, CardTimerEntry>) {
    this.saves = this.saves.then(() => storage.setItem(keyOfUser(this.userId), { entries: [...entries.values()] } satisfies CardWakesRecord)).catch((error) => {
      console.warn('[cards] The timers of the cards did not save:', error)
    })
    return this.saves
  }

  private load() {
    this.entries ??= storage.getItem(keyOfUser(this.userId)).then((record) => {
      const entries = (record as CardWakesRecord | null)?.entries ?? []
      return new Map(entries.map(entry => [cardTimerKey(entry), entry]))
    })
    return this.entries
  }
}
