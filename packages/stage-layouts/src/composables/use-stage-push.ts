import type { StyleValue, WatchSource } from 'vue'

import { computed, onScopeDispose, shallowRef, watch } from 'vue'

const stagePush = shallowRef<StyleValue>()

/**
 * The push of the phone stage while the side drawer opens, as a style. It is the style that moves the stage in the
 * same frame. Readers get it read-only. Only `publishStagePush` writes it.
 *
 * Use when:
 * - A prompt of the app stands over the phone stage, such as the update island at the top, and must move with the
 *   stage. The prompt keeps its own layer, so it still stands above the startup screen and the dialogs.
 */
export function useStagePush() {
  return computed(() => stagePush.value)
}

/**
 * Publishes the push of the phone stage while the calling scope lives, and clears it when the scope ends.
 *
 * Expects:
 * - One caller at a time: `MobileInteractiveArea`, with the push of its side drawer.
 */
export function publishStagePush(style: WatchSource<StyleValue | undefined>) {
  watch(style, (value) => {
    stagePush.value = value
  }, { immediate: true })
  onScopeDispose(() => {
    stagePush.value = undefined
  })
}
