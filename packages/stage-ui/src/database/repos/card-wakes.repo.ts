import type { CardTimer } from '../../libs/bubble-cards/part-runtime'

import { storage } from '../storage'

/**
 * One record holds every timer of the profile, because the keys of `local` cannot be listed. Its key names the chat
 * space of the profile, as the key of the index of the sessions does.
 */
const keyOfUser = (userId: string) => `local:card-wakes/${userId}`

/**
 * Why a timer has no next time and waits for the owner to remove it. Its time was missed or its event failed, and the
 * card did not set it again, or its character was deleted. A change of the code of the recipe brings back a failed
 * timer, and the return of the character brings back its timers, each as a missed time.
 */
export type CardTimerStall = 'missed' | 'failed' | 'character'

/**
 * A timer of a card on this device, and the part that it notifies. The entry keeps the last data, state, and text of
 * the part, and the character of its chat. A new part of the card goes on from them when the old chat is gone.
 */
export interface CardTimerEntry extends CardTimer {
  sessionId: string
  messageId: string
  partId: string
  kind: string
  /**
   * The name of the timer. An entry of the release before named timers has none, and its part keeps the timer in its
   * `wake`. The start of the timers names it once.
   */
  name?: string
  /**
   * The last time that the timer missed, because the app did not run or the device slept then. The record stays until a
   * time comes on time.
   */
  missed?: number
  stalled?: CardTimerStall
  /** The turn of its recipe when the card set the timer. A timer of an earlier turn leaves, see `Recipe.enabledId`. */
  enabledId?: string
  data?: unknown
  state?: unknown
  text?: string
  characterId?: string
  /**
   * An event or an answer of this timer asked the owner for the next time `asking`. The entry stays only for that
   * question, fires no more, and leaves when the question leaves. A restart or another context asks again without the
   * event, while the recipe keeps the `purpose` and the code `module` (a SHA-256 of its module) of the question.
   */
  asking?: { name: string, timer: CardTimer, purpose: string, module: string }
}

interface CardWakesRecord {
  entries: CardTimerEntry[]
}

/** The key of a timer: its part and its name. */
export function cardTimerKey(timer: Pick<CardTimerEntry, 'sessionId' | 'messageId' | 'partId' | 'name'>) {
  return JSON.stringify([timer.sessionId, timer.messageId, timer.partId, timer.name ?? ''])
}

/**
 * The timers of the cards of one profile. They live here and not in the parts, so a timer outlives the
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

  async get(key: string): Promise<CardTimerEntry | undefined> {
    return (await this.load()).get(key)
  }

  /** Keeps a timer, in the place of the timer of the same part and name. */
  async set(timer: CardTimerEntry) {
    const entries = await this.load()
    entries.set(cardTimerKey(timer), timer)
    await this.save(entries)
  }

  /**
   * Changes the timers that `test` picks with `next`, in one save, and returns the changed timers. A change of the place
   * of a timer changes its key, so a move of every timer of a part never saves half of them.
   */
  async update(test: (timer: CardTimerEntry) => boolean, next: (timer: CardTimerEntry) => CardTimerEntry) {
    const entries = await this.load()
    // A timer that `next` leaves as it was does not count, so an unchanged index is not saved again.
    const changed = [...entries].filter(([, timer]) => test(timer)).map(([key, timer]) => [key, timer, next(timer)] as const).filter(([, timer, after]) => JSON.stringify(after) !== JSON.stringify(timer)).map(([key, , after]) => [key, after] as const)
    if (!changed.length)
      return []
    for (const [key] of changed)
      entries.delete(key)
    for (const [, timer] of changed)
      entries.set(cardTimerKey(timer), timer)
    await this.save(entries)
    return changed.map(([, timer]) => timer)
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
