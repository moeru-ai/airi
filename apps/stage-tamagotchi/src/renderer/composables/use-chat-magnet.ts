import type { ChatMagnetState } from '../../shared/eventa'
import type { ChatSeam } from '../../shared/utils/electron/chat-magnet'

import { getElectronEventaContext } from '@proj-airi/electron-vueuse'
import { refDebounced, usePreferredReducedMotion } from '@vueuse/core'
import { animate } from 'animejs'
import { computed, onScopeDispose, reactive, shallowRef } from 'vue'

import { electronChatMagnetChanged } from '../../shared/eventa'
import { chatSeamOf } from '../../shared/utils/electron/chat-magnet'

/**
 * Follows the magnet between the floating chat and the main window, and times what both windows draw of it.
 *
 * Only a drag or an attach shows anything. The position comes straight from the main process, so the drawing follows
 * the hand without a delay. Only the appearance, the attach, and the tear are animated.
 */
export function useChatMagnet() {
  const reducedMotion = usePreferredReducedMotion()
  /** `undefined` while nothing moves. */
  const state = shallowRef<ChatMagnetState>()
  /** The last state, which stays on screen while it fades. */
  const drawn = shallowRef<ChatMagnetState>()
  /** The seam that a tear left, and how hard the hand pulled then. */
  const torn = shallowRef<{ seam: ChatSeam, tension: number }>()
  const motion = reactive({ opacity: 0, link: 0 })
  let opacityTarget = 0

  function animateMotion(values: Partial<typeof motion>, duration: number) {
    animate(motion, { ...values, duration: reducedMotion.value === 'reduce' ? 0 : duration, ease: 'outQuad' })
  }

  function showAt(opacity: number) {
    if (opacity === opacityTarget)
      return
    animateMotion({ opacity }, opacity > motion.opacity ? 70 : 250)
    opacityTarget = opacity
  }

  const stop = getElectronEventaContext().on(electronChatMagnetChanged, (event) => {
    const next = event?.body
    const previous = state.value
    state.value = next
    if (!next) {
      showAt(0)
      return
    }

    if (next.attached && !(previous?.attached)) {
      torn.value = undefined
      animateMotion({ link: 1 }, 110)
    }
    if (!next.attached && previous?.attached) {
      torn.value = { seam: chatSeamOf(previous.main, previous.chat, previous.panel), tension: previous.tension }
      animateMotion({ link: 0 }, 130)
    }
    drawn.value = next
    showAt(next.closeness)
  })
  onScopeDispose(stop)

  // The cursor leaves the window that it drags when the window cannot keep up, also for a moment after the hand let go.
  const moving = computed(() => state.value !== undefined)
  const movingLately = refDebounced(moving, 250)

  return {
    /** The last report. `undefined` while nothing moves. */
    state: computed(() => state.value),
    drawn,
    torn,
    motion,
    /** Whether the chat moves, or moved a moment ago. The resize borders stay hidden then. */
    busy: computed(() => moving.value || movingLately.value),
  }
}

export type ChatMagnet = ReturnType<typeof useChatMagnet>
