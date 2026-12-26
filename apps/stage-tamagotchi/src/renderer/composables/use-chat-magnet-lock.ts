import type { ChatMagnet } from './use-chat-magnet'

import { usePreferredReducedMotion, useTimeoutFn } from '@vueuse/core'
import { animate, createSpring } from 'animejs'
import { reactive, watch } from 'vue'

import { RELEASE_FADE } from './use-chat-magnet'

/** The shackle swings past its open place and back, as a spring lets go of it. */
const RELEASE = createSpring({ bounce: 0.6, duration: 420 })
const RECOIL = createSpring({ bounce: 0.55, duration: 380 })

/** The shackle falls for this long, which is as long as the frame takes to open for the chat. */
const FALL_DURATION = 110

/** How near the chat must be for the lock to show, from 0 at the edge of the sight of the magnet to 1 where it attaches. */
const SHOW_AT = 0.4

/** The lock stays this long without a reason, in milliseconds. A hand that shakes around a limit comes back in time. */
const STAY = 320

/**
 * The motion of the lock between the chat and the main window. The lock is open while the chat is only near. It snaps
 * shut when the chat attaches, and it springs open when the hand tears the chat off.
 *
 * It shows at once. It hides only after the chat is out of sight for a moment, so it blinks less under a hand that shakes.
 */
export function useChatMagnetLock(magnet: ChatMagnet) {
  const reducedMotion = usePreferredReducedMotion()
  const pose = reactive({
    opacity: 0,
    /** How far the shackle is open, from 0 to 1. The spring takes it past both ends. */
    open: 1,
    /** How hard the snap presses the body down. A negative press lets it jump. */
    press: 0,
    /** How far the sparks of a release flew, from 0 to 1. */
    burst: 1,
    /** Whether the lock sprang open, until it faded. It then stays where the neck broke, or ahead of the chat. */
    sprung: false,
  })
  let shown = false

  function fadeTo(opacity: number, duration: number, ease: string = 'outQuad') {
    shown = opacity > 0
    animate(pose, {
      opacity,
      duration: reducedMotion.value === 'reduce' ? 0 : duration,
      ease,
      // A release belongs to its tear. A lock that shows again later is the lock of a chat that comes near.
      onComplete: () => {
        if (!shown)
          pose.sprung = false
      },
    })
  }

  function snapShut() {
    animate(pose, {
      open: { to: 0, duration: FALL_DURATION, ease: 'inQuad' },
      press: [{ to: 1, delay: FALL_DURATION - 20, duration: 50, ease: 'outQuad' }, { to: 0, ease: RECOIL }],
    })
  }

  function springOpen() {
    animate(pose, {
      open: { to: 1, ease: RELEASE },
      press: [{ to: -1, duration: 60, ease: 'outQuad' }, { to: 0, ease: RECOIL }],
      burst: { from: 0, to: 1, duration: 340, ease: 'outCubic' },
    })
  }

  const { start: leave, stop: stayOn, isPending: leaving } = useTimeoutFn(() => fadeTo(0, 200), STAY, { immediate: false })
  let attached: boolean | undefined
  // Each report of the magnet counts, so two reports in one tick still show the change between them.
  watch(magnet.state, (state) => {
    if (state && state.attached !== attached) {
      const before = attached
      attached = state.attached
      pose.sprung = before === true
      if (before === undefined || reducedMotion.value === 'reduce')
        pose.open = attached ? 0 : 1
      else if (attached)
        snapShut()
      else
        springOpen()
    }

    if (state && (state.attached || state.closeness > (shown ? 0 : SHOW_AT))) {
      stayOn()
      if (!shown)
        fadeTo(1, 100)
    }
    else if (!state && shown) {
      // The hand let go, which no shake does. The lock fades with the frame.
      stayOn()
      fadeTo(0, RELEASE_FADE.duration, RELEASE_FADE.ease)
    }
    else if (shown && !leaving.value) {
      leave()
    }
  }, { flush: 'sync' })

  return { pose }
}

export type ChatMagnetLock = ReturnType<typeof useChatMagnetLock>
