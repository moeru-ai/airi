import type { SyncedPiniaRuntime } from 'pinia-plugin-synced'
import type { InjectionKey } from 'vue'

import { inject } from 'vue'

/**
 * Roles that a Stage context claims in the synchronization runtime.
 * A synced action that lists a role runs in a context that holds it.
 */
export const syncedRoles = {
  /** The context mounts a Stage, so it plays chat replies and registers the chat hooks that speak them. */
  speechPlayer: 'speech-player',
  /**
   * The context runs the timers of the recipe cards. Only one context holds it at a time, so the writes and the stops of
   * the timers reach the one index that arms them.
   */
  cardTimers: 'card-timers',
} as const

/** Shares the installed runtime without importing its transport and election implementation. */
export const injectKeyPiniaSynced: InjectionKey<SyncedPiniaRuntime> = Symbol('stage-synced-pinia-runtime')

/** Returns the synchronization runtime installed by the application's setupSynced plugin. */
export function usePiniaSynced(): SyncedPiniaRuntime {
  const runtime = inject(injectKeyPiniaSynced)
  if (!runtime)
    throw new Error('Pinia synchronization is not installed. Call app.use(synced.vue) first.')
  return runtime
}
