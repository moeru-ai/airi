import { storage } from '../storage'

/** One record holds every wake, because the keys of `local` cannot be listed. */
const KEY = 'local:card-wakes'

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

/**
 * The parts that wait for a wake, on this device. The part stores its wake itself. This index only lets the runtime of
 * the recipe cards find the parts again after a restart, also in sessions that no window opened since.
 */
export const cardWakesRepo = {
  async list(): Promise<CardWakeEntry[]> {
    const record = await storage.getItem(KEY) as CardWakesRecord | null
    return record?.entries ?? []
  },
  async save(entries: CardWakeEntry[]) {
    const record: CardWakesRecord = { entries }
    await storage.setItem(KEY, record)
  },
}
