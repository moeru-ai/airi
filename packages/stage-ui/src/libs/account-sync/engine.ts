import type { SyncCategory, SyncChangeSet, SyncChangesEvent } from '@proj-airi/server-sdk-shared/v2'

import type { AccountSyncClient } from './client'

import { AccountSyncRequestError } from './client'

/** Why the account did not take an item. The interface has a text for each reason. */
export type SyncRefusalReason = 'too-large' | 'invalid' | 'forbidden' | 'conflict'

/** One item that the account refused. It stays on the device. */
export interface SyncRefusedItem {
  id: string
  reason: SyncRefusalReason
}

/** What one push of a kind of data did. */
export interface SyncPushResult {
  /** The local changes that still wait, for example because a switch is off or a request was refused. */
  pending: number
  refused: SyncRefusedItem[]
  /**
   * The device lacks items that the account holds, with no local deletion record, for example after the browser
   * cleared storage. The engine then reads the feed from the start once, and the kinds download the lost items.
   */
  rereadFromStart?: boolean
}

/**
 * Where applied changes come from. A `page` is one page of a feed read, and later pages can change the same items.
 * An `event` is a pushed event that follows the cursor, so the device is up to date after it.
 */
export type SyncApplyOrigin = 'page' | 'event'

/** Tells a run when to stop. A run checks it before each request and before each write. */
export interface SyncRunContext {
  /** The account of the run. */
  userId: string
  /** Cancels the current feed request when a sync switch changes. */
  signal?: AbortSignal
  /** Returns `false` after a sign-out or an account change. The run then stops and writes nothing more. */
  isCurrent: () => boolean
}

/**
 * One kind of data in the account sync. The engine decides when a run starts. A kind decides what it exchanges.
 *
 * `apply` gets the changes of a page of the feed and of a pushed event. An item can arrive on both ways, so `apply`
 * stores an item by its id, and a second arrival changes nothing.
 */
export interface SyncKind {
  key: string
  /** The feed categories that this kind reads. */
  categories: readonly SyncCategory[]
  /**
   * The sync switch of the kind. The engine leaves a kind that is off out of the read, the apply, and the push. When
   * it turns on again, the engine reads the feed from the start, so the kind gets each change it missed.
   * @default always on
   */
  isEnabled?: () => boolean
  /**
   * Sends the local changes in batch requests. Throws for a failure that can pass, so the run tries again later.
   * The engine calls it only after a read to the end of the feed, so the device knows every account change first.
   */
  push: (context: SyncRunContext) => Promise<SyncPushResult>
  /**
   * Writes account changes to the device. A kind that starts its own run waits for `push` after a `page`, because a
   * later page can hold a deletion of the same item.
   */
  apply: (changes: SyncChangeSet, context: SyncRunContext, origin?: SyncApplyOrigin) => Promise<void>
  /** Drops what the device knows about the account state of this kind. The next run then reads everything again. */
  reset: (context: SyncRunContext) => Promise<void>
}

/** The reason of a failed run. */
export type SyncFailure = 'offline' | 'unauthorized' | 'server'

/** What the engine reports after each step. The sync status store shows it. */
export interface SyncEngineReport {
  state: 'syncing' | 'idle' | 'failed'
  failure?: SyncFailure
  /** By the key of each kind. */
  kinds?: Record<string, SyncPushResult>
  /** The time of the last run that reached the end. */
  lastSyncedAt?: number
}

export interface SyncEngineOptions {
  client: AccountSyncClient
  kinds: readonly SyncKind[]
  /** Reads the stored cursor of an account. Zero means that the device has read nothing. */
  loadCursor: (userId: string) => Promise<number>
  saveCursor: (userId: string, cursor: number) => Promise<void>
  /** The keys of the kinds that the last run of the account read. `undefined` before the first run. */
  loadKinds: (userId: string) => Promise<readonly string[] | undefined>
  saveKinds: (userId: string, kinds: readonly string[]) => Promise<void>
  report: (report: SyncEngineReport) => void
  /** A run stopped at its page limit before the end of the feed. The caller starts another run. */
  onIncomplete?: () => void
  /** @default Date.now */
  now?: () => number
}

/** A page of the feed never has more requests in one run than this. A later run continues. */
const MAX_PAGES_PER_RUN = 200

function failureOf(error: unknown): SyncFailure {
  if (error instanceof AccountSyncRequestError)
    return error.status === 401 ? 'unauthorized' : 'server'
  return 'offline'
}

/**
 * Exchanges the changes of each kind of data with the account.
 *
 * A run reads the feed after the stored cursor, gives each page to the kinds, and saves the cursor after the device
 * stored the page. Then each kind sends its local changes. A pushed event that follows the cursor is applied without
 * a request. An event with a gap, or without content, makes the next run read the feed.
 *
 * Use when:
 * - A store owns the sync of the signed-in account in one window.
 *
 * Expects:
 * - One caller at a time. `libs/sync-runner` gives this guarantee. `run` and `handleEvent` share one queue here, so
 *   an event never applies in the middle of a page.
 */
export class SyncEngine {
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: SyncEngineOptions) {}

  /** One full run for the account. Rejects after a failure that can pass, so the runner retries. */
  run(context: SyncRunContext): Promise<void> {
    return this.enqueue(() => this.runNow(context))
  }

  /**
   * Applies a pushed event when it follows the stored cursor.
   *
   * @returns `true` when the device is up to date after the event. `false` when a run must read the feed.
   */
  handleEvent(event: SyncChangesEvent, context: SyncRunContext): Promise<boolean> {
    return this.enqueue(async () => {
      if (!context.isCurrent())
        return true
      // A socket event can arrive before the run for a switch change. Record the active kinds before the cursor advances.
      await this.catchUpNewKinds(context)
      if (!context.isCurrent())
        return true
      const cursor = await this.options.loadCursor(context.userId)
      // An event that ends at or before the cursor is one that the device already has.
      if (event.cursor <= cursor)
        return true
      if (event.fromCursor > cursor || !event.changes)
        return false

      await this.applyChanges(event.changes, context, 'event')
      if (!context.isCurrent())
        return true
      await this.options.saveCursor(context.userId, event.cursor)
      return true
    })
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task)
    this.queue = next.catch(() => {})
    return next
  }

  /** The kinds whose switch is on. */
  private enabledKinds() {
    return this.options.kinds.filter(kind => kind.isEnabled?.() ?? true)
  }

  /**
   * Reads the feed from the start when a kind is new to this account: its switch turned on, or this client added it.
   * The feed reads after the stored cursor only the categories of the kinds that were on, so a new kind missed changes.
   * A kind applies an item twice without a change, so a read from the start loses nothing.
   */
  private async catchUpNewKinds(context: SyncRunContext) {
    const keys = this.enabledKinds().map(kind => kind.key)
    const stored = await this.options.loadKinds(context.userId)
    if (!context.isCurrent())
      return
    if (stored && stored.length === keys.length && keys.every(key => stored.includes(key)))
      return
    // A kind that turned off is left out of the list, so it counts as new when it turns on again.
    if (!stored || keys.some(key => !stored.includes(key)))
      await this.options.saveCursor(context.userId, 0)
    if (context.isCurrent())
      await this.options.saveKinds(context.userId, keys)
  }

  private async applyChanges(changes: SyncChangeSet, context: SyncRunContext, origin: SyncApplyOrigin) {
    for (const kind of this.enabledKinds()) {
      if (!context.isCurrent())
        return
      await kind.apply(changes, context, origin)
    }
  }

  /** Reads the feed after the stored cursor. Returns `true` when the read reached the end of the feed. */
  private async pull(context: SyncRunContext): Promise<boolean> {
    const categories = [...new Set(this.enabledKinds().flatMap(kind => kind.categories))]
    for (let page = 0; page < MAX_PAGES_PER_RUN; page += 1) {
      if (!context.isCurrent())
        return false
      const since = await this.options.loadCursor(context.userId)
      if (!context.isCurrent())
        return false
      let response
      try {
        response = await this.options.client.readChanges(since, categories, context.signal)
      }
      catch (error) {
        if (!context.isCurrent())
          return false
        // The cursor is not from this account, for example after the account lost its change rows.
        if (!(error instanceof AccountSyncRequestError) || error.status !== 409 || since === 0)
          throw error
        for (const kind of this.enabledKinds()) {
          if (!context.isCurrent())
            return false
          await kind.reset(context)
        }
        if (!context.isCurrent())
          return false
        await this.options.saveCursor(context.userId, 0)
        continue
      }
      if (!context.isCurrent())
        return false

      await this.applyChanges(response.changes, context, 'page')
      if (!context.isCurrent())
        return false
      await this.options.saveCursor(context.userId, response.cursor)
      if (!response.hasMore)
        return true
    }
    return false
  }

  private async runNow(context: SyncRunContext) {
    const { report } = this.options
    if (!context.isCurrent())
      return
    report({ state: 'syncing' })
    try {
      await this.catchUpNewKinds(context)
      if (!context.isCurrent())
        return
      // The feed comes first, to its end. The device then knows each change of another device, for example a deletion
      // or a rename, before it sends its own changes. A push after a partial read can replace a change on an unread page.
      if (!await this.pull(context)) {
        if (!context.isCurrent())
          return
        // The next run reads the rest of the feed, then sends the local changes.
        this.options.onIncomplete?.()
        report({ state: 'idle' })
        return
      }

      const kinds: Record<string, SyncPushResult> = {}
      for (const kind of this.enabledKinds()) {
        if (!context.isCurrent())
          return
        kinds[kind.key] = await kind.push(context)
      }
      if (!context.isCurrent())
        return
      // A lost item is never taken as a deletion. The device reads the account from the start and gets it back.
      if (Object.values(kinds).some(result => result.rereadFromStart)) {
        await this.options.saveCursor(context.userId, 0)
        const complete = await this.pull(context)
        if (!context.isCurrent())
          return
        // The next run reads the rest of a feed that stopped at the page limit.
        if (!complete)
          this.options.onIncomplete?.()
      }
      report({ state: 'idle', kinds, lastSyncedAt: (this.options.now ?? Date.now)() })
    }
    catch (error) {
      if (context.isCurrent())
        report({ state: 'failed', failure: failureOf(error) })
      throw error
    }
  }
}
