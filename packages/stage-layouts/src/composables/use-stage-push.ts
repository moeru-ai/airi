import type { StyleValue } from 'vue'

import { shallowRef } from 'vue'

const stagePush = shallowRef<StyleValue>()

/**
 * The push of the phone stage while the side drawer opens, as a style. It is the style that moves the stage in the
 * same frame.
 *
 * Use when:
 * - A prompt of the app stands over the phone stage, such as the update island at the top, and must move with the
 *   stage. The prompt keeps its own layer, so it still stands above the startup screen and the dialogs.
 *
 * Expects:
 * - `MobileInteractiveArea` writes the style while it shows, and clears it when it goes.
 */
export function useStagePush() {
  return stagePush
}
