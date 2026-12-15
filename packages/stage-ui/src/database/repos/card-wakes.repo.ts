import { storage } from '../storage'

/**
 * One record holds every wake of an account, because the keys of `local` cannot be listed. Each account of the device
 * has its own sessions, so it has its own record, as the index of the sessions does.
 */
const keyOfUser = (userId: string) => `local:card-wakes/${userId}`

/** A part that waits for a wake of its card, and when. */
export interface CardWakeEntry {
  sessionId: string
  messageId: string
  partId: string
  kind: string
  /** When the wake fires, in milliseconds since the Unix epoch. */
  at: number
}

interface CardWakesRecord {
  entries: CardWakeEntry[]
}

/** The key of a part in the index. */
function keyOf(part: Pick<CardWakeEntry, 'sessionId' | 'messageId' | 'partId'>) {
  return JSON.stringify([part.sessionId, part.messageId, part.partId])
}

/**
 * The parts of one account that wait for a wake, on this device. The part stores its wake itself. This index only lets
 * the runtime of the recipe cards find the parts again after a restart, also in sessions that no window opened since.
 *
 * The index loads once. Each change saves the whole index after the saves before it, so the saves of two parts never
 * cross. Only the context of the card runtimes writes it. A save that fails keeps the index in memory and warns.
 */
export class CardWakeIndex {
  private entries: Promise<Map<string, CardWakeEntry>> | undefined
  private saves: Promise<void> = Promise.resolve()

  constructor(private readonly userId: string) {}

  /** The parts that wait for a wake now. */
  async list(): Promise<CardWakeEntry[]> {
    return [...(await this.load()).values()]
  }

  /** Records when the wake of a part fires. Without `at`, the part leaves the index. */
  async note(part: Omit<CardWakeEntry, 'at'>, at?: number) {
    const entries = await this.load()
    const key = keyOf(part)
    if (at !== undefined)
      entries.set(key, { sessionId: part.sessionId, messageId: part.messageId, partId: part.partId, kind: part.kind, at })
    else if (!entries.delete(key))
      return
    this.saves = this.saves.then(() => storage.setItem(keyOfUser(this.userId), { entries: [...entries.values()] } satisfies CardWakesRecord)).catch((error) => {
      console.warn('[cards] The wakes of the cards did not save:', error)
    })
    await this.saves
  }

  private load() {
    this.entries ??= storage.getItem(keyOfUser(this.userId)).then((record) => {
      const entries = (record as CardWakesRecord | null)?.entries ?? []
      return new Map(entries.map(entry => [keyOf(entry), entry]))
    })
    return this.entries
  }
}
