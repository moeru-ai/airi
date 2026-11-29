import type { ChatMagnet } from './use-chat-magnet'

import { usePreferredReducedMotion } from '@vueuse/core'
import { animate, createSpring } from 'animejs'
import { computed, reactive, watch } from 'vue'

/** The shackle swings past its open place and back, as a spring lets go of it. */
const RELEASE = createSpring({ bounce: 0.6, duration: 420 })
const RECOIL = createSpring({ bounce: 0.55, duration: 380 })

/** The shackle falls for this long, which is as long as the frame takes to open for the chat. */
const FALL_DURATION = 110

/**
 * The motion of the lock between the chat and the main window. The lock is open while the chat is only near. It snaps
 * shut when the chat attaches, and it springs open when the hand tears the chat off.
 */
export function useChatMagnetLock(magnet: ChatMagnet) {
  const reducedMotion = usePreferredReducedMotion()
  const pose = reactive({
    /** How far the shackle is open, from 0 to 1. The spring takes it past both ends. */
    open: 1,
    /** How hard the snap presses the body down. A negative press lets it jump. */
    press: 0,
    /** How far the sparks of a release flew, from 0 to 1. */
    burst: 1,
    /** A lock that sprang open stays for a moment after the frame. */
    linger: 0,
  })

  function snapShut() {
    animate(pose, {
      open: { to: 0, duration: FALL_DURATION, ease: 'inQuad' },
      press: [{ to: 1, delay: FALL_DURATION - 20, duration: 50, ease: 'outQuad' }, { to: 0, ease: RECOIL }],
    })
    pose.linger = 0
  }

  function springOpen() {
    animate(pose, {
      open: { to: 1, ease: RELEASE },
      press: [{ to: -1, duration: 60, ease: 'outQuad' }, { to: 0, ease: RECOIL }],
      burst: { from: 0, to: 1, duration: 340, ease: 'outCubic' },
      linger: { from: 1, to: 0, delay: 240, duration: 160, ease: 'linear' },
    })
  }

  // Each report of the magnet counts, so two reports in one tick still show the change between them.
  watch(() => magnet.drawn.value?.attached, (attached, before) => {
    if (attached === undefined)
      return
    if (before === undefined || reducedMotion.value === 'reduce')
      pose.open = attached ? 0 : 1
    else if (attached)
      snapShut()
    else
      springOpen()
  }, { flush: 'sync', immediate: true })

  return {
    pose,
    opacity: computed(() => Math.max(magnet.motion.opacity, pose.linger)),
  }
}

export type ChatMagnetLock = ReturnType<typeof useChatMagnetLock>
