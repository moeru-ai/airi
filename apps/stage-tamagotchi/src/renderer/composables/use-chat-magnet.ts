import type { ChatMagnetState } from '../../shared/eventa'
import type { ChatSeam } from '../../shared/utils/electron/chat-magnet'

import { getElectronEventaContext } from '@proj-airi/electron-vueuse'
import { refDebounced, usePreferredReducedMotion } from '@vueuse/core'
import { animate, createSpring } from 'animejs'
import { computed, onScopeDispose, reactive, shallowRef } from 'vue'

import { electronChatMagnetChanged } from '../../shared/eventa'
import { chatReleaseGlide, chatSeamOf } from '../../shared/utils/electron/chat-magnet'

/** A pulled frame goes back to its place as a band that the hand lets go. A pushed one goes back with the chat. */
const SNAP_BACK = createSpring({ bounce: 0.45, duration: 380 })

/**
 * The frame and the lock fade together after the hand let go. The fade takes about as long as the snap, and most of it
 * comes at the end, so the snap shows.
 */
export const RELEASE_FADE = { duration: 360, ease: 'inQuad' } as const

/**
 * Follows the magnet between the floating chat and the main window, and times what both windows draw of it.
 *
 * Only a drag or an attach shows anything. The position comes straight from the main process, so the drawing follows
 * the hand without a delay. Only the appearance, the attach, the tear, and the release are animated. A hand that lets go
 * of a pulled or pushed chat lets the frame snap back before it fades.
 */
export function useChatMagnet() {
  const reducedMotion = usePreferredReducedMotion()
  /** `undefined` while nothing moves. */
  const state = shallowRef<ChatMagnetState>()
  /** The last state, which stays on screen while it fades. */
  const drawn = shallowRef<ChatMagnetState>()
  /** The seam that a tear left, how hard the hand pulled or pushed then, and whether it pushed the chat through. */
  const torn = shallowRef<{ seam: ChatSeam, tension: number, inward: boolean }>()
  /**
   * `tension` and `pressure` follow the hand, and go back to 0 after the hand let go. The spring takes them a little past
   * 0, so a reader clamps them.
   */
  const motion = reactive({ opacity: 0, link: 0, tension: 0, pressure: 0 })
  let opacityTarget = 0
  let snapBack: { pause: () => unknown } | undefined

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
    snapBack?.pause()
    if (!next) {
      const strained = previous?.attached && (motion.tension > 0 || motion.pressure > 0) && reducedMotion.value !== 'reduce'
      if (strained)
        snapBack = animate(motion, { tension: { to: 0, ease: SNAP_BACK }, pressure: { to: 0, duration: chatReleaseGlide, ease: 'outCubic' } })
      else
        Object.assign(motion, { tension: 0, pressure: 0 })
      if (previous) {
        opacityTarget = 0
        animate(motion, { opacity: { to: 0, ...RELEASE_FADE, duration: reducedMotion.value === 'reduce' ? 0 : RELEASE_FADE.duration } })
      }
      else {
        showAt(0)
      }
      return
    }
    Object.assign(motion, { tension: next.tension, pressure: next.pressure })

    if (next.attached && !(previous?.attached)) {
      torn.value = undefined
      animateMotion({ link: 1 }, 110)
    }
    if (!next.attached && previous?.attached) {
      torn.value = { seam: chatSeamOf(previous.main, previous.chat, previous.panel), tension: Math.max(previous.tension, previous.pressure), inward: previous.pressure > 0 }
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
