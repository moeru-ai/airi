import type { ShallowRef } from 'vue'

import { getCurrentScope, onScopeDispose, shallowRef } from 'vue'

/**
 * A channel to the other windows of the app, open as long as the effect scope that creates it.
 *
 * Use it in a Pinia store, where the scope is the store. `useBroadcastChannel` of VueUse opens its channel in the
 * `onMounted` of the component whose setup creates the store first, and its listener goes when that component unmounts.
 * The store then misses every later message of the other windows, for example a recipe that Settings saved.
 *
 * - `data`: the last message of another channel of the name, in another window or in this one. A channel never gets
 *   its own messages.
 * - `post`: sends a message to the other channels of the name.
 *
 * A runtime without windows, such as a Node test, opens no channel, as VueUse does. There, a channel reaches every
 * test of the process, and the stores of one test get the messages of another.
 */
export function useCrossWindowChannel<T>(name: string): { data: ShallowRef<T | undefined>, post: (message: T) => void } {
  const data = shallowRef<T>()
  if (typeof window === 'undefined' || !('BroadcastChannel' in window))
    return { data, post: () => {} }
  const channel = new BroadcastChannel(name)
  channel.addEventListener('message', (event: MessageEvent<T>) => {
    data.value = event.data
  })
  if (getCurrentScope())
    onScopeDispose(() => channel.close())
  return { data, post: message => channel.postMessage(message) }
}
